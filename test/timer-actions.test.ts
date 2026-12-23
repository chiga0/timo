import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { EventInboxStore } from "../src/always-on/event-inbox.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { ProactiveEventRunner } from "../src/always-on/proactive-runner.js";
import { TimerStore } from "../src/always-on/timers.js";
import { defaultConfig } from "../src/config.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { MemoryStore } from "../src/memory/store.js";
import { TaskService } from "../src/service/task-service.js";
import { migrate } from "../src/store/migrations.js";
import { SettingsStore } from "../src/settings.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";

test("a restart catches up one latest reminder and equivalent schedules cannot create duplicates", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-timer-restart-"));
  const config = defaultConfig({}, home);
  const before = TaskService.open(config);
  const now = new Date();
  const initial = new Date(now);
  initial.setDate(initial.getDate() - 4);
  const cronExpr = now.getMinutes() + " " + now.getHours() + " * * *";
  const input = { kind: "schedule", action: "reminder", name: "test", prompt: "提醒", missedRunPolicy: { strategy: "latest" }, cronExpr } as const;
  const saved = new TimerStore(before.db).create({ ...input, now: initial.toISOString() });
  before.service.close();
  const { service, db } = TaskService.open(config);
  try {
    const timers = new TimerStore(db);
    const eventInbox = new EventInboxStore(db);
    const chatStore = new ChatStore(db);
    const messageOutbox = new MessageOutboxStore(db);
    const outboxDispatcher = new MessageOutboxDispatcher({ chatStore, chatBus: new ChatStreamBus(), outboxStore: messageOutbox });
    const runner = new ProactiveEventRunner({ home, service, eventInbox, chatStore, messageOutbox, outboxDispatcher, executors: new ExecutorRegistry() });
    const fired = timers.fireTimer(saved.timerId, eventInbox, now)!;
    assert.equal(fired.timer.runCount, 1);
    assert.equal(timers.fireTimer(saved.timerId, eventInbox, now), null);
    const event = eventInbox.get(fired.eventId)!;
    await runner.handleBatch([event]);
    await runner.handleBatch([event]);
    assert.equal(chatStore.list(10).length, 1);
    assert.equal(timers.create({ ...input, cronExpr: "0" + cronExpr.replace(" ", "  ") }).timerId, saved.timerId);
    assert.throws(() => timers.create({ ...input, missedRunPolicy: { strategy: "skip" } }), /策略/);
    timers.update(saved.timerId, { enabled: false });
    assert.throws(() => timers.create(input), /暂停/);
    timers.update(saved.timerId, { enabled: true });
    const second = timers.create({ ...input, cronExpr: ((now.getMinutes() + 1) % 60) + " " + now.getHours() + " * * *" });
    assert.throws(() => timers.update(second.timerId, { cronExpr }), /已安排/);
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "timo-timer-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  const chatStore = new ChatStore(db);
  const timers = new TimerStore(db);
  const eventInbox = new EventInboxStore(db);
  const settingsStore = new SettingsStore(home);
  const memoryStore = new MemoryStore(home, db);
  const messageOutbox = new MessageOutboxStore(db, { settingsStore, memoryStore });
  const chatBus = new ChatStreamBus();
  const outboxDispatcher = new MessageOutboxDispatcher({ chatStore, chatBus, outboxStore: messageOutbox, memoryStore });
  const executors = new ExecutorRegistry();
  const gateway = new CapabilityMcpGateway({ service });
  registerChiefTools(gateway, { service, timerStore: timers, messageOutbox, settingsStore, memoryStore, chatStore, chatBus });
  const runner = new ProactiveEventRunner({
    home, service, eventInbox, executors, settingsStore, memoryStore, messageOutbox, outboxDispatcher, chatStore, mcpGateway: gateway,
  });
  const fire = (id: string) => eventInbox.get(timers.fireTimer(id, eventInbox, new Date(), { force: true })!.eventId)!;
  return { db, service, chatStore, timers, eventInbox, messageOutbox, settingsStore, memoryStore, outboxDispatcher, executors, gateway, runner, fire,
    async close() {
      await gateway.close();
      service.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function call(url: string, tool: string, args: Record<string, unknown>) {
  const result = await fetch(url + "/call", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, args }),
  });
  return result.json() as Promise<{ isError?: boolean; data: { timer: { timerId: string }; message?: string } }>;
}

test("the chief schedules plain reminders without an executor and uses the assistant only for delegated work", async () => {
  const app = fixture();
  try {
    await app.gateway.start();
    const sessionId = app.chatStore.defaultSessionId();
    const token = app.gateway.issueChiefToken({ sessionId, executorId: "fixture" });
    const input = { kind: "followup", name: "任意提醒", delayMinutes: 5, prompt: "带好证件" };
    assert.equal((await call(token.url, "timo_set_timer", { ...input, dailyBriefing: "work" })).isError, true);
    assert.equal((await call(token.url, "timo_set_timer", { ...input, action: "unknown" })).isError, true);
    const reminder = await call(token.url, "timo_set_timer", { ...input, action: "reminder" });
    const event = app.fire(reminder.data.timer.timerId);
    await app.runner.handleBatch([event]);
    await app.runner.handleBatch([event]);
    assert.deepEqual(app.chatStore.list().map(m => m.content), ["**提醒**\n\n带好证件"]);
    assert.equal(app.service.listTasks().length, 0);
    let count = 0;
    app.executors.register({
      id: "fixture",
      async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req) {
        count++;
        assert.match(req.prompt, /核对进度/);
        const result = await call(req.mcpGatewayUrl!, "timo_outbox_send", { title: "检查", body: "已核对" });
        assert.ok(!result.isError);
        await call(req.mcpGatewayUrl!, "timo_outbox_send", { title: "重复", body: "不应重复" });
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "尾文" };
      },
      async resume() { throw new Error("unexpected resume"); },
      async steer() { return { accepted: false }; },
      async interrupt() { return { interrupted: true }; },
    });
    const assistant = await call(token.url, "timo_set_timer", { ...input, prompt: "核对进度", action: "assistant" });
    const work = app.fire(assistant.data.timer.timerId);
    await app.runner.handleBatch([work]);
    await app.runner.handleBatch([work]);
    assert.equal(count, 1);
    assert.deepEqual(app.chatStore.list().map(m => m.content), ["**提醒**\n\n带好证件", "**检查**\n\n已核对"]);
    assert.equal(app.messageOutbox.get("out-timer-" + work.eventId)?.category, "timer_report");
  } finally { await app.close(); }
});

