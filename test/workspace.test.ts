import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceError, WorkspaceManager } from "../src/workspace/manager.js";
import { linkNodeModules } from "../src/verify/pipeline.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

function git(args: string[], cwd: string): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: GIT_ENV }).trim();
}

/** Creates a repo with one commit on `main` plus a `feature` branch. */
function makeRepo(root: string, name: string): string {
  const path = join(root, name);
  execFileSync("git", ["init", "-q", "-b", "main", path], { env: GIT_ENV });
  writeFileSync(join(path, "readme.txt"), `${name}\n`);
  git(["add", "."], path);
  git(["commit", "-qm", "init"], path);
  git(["branch", "feature"], path);
  return path;
}

interface Fixture {
  root: string;
  workspaceHome: string;
  repoA: string;
  repoB: string;
  manager: WorkspaceManager;
  dispose: () => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "timo-ws-"));
  const workspaceHome = join(root, "workspaces");
  const repoA = makeRepo(root, "repo-a");
  const repoB = makeRepo(root, "repo-b");
  return {
    root,
    workspaceHome,
    repoA,
    repoB,
    manager: new WorkspaceManager({ home: workspaceHome, defaultMode: "isolated" }),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

function branchFixture(options: { isTaskActive?: (taskId: string) => boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "timo-ws-branch-"));
  const workspaceHome = join(root, "workspaces");
  const repoA = makeRepo(root, "repo-a");
  const repoB = makeRepo(root, "repo-b");
  return {
    root,
    workspaceHome,
    repoA,
    repoB,
    manager: new WorkspaceManager({ home: workspaceHome, ...options }),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("a multi-repo generation records the exact baseSha for every repo", () => {
  const f = fixture();
  try {
    const expectedA = git(["rev-parse", "HEAD"], f.repoA);
    const expectedB = git(["rev-parse", "HEAD"], f.repoB);
    const workspace = f.manager.prepare("task-multi", [
      { sourcePath: f.repoA, baseRef: "main" },
      { sourcePath: f.repoB, baseRef: "feature" },
    ]);

    assert.equal(workspace.repos.length, 2);
    assert.equal(workspace.repos[0]!.baseSha, expectedA);
    assert.equal(workspace.repos[1]!.baseSha, expectedB);
    for (const repo of workspace.repos) {
      assert.ok(existsSync(repo.worktreePath));
      assert.equal(git(["rev-parse", "HEAD"], repo.worktreePath), repo.baseSha);
      assert.match(repo.branch, /^timo\/task-multi\/g1\//);
    }
    // The generation lives under <home>/<taskId>/g1/<repo>.
    assert.equal(workspace.root, join(f.workspaceHome, "task-multi", "g1"));
  } finally {
    f.dispose();
  }
});

test("two concurrent tasks get independent worktrees and leave the source repo clean", () => {
  const f = fixture();
  try {
    const cleanBefore = git(["status", "--porcelain"], f.repoA);
    const one = f.manager.prepare("task-one", [{ sourcePath: f.repoA, baseRef: "main" }]);
    const two = f.manager.prepare("task-two", [{ sourcePath: f.repoA, baseRef: "main" }]);

    assert.notEqual(one.repos[0]!.worktreePath, two.repos[0]!.worktreePath);
    assert.notEqual(one.repos[0]!.branch, two.repos[0]!.branch);

    // Writing in one worktree must not be visible in the other or in the source.
    writeFileSync(join(one.repos[0]!.worktreePath, "only-one.txt"), "x\n");
    assert.equal(existsSync(join(two.repos[0]!.worktreePath, "only-one.txt")), false);
    assert.equal(existsSync(join(f.repoA, "only-one.txt")), false);

    // The user's own working copy stays untouched throughout.
    assert.equal(git(["status", "--porcelain"], f.repoA), cleanBefore);
    assert.deepEqual(f.manager.status(one)[0]!.untracked, ["only-one.txt"]);
  } finally {
    f.dispose();
  }
});

test("a missing baseRef in the second repo rejects the whole request and cleans up", () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        f.manager.prepare("task-bad", [
          { sourcePath: f.repoA, baseRef: "main" },
          { sourcePath: f.repoB, baseRef: "does-not-exist" },
        ]),
      (error: Error) => error instanceof WorkspaceError && error.code === "base_ref_missing",
    );
    // No half-built generation survives, and no worktree was left registered.
    assert.equal(existsSync(join(f.workspaceHome, "task-bad", "g1")), false);
    const worktrees = git(["worktree", "list", "--porcelain"], f.repoA);
    assert.equal(worktrees.includes("task-bad"), false);
    // The default branch was never substituted: the source stays on main, clean.
    assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], f.repoA), "main");
    assert.equal(git(["status", "--porcelain"], f.repoA), "");
  } finally {
    f.dispose();
  }
});

