import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { HandoffRepo, HandoffSnapshot } from "./handoff.js";
import { linkNodeModules } from "../verify/pipeline.js";
import { sha256Hex, toIso } from "../util.js";

/**
 * Autonomous multi-repo worktrees. One task owns one generation directory with
 * zero, one or many repos, each checked out from a freshly created worktree so
 * the user's own working copy is never touched.
 *
 * Invariants enforced here (docs/technical-design.md "工作区管理"):
 * - the requested `baseRef` must exist; a missing branch is a hard error and
 *   never silently falls back to the default branch;
 * - the resolved `baseSha` is recorded per repo so a later candidate can be
 *   compared against the exact starting commit;
 * - teardown refuses to delete a directory that still holds dirty or untracked
 *   files unless the caller explicitly allows discarding them.
 */

export type WorkspaceMode = "branch" | "isolated";

export interface BranchWorktreeLease {
  taskId: string;
  generation: number;
  acquiredAt: string;
}

export interface BranchWorktreeRecord {
  branchKey: string;
  name: string;
  sourcePath: string;
  branch: string;
  baseRef: string;
  worktreePath: string;
  lease: BranchWorktreeLease | null;
  createdBranch?: boolean;
  createdAt: string;
  lastUsedAt: string;
  lastTaskId: string | null;
}

export interface BranchWorktreeSummary extends BranchWorktreeRecord {
  headSha: string | null;
  dirty: boolean;
  untrackedCount: number;
}

export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
  constructor(
    readonly code:
      | "base_ref_missing"
      | "repo_missing"
      | "not_a_repo"
      | "dirty_workspace"
      | "branch_leased"
      | "git_failed"
      | "exists"
      | "generation_missing"
      | "invalid_generation",
    message: string,
  ) {
    super(message);
  }
}

export interface RepoRequest {
  /** Absolute path to an existing clone of the repo. */
  sourcePath: string;
  /** Branch, tag or commit the worktree must start from. Required. */
  baseRef: string;
  /** Directory name under the generation; defaults to the source basename. */
  name?: string;
  /** Optional target branch name in reusable branch mode. */
  branch?: string;
  /** Workspace allocation mode: reusable flat branch worktree vs isolated per-task worktree. */
  workspaceMode?: WorkspaceMode;
}

export interface PreparedRepo {
  name: string;
  sourcePath: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  /** Exact commit the worktree was created at (or head at task start when reused). */
  baseSha: string;
  workspaceMode?: WorkspaceMode;
  branchKey?: string;
  reused?: boolean;
  fallbackReason?: string;
}

export interface PreparedWorkspace {
  taskId: string;
  generation: number;
  root: string;
  repos: PreparedRepo[];
}

export interface RepoStatus {
  name: string;
  worktreePath: string;
  headSha: string | null;
  branch: string | null;
  dirty: boolean;
  diffStat: string;
  untracked: string[];
}

export interface WorkspaceManagerOptions {
  /** Root under TIMO_HOME, e.g. `<home>/workspaces`. */
  home: string;
  /** Default workspace mode when RepoRequest.workspaceMode is omitted. Defaults to `"branch"`. */
  defaultMode?: WorkspaceMode;
  /** Optional callback to check if a task holding a lease is still active (non-terminal). */
  isTaskActive?: (taskId: string) => boolean;
  /** Injected for tests so no real git is required by the caller. */
  run?: (args: string[], cwd: string) => string;
}

/**
 * Creates and inspects worktrees. Every git call goes through `run`, which is
 * synchronous and throws on a non-zero exit so failures cannot be swallowed.
 */
export class WorkspaceManager {
  private readonly run: (args: string[], cwd: string) => string;
  private readonly defaultMode: WorkspaceMode;

  constructor(private readonly options: WorkspaceManagerOptions) {
    this.run = options.run ?? defaultRun;
    this.defaultMode = options.defaultMode ?? "branch";
  }

  rootFor(taskId: string, generation = 1): string {
    return join(this.options.home, taskId, `g${generation}`);
  }

  branchesRoot(): string {
    return join(this.options.home, "branches");
  }

  branchMetaDir(): string {
    return join(this.options.home, ".branches");
  }