test("repeated assignments keep user constraints without mixing delivery history or unrelated task text", async () => {
  const app = fixture();
  try {
    await app.gateway.start();
    app.memoryStore.write({ category: "instructions", title: "偏好", content: "使用本地时间" });
    app.memoryStore.appendPastReport({ summary: "上一份报告的内部摘要" });
    app.service.createTask({ kind: "review", requestId: "other", requestText: "无关工作进展" });
    const prompt = "仅输出编号的小写形式。\n编号为 VX-419。不要使用工具。";
    const timer = app.timers.create({ kind: "schedule", name: "样本周期", action: "assistant",
      executorId: "fixture", intervalMs: 60_000, prompt });
    const prompts: string[] = [];
    app.executors.register({
      id: "fixture",
      async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req, emit) {
        prompts.push(req.prompt);
        emit({ seq: 1, runId: req.runId, taskId: req.taskId, at: Date.now(), type: "text_delta", summary: "过程说明" });
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "vx-419" };
      },
      async resume() { throw new Error("unexpected resume"); },
      async steer() { return { accepted: false }; },
      async interrupt() { return { interrupted: true }; },
    });
    for (let i = 1; i <= 2; i++) {
      const event = app.fire(timer.timerId);
      assert.equal(app.timers.get(timer.timerId)?.runCount, i);
      await app.runner.handleBatch([event]);
      await app.runner.handleBatch([event]);
      assert.equal(app.messageOutbox.get("out-timer-" + event.eventId)?.body, "vx-419");
      // History deduplicates identical summaries. Each occurrence still owns its own receipt.
      assert.equal(app.memoryStore.read("past_reports")!.content.match(/vx-419/g)?.length, 1);
      assert.equal(app.messageOutbox.list().filter(r => r.status === "sent").length, i);
    }
    assert.equal(prompts.length, 2);
    for (const text of prompts) {
      assert.ok(text.endsWith(prompt));
      assert.match(text, /使用本地时间/);
      assert.doesNotMatch(text, /样本周期|上一份报告的内部摘要|无关工作进展|runCount|timerId|avoid repeating|vx-419/);
    }
    assert.match(app.memoryStore.buildIndexPromptSection(), /上一份报告的内部摘要/);
    assert.deepEqual(app.chatStore.list().map(m => m.content), Array(2).fill("**定时跟进：样本周期**\n\nvx-419"));
  } finally { await app.close(); }
});