test("a non-repo path is refused with a clear error", () => {
  const f = fixture();
  try {
    const plain = join(f.root, "not-a-repo");
    execFileSync("mkdir", ["-p", plain]);
    assert.throws(
      () => f.manager.prepare("task-plain", [{ sourcePath: plain, baseRef: "main" }]),
      (error: Error) => error instanceof WorkspaceError && error.code === "not_a_repo",
    );
  } finally {
    f.dispose();
  }
});

test("teardown refuses a dirty worktree unless discarding is explicit", () => {
  const f = fixture();
  try {
    const workspace = f.manager.prepare("task-dirty", [{ sourcePath: f.repoA, baseRef: "main" }]);
    writeFileSync(join(workspace.repos[0]!.worktreePath, "untracked.txt"), "wip\n");
    writeFileSync(join(workspace.repos[0]!.worktreePath, "readme.txt"), "modified\n");

    const status = f.manager.status(workspace)[0]!;
    assert.equal(status.dirty, true);
    assert.deepEqual(status.untracked, ["untracked.txt"]);

    assert.throws(
      () => f.manager.teardown("task-dirty"),
      (error: Error) => error instanceof WorkspaceError && error.code === "dirty_workspace",
    );
    assert.ok(existsSync(workspace.repos[0]!.worktreePath), "dirty workspace must survive a refused teardown");

    // Explicit discard removes it.
    const removed = f.manager.teardown("task-dirty", 1, { force: true });
    assert.equal(removed.removed, true);
    assert.equal(existsSync(workspace.root), false);
  } finally {
    f.dispose();
  }
});

test("a clean workspace is removed without needing force", () => {
  const f = fixture();
  try {
    const workspace = f.manager.prepare("task-clean", [{ sourcePath: f.repoA, baseRef: "main" }]);
    assert.equal(f.manager.status(workspace)[0]!.dirty, false);
    assert.deepEqual(f.manager.teardown("task-clean"), { removed: true });
    assert.equal(existsSync(workspace.root), false);
  } finally {
    f.dispose();
  }
});

test("load() rebuilds the record from disk after a restart", () => {
  const f = fixture();
  try {
    f.manager.prepare("task-reload", [
      { sourcePath: f.repoA, baseRef: "main", name: "a" },
      { sourcePath: f.repoB, baseRef: "main", name: "b" },
    ]);
    const reloaded = new WorkspaceManager({ home: f.workspaceHome }).load("task-reload", 1);
    assert.ok(reloaded);
    assert.deepEqual(
      reloaded.repos.map((repo) => repo.name).sort(),
      ["a", "b"],
    );
    for (const repo of reloaded.repos) {
      assert.equal(repo.baseSha, git(["rev-parse", "HEAD"], repo.worktreePath));
    }
  } finally {
    f.dispose();
  }
});

test("headSha reflects the candidate commit after the executor commits", () => {
  const f = fixture();
  try {
    const workspace = f.manager.prepare("task-head", [{ sourcePath: f.repoA, baseRef: "main" }]);
    const worktree = workspace.repos[0]!.worktreePath;
    const baseSha = f.manager.headSha(worktree);

    writeFileSync(join(worktree, "change.txt"), "candidate\n");
    git(["add", "."], worktree);
    git(["commit", "-qm", "candidate"], worktree);
    const headSha = f.manager.headSha(worktree);

    assert.notEqual(headSha, baseSha);
    assert.equal(workspace.repos[0]!.baseSha, baseSha);
    assert.equal(readFileSync(join(worktree, "change.txt"), "utf8"), "candidate\n");
  } finally {
    f.dispose();
  }
});

