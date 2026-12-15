import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { TaskStore } from "../src/store/tasks.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { WorkspaceManager } from "../src/workspace/manager.js";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Timo Test",
  GIT_AUTHOR_EMAIL: "test@timo.local",
  GIT_COMMITTER_NAME: "Timo Test",
  GIT_COMMITTER_EMAIL: "test@timo.local",
};

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function initRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  git(["add", "."], dir);
  git(["commit", "-m", "initial"], dir);
  return git(["rev-parse", "HEAD"], dir);
}

function setupHarness(t: TestContext, onSpawn: (req: { taskId: string; cwd: string; prompt: string }) => string) {
  const root = mkdtempSync(join(tmpdir(), "timo-wave1-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const config = defaultConfig({}, home);
  let opened = TaskService.open(config);
  const workspaces = new WorkspaceManager({ home: join(home, "workspaces"), defaultMode: "isolated" });
  t.after(() => {
    opened.service.close();
    rmSync(root, { recursive: true, force: true });
  });

  const executors = new ExecutorRegistry();
  executors.register({
    id: "fake",
    async probe() {
      return { id: "fake", kind: "cli", available: true, capabilities: {} };
    },
    async spawn(req) {
      const output = onSpawn({ taskId: req.taskId, cwd: req.cwd, prompt: req.prompt });
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output };
    },
    async resume() {
      throw new Error("unexpected resume");
    },
    async steer() {
      return { accepted: false };
    },
    async interrupt() {
      return { interrupted: true };
    },
  });

  const runner = () =>
    new TaskRunner({
      store: new TaskStore(opened.db),
      service: opened.service,
      bus: opened.bus,
      writer: opened.writer,
      artifacts: ArtifactStore.create(home),
      t3: null,
      executors,
      workspaces,
      watchdog: null,
      clientFactory: async () => {
        throw new Error("unexpected T3");
      },
      pollIntervalMs: 10,
      waitTimeoutMs: 10,
      runDeadlineMs: 0,
      log() {},
    });

  return {
    root,
    get service() {
      return opened.service;
    },
    get store() {
      return new TaskStore(opened.db);
    },
    reopen() {
      opened.service.close();
      opened = TaskService.open(config);
    },
    runner,
  };
}

test("Coordinated delivery rejects parent when both frontend & backend workers pass but combo check fails", async (t) => {
  const h = setupHarness(t, ({ cwd, prompt }) => {
    if (prompt.includes("步骤：后端") || prompt.includes("（backend）")) {
      writeFileSync(join(cwd, "api.txt"), "v2-endpoint\n", "utf8");
      git(["add", "."], cwd);
      git(["commit", "-m", "backend change"], cwd);
      return "backend updated";
    }
    writeFileSync(join(cwd, "ui.txt"), "calls-v1-endpoint-updated\n", "utf8");
    git(["add", "."], cwd);
    git(["commit", "-m", "frontend change"], cwd);
    return "frontend updated";
  });

  const backendDir = join(h.root, "backend");
  const frontendDir = join(h.root, "frontend");
  initRepo(backendDir, { "api.txt": "v1-endpoint\n" });
  initRepo(frontendDir, { "ui.txt": "calls-v1-endpoint\n" });

  const created = h.service.createDelivery(
    {
      requestId: "combo-fail-1",
      kind: "repo_delivery",
      requestText: "前后端联动更新接口",
      executorId: "fake",
      repos: [
        { sourcePath: backendDir, baseRef: "main", name: "backend" },
        { sourcePath: frontendDir, baseRef: "main", name: "frontend" },
      ],
      verificationPlan: {
        version: "combo-v1",
        steps: [
          { type: "command_check", name: "be-unit", repo: "backend", command: "test -s api.txt" },
          { type: "command_check", name: "fe-unit", repo: "frontend", command: "test -s ui.txt" },
          {
            type: "command_check",
            name: "combo-e2e",
            combo: true,
            command: "grep -q v2-endpoint backend/api.txt && grep -q v2-endpoint frontend/ui.txt",
          },
        ],
      },
    },
    [
      { id: "backend", requestText: "修改后端接口", repoNames: ["backend"] },
      { id: "frontend", requestText: "修改前端调用", repoNames: ["frontend"] },
    ],
  );

  const r = h.runner();
  for (let i = 0; i < 4; i++) await r.runOnce();

  const children = h.service.coordinator.children(created.taskId);
  assert.deepEqual(
    children.map((c) => c.status),
    ["completed", "completed"],
  );
  const parent = h.service.getTask(created.taskId);
  assert.equal(parent.status, "failed");
  assert.equal(parent.verification?.result, "rejected");
  assert.deepEqual(
    h.service.listInbox().map((i) => i.taskId),
    [created.taskId],
  );
  assert.equal(h.service.listTasks().length, 1);
});

test("Coordinated delivery succeeds when integrated repos pass combo verification", async (t) => {
  const h = setupHarness(t, ({ cwd, prompt }) => {
    if (prompt.includes("（backend）")) {
      writeFileSync(join(cwd, "api.txt"), "v2-endpoint\n", "utf8");
      git(["add", "."], cwd);
      git(["commit", "-m", "backend v2"], cwd);
      return "backend v2 ready";
    }
    writeFileSync(join(cwd, "ui.txt"), "calls-v2-endpoint\n", "utf8");
    git(["add", "."], cwd);
    git(["commit", "-m", "frontend v2"], cwd);
    return "frontend v2 ready";
  });

  const backendDir = join(h.root, "backend");
  const frontendDir = join(h.root, "frontend");
  initRepo(backendDir, { "api.txt": "v1-endpoint\n" });
  initRepo(frontendDir, { "ui.txt": "calls-v1-endpoint\n" });

  const created = h.service.createDelivery(
    {
      requestId: "combo-pass-1",
      kind: "repo_delivery",
      requestText: "前后端同步升级到 v2",
      executorId: "fake",
      repos: [
        { sourcePath: backendDir, baseRef: "main", name: "backend" },
        { sourcePath: frontendDir, baseRef: "main", name: "frontend" },
      ],
      verificationPlan: {
        version: "combo-v1",
        steps: [
          {
            type: "command_check",
            name: "combo-e2e",
            combo: true,
            command: "grep -q v2-endpoint backend/api.txt && grep -q v2-endpoint frontend/ui.txt",
          },
        ],
      },
    },
    [
      { id: "backend", requestText: "升级后端", repoNames: ["backend"] },
      { id: "frontend", requestText: "升级前端", repoNames: ["frontend"] },
    ],
  );

  const r = h.runner();
  for (let i = 0; i < 4; i++) await r.runOnce();

  const parent = h.service.getTask(created.taskId);
  assert.equal(parent.status, "completed");
  assert.equal(parent.verification?.result, "accepted");
  assert.equal((parent.result as { verdict?: string } | null)?.verdict, "verified");
  assert.equal(h.service.listInbox().length, 0);
});

test("Same-repo parallel workers merge disjoint files cleanly and fail cleanly on merge conflict", async (t) => {
  let mode: "disjoint" | "conflict" = "disjoint";
  const h = setupHarness(t, ({ cwd, prompt }) => {
    if (mode === "disjoint") {
      const file = prompt.includes("（workerA）") ? "a.txt" : "b.txt";
      writeFileSync(join(cwd, file), `from-${file}\n`, "utf8");
    } else {
      const val = prompt.includes("（workerA）") ? "line-from-A\n" : "line-from-B\n";
      writeFileSync(join(cwd, "shared.txt"), val, "utf8");
    }
    git(["add", "."], cwd);
    git(["commit", "-m", "worker commit"], cwd);
    return "committed";
  });

  const repoDir = join(h.root, "monorepo");
  initRepo(repoDir, { "shared.txt": "base\n" });

  // 1. Disjoint parallel edits merge and pass verification.
  const okTask = h.service.createDelivery(
    {
      requestId: "same-repo-ok",
      kind: "repo_delivery",
      requestText: "同仓并行修改不同文件",
      executorId: "fake",
      repos: [{ sourcePath: repoDir, baseRef: "main", name: "monorepo" }],
      verificationPlan: {
        version: "v1",
        steps: [{ type: "command_check", name: "both-present", repo: "monorepo", command: "test -f a.txt && test -f b.txt" }],
      },
    },
    [
      { id: "workerA", requestText: "改 a.txt" },
      { id: "workerB", requestText: "改 b.txt" },
    ],
  );

  const r = h.runner();
  for (let i = 0; i < 4; i++) await r.runOnce();
  assert.equal(h.service.getTask(okTask.taskId).status, "completed");

  // 2. Conflicting parallel edits abort merge cleanly and record integrationConflict.
  mode = "conflict";
  const badTask = h.service.createDelivery(
    {
      requestId: "same-repo-conflict",
      kind: "repo_delivery",
      requestText: "同仓并行改同一行",
      executorId: "fake",
      repos: [{ sourcePath: repoDir, baseRef: "main", name: "monorepo" }],
      verificationPlan: {
        version: "v1",
        steps: [{ type: "command_check", name: "check", repo: "monorepo", command: "test -f shared.txt" }],
      },
    },
    [
      { id: "workerA", requestText: "改 shared.txt 为 A" },
      { id: "workerB", requestText: "改 shared.txt 为 B" },
    ],
  );
  for (let i = 0; i < 4; i++) await r.runOnce();

  const failed = h.service.getTask(badTask.taskId);
  assert.equal(failed.status, "failed");
  assert.match(failed.failureReason ?? "", /合并冲突/);
  const conflictEv = h.store.getEvidence<{ repo: string; files: string[] }>(badTask.taskId, "integrationConflict");
  assert.equal(conflictEv?.repo, "monorepo");
  assert.ok(conflictEv?.files.includes("shared.txt"));
});

test("Retrying an upstream delivery step invalidates stale downstream evidence and re-runs downstream", async (t) => {
  let upstreamVersion = "v1";
  const h = setupHarness(t, ({ cwd, prompt }) => {
    if (prompt.includes("（upstream）")) {
      writeFileSync(join(cwd, "schema.txt"), `schema-${upstreamVersion}\n`, "utf8");
      git(["add", "."], cwd);
      git(["commit", "-m", `schema ${upstreamVersion}`], cwd);
      return `schema-${upstreamVersion}`;
    }
    const content = prompt.includes("schema-v2") ? "uses-v2\n" : "uses-v1\n";
    writeFileSync(join(cwd, "consumer.txt"), content, "utf8");
    git(["add", "."], cwd);
    git(["commit", "-m", `consumer ${content.trim()}`], cwd);
    return `consumer ${content.trim()}`;
  });

  const repoDir = join(h.root, "app");
  initRepo(repoDir, { "README.md": "init\n" });

  const created = h.service.createDelivery(
    {
      requestId: "upstream-inv-1",
      kind: "repo_delivery",
      requestText: "上游产出契约，下游消费契约",
      executorId: "fake",
      repos: [{ sourcePath: repoDir, baseRef: "main", name: "app" }],
      verificationPlan: {
        version: "v1",
        steps: [
          {
            type: "command_check",
            name: "aligned",
            repo: "app",
            command: "grep -q schema-v2 schema.txt && grep -q uses-v2 consumer.txt",
          },
        ],
      },
    },
    [
      { id: "upstream", requestText: "定义 schema" },
      { id: "downstream", requestText: "实现 consumer", dependsOn: ["upstream"] },
    ],
  );

  const r = h.runner();
  for (let i = 0; i < 6; i++) await r.runOnce();
  // Round 1 fails combined verification because schema was v1.
  assert.equal(h.service.getTask(created.taskId).status, "failed");

  // Retry upstream with v2 -> downstream must automatically be reset & re-run with v2 context!
  upstreamVersion = "v2";
  const retried = h.service.retryCoordinatedSteps(created.taskId, "upstream");
  assert.deepEqual(retried.retriedSteps, ["upstream", "downstream"]);

  for (let i = 0; i < 6; i++) await r.runOnce();
  assert.equal(h.service.getTask(created.taskId).status, "completed");
});
