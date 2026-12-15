import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { Database } from "../src/store/database.js";
import { migrate } from "../src/store/migrations.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { TaskStore } from "../src/store/tasks.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { ExecutorRegistry, type SpawnRequest } from "../src/adapters/execution.js";
import { assertTaskActionAllowed } from "../src/service/task-capabilities.js";
import { SettingsStore } from "../src/settings.js";
import {
  DesktopNotificationChannel,
  NotificationChannelHub,
  WebhookNotificationChannel,
} from "../src/always-on/notification-channels.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { Router, startListener } from "../src/http/server.js";
import { registerApi } from "../src/http/routes.js";
import { TypedEventBus } from "../src/events/bus.js";
import { EventLedger } from "../src/events/ledger.js";

test("Database.transaction uses SAVEPOINT so inner rollback does not leak into outer commit", (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-savepoint-"));
  const db = new Database(join(home, "test.db"));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
  const fired: string[] = [];

  db.transaction(() => {
    db.prepare("INSERT INTO items (id) VALUES (?)").run("outer-1");
    db.afterCommit(() => fired.push("outer-1"));

    assert.throws(() => {
      db.transaction(() => {
        db.prepare("INSERT INTO items (id) VALUES (?)").run("inner-bad");
        db.afterCommit(() => fired.push("inner-bad"));
        throw new Error("inner failure");
      });
    }, /inner failure/);

    db.transaction(() => {
      db.prepare("INSERT INTO items (id) VALUES (?)").run("inner-good");
      db.afterCommit(() => fired.push("inner-good"));
    });
  });

  const rows = db.prepare("SELECT id FROM items ORDER BY id").all() as Array<{ id: string }>;
  assert.deepEqual(rows.map((r) => r.id), ["inner-good", "outer-1"]);
  assert.deepEqual(fired, ["outer-1", "inner-good"]);
});

test("Coordinated review retryUnfinished preserves completed steps and finishes on round 2", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-coord-retry-"));
  const config = defaultConfig({}, home);
  const opened = TaskService.open(config);
  t.after(() => {
    opened.service.close();
    rmSync(home, { recursive: true, force: true });
  });

  let failStepB = true;
  const calls: SpawnRequest[] = [];
  const executors = new ExecutorRegistry();
  executors.register({
    id: "fake",
    async probe() {
      return { id: "fake", kind: "cli", available: true, capabilities: {} };
    },
    async spawn(req) {
      calls.push(req);
      if (req.prompt.includes("步骤B") && failStepB) {
        return { runId: req.runId, externalId: null, status: "failed", exitCode: 1, output: "", error: "boom" };
      }
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: `OK:${req.taskId}` };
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

  const runner = new TaskRunner({
    store: new TaskStore(opened.db),
    service: opened.service,
    bus: opened.bus,
    writer: opened.writer,
    artifacts: ArtifactStore.create(home),
    t3: null,
    executors,
    watchdog: null,
    clientFactory: async () => {
      throw new Error("unexpected T3");
    },
    pollIntervalMs: 10,
    waitTimeoutMs: 10,
    runDeadlineMs: 0,
    log() {},
  });

  const parent = opened.service.createReview(
    { requestId: "coord-retry-1", kind: "review", requestText: "多步协作复核", executorId: "fake" },
    [
      { id: "a", requestText: "步骤A" },
      { id: "b", requestText: "步骤B" },
      { id: "c", requestText: "步骤C", dependsOn: ["a", "b"] },
    ],
  );
  const children = opened.service.coordinator.children(parent.taskId);
  assert.equal(children.length, 3);

  // Run round 1: step A succeeds, step B fails -> parent fails and step C is stopped.
  for (let i = 0; i < 4; i++) await runner.runOnce();
  assert.equal(opened.service.getTask(parent.taskId).status, "failed");
  const afterR1 = opened.service.coordinator.children(parent.taskId);
  assert.equal(afterR1[0]!.status, "completed");
  assert.equal(afterR1[1]!.status, "failed");
  assert.equal(afterR1[2]!.status, "stopped");

  // Capability guard: child cannot retry_steps, parent can.
  assert.throws(() => assertTaskActionAllowed(opened.service.coordinator, afterR1[1]!.taskId, "retry_steps"));
  assert.doesNotThrow(() => assertTaskActionAllowed(opened.service.coordinator, parent.taskId, "retry_steps"));

  // List summary uses batch query and reports coordinated flag cleanly.
  const listed = opened.service.listTasks();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.coordinated, true);

  // stepInfoOf resolves parentId + stepId for SSE progress rollup.
  assert.deepEqual(opened.service.coordinator.stepInfoOf(afterR1[0]!.taskId), {
    parentId: parent.taskId,
    stepId: "a",
  });

  // Round 2: fix step B and retry only unfinished steps (b, c), preserving a.
  failStepB = false;
  const retried = opened.service.retryCoordinatedSteps(parent.taskId);
  assert.equal(retried.round, 1);
  assert.deepEqual(retried.retriedSteps, ["b", "c"]);

  const callsBeforeR2 = calls.length;
  for (let i = 0; i < 6; i++) await runner.runOnce();

  const r2Calls = calls.slice(callsBeforeR2);
  assert.equal(r2Calls.some((c) => c.taskId === afterR1[0]!.taskId), false, "completed step a must not re-run");
  assert.equal(r2Calls.some((c) => c.taskId === afterR1[1]!.taskId), true);
  assert.equal(r2Calls.some((c) => c.taskId === afterR1[2]!.taskId), true);

  const finalTask = opened.service.getTask(parent.taskId);
  assert.equal(finalTask.status, "completed");
  const finalText = (finalTask.result as { assistantText?: string } | null)?.assistantText ?? "";
  assert.match(finalText, new RegExp(`OK:${afterR1[0]!.taskId}`));
  assert.match(finalText, new RegExp(`OK:${afterR1[2]!.taskId}`));
});