test("scheduled delegation binds the triggering assignment, never the latest chat or a fabricated tool field", async () => {
  const app = fixture();
  try {
    await app.gateway.start();
    const prompt = "只读核验订货明细，保留原始单位。";
    app.chatStore.append({ role: "user", content: "无关聊天" });
    app.settingsStore.save({ assistant: { teamExecutors: ["pi", "opencode", "codex"] } });
    const args = { mode: "review", reviewPreset: "deliberation", useCurrentMessage: true };
    const standalone = app.gateway.issueChiefToken({ sessionId: app.chatStore.defaultSessionId() });
    assert.equal((await call(standalone.url, "timo_delegate_task", args)).isError, true);
    app.executors.register({
      id: "fixture",
      async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req) {
        assert.match(req.prompt, /useCurrentMessage/);
        for (let i = 0; i < 2; i++) {
          const r = await call(req.mcpGatewayUrl!, "timo_delegate_task", i ? args : { ...args, currentMessage: "伪造的交办" });
          assert.ok(!r.isError);
        }
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "[NO_OP]" };
      },
      async resume() { throw new Error("unexpected resume"); },
      async steer() { return { accepted: false }; },
      async interrupt() { return { interrupted: true }; },
    });
    const timer = app.timers.create({ kind: "schedule", name: "独立核验", action: "assistant",
      executorId: "fixture", intervalMs: 60_000, prompt });
    await app.runner.handleBatch([app.fire(timer.timerId)]);
    assert.equal(app.service.listTasks().length, 1);
    const id = app.service.listTasks()[0]!.taskId;
    assert.equal(app.service.getTask(id).requestText, prompt);
    assert.deepEqual(app.service.coordinator.children(id).map(s => s.executorId),
      ["pi", "opencode", "pi", "opencode", "pi", "codex"]);
    assert.deepEqual(app.chatStore.list().map(m => m.content), ["无关聊天", prompt]);
  } finally { await app.close(); }
});

test("a final NO_OP suppresses commentary and a stream-only result still reaches the chat", async () => {
  const app = fixture();
  try {
    await app.gateway.start();
    let calls = 0;
    app.executors.register({
      id: "fixture",
      async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req, emit) {
        const silent = calls++ === 0;
        emit({ seq: 1, runId: req.runId, taskId: req.taskId, at: Date.now(), type: "text_delta",
          summary: silent ? "正在检查" : "已有变化" });
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: silent ? "[NO_OP]" : "" };
      },
      async resume() { throw new Error("unexpected resume"); },
      async steer() { return { accepted: false }; },
      async interrupt() { return { interrupted: true }; },
    });
    const timer = app.timers.create({ kind: "schedule", name: "条件", action: "assistant",
      executorId: "fixture", intervalMs: 60_000, prompt: "仅在变化时通知" });
    assert.equal((await app.runner.handleBatch([app.fire(timer.timerId)])).outcome, "stay_quiet");
    assert.equal(app.messageOutbox.list().length, 0);
    await app.runner.handleBatch([app.fire(timer.timerId)]);
    assert.deepEqual(app.messageOutbox.list().map(r => r.body), ["已有变化"]);
  } finally { await app.close(); }
});

test("quiet reminders, stopped events and deleted sessions cannot be redirected to another session", async () => {
  const app = fixture();
  try {
    const sessionId = app.chatStore.defaultSessionId();
    const other = app.chatStore.createSession("其他");
    const timer = app.timers.create({ kind: "schedule", cronExpr: "0 9 * * *", action: "reminder", name: "任意提醒", prompt: "带好证件" });
    assert.equal(timer.sessionId, sessionId);
    const queued = app.fire(timer.timerId);
    app.timers.update(timer.timerId, { enabled: false });
    app.timers.update(timer.timerId, { enabled: true });
    assert.equal((await app.runner.handleBatch([queued])).outcome, "stay_quiet");
    const hour = new Date().getHours();
    const hh = (offset: number) => String((hour + offset + 24) % 24).padStart(2, "0") + ":00";
    app.settingsStore.save({ notifications: { quietHoursEnabled: true, quietHoursStart: hh(-1), quietHoursEnd: hh(2) } });
    const deferred = await app.runner.handleBatch([app.fire(timer.timerId)]);
    assert.equal(app.messageOutbox.get(deferred.outboxId!)?.status, "deferred_quiet");
    const waiting = app.fire(timer.timerId);
    app.chatStore.deleteSession(sessionId);
    assert.equal((await app.runner.handleBatch([waiting])).outcome, "stay_quiet");
    assert.equal(app.timers.get(timer.timerId)?.enabled, false);
    assert.throws(() => app.timers.update(timer.timerId, { enabled: true }), /已删除/);
    assert.equal(app.messageOutbox.get(deferred.outboxId!)?.status, "suppressed");
    assert.equal(app.outboxDispatcher.flush(new Date(), { forceAll: true }).delivered, 0);
    assert.equal(app.chatStore.list(10, other.sessionId).length, 0);
  } finally { await app.close(); }
});

