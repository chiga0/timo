import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskStore } from "../src/store/tasks.js";
import { WatchdogTriageEngine } from "../src/watchdog/triage.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { ExecutorRegistry, type ExecutionAdapter, type RunStreamEvent, type SpawnRequest, type SpawnResult } from "../src/adapters/execution.js";
import { runStorageMaintenance } from "../src/store/retention.js";
import { EventInboxStore } from "../src/always-on/event-inbox.js";
import { MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { LocalSandboxProvider, SandboxPool, type SandboxHealth, type SandboxProvider } from "../src/sandbox/provider.js";

test("WatchdogTriageEngine keeps 1st soft scope_drift non-disruptive, then hands off on persistent drift or whitelist violation", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-drift-triage-"));
  const { service, db, writer } = TaskService.open(defaultConfig({}, home));
  const store = new TaskStore(db);

  try {
    const created = service.createTask({
      requestId: "drift-triage-1",
      executorId: "codex",
      log: new TextEncoder().encode("2026-12-11T00:00:00Z conn=c1 event=connected\n"),
    });
    store.setStatus(created.taskId, "running", null, new Date().toISOString());

    const handedOff: string[] = [];
    const triage = new WatchdogTriageEngine({
      store,
      writer,
      steer: async () => ({ accepted: false, runId: "r1", reason: "unsupported" }),
      handoff: async (_taskId, toExecutor) => {
        handedOff.push(toExecutor);
        return { toGeneration: 2 };
      },
      availableExecutors: () => ["codex", "qwen-code"],
    });

    // 1st soft scope_drift stays non-disruptive.
    const first = await triage.handleSignal({
      eventId: "e1",
      idempotencyKey: "k1",
      seq: 1,
      taskId: created.taskId,
      type: "watchdog_signal",
      payload: { kind: "scope_drift", detail: "changed 210 files" },
      createdAt: new Date().toISOString(),
    });
    assert.equal(first.decision, "ignored");
    assert.equal(handedOff.length, 0);

    // 2nd persistent scope_drift when steer is unsupported escalates to handoff.
    const second = await triage.handleSignal({
      eventId: "e2",
      idempotencyKey: "k2",
      seq: 2,
      taskId: created.taskId,
      type: "watchdog_signal",
      payload: { kind: "scope_drift", detail: "changed 250 files" },
      createdAt: new Date().toISOString(),
    });
    assert.equal(second.decision, "handoff");
    assert.deepEqual(handedOff, ["qwen-code"]);

    // Whitelist violation escalates immediately even on 1st occurrence.
    const created2 = service.createTask({
      requestId: "drift-triage-2",
      executorId: "codex",
      log: new TextEncoder().encode("2026-12-11T00:00:00Z conn=c2 event=connected\n"),
    });
    store.setStatus(created2.taskId, "running", null, new Date().toISOString());
    const wl = await triage.handleSignal({
      eventId: "e3",
      idempotencyKey: "k3",
      seq: 3,
      taskId: created2.taskId,
      type: "watchdog_signal",
      payload: { kind: "scope_drift", detail: "changed paths outside allowed prefixes: /etc/passwd" },
      createdAt: new Date().toISOString(),
    });
    assert.equal(wl.decision, "handoff");
    assert.deepEqual(handedOff, ["qwen-code", "qwen-code"]);
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("MainChatRunner automatically fails over to a healthy backup executor when primary fails with empty output", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-chat-failover-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  const chatStore = new ChatStore(db);
  const chatBus = new ChatStreamBus();
  const executors = new ExecutorRegistry();

  const makeMockAdapter = (id: string, behavior: "fail" | "succeed"): ExecutionAdapter => ({
    id,
    async probe() {
      return { id, kind: "cli", available: true, capabilities: { steer: false, resume: false, stream: true } };
    },
    async spawn(req: SpawnRequest, onEvent: (ev: RunStreamEvent) => void): Promise<SpawnResult> {
      if (behavior === "fail") {
        onEvent({ seq: 1, runId: req.runId, taskId: req.taskId, type: "error", at: Date.now(), summary: "upstream 503" });
        return { runId: req.runId, externalId: null, status: "failed", exitCode: 1, output: "" };
      }
      onEvent({ seq: 1, runId: req.runId, taskId: req.taskId, type: "text_delta", at: Date.now(), summary: "ok", data: { delta: "来自备用代理的完整答复" } });
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "来自备用代理的完整答复" };
    },
    async resume(runId) {
      return { runId, externalId: null, status: "failed", exitCode: 1, output: "" };
    },
    async steer() {
      return { accepted: false, reason: "unsupported" };
    },
    async interrupt() {
      return { interrupted: true };
    },
  });

  executors.register(makeMockAdapter("primary-cli", "fail"));
  executors.register(makeMockAdapter("backup-cli", "succeed"));
  await executors.probeAll();

  const runner = new MainChatRunner({ home, chatStore, chatBus, service, executors });
  try {
    const res = runner.send({ text: "帮我总结一下当前进度", executorId: "primary-cli" });
    assert.equal(res.kind, "chat");
    const deadline = Date.now() + 3_000;
    let msg = chatStore.get(res.assistantMessage.messageId);
    while (msg && msg.status === "streaming" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      msg = chatStore.get(res.assistantMessage.messageId);
    }
    assert.equal(msg?.status, "done");
    assert.equal(msg?.content, "来自备用代理的完整答复");
  } finally {
    await runner.shutdown();
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("runStorageMaintenance prunes old terminal runs, trims oversized service.log, and cleans old always-on rows", () => {
  const home = mkdtempSync(join(tmpdir(), "timo-retention-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  try {
    const oldTask = service.createTask({
      requestId: "ret-old",
      log: new TextEncoder().encode("2026-12-11T00:00:00Z conn=c1 event=connected\n"),
    });
    const activeTask = service.createTask({
      requestId: "ret-active",
      log: new TextEncoder().encode("2026-12-11T00:00:00Z conn=c2 event=connected\n"),
    });
    const store = new TaskStore(db);
    store.setStatus(oldTask.taskId, "completed", null, new Date().toISOString());
    store.setStatus(activeTask.taskId, "running", null, new Date().toISOString());

    const oldRunDir = join(home, "runs", oldTask.taskId);
    const activeRunDir = join(home, "runs", activeTask.taskId);
    mkdirSync(oldRunDir, { recursive: true });
    mkdirSync(activeRunDir, { recursive: true });
    const oldFile = join(oldRunDir, "r1.ndjson");
    const activeFile = join(activeRunDir, "r2.ndjson");
    writeFileSync(oldFile, "{\"seq\":1}\n");
    writeFileSync(activeFile, "{\"seq\":1}\n");

    const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, twentyDaysAgo, twentyDaysAgo);
    utimesSync(oldRunDir, twentyDaysAgo, twentyDaysAgo);
    utimesSync(activeFile, twentyDaysAgo, twentyDaysAgo);
    utimesSync(activeRunDir, twentyDaysAgo, twentyDaysAgo);

    const logPath = join(home, "service.log");
    writeFileSync(logPath, "line\n".repeat(500));

    const inbox = new EventInboxStore(db);
    const oldTs = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const enq = inbox.enqueue({ source: "timer", eventType: "tick", inboxKey: "ret-inbox-1", payload: {}, now: oldTs });
    db.prepare("UPDATE event_inbox SET status = 'done', updated_at = ? WHERE event_id = ?").run(oldTs, enq.event.eventId);

    const outbox = new MessageOutboxStore(db);
    const msg = outbox.enqueue({ channel: "chat", category: "timer_report", urgency: "normal", title: "old", body: "old", now: new Date(oldTs) });
    db.prepare("UPDATE message_outbox SET status = 'sent', updated_at = ? WHERE outbox_id = ?").run(oldTs, msg.message.outboxId);

    const report = runStorageMaintenance({
      home,
      db,
      runRetentionDays: 14,
      alwaysOnRetentionDays: 30,
      maxServiceLogBytes: 512,
      keepServiceLogBytes: 128,
    });

    assert.equal(report.removedRunDirs, 1);
    assert.equal(existsSync(oldRunDir), false);
    assert.equal(existsSync(activeRunDir), true);
    assert.equal(report.trimmedServiceLog, true);
    assert.equal(report.prunedInboxEvents, 1);
    assert.equal(report.prunedOutboxMessages, 1);
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("SandboxPool routes across local and cloud sandbox providers by health, capacity, and labels", async () => {
  const executors = new ExecutorRegistry();
  executors.register({
    id: "qwen-code",
    async probe() {
      return { id: "qwen-code", kind: "cli", available: true, capabilities: {} };
    },
    async spawn(req) {
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "" };
    },
    async resume(runId) {
      return { runId, externalId: null, status: "succeeded", exitCode: 0, output: "" };
    },
    async steer() {
      return { accepted: false };
    },
    async interrupt() {
      return { interrupted: true };
    },
  });

  const pool = new SandboxPool();
  const local = new LocalSandboxProvider(executors, { maxConcurrency: 2, activeCount: () => 0 });
  const cloudProvider: SandboxProvider = {
    id: "cloud-k8s",
    kind: "cloud",
    name: "云端容器沙箱",
    labels: ["cloud", "linux", "gpu"],
    maxConcurrency: 8,
    async probe() {
      return this.currentHealth();
    },
    supportsExecutor(id) {
      return id === "qwen-code" || id === "codex";
    },
    currentHealth(): SandboxHealth {
      return {
        providerId: this.id,
        kind: "cloud",
        name: this.name,
        online: true,
        available: true,
        labels: this.labels,
        executors: ["qwen-code", "codex"],
        activeRuns: 1,
        maxConcurrency: 8,
        lastCheckedAt: new Date().toISOString(),
      };
    },
  };

  pool.register(local);
  pool.register(cloudProvider);
  await pool.probeAll();

  assert.equal(pool.select({ executorId: "qwen-code" })?.id, "local-host");
  assert.equal(pool.select({ executorId: "codex" })?.id, "cloud-k8s");
  assert.equal(pool.select({ executorId: "qwen-code", requiredLabels: ["cloud", "gpu"] })?.id, "cloud-k8s");
  assert.equal(pool.select({ executorId: "unknown-agent" }), null);
});