test("preparing an already-existing generation is refused", () => {
  const f = fixture();
  try {
    f.manager.prepare("task-dup", [{ sourcePath: f.repoA, baseRef: "main" }]);
    assert.throws(
      () => f.manager.prepare("task-dup", [{ sourcePath: f.repoA, baseRef: "main" }]),
      (error: Error) => error instanceof WorkspaceError && error.code === "exists",
    );
  } finally {
    f.dispose();
  }
});

test("load() preserves original baseSha and sourcePath after commits, and teardown cleans git worktree metadata", () => {
  const f = fixture();
  try {
    const initialSha = git(["rev-parse", "HEAD"], f.repoA);
    const workspace = f.manager.prepare("task-manifest", [{ sourcePath: f.repoA, baseRef: "main", name: "a" }]);
    const wt = workspace.repos[0]!.worktreePath;
    writeFileSync(join(wt, "extra.txt"), "hello\n");
    git(["add", "."], wt);
    git(["commit", "-qm", "work"], wt);

    const reloaded = new WorkspaceManager({ home: f.workspaceHome }).load("task-manifest", 1);
    assert.ok(reloaded);
    assert.equal(reloaded.repos[0]!.baseSha, initialSha);
    assert.equal(reloaded.repos[0]!.sourcePath, f.repoA);
    assert.notEqual(f.manager.headSha(wt), initialSha);

    f.manager.teardown("task-manifest", 1);
    const remainingWorktrees = git(["worktree", "list", "--porcelain"], f.repoA);
    assert.equal(remainingWorktrees.includes("task-manifest"), false);
  } finally {
    f.dispose();
  }
});

test("materializeCleanCheckout creates an isolated checkout at the exact candidate SHA", () => {
  const f = fixture();
  try {
    const workspace = f.manager.prepare("task-verify-co", [{ sourcePath: f.repoA, baseRef: "main", name: "a" }]);
    const wt = workspace.repos[0]!.worktreePath;
    writeFileSync(join(wt, "feature.txt"), "committed\n");
    git(["add", "."], wt);
    git(["commit", "-qm", "candidate"], wt);
    const sha = f.manager.headSha(wt);
    // Dirty file in author worktree must NOT leak into clean verification checkout.
    writeFileSync(join(wt, "FAKE_PASS"), "forged\n");

    const verifyDir = join(f.root, "clean-check");
    f.manager.materializeCleanCheckout(f.repoA, sha, verifyDir);
    assert.equal(readFileSync(join(verifyDir, "feature.txt"), "utf8"), "committed\n");
    assert.equal(existsSync(join(verifyDir, "FAKE_PASS")), false);

    f.manager.cleanupCheckout(f.repoA, verifyDir);
    assert.equal(existsSync(verifyDir), false);
  } finally {
    f.dispose();
  }
});