test("External NotificationChannelHub fans out safely and integrates with MessageOutboxDispatcher", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-notif-"));
  const db = new Database(join(home, "notif.db"));
  migrate(db);
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  const settingsStore = new SettingsStore(home, {});
  const saved = settingsStore.save({
    ...settingsStore.load(),
    notifications: {
      proactiveEnabled: true,
      quietHoursEnabled: false,
      quietHoursStart: "22:00",
      quietHoursEnd: "08:00",
      digestIntervalMinutes: 60,
      webhookUrl: "https://hooks.example.test/timo",
      desktopEnabled: true,
    },
  });
  assert.equal(saved.notifications?.webhookUrl, "https://hooks.example.test/timo");
  assert.equal(saved.notifications?.desktopEnabled, true);

  // Invalid webhook URLs are stripped by normalizeSettings.
  const sanitized = settingsStore.save({
    ...saved,
    notifications: { ...saved.notifications!, webhookUrl: "ftp://invalid.example.test" },
  });
  assert.equal(sanitized.notifications?.webhookUrl, undefined);

  // Restore valid webhook URL for channel dispatch tests.
  settingsStore.save({
    ...sanitized,
    notifications: { ...sanitized.notifications!, webhookUrl: "https://hooks.example.test/timo", desktopEnabled: true },
  });

  const webhookBodies: Array<Record<string, unknown>> = [];
  const desktopCalls: Array<{ file: string; args: string[] }> = [];
  const hubErrors: unknown[] = [];

  const webhook = new WebhookNotificationChannel(settingsStore, {
    fetchFn: async (_url, init) => {
      webhookBodies.push(JSON.parse(String(init.body)));
      return { ok: true, status: 200 };
    },
  });
  const desktop = new DesktopNotificationChannel(settingsStore, {
    platform: "darwin",
    execFileFn: (file, args, _opts, cb) => {
      desktopCalls.push({ file, args });
      cb(null);
    },
  });
  const failingChannel = {
    id: "broken",
    name: "Broken",
    isEnabled: () => true,
    async send() {
      throw new Error("network down");
    },
  };

  const hub = new NotificationChannelHub([webhook, desktop, failingChannel], (err) => hubErrors.push(err));
  const testResults = await hub.testAll();
  assert.equal(testResults.length, 3);
  assert.equal(testResults[0]!.ok, true);
  assert.equal(testResults[1]!.ok, true);
  assert.equal(testResults[2]!.ok, false);
  assert.match(testResults[2]!.error ?? "", /network down/);

  const chatStore = new ChatStore(db);
  const chatBus = new ChatStreamBus();
  const outboxStore = new MessageOutboxStore(db, { settingsStore });
  const dispatcher = new MessageOutboxDispatcher({
    outboxStore,
    chatStore,
    chatBus,
    externalChannels: hub,
  });

  outboxStore.enqueue({
    title: "每日构建完成",
    body: "所有检查均已通过",
    category: "timer_report",
    urgency: "normal",
  });
  const flushed = dispatcher.flush();
  assert.equal(flushed.delivered, 1);

  // Allow microtasks from non-blocking external fan-out to settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(webhookBodies.length, 2); // 1 from testAll + 1 from outbox flush
  assert.equal(webhookBodies[1]!.title, "每日构建完成");
  assert.equal(desktopCalls.length, 2);
  assert.equal(desktopCalls[1]!.file, "osascript");
  assert.equal(hubErrors.length, 1);

  // Non-darwin desktop channel cleanly disables itself.
  const linuxDesktop = new DesktopNotificationChannel(settingsStore, { platform: "linux" });
  assert.equal(linuxDesktop.isEnabled(), false);
});

test("Split HTTP router serves POST /api/notifications/test and POST /api/tasks/:id/retry-steps", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-routes-split-"));
  const config = defaultConfig({}, home);
  const opened = TaskService.open(config);
  t.after(() => {
    opened.service.close();
    rmSync(home, { recursive: true, force: true });
  });

  const router = new Router();
  const hub = new NotificationChannelHub([]);
  registerApi(router, {
    service: opened.service,
    ledger: new EventLedger(opened.db),
    bus: new TypedEventBus(),
    startedAt: new Date().toISOString(),
    t3Configured: false,
    externalChannels: hub,
  });

  const listener = await startListener({ router, target: { host: "127.0.0.1", port: 0 } });
  t.after(async () => {
    await listener.close();
  });

  const notifRes = await fetch(`http://127.0.0.1:${listener.port}/api/notifications/test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(notifRes.status, 200);
  assert.deepEqual(await notifRes.json(), { results: [] });

  const retryStepsRes = await fetch(`http://127.0.0.1:${listener.port}/api/tasks/missing/retry-steps`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(retryStepsRes.status, 404);
});
