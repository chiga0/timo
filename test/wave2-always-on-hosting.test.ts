import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { Database } from "../src/store/database.js";
import { migrate } from "../src/store/migrations.js";
import { backupTimoHome, restoreTimoHome } from "../src/store/backup.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { TaskStore } from "../src/store/tasks.js";
import { ArtifactStore } from "../src/store/artifacts.js";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { SettingsStore } from "../src/settings.js";
import {
  formatWebhookBody,
  NotificationChannelHub,
  NotificationDeliveryStore,
  WebhookNotificationChannel,
} from "../src/always-on/notification-channels.js";

test("Execution location boundary parks local_only tasks while offline and resumes when local host returns", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-wave2-loc-"));
  const config = defaultConfig({}, home);
  const opened = TaskService.open(config);
  t.after(() => {
    opened.service.close();
    rmSync(home, { recursive: true, force: true });
  });

  const spawned: string[] = [];
  const executors = new ExecutorRegistry();
  executors.register({
    id: "fake",
    async probe() {
      return { id: "fake", kind: "cli", available: true, capabilities: {} };
    },
    async spawn(req) {
      spawned.push(req.taskId);
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "done" };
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

  let localOnline = false;
  const runner = new TaskRunner({
    store: new TaskStore(opened.db),
    service: opened.service,
    bus: opened.bus,
    writer: opened.writer,
    artifacts: ArtifactStore.create(home),
    t3: null,
    executors,
    watchdog: null,
    localHostOnline: () => localOnline,
    clientFactory: async () => {
      throw new Error("unexpected T3");
    },
    pollIntervalMs: 10,
    waitTimeoutMs: 10,
    runDeadlineMs: 0,
    log() {},
  });

  const localTask = opened.service.createTask({
    requestId: "loc-local-1",
    kind: "review",
    executionLocation: "local_only",
    requestText: "仅限本机的分析",
    executorId: "fake",
  });
  const remoteTask = opened.service.createTask({
    requestId: "loc-remote-1",
    kind: "review",
    executionLocation: "remote_allowed",
    requestText: "允许远端运行的分析",
    executorId: "fake",
  });

  await runner.runOnce();

  const localDetail = opened.service.getTask(localTask.taskId);
  assert.equal(localDetail.status, "waiting");
  assert.equal(localDetail.waitingReason, "waiting_local_host");
  assert.match(localDetail.progress?.current ?? "", /等待本机上线/);
  assert.equal(opened.service.getTask(remoteTask.taskId).status, "completed");
  assert.equal(opened.service.listInbox().length, 0);
  assert.deepEqual(spawned, [remoteTask.taskId]);

  // Once local host returns online, local_only task resumes and completes automatically.
  localOnline = true;
  await runner.runOnce();
  assert.equal(opened.service.getTask(localTask.taskId).status, "completed");
  assert.deepEqual(spawned, [remoteTask.taskId, localTask.taskId]);
});

test("Online backup excludes credentials by default, detects tampering, and restores cleanly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "timo-wave2-backup-"));
  const home = join(root, "home");
  const backupDir = join(root, "backup");
  const restoreHome = join(root, "restored");
  mkdirSync(home, { recursive: true });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const config = defaultConfig({}, home);
  const opened = TaskService.open(config);
  const task = opened.service.createTask({
    requestId: "backup-task-1",
    kind: "assistant_chat",
    requestText: "验证备份恢复保留任务",
  });
  const settings = new SettingsStore(home, {});
  settings.save({ ...settings.load(), workspaceRules: "keep-me-safe" });
  settings.setCredential("TEST_SECRET", "super-secret-value");

  // Online backup while TaskService DB handle is open in WAL mode.
  const backed = backupTimoHome(home, backupDir);
  opened.service.close();

  assert.equal(backed.manifest.includeCredentials, false);
  assert.equal(existsSync(join(backupDir, "credentials.json")), false);
  assert.equal(existsSync(join(backupDir, "settings.json")), true);
  assert.equal(existsSync(join(backupDir, "timo.sqlite")), true);

  // Restore into fresh TIMO_HOME succeeds and preserves tasks + settings.
  const restored = restoreTimoHome(backupDir, restoreHome);
  assert.ok(restored.restoredFiles.includes("timo.sqlite"));
  const reopened = TaskService.open(defaultConfig({}, restoreHome));
  assert.equal(reopened.service.getTask(task.taskId).taskId, task.taskId);
  assert.equal(new SettingsStore(restoreHome, {}).load().workspaceRules, "keep-me-safe");
  reopened.service.close();

  // Tampering a backed-up file causes SHA-256 verification to reject restore.
  writeFileSync(join(backupDir, "settings.json"), '{"tampered":true}', "utf8");
  assert.throws(
    () => restoreTimoHome(backupDir, join(root, "tampered-target")),
    /SHA-256 不匹配/,
  );

  // Explicit --include-credentials includes credentials.json when requested.
  const backupWithCreds = join(root, "backup-creds");
  backupTimoHome(home, backupWithCreds, { includeCredentials: true });
  assert.equal(existsSync(join(backupWithCreds, "credentials.json")), true);
  assert.match(readFileSync(join(backupWithCreds, "credentials.json"), "utf8"), /super-secret-value/);
});

