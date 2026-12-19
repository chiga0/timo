import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { weatherBriefing } from "../src/always-on/daily-briefings.js";
import { EventInboxStore } from "../src/always-on/event-inbox.js";
import { MessageOutboxDispatcher, MessageOutboxStore } from "../src/always-on/message-outbox.js";
import { ProactiveEventRunner } from "../src/always-on/proactive-runner.js";
import { TimerStore } from "../src/always-on/timers.js";
import { defaultConfig } from "../src/config.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { TaskService } from "../src/service/task-service.js";
import { SettingsStore } from "../src/settings.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";

test("chief schedules two daily briefings, rejects an unspecified city and sends once per occurrence without a Task", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-brief-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  const gateway = new CapabilityMcpGateway({ service });
  try {
    const timers = new TimerStore(db);
    const chatStore = new ChatStore(db);
    const chatBus = new ChatStreamBus();
    const sessionId = chatStore.defaultSessionId();
    registerChiefTools(gateway, { service, timerStore: timers, chatStore, chatBus });
    await gateway.start();
    const token = gateway.issueChiefToken({ sessionId, executorId: "fixture" });
    const schedule = async (dailyBriefing: "work" | "weather", city?: string) => {
      const args = {
        kind: "schedule", name: dailyBriefing, dailyBriefing, city, prompt: "private prompt",
        cronExpr: dailyBriefing === "work" ? "30 10 * * *" : "0 10 * * *",
      };
      const response = await fetch(`${token.url}/call`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "timo_set_timer", args }),
      });
      return response.json() as Promise<{ isError?: boolean; data: { timer?: { timerId: string }; message?: string } }>;
    };
    assert.match((await schedule("weather")).data.message!, /城市/);
    assert.equal(timers.list().length, 0);
    const weather = await schedule("weather", "上海");
    assert.equal((await schedule("weather", "上海")).data.timer?.timerId, weather.data.timer?.timerId);
    assert.equal((await schedule("weather", "上海市")).data.timer?.timerId, weather.data.timer?.timerId);
    await schedule("work");
    assert.equal(timers.list().length, 2);
    const eventInbox = new EventInboxStore(db);
    const messageOutbox = new MessageOutboxStore(db, {});
    const outboxDispatcher = new MessageOutboxDispatcher({ chatStore, chatBus, outboxStore: messageOutbox });
    const requests: string[] = [];
    const runner = new ProactiveEventRunner({
      home, service, eventInbox, chatStore, messageOutbox, outboxDispatcher, executors: new ExecutorRegistry(),
      weatherFetch: async (url) => {
        requests.push(String(url));
        if (requests.length === 1) return Response.json({ results: [{ name: "上海", latitude: 31, longitude: 121 }] });
        return Response.json({
          timezone: "UTC",
          daily: { time: [new Date().toISOString().slice(0, 10)], temperature_2m_min: [0], temperature_2m_max: [12], precipitation_probability_max: [0] },
        });
      },
    });
    for (const timer of timers.list()) {
      const due = new Date(timer.nextRunAt);
      assert.equal(due.getHours(), 10);
      assert.equal(due.getMinutes(), timer.dailyBriefing === "work" ? 30 : 0);
      const fired = timers.fireTimer(timer.timerId, eventInbox, due)!;
      const event = eventInbox.list().find(e => e.eventId === fired.eventId)!;
      await runner.handleBatch([event]);
      await runner.handleBatch([event]);
    }
    assert.throws(() => timers.update(weather.data.timer!.timerId, { cronExpr: "* * * * *" }), /固定时刻/);
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[0]!).searchParams.get("name"), "上海");
    assert.ok(requests.every(url => !url.includes("private") && !url.includes(sessionId)));
    const messages = chatStore.list(10);
    assert.equal(messages.length, 2);
    assert.ok(messages.every(m => m.sessionId === sessionId));
    const text = messages.map(m => m.content).join("\n");
    assert.match(text, /0–12 °C，最高降水概率 0%/);
    assert.match(text, /暂无可汇总的任务/);
    assert.equal(service.listTasks().length, 0);
    assert.equal(service.listInbox().length, 0);
  } finally {
    await gateway.close();
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("weather data cannot be invented for ambiguous locations, provider errors or stale forecasts", async () => {
  const place = { name: "Springfield", latitude: 40, longitude: -89 };
  const ambiguous = await weatherBriefing(place.name, async () => Response.json({ results: [place, place] }));
  assert.match(ambiguous, /无法唯一确定/);
  const mismatch = await weatherBriefing("Springfield, Illinois", async url => {
    assert.equal(new URL(String(url)).searchParams.get("language"), "en");
    return Response.json({ results: [{ ...place, admin1: "Missouri" }] });
  });
  assert.match(mismatch, /无法唯一确定/);
  const unavailable = await weatherBriefing(place.name, async () => new Response(null, { status: 503 }));
  assert.match(unavailable, /暂时无法/);
  const stale = await weatherBriefing(place.name, async url =>
    String(url).includes("geocoding") ? Response.json({ results: [place] }) :
      Response.json({ timezone: "UTC", daily: { time: ["2020-01-01"], temperature_2m_min: [1], temperature_2m_max: [21] } }),
  );
  assert.match(stale, /暂时无法/);
  assert.doesNotMatch(stale, /°C/);
});

test("briefings stay in their original session and deletion stops pending and in-flight reports only", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-brief-delete-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  try {
    const chatStore = new ChatStore(db);
    const timers = new TimerStore(db);
    const eventInbox = new EventInboxStore(db);
    const messageOutbox = new MessageOutboxStore(db);
    const sessionId = chatStore.createSession("简报").sessionId;
    const input = { kind: "schedule", name: "简报", prompt: "每日", cronExpr: "0 10 * * *" } as const;
    const work = timers.create({ ...input, dailyBriefing: "work" });
    assert.equal(work.sessionId, sessionId);
    const other = chatStore.createSession("另一个话题");
    const weather = timers.create({ ...input, sessionId, dailyBriefing: "weather", city: "上海" });
    const ordinary = timers.create({ ...input, sessionId });
    const runner = new ProactiveEventRunner({
      home, service, eventInbox, chatStore, messageOutbox, executors: new ExecutorRegistry(),
      weatherFetch: async () => {
        chatStore.deleteSession(sessionId);
        return new Response(null, { status: 503 });
      },
    });
    const fire = (timerId: string) => {
      const fired = timers.fireTimer(timerId, eventInbox, new Date(), { force: true })!;
      return eventInbox.list().find(e => e.eventId === fired.eventId)!;
    };
    const workEvent = fire(work.timerId);
    const pending = await runner.handleBatch([workEvent]);
    assert.equal(messageOutbox.get(pending.outboxId!)?.targetSessionId, sessionId);
    messageOutbox.enqueue({ targetSessionId: sessionId, category: "timer_report", title: "普通跟进", body: "保留" });
    assert.equal((await runner.handleBatch([fire(weather.timerId)])).outcome, "stay_quiet");
    assert.equal((await runner.handleBatch([workEvent])).outcome, "stay_quiet");
    assert.equal(messageOutbox.get(pending.outboxId!)?.status, "suppressed");
    assert.equal(timers.get(work.timerId)?.enabled, false);
    assert.equal(timers.get(weather.timerId)?.enabled, false);
    assert.equal(timers.get(ordinary.timerId)?.enabled, true);
    assert.throws(() => timers.update(work.timerId, { enabled: true }), /已删除/);
    assert.throws(() => timers.create({ ...input, sessionId, dailyBriefing: "work" }), /已删除/);
    assert.equal(timers.fireTimer(work.timerId, eventInbox, new Date(), { force: true }), null);
    const dispatcher = new MessageOutboxDispatcher({ chatStore, chatBus: new ChatStreamBus(), outboxStore: messageOutbox });
    assert.equal(dispatcher.flush(new Date(), { forceAll: true }).delivered, 1);
    assert.deepEqual(chatStore.list(10, other.sessionId).map(m => m.content), ["**普通跟进**\n\n保留"]);
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a restart catches up one latest briefing and equivalent schedules cannot create duplicates", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-brief-restart-"));
  const config = defaultConfig({}, home);
  const before = TaskService.open(config);
  const now = new Date();
  const initial = new Date(now);
  initial.setDate(initial.getDate() - 4);
  const cronExpr = now.getMinutes() + " " + now.getHours() + " * * *";
  const input = { kind: "schedule", dailyBriefing: "work", name: "工作", prompt: "工作", cronExpr } as const;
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

test("stopping a briefing discards pending lookups, in-flight responses and queued reports", async () => {
  const home = mkdtempSync(join(tmpdir(), "timo-brief-stop-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  try {
    const timers = new TimerStore(db);
    const eventInbox = new EventInboxStore(db);
    const messageOutbox = new MessageOutboxStore(db);
    const chatStore = new ChatStore(db);
    const input = { kind: "schedule", name: "简报", prompt: "每日", cronExpr: "0 10 * * *" } as const;
    const work = timers.create({ ...input, dailyBriefing: "work" });
    const weather = timers.create({ ...input, dailyBriefing: "weather", city: "上海" });
    const settingsStore = new SettingsStore(home);
    let lookups = 0;
    const runner = new ProactiveEventRunner({
      home, service, eventInbox, chatStore, messageOutbox, executors: new ExecutorRegistry(),
      settingsStore,
      weatherFetch: async () => {
        lookups++;
        if (lookups === 1) settingsStore.save({ notifications: { proactiveEnabled: false } });
        else timers.cancel(weather.timerId);
        return Response.json({ results: [{ name: "上海", latitude: 31, longitude: 121 }] });
      },
    });
    const fire = (timerId: string) => eventInbox.get(timers.fireTimer(timerId, eventInbox, new Date(), { force: true })!.eventId)!;
    const queued = fire(weather.timerId);
    timers.update(weather.timerId, { enabled: false });
    timers.update(weather.timerId, { enabled: true });
    assert.equal((await runner.handleBatch([queued])).outcome, "stay_quiet");
    assert.equal(lookups, 0);
    assert.equal((await runner.handleBatch([fire(weather.timerId)])).outcome, "stay_quiet");
    assert.equal(lookups, 1);
    settingsStore.save({ notifications: { proactiveEnabled: true } });
    assert.equal((await runner.handleBatch([fire(weather.timerId)])).outcome, "stay_quiet");
    assert.equal(lookups, 2);
    const pending = await runner.handleBatch([fire(work.timerId)]);
    timers.delete(work.timerId);
    assert.equal(messageOutbox.get(pending.outboxId!)?.status, "suppressed");
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the forecast date follows the city timezone across the date line, including missing rain data", async () => {
  for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: timezone });
    const report = await weatherBriefing("Island", async url => String(url).includes("geocoding")
      ? Response.json({ results: [{ name: "Island", latitude: 0, longitude: 0 }] })
      : Response.json({ timezone, daily: { time: [today], temperature_2m_min: [0], temperature_2m_max: [1] } }));
    assert.ok(report.includes(today));
    assert.match(report, /暂无降水概率数据/);
  }
});