test("linkNodeModules rewrites monorepo workspace symlinks to target checkout while keeping third-party links", () => {
  const root = mkdtempSync(join(tmpdir(), "timo-overlay-test-"));
  try {
    const src = join(root, "source");
    const dst = join(root, "checkout");
    // Source monorepo with @scope/core workspace symlink and third-party dep
    mkdirSync(join(src, "packages/core"), { recursive: true });
    mkdirSync(join(src, "node_modules/@acme"), { recursive: true });
    mkdirSync(join(src, "node_modules/third-party"), { recursive: true });
    writeFileSync(join(src, "packages/core/index.js"), "export const v = 'old';\n");
    writeFileSync(join(src, "node_modules/third-party/index.js"), "export const lib = 1;\n");
    symlinkSync("../../packages/core", join(src, "node_modules/@acme/core"));

    // Isolated candidate checkout with modified packages/core
    mkdirSync(join(dst, "packages/core"), { recursive: true });
    writeFileSync(join(dst, "packages/core/index.js"), "export const v = 'new';\n");

    const created = linkNodeModules(src, dst);
    assert.equal(created.length, 1);
    assert.equal(lstatSync(join(dst, "node_modules")).isDirectory(), true);
    assert.equal(
      realpathSync(join(dst, "node_modules/@acme/core")),
      realpathSync(join(dst, "packages/core")),
    );
    assert.equal(readFileSync(join(dst, "node_modules/@acme/core/index.js"), "utf8"), "export const v = 'new';\n");
    assert.equal(readFileSync(join(dst, "node_modules/third-party/index.js"), "utf8"), "export const lib = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branch mode defaults to flat path, uses feature directly and timo/main when main is checked out in source", () => {
  const f = branchFixture();
  try {
    const wsFeature = f.manager.prepare("task-feat", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(wsFeature.repos[0]!.workspaceMode, "branch");
    assert.equal(wsFeature.repos[0]!.branch, "feature");
    assert.equal(wsFeature.repos[0]!.reused, false);
    assert.equal(wsFeature.repos[0]!.worktreePath, join(f.workspaceHome, "branches", "repo-b", "feature"));
    assert.ok(existsSync(wsFeature.repos[0]!.worktreePath));

    const wsMain = f.manager.prepare("task-main", [{ sourcePath: f.repoA, baseRef: "main" }]);
    assert.equal(wsMain.repos[0]!.workspaceMode, "branch");
    assert.equal(wsMain.repos[0]!.branch, "timo/main");
    assert.equal(wsMain.repos[0]!.worktreePath, join(f.workspaceHome, "branches", "repo-a", "timo-main"));
  } finally {
    f.dispose();
  }
});

test("branch mode reuses the same flat worktree, preserves build cache, and tracks new baseSha", () => {
  const f = branchFixture();
  try {
    const ws1 = f.manager.prepare("task-1", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    const wt1 = ws1.repos[0]!.worktreePath;
    writeFileSync(join(wt1, ".gitignore"), "target/\n");
    mkdirSync(join(wt1, "target"), { recursive: true });
    writeFileSync(join(wt1, "target", "cache.bin"), "cached-artifact");
    writeFileSync(join(wt1, "step1.txt"), "one\n");
    git(["add", ".gitignore", "step1.txt"], wt1);
    git(["commit", "-qm", "step 1"], wt1);
    const task1Head = f.manager.headSha(wt1);

    assert.equal(f.manager.releaseLease("task-1"), 1);

    const ws2 = f.manager.prepare("task-2", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(ws2.repos[0]!.reused, true);
    assert.equal(ws2.repos[0]!.worktreePath, wt1);
    assert.equal(ws2.repos[0]!.branch, "feature");
    assert.equal(ws2.repos[0]!.baseSha, task1Head);
    assert.equal(readFileSync(join(wt1, "target", "cache.bin"), "utf8"), "cached-artifact");

    writeFileSync(join(wt1, "step2.txt"), "two\n");
    git(["add", "step2.txt"], wt1);
    git(["commit", "-qm", "step 2"], wt1);
    const task2Head = f.manager.headSha(wt1);
    assert.equal(f.manager.hasCommittedChanges(wt1, ws2.repos[0]!.baseSha, task2Head), true);
  } finally {
    f.dispose();
  }
});

test("concurrent task on a leased branch automatically falls back to isolated worktree", () => {
  const f = branchFixture();
  try {
    const ws1 = f.manager.prepare("task-active", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    const ws2 = f.manager.prepare("task-concurrent", [{ sourcePath: f.repoB, baseRef: "feature" }]);

    assert.equal(ws1.repos[0]!.workspaceMode, "branch");
    assert.equal(ws2.repos[0]!.workspaceMode, "isolated");
    assert.equal(ws2.repos[0]!.fallbackReason, "branch_leased");
    assert.equal(ws2.repos[0]!.worktreePath, join(f.workspaceHome, "task-concurrent", "g1", "repo-b"));

    writeFileSync(join(ws1.repos[0]!.worktreePath, "active.txt"), "a\n");
    assert.equal(existsSync(join(ws2.repos[0]!.worktreePath, "active.txt")), false);
  } finally {
    f.dispose();
  }
});

test("stale lease is automatically reclaimed when isTaskActive returns false", () => {
  const activeSet = new Set(["task-1"]);
  const f = branchFixture({ isTaskActive: (id) => activeSet.has(id) });
  try {
    const ws1 = f.manager.prepare("task-1", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    activeSet.delete("task-1");

    const ws2 = f.manager.prepare("task-2", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(ws2.repos[0]!.workspaceMode, "branch");
    assert.equal(ws2.repos[0]!.reused, true);
    assert.equal(ws2.repos[0]!.worktreePath, ws1.repos[0]!.worktreePath);
  } finally {
    f.dispose();
  }
});

test("clean derived timo/main worktree fast-forwards when source main advances", () => {
  const f = branchFixture();
  try {
    const ws1 = f.manager.prepare("task-ff-1", [{ sourcePath: f.repoA, baseRef: "main" }]);
    const wt = ws1.repos[0]!.worktreePath;
    f.manager.releaseLease("task-ff-1");

    writeFileSync(join(f.repoA, "upstream.txt"), "new upstream commit\n");
    git(["add", "upstream.txt"], f.repoA);
    git(["commit", "-qm", "upstream advance"], f.repoA);
    const upstreamSha = git(["rev-parse", "HEAD"], f.repoA);

    const ws2 = f.manager.prepare("task-ff-2", [{ sourcePath: f.repoA, baseRef: "main" }]);
    assert.equal(ws2.repos[0]!.reused, true);
    assert.equal(ws2.repos[0]!.baseSha, upstreamSha);
    assert.equal(readFileSync(join(wt, "upstream.txt"), "utf8"), "new upstream commit\n");
  } finally {
    f.dispose();
  }
});

test("explicit branch name, multi-repo symlinks, teardown lease release, and removeBranchWorktree lifecycle", () => {
  const f = branchFixture();
  try {
    const ws = f.manager.prepare("task-multi-branch", [
      { sourcePath: f.repoA, baseRef: "main", branch: "feat/custom-ui" },
      { sourcePath: f.repoB, baseRef: "feature" },
    ]);
    assert.equal(ws.repos[0]!.branch, "feat/custom-ui");
    assert.equal(ws.repos[0]!.worktreePath, join(f.workspaceHome, "branches", "repo-a", "feat-custom-ui"));
    assert.ok(existsSync(join(ws.root, "repo-a", "readme.txt")));
    assert.ok(existsSync(join(ws.root, "repo-b", "readme.txt")));

    const listed = f.manager.listBranchWorktrees();
    assert.equal(listed.length, 2);
    assert.ok(listed.every((b) => b.lease?.taskId === "task-multi-branch"));

    // Active lease cannot be removed without force.
    assert.throws(
      () => f.manager.removeBranchWorktree(ws.repos[0]!.branchKey!),
      (err: Error) => err instanceof WorkspaceError && err.code === "branch_leased",
    );

    // Teardown releases leases and removes generation symlinks, while preserving flat branch worktrees.
    const td = f.manager.teardown("task-multi-branch");
    assert.equal(td.removed, true);
    assert.equal(existsSync(ws.root), false);
    assert.ok(existsSync(ws.repos[0]!.worktreePath));
    assert.ok(existsSync(ws.repos[1]!.worktreePath));
    assert.ok(f.manager.listBranchWorktrees().every((b) => b.lease === null));

    // Removing branch worktree preserves non-timo user branch.
    const rmRes = f.manager.removeBranchWorktree(ws.repos[0]!.branchKey!);
    assert.equal(rmRes.removed, true);
    assert.equal(rmRes.branchPreserved, true);
    assert.equal(existsSync(ws.repos[0]!.worktreePath), false);
    const localBranches = git(["branch", "--list", "feat/custom-ui"], f.repoA);
    assert.equal(localBranches.includes("feat/custom-ui"), true);
  } finally {
    f.dispose();
  }
});

test("diverged baseRef falls back to isolated worktree instead of silently reusing outdated branch", () => {
  const f = branchFixture();
  try {
    const oldSha = git(["rev-parse", "HEAD"], f.repoA);
    const ws1 = f.manager.prepare("task-base-1", [{ sourcePath: f.repoA, baseRef: oldSha, branch: "feat/pinned" }]);
    assert.equal(ws1.repos[0]!.workspaceMode, "branch");
    f.manager.releaseLease("task-base-1");

    // Advance source main so new baseRef is ahead of feat/pinned (explicit branch does not auto-ff).
    writeFileSync(join(f.repoA, "ahead.txt"), "new\n");
    git(["add", "ahead.txt"], f.repoA);
    git(["commit", "-qm", "ahead"], f.repoA);
    const newSha = git(["rev-parse", "HEAD"], f.repoA);

    const ws2 = f.manager.prepare("task-base-2", [{ sourcePath: f.repoA, baseRef: newSha, branch: "feat/pinned" }]);
    assert.equal(ws2.repos[0]!.workspaceMode, "isolated");
    assert.equal(ws2.repos[0]!.fallbackReason, "base_ref_diverged");
    assert.equal(ws2.repos[0]!.baseSha, newSha);
  } finally {
    f.dispose();
  }
});

test("dirty flat branch worktree falls back to isolated instead of leaking WIP to next task", () => {
  const f = branchFixture();
  try {
    const ws1 = f.manager.prepare("task-dirty-1", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    writeFileSync(join(ws1.repos[0]!.worktreePath, "wip.txt"), "uncommitted\n");
    f.manager.releaseLease("task-dirty-1");

    const ws2 = f.manager.prepare("task-dirty-2", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(ws2.repos[0]!.workspaceMode, "isolated");
    assert.equal(ws2.repos[0]!.fallbackReason, "branch_dirty");
    assert.equal(existsSync(join(ws2.repos[0]!.worktreePath, "wip.txt")), false);
  } finally {
    f.dispose();
  }
});

test("handoff refuses when shared branch worktree was already taken by another task, and releases lease on success", () => {
  const f = branchFixture();
  try {
    const wsA = f.manager.prepare("task-a", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    writeFileSync(join(wsA.repos[0]!.worktreePath, "a-wip.txt"), "a\n");

    const snap = f.manager.handoff("task-a", 1, 2);
    assert.equal(snap.repos.length, 1);
    assert.ok(f.manager.listBranchWorktrees().every((b) => b.lease === null));

    // Clean flat worktree and let task-b reuse it.
    rmSync(join(wsA.repos[0]!.worktreePath, "a-wip.txt"));
    const wsB = f.manager.prepare("task-b", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(wsB.repos[0]!.workspaceMode, "branch");

    // Task A must not hand off from g1 again now that task B owns the flat path.
    assert.throws(
      () => f.manager.handoff("task-a", 1, 3),
      (err: Error) => err instanceof WorkspaceError && err.code === "branch_leased",
    );
  } finally {
    f.dispose();
  }
});

test("linkIgnoredNodeModules keeps trailing-slash gitignored node_modules clean without touching source info/exclude", () => {
  const f = branchFixture();
  try {
    writeFileSync(join(f.repoA, ".gitignore"), "node_modules/\n");
    git(["add", ".gitignore"], f.repoA);
    git(["commit", "-qm", "ignore node_modules/"], f.repoA);
    mkdirSync(join(f.repoA, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(f.repoA, "node_modules", "pkg", "index.js"), "export const ok = true;\n");

    const excludePath = join(f.repoA, ".git", "info", "exclude");
    const excludeBefore = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";

    const ws = f.manager.prepare("task-nm", [{ sourcePath: f.repoA, baseRef: "main" }]);
    const wt = ws.repos[0]!.worktreePath;
    assert.ok(existsSync(join(wt, "node_modules", "pkg", "index.js")));
    assert.equal(git(["status", "--porcelain"], wt), "");
    const excludeAfter = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    assert.equal(excludeAfter, excludeBefore);
  } finally {
    f.dispose();
  }
});

test("removeBranchWorktree preserves pre-existing user timo/ branch when createdBranch is false", () => {
  const f = branchFixture();
  try {
    git(["branch", "timo/user-owned"], f.repoA);
    const ws = f.manager.prepare("task-user-timo", [{ sourcePath: f.repoA, baseRef: "main", branch: "timo/user-owned" }]);
    f.manager.releaseLease("task-user-timo");

    const rmRes = f.manager.removeBranchWorktree(ws.repos[0]!.branchKey!);
    assert.equal(rmRes.removed, true);
    assert.equal(rmRes.branchPreserved, true);
    const branches = git(["branch", "--list", "timo/user-owned"], f.repoA);
    assert.equal(branches.includes("timo/user-owned"), true);
  } finally {
    f.dispose();
  }
});

test("distinct tags with punctuation (release+1 vs release-1) do not collide", () => {
  const f = branchFixture();
  try {
    git(["tag", "release+1"], f.repoA);
    writeFileSync(join(f.repoA, "r2.txt"), "r2\n");
    git(["add", "r2.txt"], f.repoA);
    git(["commit", "-qm", "r2"], f.repoA);
    git(["tag", "release-1"], f.repoA);

    const ws1 = f.manager.prepare("task-tag-1", [{ sourcePath: f.repoA, baseRef: "release+1" }]);
    const ws2 = f.manager.prepare("task-tag-2", [{ sourcePath: f.repoA, baseRef: "release-1" }]);
    assert.notEqual(ws1.repos[0]!.branch, ws2.repos[0]!.branch);
    assert.notEqual(ws1.repos[0]!.branchKey, ws2.repos[0]!.branchKey);
  } finally {
    f.dispose();
  }
});

test("active branch lock dir and unmanaged dir under branches/ safely avoid hijacking", () => {
  const f = branchFixture();
  try {
    // 1. Pre-existing unmanaged directory at branches/repo-b/feature is never hijacked or overwritten.
    const unmanagedDir = join(f.workspaceHome, "branches", "repo-b", "feature");
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, "keep.txt"), "keep\n");

    const ws1 = f.manager.prepare("task-unmanaged", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(readFileSync(join(unmanagedDir, "keep.txt"), "utf8"), "keep\n");
    assert.notEqual(ws1.repos[0]!.worktreePath, unmanagedDir);

    // 2. If meta JSON is missing for an existing flat worktree, prepare falls back to isolated instead of hijacking.
    f.manager.releaseLease("task-unmanaged");
    rmSync(join(f.workspaceHome, ".branches", `${ws1.repos[0]!.branchKey}.json`), { force: true });
    const wsNoMeta = f.manager.prepare("task-no-meta", [{ sourcePath: f.repoB, baseRef: "feature" }]);
    assert.equal(wsNoMeta.repos[0]!.workspaceMode, "isolated");
    assert.equal(wsNoMeta.repos[0]!.fallbackReason, "branch_checked_out_elsewhere");

    // 3. Active lock dir forces concurrent prepare to fall back to isolated.
    const ws2 = f.manager.prepare("task-lock-1", [{ sourcePath: f.repoA, baseRef: "main" }]);
    f.manager.releaseLease("task-lock-1");
    const lockDir = join(f.workspaceHome, ".branches", `.${ws2.repos[0]!.branchKey}.lock`);
    mkdirSync(lockDir, { recursive: true });
    const ws3 = f.manager.prepare("task-lock-2", [{ sourcePath: f.repoA, baseRef: "main" }]);
    assert.equal(ws3.repos[0]!.workspaceMode, "isolated");
    assert.equal(ws3.repos[0]!.fallbackReason, "branch_leased");
    rmSync(lockDir, { recursive: true, force: true });
  } finally {
    f.dispose();
  }
});