test("upgrade pauses retired schedules and suppresses their pending events and reports without converting them to assistant calls", async () => {
  const app = fixture();
  try {
    const appliedMigrations = (app.db.raw.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: string }>).map((r) => r.id);
    assert.equal(appliedMigrations.includes("daily-briefings"), false);
    const timerCols = new Set((app.db.raw.prepare("PRAGMA table_info(timers)").all() as Array<{ name: string }>).map((c) => c.name));
    assert.equal(timerCols.has("timer_action"), true);
    assert.equal(timerCols.has("daily_briefing"), false);
    assert.equal(timerCols.has("city"), false);

    const old = app.timers.create({ kind: "schedule", cronExpr: "0 10 * * *", name: "原计划", prompt: "旧指令" });
    const generic = app.timers.create({ kind: "schedule", cronExpr: "0 8 * * *", name: "普通", prompt: "普通交办" });
    const event = app.fire(old.timerId);
    const out = app.messageOutbox.enqueue({
      timerEventId: event.eventId, category: "timer_report", title: "旧报告", body: "待发", dedupeKey: "event-message:briefing:" + event.eventId,
    });
    app.db.exec(`
      ALTER TABLE timers DROP COLUMN timer_action;
      ALTER TABLE timers ADD COLUMN daily_briefing TEXT;
      ALTER TABLE timers ADD COLUMN city TEXT;
      UPDATE timers SET daily_briefing='work' WHERE name='原计划';
      UPDATE event_inbox SET payload_json=json_set(payload_json, '$.dailyBriefing', 'work');
      DELETE FROM schema_migrations WHERE id='generic-timer-actions';
    `);
    assert.deepEqual(migrate(app.db).applied, ["generic-timer-actions"]);
    assert.equal(app.timers.get(old.timerId)?.enabled, false);
    assert.equal(app.timers.get(old.timerId)?.legacyPaused, true);
    assert.equal(app.timers.get(old.timerId)?.prompt, "旧指令");
    assert.equal(app.timers.get(generic.timerId)?.enabled, true);
    assert.equal(app.timers.fireTimer(old.timerId, app.eventInbox, new Date(), { force: true }), null);
    assert.throws(() => app.timers.update(old.timerId, { enabled: true }), /重新安排/);
    assert.equal(app.eventInbox.get(event.eventId)?.status, "done");
    assert.equal(app.messageOutbox.get(out.message.outboxId)?.status, "suppressed");
    assert.equal((await app.runner.handleBatch([app.eventInbox.get(event.eventId)!])).outcome, "stay_quiet");
    assert.equal(app.timers.cancel(old.timerId), true);
  } finally { await app.close(); }
});

test("an assistant receives the complete instruction and cancellation blocks both explicit and trailing reports", async () => {
  const app = fixture();
  try {
    await app.gateway.start();
    const timer = app.timers.create({
      name: "检查", action: "assistant", kind: "schedule", cronExpr: "0 10 * * *",
      executorId: "fixture", prompt: "核对资料".repeat(1100) + "仅汇报，不得提交变更",
    });
    app.executors.register({
      id: "fixture",
      async probe() { return { id: "fixture", kind: "cli", available: true, capabilities: {} }; },
      async spawn(req) {
        assert.match(req.prompt, /仅汇报，不得提交变更/);
        app.timers.cancel(timer.timerId);
        const result = await call(req.mcpGatewayUrl!, "timo_outbox_send", { title: "已取消", body: "未发送" });
        assert.equal(result.isError, true);
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "未发送" };
      },
      async resume() { throw new Error("unexpected resume"); },
      async steer() { return { accepted: false }; },
      async interrupt() { return { interrupted: true }; },
    });
    const result = await app.runner.handleBatch([app.fire(timer.timerId)]);
    assert.equal(result.outcome, "stay_quiet");
    assert.equal(app.messageOutbox.list().length, 0);
    assert.equal(app.chatStore.list().length, 0);
  } finally { await app.close(); }
});