test("NotificationDeliveryStore enforces idempotent delivery, supports IM formats, and retries failures", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-wave2-notif-"));
  const db = new Database(join(home, "notif.db"));
  migrate(db);
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  const settingsStore = new SettingsStore(home, {});
  settingsStore.save({
    ...settingsStore.load(),
    notifications: {
      proactiveEnabled: true,
      quietHoursEnabled: false,
      quietHoursStart: "22:00",
      quietHoursEnd: "08:00",
      digestIntervalMinutes: 60,
      webhookUrl: "https://im.example.test/hook",
      webhookFormat: "feishu",
      timoPublicUrl: "https://timo.internal.test/",
    },
  });

  // Check IM payload formatters & verify zero approval tokens leak.
  const samplePayload = {
    title: "PR 检查通过",
    body: "可查看详情",
    category: "proactive_update" as const,
    urgency: "normal" as const,
    taskId: "task-123",
    sentAt: "2026-12-15T08:00:00.000Z",
  };
  const feishuBody = formatWebhookBody("feishu", samplePayload, "https://timo.internal.test/");
  assert.equal(feishuBody.msg_type, "text");
  assert.match(JSON.stringify(feishuBody), /https:\/\/timo\.internal\.test\/#\/tasks\/task-123/);
  assert.doesNotMatch(JSON.stringify(feishuBody), /approve|token=/i);

  const dingBody = formatWebhookBody("dingtalk", samplePayload);
  assert.equal(dingBody.msgtype, "markdown");
  const slackBody = formatWebhookBody("slack", samplePayload);
  assert.ok(typeof slackBody.text === "string");

  let shouldFail = true;
  let sendCount = 0;
  const deliveryStore = new NotificationDeliveryStore(db);
  const webhook = new WebhookNotificationChannel(settingsStore, {
    fetchFn: async () => {
      sendCount++;
      if (shouldFail) return { ok: false, status: 503 };
      return { ok: true, status: 200 };
    },
  });
  const hub = new NotificationChannelHub([webhook], () => {}, deliveryStore);

  // First dispatch fails and records failed receipt.
  await hub.dispatch({ ...samplePayload, deliveryKey: "outbox:m1" });
  assert.equal(sendCount, 1);
  assert.equal(deliveryStore.get("outbox:m1:webhook")?.status, "failed");

  // Retry succeeds and marks delivery sent.
  shouldFail = false;
  const retryRes = await hub.retryFailed();
  assert.deepEqual(retryRes, { retried: 1, succeeded: 1, failed: 0 });
  assert.equal(deliveryStore.get("outbox:m1:webhook")?.status, "sent");
  assert.equal(deliveryStore.get("outbox:m1:webhook")?.attempts, 2);

  // Re-dispatching the same deliveryKey is a no-op (idempotent).
  await hub.dispatch({ ...samplePayload, deliveryKey: "outbox:m1" });
  assert.equal(sendCount, 2);
});
