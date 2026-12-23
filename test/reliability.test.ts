import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { ExecutorRegistry, type ExecutionAdapter } from "../src/adapters/execution.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { TaskStore } from "../src/store/tasks.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { WorkspaceManager } from "../src/workspace/manager.js";
import { runVerificationCommand } from "../src/verify/command.js";
import type { VerificationCheckpoint } from "../src/service/task-recovery.js";
import { EventInboxStore } from "../src/always-on/event-inbox.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { ProactiveEventRunner } from "../src/always-on/proactive-runner.js";
import { TimerStore } from "../src/always-on/timers.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { taskProgress } from "../src/service/task-progress.js";
import { computeRepoCandidateDigest } from "../src/verify/pipeline.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

test("verification strips synthetic credentials, host identity and Node injection", async () => {
  const root = mkdtempSync(join(tmpdir(), "timo-verify-security-"));
  const original = { ...process.env };
  try {
    process.env.GITHUB_TOKEN = "synthetic-token";
    process.env.SSH_AUTH_SOCK = "/synthetic/agent";
    process.env.TIMO_T3_TOKEN = "synthetic-t3";
    process.env.NODE_OPTIONS = "--trace-warnings";
    const result = await runVerificationCommand(
      `node -e 'console.log(JSON.stringify({token:!!process.env.GITHUB_TOKEN,t3:!!process.env.TIMO_T3_TOKEN,agent:!!process.env.SSH_AUTH_SOCK,injection:!!process.env.NODE_OPTIONS,home:process.env.HOME}))'`,
      root, 5_000, { TIMO_VERIFY_ROOT: root },
    );
    assert.equal(result.exitCode, 0);
    const env = JSON.parse(result.stdout);
    assert.deepEqual([env.token, env.t3, env.agent, env.injection], [false, false, false, false]);
    assert.equal(env.home, join(root, ".verification-home"));
  } finally {
    for (const key of ["GITHUB_TOKEN", "SSH_AUTH_SOCK", "TIMO_T3_TOKEN", "NODE_OPTIONS"]) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("verification forcibly terminates a TERM-resistant process on timeout and user cancellation", async () => {
  const root = mkdtempSync(join(tmpdir(), "timo-verify-kill-"));
  try {
    const command = `node -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},100)'`;
    const started = Date.now();
    const timed = await runVerificationCommand(command, root, 400, { TIMO_VERIFY_ROOT: root });
    assert.equal(timed.timedOut, true);
    assert.ok(Date.now() - started < 5_000);
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 400);
    try {
      const cancelled = await runVerificationCommand(command, root, 20_000, { TIMO_VERIFY_ROOT: root }, controller.signal);
      assert.equal(cancelled.timedOut, false);
      assert.notEqual(cancelled.exitCode, 0);
    } finally { clearTimeout(abortTimer); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function fixture(uncommitted = false) {
  const home = mkdtempSync(join(tmpdir(), "timo-native-recovery-"));
  const repo = join(home, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "app.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const config = defaultConfig({}, home);
  let opened = TaskService.open(config);
  const workspaces = new WorkspaceManager({ home: join(home, "workspaces"), defaultMode: "isolated" });
  const task = opened.service.createTask({
    requestId: "recovery", kind: "repo_delivery", executorId: "fake", requestText: "修复合成样例", repos: [{ name: "repo", sourcePath: repo, baseRef: "main" }],
    verificationPlan: { version: "test", steps: [{ type: "command_check", repo: "repo", command: `node -e 'if(require("fs").readFileSync("app.txt","utf8").trim()!=="committed")process.exit(1)'` }] },
  });
  let store = new TaskStore(opened.db);
  const prepared = workspaces.prepare(task.taskId, [{ name: "repo", sourcePath: repo, baseRef: "main" }]);
  const oldPath = prepared.repos[0]!.worktreePath;
  writeFileSync(join(oldPath, "app.txt"), "committed\n");
  if (!uncommitted) { git(oldPath, "add", "."); git(oldPath, "commit", "-qm", "fix"); }
  const headSha = git(oldPath, "rev-parse", "HEAD");
  opened.service.updateRepoStates(task.taskId, [{ ...prepared.repos[0]!, headSha }]);
  let spawnCalls = 0;
  const adapter: ExecutionAdapter = {
    id: "fake", async probe() { return { id: "fake", kind: "cli", available: true, capabilities: {} }; },
    async spawn(req) { spawnCalls++; return { runId: req.runId, externalId: "native", status: "succeeded", exitCode: 0, output: "已修复并保留提交。" }; },
    async resume() { throw new Error("must not blindly resume unknown old process"); },
    async steer() { return { accepted: false }; }, async interrupt() { return { interrupted: true }; },
  };
  const executors = new ExecutorRegistry(); executors.register(adapter); await executors.probeAll();
  const reopen = () => { opened.service.close(); opened = TaskService.open(config); store = new TaskStore(opened.db); };
  const runner = (localHostOnline = () => true) => new TaskRunner({
    localHostOnline, store, service: opened.service, writer: opened.writer, bus: opened.bus, artifacts: ArtifactStore.create(home),
    t3: null, clientFactory: async () => { throw new Error("no T3"); }, pollIntervalMs: 10, waitTimeoutMs: 10,
    runDeadlineMs: 0, executors, workspaces, watchdog: null, log: () => {},
  });
  return { home, repo, task, oldPath, headSha, workspaces, adapter, executors, get store() { return store; }, get service() { return opened.service; },
    get spawnCalls() { return spawnCalls; }, reopen, runner,
    dispose: () => { opened.service.close(); rmSync(home, { recursive: true, force: true }); } };
}

test("native restart fences to a fresh generation preserving committed and untracked work and attempt budget", async () => {
  const h = await fixture();
  let runner: TaskRunner | undefined;
  try {
    const now = new Date().toISOString();
    writeFileSync(join(h.oldPath, "notes.txt"), "untracked");
    h.store.setEvidence(h.task.taskId, "attemptsUsed", 1, now);
    h.store.setStatus(h.task.taskId, "running", null, now);
    h.store.setOperationStatus(`${h.task.taskId}:dispatch`, "in_flight", {}, now);
    let online = false;
    h.reopen(); runner = h.runner(() => online);
    await runner.runOnce();
    assert.equal(h.store.executionFor(h.task.taskId)?.generation, 1);
    assert.equal(h.store.get(h.task.taskId)?.status, "running");
    online = true;
    await runner.runOnce();
    assert.equal(h.spawnCalls, 0);
    assert.equal(h.store.executionFor(h.task.taskId)?.generation, 2);
    const newPath = h.store.get(h.task.taskId)!.repos[0]!.worktreePath!;
    assert.notEqual(newPath, h.oldPath);
    assert.equal(readFileSync(join(newPath, "app.txt"), "utf8"), "committed\n");
    assert.equal(readFileSync(join(newPath, "notes.txt"), "utf8"), "untracked");
    writeFileSync(join(h.oldPath, "app.txt"), "zombie");
    assert.equal(readFileSync(join(newPath, "app.txt"), "utf8"), "committed\n");
    assert.equal(h.store.getEvidence(h.task.taskId, "attemptsUsed"), 1);
    await runner.runOnce();
    assert.equal(h.spawnCalls, 1);
    assert.equal(h.store.get(h.task.taskId)!.status, "completed");
    assert.equal(h.store.getEvidence(h.task.taskId, "attemptsUsed"), 2);
    assert.equal(readFileSync(join(h.repo, "app.txt"), "utf8"), "base\n");
  } finally { await runner?.stop(); h.dispose(); }
});

test("a failed native runtime gets bounded retries and one isolated alternate without human interruption", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined; let failedCalls = 0, alternateCalls = 0;
  try {
    h.adapter.spawn = async (req) => { failedCalls++; return { runId: req.runId, externalId: null, status: "failed", exitCode: 1, output: "synthetic failure" }; };
    h.executors.register({ ...h.adapter, id: "alternate", async probe() { return { id: "alternate", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req) { alternateCalls++; return { runId: req.runId, externalId: "alt", status: "succeeded", exitCode: 0, output: "已恢复" }; } });
    await h.executors.probeAll(); runner = h.runner();
    await runner.runOnce();
    assert.equal(failedCalls, 3); assert.equal(h.store.get(h.task.taskId)!.status, "waiting");
    assert.equal(h.service.listInbox().length, 0);
    await runner.runOnce();
    assert.equal(alternateCalls, 1); assert.equal(h.store.get(h.task.taskId)!.status, "completed");
    assert.equal(h.store.executionFor(h.task.taskId)!.generation, 2);
    assert.equal(h.store.getEvidence(h.task.taskId, "attemptsUsed"), 4);
    assert.equal(h.service.listInbox().length, 0);
  } finally { await runner?.stop(); h.dispose(); }
});

test("scheduled event failures back off, survive restart and report a final failure once", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-followup-failure-"));
  const opened = TaskService.open(defaultConfig({}, home));
  try {
    const inbox = new EventInboxStore(opened.db), chatStore = new ChatStore(opened.db), chatBus = new ChatStreamBus();
    const outbox = new MessageOutboxStore(opened.db);
    const dispatcher = new MessageOutboxDispatcher({ outboxStore: outbox, chatStore, chatBus });
    const event = inbox.enqueue({ inboxKey: "timer:test", source: "timer", eventType: "timer_fired", payload: { name: "测试跟进" }, maxAttempts: 2 }).event;
    const time = new Date().toISOString();
    inbox.claimBatch({ owner: "old", now: time }); inbox.failBatch([event.eventId], "synthetic network failure", time, "old");
    assert.equal(inbox.claimBatch({ owner: "new", now: time }).length, 0);
    const later = new Date(Date.parse(time) + 2_000).toISOString();
    assert.equal(inbox.claimBatch({ owner: "new", now: later }).length, 1);
    inbox.failBatch([event.eventId], "still unavailable", later, "new");
    assert.equal(inbox.get(event.eventId)!.status, "dead");
    const runner = () => new ProactiveEventRunner({ home, eventInbox: inbox, service: opened.service, executors: new ExecutorRegistry(), messageOutbox: outbox, outboxDispatcher: dispatcher, chatStore });
    await runner().pumpOnce();
    assert.equal(outbox.list({ status: "sent" }).length, 1);
    await runner().pumpOnce();
    assert.equal(outbox.list({ status: "sent" }).length, 1);
    assert.equal(opened.service.listInbox().length, 0);
  } finally { opened.service.close(); rmSync(home, { recursive: true, force: true }); }
});

test("notification delivery rolls back chat insertion when receipt persistence fails", () => {
  const home = mkdtempSync(join(tmpdir(), "timo-delivery-atomic-"));
  const opened = TaskService.open(defaultConfig({}, home));
  try {
    const chatStore = new ChatStore(opened.db), chatBus = new ChatStreamBus(), outbox = new MessageOutboxStore(opened.db);
    outbox.enqueue({ title: "合成通知", body: "结果", category: "proactive_update", dedupeKey: "atomic" });
    const before = chatStore.list().length;
    const markSent = outbox.markSent.bind(outbox);
    outbox.markSent = () => { throw new Error("synthetic persistence failure"); };
    const dispatcher = new MessageOutboxDispatcher({ outboxStore: outbox, chatStore, chatBus });
    dispatcher.flush();
    assert.equal(chatStore.list().length, before);
    outbox.markSent = markSent;
    dispatcher.flush(new Date(Date.now() + 60_000));
    assert.equal(chatStore.list().length, before + 1);
    dispatcher.flush(new Date(Date.now() + 120_000));
    assert.equal(chatStore.list().length, before + 1);
  } finally { opened.service.close(); rmSync(home, { recursive: true, force: true }); }
});

test("replayed durable chief calls reuse tasks, cards and timers", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-chief-replay-"));
  const opened = TaskService.open(defaultConfig({}, home));
  const gateway = new CapabilityMcpGateway({ service: opened.service });
  try {
    const chatStore = new ChatStore(opened.db), chatBus = new ChatStreamBus(), timers = new TimerStore(opened.db);
    registerChiefTools(gateway, { service: opened.service, chatStore, chatBus, timerStore: timers });
    await gateway.start();
    const sessionId = chatStore.defaultSessionId();
    const issue = () => gateway.issueChiefToken({ executorId: "fake", sessionId, idempotencyScope: "persistent-trigger" });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const token = issue();
      const response = await fetch(`${token.url}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, args }) });
      assert.equal(response.status, 200); return response.json() as Promise<{ data: { taskId?: string } }>;
    };
    const args = { mode: "review", requestText: "合成资料分析" };
    const first = await call("timo_delegate_task", args), second = await call("timo_delegate_task", args);
    assert.equal(first.data.taskId, second.data.taskId);
    assert.equal(opened.service.listTasks().length, 1);
    assert.equal(chatStore.list().filter((m) => m.role === "task_card").length, 1);
    const timerArgs = { kind: "followup", name: "稍后检查", prompt: "合成检查", delayMinutes: 1 };
    await call("timo_set_timer", timerArgs); await call("timo_set_timer", timerArgs);
    assert.equal(timers.list().length, 1);
  } finally { await gateway.close(); opened.service.close(); rmSync(home, { recursive: true, force: true }); }
});

test("waiting summaries replace stale execution text and distinguish required human action", async () => {
  const h = await fixture();
  try {
    const now = new Date().toISOString();
    h.store.setStatus(h.task.taskId, "waiting", "waiting_external_ci", now);
    assert.equal(taskProgress(h.store, h.task.taskId).needsUser, false);
    assert.match(taskProgress(h.store, h.task.taskId).current, /等待检查/);
    h.store.setStatus(h.task.taskId, "waiting", "effect_unknown", now);
    assert.equal(taskProgress(h.store, h.task.taskId).needsUser, true);
    assert.match(taskProgress(h.store, h.task.taskId).next, /避免重复/);
  } finally { h.dispose(); }
});

test("service shutdown interrupts the current run without spawning another repair round", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined;
  let calls = 0;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  let finish!: () => void;
  try {
    h.adapter.spawn = async (req) => {
      calls++; started(); await new Promise<void>((resolve) => { finish = resolve; });
      return { runId: req.runId, externalId: "old", status: "interrupted", exitCode: null, output: "" };
    };
    h.adapter.interrupt = async () => { finish(); return { interrupted: true }; };
    runner = h.runner(); runner.start(); await running; await runner.stop();
    assert.equal(calls, 1);
    assert.equal(h.store.get(h.task.taskId)!.status, "running");
    assert.equal(h.store.getEvidence(h.task.taskId, "attemptsUsed"), 1);
  } finally { await runner?.stop(); h.dispose(); }
});

test("manual retry preserves task-wide attempts and cannot skip an outstanding permission decision", async () => {
  const h = await fixture();
  try {
    const now = new Date().toISOString();
    h.store.setStatus(h.task.taskId, "failed", null, now);
    h.store.setEvidence(h.task.taskId, "attemptsUsed", 8, now);
    h.service.retryTask(h.task.taskId);
    assert.equal(h.store.getEvidence(h.task.taskId, "attemptsUsed"), 8);
    h.service.requestAuthorization(h.task.taskId, { action: "deploy_prod", environment: "prod", resource: "sample" });
    assert.throws(() => h.service.retryTask(h.task.taskId), /不能用重试/);
    const runner = h.runner(() => false);
    await runner.runOnce();
    await runner.stop();
    assert.equal(h.store.get(h.task.taskId)!.waitingReason, "needs_human_decision");
  } finally { h.dispose(); }
});

test("unknown external effects block a local passing verdict and retry until reconciliation", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined;
  try {
    const now = new Date().toISOString();
    h.store.ensureOperationIntent({ operationId: "synthetic-mr", taskId: h.task.taskId, kind: "mr:repo", operationKey: "synthetic-key", clientRequestId: "synthetic-request", payload: { repo: "repo" }, now });
    h.store.setOperationStatus("synthetic-mr", "unknown", null, now);
    const verdict = h.service.recordPipelineVerification(h.task.taskId, "prior-run", {
      status: "accepted", verifierVersion: "synthetic-pass", candidateDigest: computeRepoCandidateDigest([{ name: "repo", headSha: h.headSha }]), boundCommits: { repo: h.headSha }, steps: [], findings: [],
    });
    assert.equal(verdict.status, "blocked_effect_unknown");
    assert.equal(h.store.get(h.task.taskId)!.waitingReason, "effect_unknown");
    assert.equal(h.service.listInbox().length, 1);
    assert.throws(() => h.service.retryTask(h.task.taskId), /先核查/);
    runner = h.runner(); await runner.runOnce(); assert.equal(h.spawnCalls, 0);
    h.store.setOperationStatus("synthetic-mr", "done", { mrId: "synthetic-1" }, now);
    h.service.resumeAfterEffectResolution(h.task.taskId);
    await runner.runOnce();
    assert.equal(h.store.executionFor(h.task.taskId)!.generation, 2);
    await runner.runOnce();
    assert.equal(h.store.get(h.task.taskId)!.status, "completed");
    assert.equal(h.service.listInbox().length, 0);
  } finally { await runner?.stop(); h.dispose(); }
});

test("a late failure during handoff cannot terminate the new generation", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined;
  let started!: () => void; const active = new Promise<void>((resolve) => { started = resolve; });
  let finish!: () => void;
  try {
    h.adapter.spawn = async (req) => {
      started(); await new Promise<void>((resolve) => { finish = resolve; });
      return { runId: req.runId, externalId: "old", status: "failed", exitCode: 1, output: "late failure" };
    };
    runner = h.runner(); const pending = runner.runOnce(); await active;
    await h.service.handoffTask(h.task.taskId, {
      toExecutor: "fake", workspaces: h.workspaces,
      interruptActive: async () => { finish(); await pending; },
    });
    assert.equal(h.store.executionFor(h.task.taskId)!.generation, 2);
    assert.equal(h.store.get(h.task.taskId)!.status, "waiting");
    assert.equal(h.service.listInbox().length, 0);
    assert.equal(h.store.get(h.task.taskId)!.failureReason, null);
  } finally { finish?.(); await runner?.stop(); h.dispose(); }
});

test("restart during verification rechecks frozen commits without a model call", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined;
  try {
    const now = new Date().toISOString();
    const task = h.store.get(h.task.taskId)!;
    const checkpoint: VerificationCheckpoint = {
      generation: 1, briefVersion: 1, runId: "prior-run", assistantText: "已完成修复", plan: task.verificationPlan!,
      repos: task.repos.map((r) => ({ name: r.name, sourcePath: r.sourcePath, baseRef: r.baseRef, baseSha: r.baseSha!, headSha: r.headSha!, worktreePath: r.worktreePath! })),
    };
    h.store.setEvidence(h.task.taskId, "verificationCheckpoint", checkpoint, now);
    h.store.setStatus(h.task.taskId, "verifying", null, now);
    let online = false;
    h.reopen(); runner = h.runner(() => online);
    await runner.runOnce();
    assert.equal(h.store.get(h.task.taskId)?.status, "verifying");
    const jobs = h.store.db.prepare("SELECT attempts FROM outbox_jobs WHERE task_id = ?").all(h.task.taskId) as Array<{ attempts: number }>;
    assert.ok(jobs.length > 0 && jobs.every(j => j.attempts === 0));
    online = true;
    await runner.runOnce();
    assert.equal(h.spawnCalls, 0);
    assert.equal(h.store.get(h.task.taskId)!.status, "completed", JSON.stringify(h.store.view(h.task.taskId)));
    assert.equal(h.store.view(h.task.taskId)!.verification!.result, "accepted");
    await runner.runOnce(); assert.equal(h.spawnCalls, 0);
  } finally { await runner?.stop(); h.dispose(); }
});

test("stopping a live verification cancels it and a late pass cannot revive the task", async () => {
  const h = await fixture(); let runner: TaskRunner | undefined;
  try {
    const now = new Date().toISOString();
    const task = h.store.get(h.task.taskId)!;
    h.store.setEvidence(h.task.taskId, "verificationCheckpoint", {
      generation: 1, briefVersion: 1, runId: "prior-run", assistantText: "", repos: task.repos,
      plan: { version: "cancel", steps: [{ type: "command_check", repo: "repo", command: `node -e 'setInterval(()=>{},100)'` }] },
    }, now);
    h.store.setStatus(h.task.taskId, "verifying", null, now);
    runner = h.runner(); const pending = runner.runOnce();
    h.service.stopTask(h.task.taskId);
    await runner.runOnce(); await pending;
    assert.equal(h.store.get(h.task.taskId)!.status, "stopped");
    const late = h.service.recordPipelineVerification(h.task.taskId, "late", {
      status: "accepted", verifierVersion: "synthetic", candidateDigest: "none", boundCommits: {}, steps: [], findings: [],
    });
    assert.equal(late.status, "ignored_after_stop");
    assert.equal(h.store.get(h.task.taskId)!.status, "stopped");
  } finally { await runner?.stop(); h.dispose(); }
});

for (const scenario of ["commit", "bad-commit", "still-dirty", "clean", "external", "link", "partial-index", "budget", "interrupted-streak"] as const) {
  test(`two consecutive no-commit rejections respect local repair bounds: ${scenario}`, async () => {
    const h = await fixture(true);
    const id = h.task.taskId;
    let runner: TaskRunner | undefined;
    try {
      const now = new Date().toISOString();
      if (scenario === "clean") writeFileSync(join(h.oldPath, "app.txt"), "base\n");
      else if (scenario === "link") symlinkSync(join(h.repo, "app.txt"), join(h.oldPath, "link"));
      else writeFileSync(join(h.oldPath, "notes.txt"), "untracked");
      if (scenario === "partial-index") {
        git(h.oldPath, "add", "app.txt");
        writeFileSync(join(h.oldPath, "app.txt"), "different unstaged work\n");
      }
      if (scenario === "external") {
        h.store.ensureOperationIntent({ operationId: "mr", taskId: id, kind: "mr", operationKey: "mr", clientRequestId: "mr", payload: {}, now });
        h.store.setOperationStatus("mr", "done", { mrId: "fixture" }, now);
      }
      if (scenario === "budget") h.store.setEvidence(id, "attemptsUsed", h.service.standingPolicy.budget.maxAttempts - 2, now);
      const primary: string[] = [];
      let alternate = 0;
      h.adapter.spawn = async req => {
        primary.push(req.prompt);
        const failed = scenario === "interrupted-streak" && primary.length === 2;
        return { runId: req.runId, externalId: null, status: failed ? "failed" : "succeeded", exitCode: failed ? 1 : 0, output: "index.lock denied" };
      };
      h.executors.register({ ...h.adapter, id: "alternate",
        async probe() { return { id: "alternate", kind: "cli", available: true, capabilities: {} }; },
        async spawn(req) {
          alternate++;
          assert.notEqual(req.cwd, h.oldPath);
          assert.equal(readFileSync(join(req.cwd, "app.txt"), "utf8"), "committed\n");
          assert.equal(readFileSync(join(req.cwd, "notes.txt"), "utf8"), "untracked");
          assert.match(req.prompt, /no_committed_changes/);
          if (scenario === "bad-commit") writeFileSync(join(req.cwd, "app.txt"), "wrong\n");
          if (scenario !== "still-dirty") {
            git(req.cwd, "add", "app.txt"); git(req.cwd, "commit", "-qm", "repair");
          }
          return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "已修复" };
        },
      });
      await h.executors.probeAll();
      runner = h.runner();
      await runner.runOnce();
      const switched = ["commit", "bad-commit", "still-dirty"].includes(scenario);
      assert.equal(primary.length, switched || scenario === "budget" ? 2 : 3);
      assert.match(primary[1]!, /no_committed_changes/);
      assert.equal(h.store.executionFor(id)?.generation, switched ? 2 : 1);
      if (switched) {
        assert.equal(h.store.get(id)?.status, "waiting");
        assert.equal(h.service.listInbox().length, 0);
        assert.equal(readFileSync(join(h.oldPath, "app.txt"), "utf8"), "committed\n");
        await runner.stop(); h.reopen(); runner = h.runner();
        await runner.runOnce();
        assert.equal(h.store.getEvidence(id, "attemptsUsed"), 3);
      }
      assert.equal(alternate, switched ? 1 : 0);
      assert.equal(h.store.get(id)?.status, scenario === "commit" ? "completed" : "failed");
      assert.equal(readFileSync(join(h.repo, "app.txt"), "utf8"), "base\n");
    } finally { await runner?.stop(); h.dispose(); }
  });
}

test("restart refuses to migrate an untracked symlink instead of copying bytes outside the worktree", async () => {
  const h = await fixture();
  let runner: TaskRunner | undefined;
  try {
    const now = new Date().toISOString();
    const outside = join(h.home, "outside-fixture");
    writeFileSync(outside, "fixture-private");
    symlinkSync(outside, join(h.oldPath, "notes.txt"));
    h.store.setStatus(h.task.taskId, "running", null, now);
    h.store.setOperationStatus(h.task.taskId + ":dispatch", "in_flight", {}, now);
    h.reopen();
    runner = h.runner();
    await runner.runOnce();
    assert.equal(h.spawnCalls, 0);
    assert.equal(h.store.get(h.task.taskId)?.status, "failed");
    assert.equal(h.store.executionFor(h.task.taskId)?.generation, 1);
    assert.equal(h.store.getEvidence(h.task.taskId, "handoffCapsule:g2"), undefined);
    assert.equal(readFileSync(outside, "utf8"), "fixture-private");
  } finally { await runner?.stop(); h.dispose(); }
});

for (const stopDuring of [2, 3]) {
  test(`restart while verifying attempt ${stopDuring} carries the original delivery repair limit`, async () => {
    const h = await fixture(true);
    const id = h.task.taskId;
    let runner = h.runner();
    try {
      // Interrupt after persisting the real checkpoint but before recording its verdict.
      const run = h.service.verifiers.run.bind(h.service.verifiers);
      h.service.verifiers.run = async (plan, context) => {
        if (h.spawnCalls === stopDuring) await runner.stop(0);
        return run(plan, context);
      };
      await runner.runOnce();
      assert.equal(h.spawnCalls, stopDuring);
      assert.equal(h.store.get(id)?.status, "verifying");
      assert.deepEqual(h.store.getEvidence(id, "deliveryRepairBudget:g1"), { fromGeneration: 1, limit: 3 });
      h.reopen();
      runner = h.runner();
      await runner.runOnce();
      if (stopDuring === 2) {
        assert.equal(h.store.executionFor(id)?.generation, 2);
        assert.equal(h.store.getEvidence<{ remainingAttempts: number }>(id, "handoffCapsule:g2")?.remainingAttempts, 1);
        await runner.runOnce();
      }
      assert.equal(h.spawnCalls, 3);
      assert.equal(h.store.get(id)?.status, "failed");
      assert.match(h.store.get(id)?.failureReason ?? "", /no_committed_changes/);
      assert.equal(h.store.getEvidence(id, "attemptsUsed"), 3);
      // Manual retries can start another series, but never erase attempts already charged to standing policy.
      if (stopDuring === 2) {
        const retry = await h.service.handoffTask(id, { toExecutor: "fake", workspaces: h.workspaces });
        assert.equal(retry.capsule.remainingAttempts, 3);
      } else {
        h.service.retryTask(id);
      }
      await runner.runOnce();
      assert.equal(h.spawnCalls, 6);
      assert.equal(h.store.getEvidence(id, "attemptsUsed"), 6);
    } finally {
      await runner.stop(); h.dispose();
    }
  });
}