  /**
   * Immutable snapshot handoff `g1 → g2` (docs/architecture.md "不可变目录交接").
   *
   * Nothing mutable is reused: `g2` is a brand-new worktree, so a zombie
   * process still writing into `g1` cannot reach it. Uncommitted work is frozen
   * two ways — a patch (`diff HEAD`, staged + unstaged) that any executor can
   * review, and a byte-level materialization (overlay of `HEAD` plus the patch)
   * that preserves working-tree semantics without committing on the author's
   * behalf. Untracked files are copied raw. The returned snapshot carries
   * `baseSha` and `sourcePath` so `HandoffCapsule` survives restarts.
   */
  handoff(taskId: string, fromGeneration: number, toGeneration: number): HandoffSnapshot {
    if (!Number.isInteger(toGeneration) || toGeneration <= fromGeneration) {
      throw new WorkspaceError("invalid_generation", `handoff requires g${toGeneration} > g${fromGeneration}`);
    }
    const source = this.load(taskId, fromGeneration);
    if (!source) {
      throw new WorkspaceError("generation_missing", `workspace g${fromGeneration} for ${taskId} does not exist`);
    }
    const targetRoot = this.rootFor(taskId, toGeneration);
    if (existsSync(targetRoot)) {
      throw new WorkspaceError("exists", `workspace ${targetRoot} already exists`);
    }
    mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
    const prepared: PreparedRepo[] = [];
    const repos: HandoffRepo[] = [];
    try {
      for (const repo of source.repos) {
        if ((repo.workspaceMode === "branch" || this.isUnderBranchesRoot(repo.worktreePath)) && repo.branchKey) {
          const meta = this.readBranchMeta(repo.branchKey);
          if (meta && ((meta.lease && meta.lease.taskId !== taskId) || (meta.lastTaskId && meta.lastTaskId !== taskId))) {
            throw new WorkspaceError(
              "branch_leased",
              `cannot handoff ${repo.name}: shared branch worktree ${repo.worktreePath} is now owned by another task (${meta.lease?.taskId ?? meta.lastTaskId})`,
            );
          }
        }
        // Freeze everything about the source repo before `g2` exists.
        const baseSha = repo.baseSha || this.headSha(repo.worktreePath);
        const headSha = this.headSha(repo.worktreePath);
        const diff = this.run(["diff", "HEAD"], repo.worktreePath);
        const diffStat = this.run(["diff", "--stat", "HEAD"], repo.worktreePath).trim();
        const untracked = this.freezeUntracked(repo.worktreePath);
        // Only the source's staged paths are restored in `g2`'s index; a plain
        // `add -A` would over-promote the unstaged edits.
        const stagedPaths = this.run(["diff", "--cached", "--name-only", "-z"], repo.worktreePath)
          .split("\0")
          .filter((path) => path !== "");

        const worktreePath = join(targetRoot, repo.name);
        const safeTask = taskId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32) || "task";
        const branch = `timo/${safeTask}/g${toGeneration}/${repo.name}`;
        this.run(["worktree", "add", "-b", branch, worktreePath, headSha], repo.sourcePath);
        this.materializeOverlay(worktreePath, diff, stagedPaths, untracked);
        this.linkIgnoredNodeModules(repo.sourcePath, worktreePath);
        prepared.push({
          name: repo.name,
          sourcePath: repo.sourcePath,
          worktreePath,
          branch,
          baseRef: repo.baseRef,
          baseSha,
          workspaceMode: "isolated",
        });
        repos.push({
          name: repo.name,
          sourcePath: repo.sourcePath,
          baseSha,
          headSha,
          diffStat,
          diff,
          untracked,
          worktreePath,
          branch,
        });
      }
      const manifest: PreparedWorkspace = { taskId, generation: toGeneration, root: targetRoot, repos: prepared };
      writeFileSync(join(targetRoot, ".timo-workspace.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      this.releaseLease(taskId, fromGeneration);
      return { taskId, fromGeneration, toGeneration, frozenAt: new Date().toISOString(), repos };
    } catch (error) {
      for (const repo of prepared) {
        try {
          this.run(["worktree", "remove", "--force", repo.worktreePath], repo.sourcePath);
        } catch {
          // best effort during failure cleanup
        }
        try {
          this.run(["branch", "-D", repo.branch], repo.sourcePath);
        } catch {
          // best effort during failure cleanup
        }
      }
      rmSync(targetRoot, { recursive: true, force: true });
      throw error instanceof WorkspaceError ? error : new WorkspaceError("git_failed", String(error));
    }
  }

  /** Snapshot of untracked (non-ignored) files as raw bytes, binary-safe. */
  private freezeUntracked(worktreePath: string): HandoffRepo["untracked"] {
    const root = realpathSync(worktreePath) + sep;
    const listed = this.run(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath);
    return listed
      .split("\0")
      .filter((path) => path !== "")
      .map((path) => {
        const absolute = join(worktreePath, path);
        const stat = lstatSync(absolute);
        if (!stat.isFile() || !realpathSync(absolute).startsWith(root)) {
          throw new WorkspaceError("git_failed", `untracked entry ${path} is not a regular file`);
        }
        // Recovery may race a previous process. Never follow a replacement link or read a different inode.
        const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
            throw new WorkspaceError("git_failed", `untracked entry ${path} changed during handoff`);
          }
          return { path, contentBase64: readFileSync(fd).toString("base64"), size: opened.size };
        } finally {
          closeSync(fd);
        }
      });
  }

  /**
   * Recreates the source working tree in the fresh checkout: applies the frozen
   * patch, restores the index so `git diff` still shows the same changes, and
   * writes the untracked bytes.
   */
  private materializeOverlay(
    worktreePath: string,
    diff: string,
    stagedPaths: string[],
    untracked: HandoffRepo["untracked"],
  ): void {
    if (diff !== "") {
      this.runWithInput(["apply", "--whitespace=nowarn", "-"], worktreePath, diff, false);
      // Deleted staged files must be staged as deletions too.
      if (stagedPaths.length > 0) {
        this.runWithInput(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], worktreePath, stagedPaths.join("\0"), false);
      }
    }
    for (const file of untracked) {
      const absolute = join(worktreePath, file.path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, Buffer.from(file.contentBase64, "base64"));
    }
  }

  /** Prepares a generation directory. All repos are validated before anything is
   * created; if a later repo fails, all worktrees/branches/leases created during
   * this call are rolled back without disturbing pre-existing reusable branches.
   */
  prepare(taskId: string, repos: RepoRequest[], generation = 1): PreparedWorkspace {
    const root = this.rootFor(taskId, generation);
    if (existsSync(root)) {
      throw new WorkspaceError("exists", `workspace ${root} already exists`);
    }
    const resolved = repos.map((repo) => this.resolveRepo(repo));
    const names = new Set<string>();
    for (const repo of resolved) {
      const lower = repo.name.toLowerCase();
      if (names.has(lower)) {
        throw new WorkspaceError("exists", `duplicate repo name ${repo.name} in workspace ${taskId}`);
      }
      names.add(lower);
    }

    mkdirSync(root, { recursive: true, mode: 0o700 });
    const prepared: PreparedRepo[] = [];
    const rollbackActions: Array<() => void> = [];
    try {
      for (const repo of resolved) {
        const requestedMode = repo.workspaceMode ?? this.defaultMode;
        if (requestedMode === "branch") {
          const branchPrepared = this.prepareBranchRepo(taskId, generation, root, repo, rollbackActions);
          prepared.push(branchPrepared);
        } else {
          prepared.push(this.prepareIsolatedRepo(taskId, generation, root, repo, undefined, rollbackActions));
        }
      }
      if (prepared.length > 1) {
        for (const repo of prepared) {
          if (repo.workspaceMode === "branch") {
            const linkPath = join(root, repo.name);
            if (!existsSync(linkPath)) {
              symlinkSync(repo.worktreePath, linkPath);
            }
          }
        }
      }
      const manifest: PreparedWorkspace = { taskId, generation, root, repos: prepared };
      writeFileSync(join(root, ".timo-workspace.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      return manifest;
    } catch (error) {
      for (const rollback of rollbackActions.reverse()) {
        try {
          rollback();
        } catch {
          // best effort during failure cleanup
        }
      }
      rmSync(root, { recursive: true, force: true });
      throw error instanceof WorkspaceError ? error : new WorkspaceError("git_failed", String(error));
    }
  }

  private prepareIsolatedRepo(
    taskId: string,
    generation: number,
    root: string,
    repo: { name: string; sourcePath: string; baseRef: string; baseSha: string },
    fallbackReason: string | undefined,
    rollbackActions: Array<() => void>,
  ): PreparedRepo {
    const worktreePath = join(root, repo.name);
    const safeTask = taskId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32) || "task";
    const branch = `timo/${safeTask}/g${generation}/${repo.name}`;
    this.run(["worktree", "add", "-b", branch, worktreePath, repo.baseSha], repo.sourcePath);
    rollbackActions.push(() => {
      try {
        this.run(["worktree", "remove", "--force", worktreePath], repo.sourcePath);
      } catch {
        // ignore
      }
      try {
        this.run(["branch", "-D", branch], repo.sourcePath);
      } catch {
        // ignore
      }
    });
    this.linkIgnoredNodeModules(repo.sourcePath, worktreePath);
    return {
      name: repo.name,
      sourcePath: repo.sourcePath,
      worktreePath,
      branch,
      baseRef: repo.baseRef,
      baseSha: repo.baseSha,
      workspaceMode: "isolated",
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  private prepareBranchRepo(
    taskId: string,
    generation: number,
    root: string,
    repo: { name: string; sourcePath: string; baseRef: string; baseSha: string; explicitBranch?: string },
    rollbackActions: Array<() => void>,
  ): PreparedRepo {
    const { targetBranch, derived } = this.resolveTargetBranch(repo.sourcePath, repo.baseRef, repo.explicitBranch);
    const branchKey = this.branchKeyFor(repo.sourcePath, targetBranch);
    const flatPath = this.resolveFlatBranchPath(repo.sourcePath, repo.name, targetBranch, branchKey);
    const flatReal = safeRealpath(flatPath);

    // 1. Check if the target branch is already checked out in another directory (e.g. user's working tree).
    const existingWorktrees = this.listGitWorktrees(repo.sourcePath);
    const conflictingWt = existingWorktrees.find(
      (wt) => wt.branch === targetBranch && wt.realPath !== flatReal && existsSync(wt.path),
    );
    if (conflictingWt) {
      return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_checked_out_elsewhere", rollbackActions);
    }

    const now = toIso();
    const lease: BranchWorktreeLease = { taskId, generation, acquiredAt: now };

    mkdirSync(this.branchMetaDir(), { recursive: true, mode: 0o700 });
    const lockDir = join(this.branchMetaDir(), `.${branchKey}.lock`);
    if (!this.acquireBranchLock(lockDir)) {
      return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_leased", rollbackActions);
    }

    try {
    if (existsSync(flatPath)) {
      const checkedOutBranch = safe(() => this.run(["rev-parse", "--abbrev-ref", "HEAD"], flatPath).trim(), null);
      const inferredSource = this.inferSourcePath(flatPath);
      const prevMeta = this.readBranchMeta(branchKey);
      if (
        !prevMeta ||
        checkedOutBranch !== targetBranch ||
        !inferredSource ||
        safeRealpath(inferredSource) !== safeRealpath(repo.sourcePath)
      ) {
        return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_checked_out_elsewhere", rollbackActions);
      }
      if (this.hasInProgressGitOp(flatPath)) {
        return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_in_progress_git_op", rollbackActions);
      }

      if (prevMeta.lease && prevMeta.lease.taskId !== taskId) {
        const active = this.options.isTaskActive ? this.options.isTaskActive(prevMeta.lease.taskId) : true;
        if (active) {
          return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_leased", rollbackActions);
        }
      }

      const porcelain = safe(() => this.run(["status", "--porcelain"], flatPath).trim(), "DIRTY_ERROR");
      if (porcelain !== "") {
        return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_dirty", rollbackActions);
      }

      const currentHead = safe(() => this.headSha(flatPath), "");
      if (currentHead !== repo.baseSha) {
        const baseIsAncestor =
          currentHead !== "" &&
          safe(() => {
            this.run(["merge-base", "--is-ancestor", repo.baseSha, "HEAD"], flatPath);
            return true;
          }, false);
        if (!baseIsAncestor) {
          const headIsAncestor =
            currentHead !== "" &&
            derived &&
            targetBranch.startsWith("timo/") &&
            safe(() => {
              this.run(["merge-base", "--is-ancestor", "HEAD", repo.baseSha], flatPath);
              return true;
            }, false);
          if (headIsAncestor) {
            try {
              this.run(["merge", "--ff-only", repo.baseSha], flatPath);
              rollbackActions.push(() => {
                safe(() => this.run(["reset", "--hard", currentHead], flatPath), "");
              });
            } catch {
              return this.prepareIsolatedRepo(taskId, generation, root, repo, "base_ref_diverged", rollbackActions);
            }
          } else {
            return this.prepareIsolatedRepo(taskId, generation, root, repo, "base_ref_diverged", rollbackActions);
          }
        }
      }

      const nextMeta: BranchWorktreeRecord = {
        branchKey,
        name: repo.name,
        sourcePath: repo.sourcePath,
        branch: targetBranch,
        baseRef: repo.baseRef,
        worktreePath: flatPath,
        lease,
        ...(prevMeta?.createdBranch !== undefined ? { createdBranch: prevMeta.createdBranch } : {}),
        createdAt: prevMeta?.createdAt ?? now,
        lastUsedAt: now,
        lastTaskId: taskId,
      };
      this.writeBranchMeta(nextMeta);
      rollbackActions.push(() => {
        if (prevMeta) {
          this.writeBranchMeta(prevMeta);
        } else {
          this.writeBranchMeta({ ...nextMeta, lease: null });
        }
      });

      this.linkIgnoredNodeModules(repo.sourcePath, flatPath);
      const actualBaseSha = this.headSha(flatPath);
      return {
        name: repo.name,
        sourcePath: repo.sourcePath,
        worktreePath: flatPath,
        branch: targetBranch,
        baseRef: repo.baseRef,
        baseSha: actualBaseSha,
        workspaceMode: "branch",
        branchKey,
        reused: true,
      };
    }

    // Check if another active task already holds the lease (e.g. if flatPath was deleted externally).
    const existingMeta = this.readBranchMeta(branchKey);
    if (existingMeta?.lease && existingMeta.lease.taskId !== taskId) {
      const active = this.options.isTaskActive ? this.options.isTaskActive(existingMeta.lease.taskId) : true;
      if (active) {
        return this.prepareIsolatedRepo(taskId, generation, root, repo, "branch_leased", rollbackActions);
      }
    }

    // Create a brand-new flat branch worktree.
    const localBranchExists = safe(() => {
      this.run(["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`], repo.sourcePath);
      return true;
    }, false);
    let fastForwardFromSha: string | null = null;
    if (localBranchExists) {
      const branchSha = safe(
        () => this.run(["rev-parse", "--verify", `refs/heads/${targetBranch}^{commit}`], repo.sourcePath).trim(),
        "",
      );
      if (branchSha !== repo.baseSha) {
        const baseIsAncestor =
          branchSha !== "" &&
          safe(() => {
            this.run(["merge-base", "--is-ancestor", repo.baseSha, branchSha], repo.sourcePath);
            return true;
          }, false);
        if (!baseIsAncestor) {
          const headIsAncestor =
            branchSha !== "" &&
            derived &&
            targetBranch.startsWith("timo/") &&
            safe(() => {
              this.run(["merge-base", "--is-ancestor", branchSha, repo.baseSha], repo.sourcePath);
              return true;
            }, false);
          if (headIsAncestor) {
            fastForwardFromSha = branchSha;
          } else {
            return this.prepareIsolatedRepo(taskId, generation, root, repo, "base_ref_diverged", rollbackActions);
          }
        }
      }
    }

    mkdirSync(dirname(flatPath), { recursive: true, mode: 0o700 });
    let createdBranch = false;
    if (localBranchExists) {
      this.run(["worktree", "add", flatPath, targetBranch], repo.sourcePath);
      if (fastForwardFromSha) {
        this.run(["merge", "--ff-only", repo.baseSha], flatPath);
      }
    } else {
      this.run(["worktree", "add", "-b", targetBranch, flatPath, repo.baseSha], repo.sourcePath);
      createdBranch = true;
    }

    rollbackActions.push(() => {
      try {
        this.run(["worktree", "remove", "--force", flatPath], repo.sourcePath);
      } catch {
        // ignore
      }
      rmSync(flatPath, { recursive: true, force: true });
      if (createdBranch) {
        try {
          this.run(["branch", "-D", targetBranch], repo.sourcePath);
        } catch {
          // ignore
        }
      } else if (fastForwardFromSha) {
        safe(() => this.run(["branch", "-f", targetBranch, fastForwardFromSha], repo.sourcePath), "");
      }
    });

    this.linkIgnoredNodeModules(repo.sourcePath, flatPath);
    const meta: BranchWorktreeRecord = {
      branchKey,
      name: repo.name,
      sourcePath: repo.sourcePath,
      branch: targetBranch,
      baseRef: repo.baseRef,
      worktreePath: flatPath,
      lease,
      createdBranch,
      createdAt: now,
      lastUsedAt: now,
      lastTaskId: taskId,
    };
    this.writeBranchMeta(meta);
    rollbackActions.push(() => this.deleteBranchMeta(branchKey));

    const actualBaseSha = this.headSha(flatPath);
    return {
      name: repo.name,
      sourcePath: repo.sourcePath,
      worktreePath: flatPath,
      branch: targetBranch,
      baseRef: repo.baseRef,
      baseSha: actualBaseSha,
      workspaceMode: "branch",
      branchKey,
      reused: false,
    };
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }

  /**
   * Records the candidate head of one repo after the executor ran. Used to bind
   * verification to an exact commit.
   */
  headSha(worktreePath: string): string {
    return this.run(["rev-parse", "HEAD"], worktreePath).trim();
  }

  hasCommittedChanges(worktreePath: string, baseSha: string, headSha: string): boolean {
    if (baseSha === headSha) return false;
    const baseTree = this.run(["rev-parse", "--verify", `${baseSha}^{tree}`], worktreePath).trim();
    const headTree = this.run(["rev-parse", "--verify", `${headSha}^{tree}`], worktreePath).trim();
    return baseTree !== headTree;
  }

  /** Read-only inspection: HEAD, dirty flag, diff summary, untracked files. */
  status(workspace: PreparedWorkspace): RepoStatus[] {
    return workspace.repos.map((repo) => {
      const headSha = safe(() => this.headSha(repo.worktreePath), null);
      const branch = safe(() => this.run(["rev-parse", "--abbrev-ref", "HEAD"], repo.worktreePath).trim(), null);
      // Porcelain gives untracked entries (`??`) alongside modifications.
      const porcelain = safe(() => this.run(["status", "--porcelain"], repo.worktreePath), "");
      const lines = porcelain.split("\n").filter((line) => line.trim() !== "");
      const untracked = lines.filter((line) => line.startsWith("??")).map((line) => line.slice(3).trim());
      const diffStat = safe(() => this.run(["diff", "--stat", "HEAD"], repo.worktreePath).trim(), "");
      return {
        name: repo.name,
        worktreePath: repo.worktreePath,
        headSha,
        branch,
        dirty: lines.length > 0,
        diffStat,
        untracked,
      };
    });
  }

  /** Lists all Timo-managed generation worktrees currently on disk. */
  listWorkspaces(): Array<{
    taskId: string;
    generation: number;
    root: string;
    repos: Array<{
      name: string;
      sourcePath: string;
      worktreePath: string;
      branch: string;
      baseRef: string;
      baseSha: string;
      headSha: string | null;
      dirty: boolean;
      workspaceMode?: WorkspaceMode;
    }>;
  }> {
    if (!existsSync(this.options.home)) return [];
    const results: Array<{
      taskId: string;
      generation: number;
      root: string;
      repos: Array<{
        name: string;
        sourcePath: string;
        worktreePath: string;
        branch: string;
        baseRef: string;
        baseSha: string;
        headSha: string | null;
        dirty: boolean;
        workspaceMode?: WorkspaceMode;
      }>;
    }> = [];
    let taskDirs;
    try {
      taskDirs = readdirSync(this.options.home, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const taskDir of taskDirs) {
      if (!taskDir.isDirectory() || taskDir.name.startsWith(".") || taskDir.name === "branches") continue;
      const taskPath = join(this.options.home, taskDir.name);
      let genDirs;
      try {
        genDirs = readdirSync(taskPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const genDir of genDirs) {
        if (!genDir.isDirectory()) continue;
        const match = /^g(\d+)$/.exec(genDir.name);
        if (!match) continue;
        const generation = Number(match[1]);
        const loaded = this.load(taskDir.name, generation);
        if (!loaded) continue;
        const statuses = this.status(loaded);
        results.push({
          taskId: loaded.taskId,
          generation: loaded.generation,
          root: loaded.root,
          repos: loaded.repos.map((r) => {
            const st = statuses.find((s) => s.name === r.name);
            return {
              name: r.name,
              sourcePath: r.sourcePath,
              worktreePath: r.worktreePath,
              branch: r.branch,
              baseRef: r.baseRef,
              baseSha: r.baseSha,
              headSha: st?.headSha ?? null,
              dirty: st?.dirty ?? false,
              ...(r.workspaceMode ? { workspaceMode: r.workspaceMode } : {}),
            };
          }),
        });
      }
    }
    return results.sort((a, b) => a.taskId.localeCompare(b.taskId) || b.generation - a.generation);
  }

  /** Releases any flat branch worktree leases held by `taskId` (optionally scoped to `generation`). */
  releaseLease(taskId: string, generation?: number): number {
    const dir = this.branchMetaDir();
    if (!existsSync(dir)) return 0;
    let released = 0;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return 0;
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const record = this.readBranchMeta(file.slice(0, -5));
      if (!record?.lease) continue;
      if (record.lease.taskId !== taskId) continue;
      if (generation !== undefined && record.lease.generation !== generation) continue;
      this.writeBranchMeta({ ...record, lease: null });
      released += 1;
    }
    return released;
  }

  /** Lists all flat reusable branch worktrees currently tracked under `<home>/branches`. */
  listBranchWorktrees(): BranchWorktreeSummary[] {
    const dir = this.branchMetaDir();
    if (!existsSync(dir)) return [];
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return [];
    }
    const items: BranchWorktreeSummary[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const branchKey = file.slice(0, -5);
      let record = this.readBranchMeta(branchKey);
      if (!record) continue;
      if (!existsSync(record.worktreePath)) {
        const leaseActive = record.lease && (!this.options.isTaskActive || this.options.isTaskActive(record.lease.taskId));
        if (!leaseActive) {
          this.deleteBranchMeta(branchKey);
        }
        continue;
      }
      if (record.lease && this.options.isTaskActive && !this.options.isTaskActive(record.lease.taskId)) {
        record = { ...record, lease: null };
        this.writeBranchMeta(record);
      }
      const headSha = safe(() => this.headSha(record!.worktreePath), null);
      const porcelain = safe(() => this.run(["status", "--porcelain"], record!.worktreePath), "");
      const lines = porcelain.split("\n").filter((line) => line.trim() !== "");
      const untrackedCount = lines.filter((line) => line.startsWith("??")).length;
      items.push({
        ...record,
        headSha,
        dirty: lines.length > 0,
        untrackedCount,
      });
    }
    return items.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt) || a.name.localeCompare(b.name));
  }

  /**
   * Removes a reusable flat branch worktree. Refuses if actively leased or dirty
   * unless `force: true` is passed. Never deletes non-`timo/` user branches or
   * pre-existing `timo/` branches not created by Timo.
   */
  removeBranchWorktree(branchKey: string, options: { force?: boolean } = {}): { removed: boolean; branchPreserved?: boolean; reason?: string } {
    const record = this.readBranchMeta(branchKey);
    if (!record) return { removed: false, reason: "not_found" };
    if (!this.isUnderBranchesRoot(record.worktreePath)) {
      throw new WorkspaceError("git_failed", `refusing to remove path outside branches root: ${record.worktreePath}`);
    }
    if (existsSync(record.worktreePath)) {
      const inferredSource = this.inferSourcePath(record.worktreePath);
      if (
        !existsSync(join(record.worktreePath, ".git")) ||
        !inferredSource ||
        safeRealpath(inferredSource) !== safeRealpath(record.sourcePath)
      ) {
        throw new WorkspaceError("git_failed", `refusing to remove non-matching worktree directory: ${record.worktreePath}`);
      }
    }
    if (record.lease) {
      const active = this.options.isTaskActive ? this.options.isTaskActive(record.lease.taskId) : true;
      if (active && !options.force) {
        throw new WorkspaceError("branch_leased", `branch worktree ${record.name} (${record.branch}) is leased by task ${record.lease.taskId}`);
      }
    }
    if (!options.force && existsSync(record.worktreePath)) {
      if (this.hasInProgressGitOp(record.worktreePath)) {
        throw new WorkspaceError("dirty_workspace", `refusing to remove ${record.worktreePath}: git operation in progress`);
      }
      const porcelain = safe(() => this.run(["status", "--porcelain"], record.worktreePath), "DIRTY_ERROR");
      const lines = porcelain.split("\n").filter((line) => line.trim() !== "");
      if (lines.length > 0) {
        const untrackedCount = lines.filter((line) => line.startsWith("??")).length;
        throw new WorkspaceError(
          "dirty_workspace",
          `refusing to remove ${record.worktreePath}: dirty (${untrackedCount} untracked)`,
        );
      }
    }
    const sourcePath = record.sourcePath || this.inferSourcePath(record.worktreePath);
    let deletedBranch = false;
    if (sourcePath && existsSync(sourcePath)) {
      try {
        this.run(["worktree", "remove", "--force", record.worktreePath], sourcePath);
      } catch {
        // Fallback to rmSync below.
      }
      if (record.createdBranch === true && record.branch && record.branch.startsWith("timo/")) {
        try {
          this.run(["branch", "-D", record.branch], sourcePath);
          deletedBranch = true;
        } catch {
          // Ignore if already deleted or checked out elsewhere.
        }
      }
    }
    rmSync(record.worktreePath, { recursive: true, force: true });
    // Remove empty parent repo directory under branches/ if no other branch remains.
    const repoParent = dirname(record.worktreePath);
    if (safeRealpath(repoParent) !== safeRealpath(this.branchesRoot()) && existsSync(repoParent)) {
      try {
        if (readdirSync(repoParent).length === 0) rmSync(repoParent, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    this.deleteBranchMeta(branchKey);
    return { removed: true, branchPreserved: !deletedBranch };
  }

  /**
   * Removes the generation directory. A dirty isolated workspace is refused
   * unless the caller explicitly allows discarding it. Shared flat branch
   * worktrees have their leases released only after validation succeeds, and
   * remain on disk for reuse.
   */
  teardown(taskId: string, generation = 1, options: { force?: boolean } = {}): { removed: boolean; reason?: string } {
    const root = this.rootFor(taskId, generation);
    if (!existsSync(root)) {
      this.releaseLease(taskId, generation);
      return { removed: false, reason: "not_found" };
    }
    const workspace = this.load(taskId, generation);
    const isolatedRepos = workspace
      ? workspace.repos.filter((repo) => repo.workspaceMode !== "branch" && !this.isUnderBranchesRoot(repo.worktreePath))
      : [];
    if (!options.force && workspace && isolatedRepos.length > 0) {
      const isolatedWs: PreparedWorkspace = { ...workspace, repos: isolatedRepos };
      const dirty = this.status(isolatedWs).filter((repo) => repo.dirty);
      if (dirty.length > 0) {
        const detail = dirty.map((repo) => `${repo.name}(${repo.untracked.length} untracked)`).join(", ");
        throw new WorkspaceError("dirty_workspace", `refusing to remove ${root}: dirty repos ${detail}`);
      }
    }
    if (workspace) {
      for (const repo of isolatedRepos) {
        const sourcePath = repo.sourcePath || this.inferSourcePath(repo.worktreePath);
        if (sourcePath) {
          try {
            this.run(["worktree", "remove", "--force", repo.worktreePath], sourcePath);
          } catch {
            // The directory may already be gone; removal below is authoritative.
          }
          if (repo.branch && repo.branch.startsWith("timo/")) {
            try {
              this.run(["branch", "-D", repo.branch], sourcePath);
            } catch {
              // Branch may already be removed or checked out elsewhere.
            }
          }
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
    this.releaseLease(taskId, generation);
    return { removed: true };
  }

  /**
   * Materializes a clean detached worktree for independent verification at an
   * exact candidate commit SHA. The author's worktree and the source repo's
   * working directory are never touched.
   */
  materializeCleanCheckout(sourcePath: string, sha: string, targetDir: string): string {
    if (!existsSync(sourcePath)) {
      throw new WorkspaceError("repo_missing", `repo ${sourcePath} does not exist`);
    }
    const verified = safe(() => this.run(["rev-parse", "--verify", `${sha}^{commit}`], sourcePath).trim(), null);
    if (!verified) {
      throw new WorkspaceError("base_ref_missing", `${sourcePath} has no commit ${sha}`);
    }
    mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
    this.run(["worktree", "add", "--detach", targetDir, verified], sourcePath);
    this.linkIgnoredNodeModules(sourcePath, targetDir);
    return targetDir;
  }

  /**
   * Runs git with `input` on stdin (patch application). The default `run` is
   * stdin-less by design, so this goes through `execFileSync` directly and keeps
   * the same clean environment.
   */
  private runWithInput(args: string[], cwd: string, input: string, ignoreFailure: boolean): void {
    try {
      execFileSync("git", args, { cwd, input, env: gitEnv(), stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      if (!ignoreFailure) throw new WorkspaceError("git_failed", `git ${args.join(" ")} failed: ${String(error)}`);
    }
  }

  /**
   * Symlinks `node_modules` from the source clone when it exists and is
   * gitignored, so Node/TS repos can run `npm test` inside fresh worktrees
   * without network installs or dirtying `git status`.
   */
  private linkIgnoredNodeModules(sourcePath: string, targetDir: string): void {
    const srcNm = join(sourcePath, "node_modules");
    const dstNm = join(targetDir, "node_modules");
    if (!existsSync(srcNm) || existsSync(dstNm)) return;
    // Check both `node_modules` and `node_modules/` because `.gitignore` often
    // uses a trailing slash, which matches directories rather than symlinks.
    const ignored = safe(() => {
      this.run(["check-ignore", "-q", "node_modules"], targetDir);
      return true;
    }, false) || safe(() => {
      this.run(["check-ignore", "-q", "node_modules/"], targetDir);
      return true;
    }, false);
    if (!ignored) return;
    try {
      linkNodeModules(sourcePath, targetDir);
      // If `.gitignore` only listed `node_modules/` (trailing slash), a top-level
      // symlink won't match `.gitignore` and would show up in `git status`. Convert
      // the top-level symlink into a real directory of child symlinks without
      // touching the user's shared `.git/info/exclude`.
      const ignoredAsSymlink = safe(() => {
        this.run(["check-ignore", "-q", "node_modules"], targetDir);
        return true;
      }, false);
      if (!ignoredAsSymlink && existsSync(dstNm) && lstatSync(dstNm).isSymbolicLink()) {
        rmSync(dstNm, { force: true });
        mkdirSync(dstNm, { recursive: true });
        for (const entry of readdirSync(srcNm)) {
          symlinkSync(join(srcNm, entry), join(dstNm, entry));
        }
      }
    } catch {
      // Best-effort; if symlinking fails, repo commands fall back to repo setup.
    }
  }

  /** Removes a detached verification checkout created by `materializeCleanCheckout`. */
  cleanupCheckout(sourcePath: string, targetDir: string): void {
    if (sourcePath && existsSync(sourcePath)) {
      try {
        this.run(["worktree", "remove", "--force", targetDir], sourcePath);
      } catch {
        // Fallback to rmSync below.
      }
    }
    rmSync(targetDir, { recursive: true, force: true });
  }

  /**
   * Rebuilds the workspace record from disk. Reads the generation manifest
   * written by `prepare` so `sourcePath`, `baseRef`, and exact `baseSha` survive
   * restarts, falling back to scanning subdirectories when absent.
   */
  load(taskId: string, generation = 1): PreparedWorkspace | null {
    const root = this.rootFor(taskId, generation);
    if (!existsSync(root)) return null;
    const manifestPath = join(root, ".timo-workspace.json");
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as PreparedWorkspace;
        if (parsed && Array.isArray(parsed.repos)) return parsed;
      } catch {
        // Fall through to directory scan if manifest is damaged.
      }
    }
    const repos: PreparedRepo[] = [];
    for (const entry of readdirSync(root)) {
      if (entry.startsWith(".")) continue;
      const worktreePath = join(root, entry);
      if (!statSync(worktreePath).isDirectory()) continue;
      if (!existsSync(join(worktreePath, ".git"))) continue;
      const isSymlink = safe(() => lstatSync(worktreePath).isSymbolicLink(), false);
      const branch = safe(() => this.run(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath).trim(), null);
      const baseSha = safe(() => this.run(["rev-parse", "HEAD"], worktreePath).trim(), null);
      const isBranch = isSymlink || this.isUnderBranchesRoot(worktreePath);
      repos.push({
        name: entry,
        sourcePath: this.inferSourcePath(worktreePath) ?? "",
        worktreePath: isSymlink ? safeRealpath(worktreePath) : worktreePath,
        branch: branch ?? "",
        baseRef: branch ?? "",
        baseSha: baseSha ?? "",
        ...(isBranch ? { workspaceMode: "branch" as const } : {}),
      });
    }
    return { taskId, generation, root, repos };
  }

  private inferSourcePath(worktreePath: string): string | null {
    const commonDir = safe(() => this.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath).trim(), null);
    if (!commonDir) return null;
    return commonDir.endsWith("/.git") ? commonDir.slice(0, -5) : commonDir;
  }

  private branchKeyFor(sourcePath: string, branch: string): string {
    return sha256Hex(Buffer.from(`${safeRealpath(sourcePath)}\0${branch}`, "utf8")).slice(0, 16);
  }

  private isUnderBranchesRoot(targetPath: string): boolean {
    const branchesReal = safeRealpath(this.branchesRoot());
    const targetReal = safeRealpath(targetPath);
    return targetReal !== branchesReal && targetReal.startsWith(`${branchesReal}/`);
  }

  private acquireBranchLock(lockDir: string): boolean {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const st = statSync(lockDir);
        if (Date.now() - st.mtimeMs > 30_000) {
          rmSync(lockDir, { recursive: true, force: true });
          mkdirSync(lockDir, { mode: 0o700 });
          return true;
        }
      } catch {
        // Another caller holds or just released/reacquired the lock.
      }
      return false;
    }
  }

  private resolveFlatBranchPath(sourcePath: string, repoName: string, branch: string, branchKey: string): string {
    const baseRepoSlug = sanitizeSlug(repoName, "repo");
    const sourceReal = safeRealpath(sourcePath);
    let repoSlug = baseRepoSlug;
    const candidateRepoDir = join(this.branchesRoot(), repoSlug);
    if (existsSync(candidateRepoDir)) {
      const candidateReal = safeRealpath(candidateRepoDir);
      const records = this.allBranchRecords();
      const collision = records.find(
        (r) =>
          (safeRealpath(r.worktreePath).startsWith(`${candidateReal}/`) || safeRealpath(r.worktreePath) === candidateReal) &&
          safeRealpath(r.sourcePath) !== sourceReal,
      );
      if (collision) {
        repoSlug = `${baseRepoSlug}-${sha256Hex(Buffer.from(sourceReal, "utf8")).slice(0, 6)}`;
      }
    }

    const baseBranchSlug = sanitizeSlug(branch.replace(/\//g, "-"), "branch");
    let branchSlug = baseBranchSlug;
    const candidatePath = join(this.branchesRoot(), repoSlug, branchSlug);
    if (existsSync(candidatePath)) {
      const checkedOutBranch = safe(() => this.run(["rev-parse", "--abbrev-ref", "HEAD"], candidatePath).trim(), null);
      const inferredSource = this.inferSourcePath(candidatePath);
      if (
        checkedOutBranch !== branch ||
        !inferredSource ||
        safeRealpath(inferredSource) !== sourceReal
      ) {
        branchSlug = `${baseBranchSlug}-${branchKey.slice(0, 6)}`;
      }
    }
    return join(this.branchesRoot(), repoSlug, branchSlug);
  }

  private resolveTargetBranch(
    sourcePath: string,
    baseRef: string,
    explicitBranch?: string,
  ): { targetBranch: string; derived: boolean } {
    if (explicitBranch && explicitBranch.trim() !== "") {
      const trimmed = explicitBranch.trim();
      try {
        this.run(["check-ref-format", "--branch", trimmed], sourcePath);
      } catch {
        throw new WorkspaceError("git_failed", `invalid branch name: ${trimmed}`);
      }
      return { targetBranch: trimmed, derived: false };
    }
    const sourceHeadBranch = safe(() => this.run(["symbolic-ref", "--short", "HEAD"], sourcePath).trim(), null);
    const hasLocalBranch = safe(() => {
      this.run(["show-ref", "--verify", "--quiet", `refs/heads/${baseRef}`], sourcePath);
      return true;
    }, false);
    if (hasLocalBranch) {
      if (baseRef !== sourceHeadBranch) {
        return { targetBranch: baseRef, derived: false };
      }
      return { targetBranch: `timo/${baseRef}`, derived: true };
    }
    if (baseRef === "HEAD") {
      return { targetBranch: "timo/head", derived: true };
    }
    const stripped = baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef;
    const sanitized = stripped
      .replace(/[^A-Za-z0-9._/-]+/g, "-")
      .replace(/\/+/g, "/")
      .replace(/^[./-]+|[./-]+$/g, "") || "ref";
    const refHash = sha256Hex(Buffer.from(baseRef, "utf8")).slice(0, 6);
    const candidate = sanitized !== stripped ? `timo/${sanitized}-${refHash}` : `timo/${sanitized}`;
    const valid = safe(() => {
      this.run(["check-ref-format", "--branch", candidate], sourcePath);
      return true;
    }, false);
    if (valid) {
      return { targetBranch: candidate, derived: true };
    }
    return { targetBranch: `timo/ref-${refHash}`, derived: true };
  }

  private listGitWorktrees(sourcePath: string, allowPrune = true): Array<{ path: string; realPath: string; branch: string | null }> {
    const raw = safe(() => this.run(["worktree", "list", "--porcelain"], sourcePath), "");
    const entries = parseWorktreePorcelain(raw);
    if (allowPrune && entries.some((entry) => !existsSync(entry.path))) {
      safe(() => this.run(["worktree", "prune"], sourcePath), "");
      return this.listGitWorktrees(sourcePath, false);
    }
    return entries;
  }

  private hasInProgressGitOp(worktreePath: string): boolean {
    const rawGitDir = safe(() => this.run(["rev-parse", "--git-dir"], worktreePath).trim(), null);
    if (!rawGitDir) return false;
    const gitDir = resolve(worktreePath, rawGitDir);
    return (
      existsSync(join(gitDir, "MERGE_HEAD")) ||
      existsSync(join(gitDir, "REBASE_HEAD")) ||
      existsSync(join(gitDir, "CHERRY_PICK_HEAD"))
    );
  }

  private allBranchRecords(): BranchWorktreeRecord[] {
    const dir = this.branchMetaDir();
    if (!existsSync(dir)) return [];
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return [];
    }
    const records: BranchWorktreeRecord[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const rec = this.readBranchMeta(file.slice(0, -5));
      if (rec) records.push(rec);
    }
    return records;
  }

  private readBranchMeta(branchKey: string): BranchWorktreeRecord | null {
    const path = join(this.branchMetaDir(), `${branchKey}.json`);
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as BranchWorktreeRecord;
      return parsed && typeof parsed.worktreePath === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  private writeBranchMeta(record: BranchWorktreeRecord): void {
    const dir = this.branchMetaDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, `${record.branchKey}.json`);
    const tmp = join(dir, `.${record.branchKey}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    renameSync(tmp, target);
  }

  private deleteBranchMeta(branchKey: string): void {
    const path = join(this.branchMetaDir(), `${branchKey}.json`);
    rmSync(path, { force: true });
  }

  /**
   * Resolves a repo to an exact commit, refusing when the ref is absent. This is
   * the anti-fallback guard: no default branch is substituted.
   */
  private resolveRepo(repo: RepoRequest): {
    name: string;
    sourcePath: string;
    baseRef: string;
    baseSha: string;
    explicitBranch?: string;
    workspaceMode?: WorkspaceMode;
  } {
    if (!existsSync(repo.sourcePath) || !statSync(repo.sourcePath).isDirectory()) {
      throw new WorkspaceError("repo_missing", `repo ${repo.sourcePath} does not exist`);
    }
    try {
      this.run(["rev-parse", "--git-dir"], repo.sourcePath);
    } catch {
      throw new WorkspaceError("not_a_repo", `${repo.sourcePath} is not a git repository`);
    }
    const baseSha = safe(() => this.run(["rev-parse", "--verify", `${repo.baseRef}^{commit}`], repo.sourcePath).trim(), null);
    if (!baseSha) {
      throw new WorkspaceError("base_ref_missing", `${repo.sourcePath} has no ref ${repo.baseRef}; refusing to fall back to a default branch`);
    }
    const resolvedName = (repo.name ?? basename(repo.sourcePath)).trim();
    if (!resolvedName || resolvedName === "." || resolvedName === ".." || /[\/\\\0]/.test(resolvedName)) {
      throw new WorkspaceError("git_failed", `invalid repo name: ${resolvedName}`);
    }
    return {
      name: resolvedName,
      sourcePath: repo.sourcePath,
      baseRef: repo.baseRef,
      baseSha,
      ...(repo.branch?.trim() ? { explicitBranch: repo.branch.trim() } : {}),
      ...(repo.workspaceMode ? { workspaceMode: repo.workspaceMode } : {}),
    };
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function sanitizeSlug(raw: string, fallback: string): string {
  const slug = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  if (!slug || slug === "." || slug === "..") return fallback;
  return slug;
}

function parseWorktreePorcelain(raw: string): Array<{ path: string; realPath: string; branch: string | null }> {
  const entries: Array<{ path: string; realPath: string; branch: string | null }> = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  const flush = () => {
    if (currentPath) {
      entries.push({ path: currentPath, realPath: safeRealpath(currentPath), branch: currentBranch });
    }
    currentPath = null;
    currentBranch = null;
  };
  for (const line of raw.split("\n")) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      currentBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  flush();
  return entries;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Clean git environment: deterministic identity and no interactive prompts, so
 * the user's own git config and hooks cannot interfere in a headless service.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "Timo",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "timo@localhost",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "Timo",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "timo@localhost",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Runs git with a clean environment so the user's local config cannot interfere. */
function defaultRun(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}
