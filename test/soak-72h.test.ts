import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { defaultConfig } from "../src/config.js";
import { TaskService } from "../src/service/task-service.js";
import { TimerStore } from "../src/always-on/timers.js";
import { ChatStore } from "../src/store/chat.js";
import { EventLedger } from "../src/events/ledger.js";
import { setTimeout as sleep } from "node:timers/promises";

const script = resolve("scripts/soak-72h.mjs");
const invoke = promisify(execFile);
const minute = 60_000;
const first = Date.parse("2026-01-01T00:00:00Z");
const started = new Date(first).toISOString();
const entry = (i: number) => ({ at: first + i * minute, health: 200, tasks: 200, started, failed: [] });

test("72h requires both elapsed time and full coverage, retaining failures after recovery", async () => {
  const { advance } = await import(pathToFileURL(script).href);
  let state = advance({}, entry(0));
  for (let i = 1; i < 4320; i++) state = advance(state, entry(i));
  assert.equal(state.status, "running");
  assert.equal(advance(state, { ...entry(4320), at: entry(4320).at - 1 }).status, "running");
  assert.equal(advance(state, entry(4320)).status, "passed");
  assert.equal(advance(state, { ...entry(4320), tasks: 503 }).status, "failed");
  assert.throws(() => advance(state, entry(12)), /时钟/);

  let gap = advance(advance({}, entry(0)), entry(3));
  assert.equal(gap.gaps, 1);
  gap = advance(gap, { ...entry(4), started: new Date(first + minute).toISOString(), failed: ["one"] });
  gap = advance(gap, { ...entry(5), started: undefined, health: "超时", failed: ["one"] });
  assert.equal(gap.restarts, 1);
  assert.equal(gap.requestErrors, 1);
  assert.deepEqual(gap.failedIds, ["one"]);
  assert.equal(advance(gap, entry(4320)).status, "failed");
});

test("watch keeps the original minute boundary on early wakeup and never waits past the deadline", async () => {
  const { nextProbeAt, advance } = await import(pathToFileURL(script).href);
  const state = { startMs: first, lastMs: first + 20 * minute + 2, deadlineMs: first + 4320 * minute };
  const target = first + 21 * minute;
  for (const early of [66, 1, 0]) {
    const at = target - early;
    assert.equal(nextProbeAt(state) - at, early);
  }
  assert.equal(nextProbeAt({ ...state, lastMs: target + 2 }), target + minute);
  assert.equal(nextProbeAt({ ...state, lastMs: target + 45_000 }), target + 75_000);
  assert.equal(nextProbeAt({ ...state, lastMs: state.deadlineMs - 1 }), state.deadlineMs);
  const delayed = advance(advance({}, entry(0)), { ...entry(1), at: first + 90_001 });
  assert.equal(delayed.samples, 2);
  assert.equal(delayed.gaps, 1);
  assert.equal(nextProbeAt(delayed), first + 120_001);
});

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "timo-soak-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const token = "synthetic-test-only";
const envFor = (dir: string, url: string) => ({ TIMO_SOAK_DIR: dir, TIMO_SOAK_URL: url, TIMO_SOAK_TOKEN: token });

test("rejects non-loopback targets, credentials in URLs, production defaults and missing test tokens", async t => {
  const dir = directory(t);
  // No real service or external host is contacted by this test.
  for (const url of ["http://example.invalid:18080", "http://localhost:18080", "http://127.0.0.1:8790",
    "http://127.0.0.1:18080/redir", "http://127.0.0.1:18080@evil.invalid", "http://127.0.0.1:65536"]) {
    await assert.rejects(invoke(process.execPath, [script, "--once"], { env: envFor(dir, url) }), /测试实例/);
  }
  await assert.rejects(invoke(process.execPath, [script, "--once"], {
    env: { ...envFor(dir, "http://127.0.0.1:18080"), TIMO_SOAK_TOKEN: "" },
  }), /测试令牌/);
  assert.equal(existsSync(join(dir, "checkpoint.json")), false);
});

test("watcher resumes after termination, never follows redirects or logs credentials, replays durable samples", async t => {
  const dir = directory(t);
  const paths: string[] = [];
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer " + token);
    paths.push(req.url!);
    if (req.url === "/api/health") {
      res.writeHead(302, { location: "/not-allowed" });
      res.end("private health payload");
    } else {
      res.end(JSON.stringify({ tasks: [{ status: "failed", taskId: "synthetic-id", title: "private task text" }] }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const env = envFor(dir, url);
  const path = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(path(name), "utf8");
  const child = spawn(process.execPath, [script, "--watch"], { env, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  for (let i = 0; i < 200 && !existsSync(path("report.md")); i++) await sleep(20);
  assert.ok(existsSync(path("report.md")));
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  await exit;
  assert.deepEqual(paths.sort(), ["/api/health", "/api/tasks?status=failed&archived=all&limit=200"]);
  const state = JSON.parse(read("checkpoint.json"));
  assert.equal(state.samples, 1);
  assert.equal(state.status, "running");
  assert.equal(state.failedIds.length, 1);
  assert.equal(state.requestErrors, 1);
  assert.match(read("report.md"), /health 302/);
  for (const file of ["report.md", "samples.ndjson", "checkpoint.json"]) {
    assert.doesNotMatch(read(file), /synthetic-test-only|synthetic-id|private/);
  }
  // Simulate a crash after durable append and before checkpoint replacement.
  rmSync(path("checkpoint.json"));
  await invoke(process.execPath, [script, "--once"], { env });
  assert.deepEqual(JSON.parse(read("checkpoint.json")), state);
  assert.equal(paths.length, 2);
  // A pre-existing 72h gap cannot turn into a pass when the sampler restarts.
  rmSync(path("checkpoint.json"));
  writeFileSync(path("samples.ndjson"), JSON.stringify({ url, ...entry(0) }) + "\n");
  await invoke(process.execPath, [script, "--watch"], { env, timeout: 5_000 });
  const terminal = JSON.parse(read("checkpoint.json"));
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.gaps, 1);
  assert.equal(paths.length, 4);
  await invoke(process.execPath, [script, "--watch"], { env, timeout: 5_000 });
  assert.equal(paths.length, 4);
});

test("launchd workload waits for readiness, skips missed slots and collects once after the 72h checkpoint", async () => {
  const { nextWorkload } = await import(pathToFileURL(resolve("scripts/soak-launchd.mjs")).href);
  const deadlineMs = first + 4320 * minute;
  const cp = { startMs: first, samples: 1, deadlineMs, serviceStartedAt: started, status: "running" };
  assert.equal(nextWorkload(null, {}, first), undefined);
  assert.equal(nextWorkload({ ...cp, serviceStartedAt: undefined }, {}, first), undefined);
  assert.equal(nextWorkload(cp, {}, first), 0);
  assert.equal(nextWorkload(cp, { lastSlot: 0 }, first + 30 * minute - 1), undefined);
  assert.equal(nextWorkload(cp, { lastSlot: 0 }, first + 30 * minute), 1);
  assert.equal(nextWorkload(cp, { lastSlot: 0 }, first + 95 * minute), 3);
  assert.equal(nextWorkload(cp, {}, deadlineMs), undefined);
  for (const status of ["passed", "failed"]) {
    const terminal = { ...cp, status };
    assert.equal(nextWorkload(terminal, {}, deadlineMs - 1), undefined);
    assert.equal(nextWorkload(terminal, {}, deadlineMs), "final");
    assert.equal(nextWorkload(terminal, { finishedAt: started }, deadlineMs), undefined);
  }
});

async function acceptanceFixture(elapsed = 4320, pendingAssistant = false) {
  const { exercise, evaluate } = await import(pathToFileURL(resolve("scripts/soak-workload.mjs")).href);
  const sessionId = "synthetic-chat";
  const iso = (minutes: number) => new Date(first + minutes * minute).toISOString();
  const timers = [
    { timerId: "timer-r", sessionId, action: "reminder", name: "耐久验收 · 原文", runCount: 0 },
    { timerId: "timer-a", sessionId, action: "assistant", name: "耐久验收 · 核算", runCount: 0 },
  ];
  const events = [], receipts = [], tasks = [];
  const messages: Array<{
    sessionId: string; role: string; content: string; status: string; createdAt: string;
    taskId?: string; executorId?: string; updatedAt?: string;
  }> = [];
  for (const timer of timers) {
    const { timerId, action } = timer;
    const reminder = action === "reminder";
    const pending = !reminder && pendingAssistant;
    for (let at = reminder ? 4 : 5; at <= elapsed; at += reminder ? 30 : 480) {
      const runCount = ++timer.runCount;
      const eventId = "evt-" + timerId + "-" + runCount;
      events.push({
        eventId, source: "timer", sourceEventId: timerId + ":run:" + runCount, sessionId,
        eventType: "timer_fired", status: pending ? "processing" : "done",
        payload: { timerId, action, runCount, firedAt: iso(at) },
      });
      if (pending) continue;
      const sentAt = iso(at + 0.1);
      const title = reminder ? "提醒" : "定时跟进：耐久验收 · 核算";
      const body = reminder ? "验收提醒 R72" : "余量 86";
      receipts.push({
        outboxId: "out-timer-" + eventId, channel: "main_chat", targetSessionId: sessionId,
        category: "timer_report", status: "sent", title, body, sentAt,
      });
      messages.push({ sessionId, role: "assistant", status: "done", createdAt: sentAt, content: "**" + title + "**\n\n" + body });
    }
  }
  for (let i = 0; i < 6 && i * 720 < elapsed; i++) {
    const { expected, direct, text } = exercise(i);
    const updatedAt = iso(i * 720 + 3);
    const turn = { sessionId, createdAt: iso(i * 720), status: "done" };
    messages.push({ ...turn, role: "user", content: text });
    messages.push({ ...turn, role: "assistant", updatedAt, executorId: "qwen-code", content: direct ? expected : "开始核对" });
    if (!direct) {
      const createdAt = iso(i * 720 + 1);
      messages.push({ ...turn, createdAt, role: "task_card", taskId: String(i), content: "对账" });
      tasks.push({ taskId: String(i), createdAt, updatedAt, kind: "review", status: "completed", result: { assistantText: "应收合计 " + expected } });
    }
  }
  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const sample = {
    startMs: first, now: first + elapsed * minute, final: elapsed === 4320,
    sessionId, messages, receipts, tasks, timers, events,
  };
  return { sample, evaluate };
}

test("functional acceptance checks all scheduled receipts, automatic routes and key results independently of uptime", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const { messages, receipts, tasks } = sample;
  assert.deepEqual(evaluate(sample).issues, []);
  for (const patch of [
    { messages: messages.slice(1) }, { messages: messages.slice(0, -1) }, { messages: [messages[0], ...messages] },
    { receipts: receipts.slice(1) }, { receipts: [...receipts, receipts[0]] }, { tasks: [] },
    { timers: sample.timers.slice(1) },
  ]) assert.ok(evaluate({ ...sample, ...patch }).issues.length > 0);
  const sentAt = new Date(first + 8 * minute).toISOString();
  const late = receipts.map((r, i) => i ? r : { ...r, sentAt });
  const lateMessages = messages.map(m => m.createdAt === receipts[0]!.sentAt ? { ...m, createdAt: sentAt } : m);
  assert.ok(evaluate({ ...sample, receipts: late, messages: lateMessages }).issues.length > 0);
  const failedStep = tasks.map((t, i) => i ? t : { ...t, reviewSteps: [{ status: "failed" }] });
  assert.ok(evaluate({ ...sample, tasks: failedStep }).issues.length > 0);
  tasks[0]!.result.assistantText = "账面合计错误 11789.01";
  assert.equal(evaluate(sample).reviews.length, 2);
});

test("all six rounds must start and finish within their own inclusive 30-minute window", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const users = sample.messages.filter(m => m.role === "user");
  const answers = sample.messages.filter(m => m.role === "assistant" && m.executorId === "qwen-code");
  for (let i = 0; i < 6; i++) {
    const due = first + i * 720 * minute;
    const deadline = due + 30 * minute;
    const fields: Array<[string, { createdAt: string; updatedAt?: string }, "createdAt" | "updatedAt"]> = [
      ["user", users[i]!, "createdAt"], ["answer", answers[i]!, "createdAt"], ["answer", answers[i]!, "updatedAt"],
    ];
    if (i % 2 === 0) {
      const card = sample.messages.find(m => m.role === "task_card" && m.taskId === String(i))!;
      const task = sample.tasks.find(t => t.taskId === card.taskId)!;
      fields.push(["card", card, "createdAt"], ["task", task, "createdAt"], ["task", task, "updatedAt"]);
    }
    for (const [role, record, field] of fields) {
      const original = record[field]!;
      for (const at of [due - 1, deadline + 1]) {
        record[field] = new Date(at).toISOString();
        assert.ok(evaluate(sample).issues.length > 0, `round ${i + 1}: ${role}.${field} = ${record[field]}`);
      }
      record[field] = original;
    }
    for (const [, record, field] of fields) {
      record[field] = new Date(field === "createdAt" ? due : deadline).toISOString();
    }
    assert.deepEqual(evaluate(sample).issues, []);
  }
});

test("each review card must reference its own completed task and each round has exactly one Qwen answer", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const cards = sample.messages.filter(m => m.role === "task_card");
  const [firstCard, , lastCard] = cards;
  const firstTask = sample.tasks[0]!;
  const lastTask = sample.tasks[2]!;
  for (const answer of sample.messages.filter(m => m.executorId === "qwen-code")) {
    const messages = sample.messages.flatMap(m => m === answer ? [m, { ...m }] : [m]);
    assert.ok(evaluate({ ...sample, messages }).issues.length > 0, "duplicate answer " + answer.createdAt);
  }
  lastTask.status = "running";
  assert.ok(evaluate(sample).issues.length > 0);
  lastTask.status = "completed";
  firstCard!.taskId = lastTask.taskId;
  lastCard!.taskId = firstTask.taskId;
  assert.ok(evaluate(sample).issues.length > 0, "swapped cards");
  firstCard!.taskId = firstTask.taskId;
  firstTask.result.assistantText = "应收合计 1789 元。另一次应收合计 1793 元。";
  assert.ok(evaluate(sample).issues.length > 0, "same task on two cards");
  lastTask.status = "running";
  assert.ok(evaluate(sample).issues.length > 0, "unlinked running task");
});

test("review totals must be affirmative and positive, including currency and Markdown table formats", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const result = sample.tasks[0]!.result;
  for (const text of ["应收合计 -1789.00 元", "应收合计 1790 元，排除错误合计 1789 元"]) {
    result.assistantText = text;
    assert.equal(evaluate(sample).reviews.length, 2, text);
    assert.ok(evaluate(sample).issues.length > 0, text);
  }
  for (const text of [
    "应收合计 1,789.00 元",
    "| 批次 | 应收 | 实收 |\n| --- | ---: | ---: |\n| 甲 | 1065 | 1060 |\n| 乙 | 724 | 730 |\n| **合计** | **1,789.00** | 1790 |",
  ]) {
    result.assistantText = text;
    assert.deepEqual(evaluate(sample).issues, [], text);
  }
});

test("the receivable total can be an explicit verified sum, never an operand or the collected amount", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const result = sample.tasks[1]!.result;
  for (const text of [
    "- 应收合计 = 1067.00 + 724.00 = **1791.00**\n- 实收合计 = 1060 + 730 = **1790.00**",
    "总应收：1,067＋724＝1,791 元。",
  ]) {
    result.assistantText = text;
    assert.deepEqual(evaluate(sample).issues, [], text);
  }
  for (const text of [
    "应收合计 = 1066 + 724 = 1791", "应收合计 = 1791.00 + 1 = 1792", "应收合计 = 1791 - 1 = 1790",
    "应收合计 = 0 + 1791 = 1791", "应收合计 = 1067.5 + 723.5 = 1791",
    "应收合计 = 1067 + 724 = 1791.00 - 1", "应收合计 = 1067 + 724 = 1791.01",
    "应收合计 = 1067 + 724 = 1791%", "排除错误应收合计 = 1067 + 724 = 1791",
    "实收合计 = 1067 + 724 = 1791", "实收合计 1791", "应收合计 = 1067 +\n724 = 1791",
  ]) {
    result.assistantText = text;
    assert.deepEqual(evaluate(sample).reviews, [1, 5], text);
  }
});

test("timer acceptance rejects altered reminders and incorrect answers even if chat mirrors the outbox", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  for (const [index, body] of [[0, "改写：验收提醒 R72"], [144, "余量 -86"], [144, "余量 86.5"], [144, "余量 186"]] as const) {
    const changed = structuredClone(sample);
    const receipt = changed.receipts[index]!;
    receipt.body = body;
    changed.messages.find(m => m.createdAt === receipt.sentAt)!.content = "**" + receipt.title + "**\n\n" + body;
    assert.ok(evaluate(changed).issues.length > 0, body);
  }
});

test("a correct balance with extra commentary fails and reports only the offending run numbers", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const mismatches = (result: { timerResults: Array<{ action: string; bodyMismatches: number[] }> }) =>
    Object.fromEntries(result.timerResults.map(t => [t.action, t.bodyMismatches]));
  assert.deepEqual(mismatches(evaluate(sample)), { reminder: [], assistant: [] });
  for (const run of [2, 5]) {
    const receipt = sample.receipts.find(r => r.outboxId === "out-timer-evt-timer-a-" + run)!;
    receipt.body = "余量 86\n这是第 99 次核算。";
    sample.messages.find(m => m.createdAt === receipt.sentAt)!.content = "**" + receipt.title + "**\n\n" + receipt.body;
    const result = evaluate(sample);
    assert.deepEqual(result.issues, ["耐久验收 · 核算 未通过 正文"]);
    assert.deepEqual(mismatches(result), { reminder: [], assistant: run === 2 ? [2] : [2, 5] });
    assert.doesNotMatch(JSON.stringify(result), /第 99 次核算/);
  }
});

test("each occurrence must have its own event, matching receipt and one visible message in the requested session", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const { messages, receipts, events } = sample;
  const firstReminder = messages.find(m => m.createdAt === receipts[0]!.sentAt)!;
  const duplicate = messages.map(m => m.createdAt === receipts[1]!.sentAt ? firstReminder : m);
  const answer = messages.find(m => m.executorId === "qwen-code")!;
  answer.content += " 引用「验收提醒 R72」。";
  assert.deepEqual(evaluate(sample).issues, []);
  const bad: Record<string, Partial<typeof sample>> = {
    "ordinary reply cannot replace a reminder": { messages: messages.filter(m => m !== firstReminder) },
    "extra visible copy has a new timestamp": { messages: [...messages, { ...firstReminder, createdAt: started }] },
    "duplicate visible reminder hides a missing one": { messages: duplicate },
    "chat in another session": { messages: messages.map(m => m === firstReminder ? { ...m, sessionId: "other" } : m) },
    "wrong receipt target": { receipts: receipts.map((r, i) => i ? r : { ...r, targetSessionId: "other" }) },
    "wrong receipt channel": { receipts: receipts.map((r, i) => i ? r : { ...r, channel: "other" }) },
    "duplicate receipt id": { receipts: receipts.map((r, i) => i ? r : { ...r, outboxId: receipts[1]!.outboxId }) },
    "wrong event source": { events: events.map((e, i) => i ? e : { ...e, sourceEventId: events[1]!.sourceEventId }) },
    "wrong event session": { events: events.map((e, i) => i ? e : { ...e, sessionId: "other" }) },
    "wrong event occurrence": { events: events.map((e, i) => i ? e : { ...e, payload: { ...e.payload, runCount: 2 } }) },
    "wrong timer id": { events: events.map((e, i) => i ? e : { ...e, payload: { ...e.payload, timerId: "other" } }) },
    "wrong timer target": { timers: sample.timers.map((t, i) => i ? t : { ...t, sessionId: "other" }) },
    "missing event": { events: events.slice(1) },
  };
  for (const [reason, patch] of Object.entries(bad)) {
    assert.ok(evaluate({ ...sample, ...patch }).issues.length > 0, reason);
  }
});

test("assistant delivery pending 25 minutes after firing is valid until its 30-minute deadline", async () => {
  const { sample, evaluate } = await acceptanceFixture(30, true);
  const result = evaluate(sample);
  assert.deepEqual(result.issues, []);
  assert.equal(result.timerResults.find((t: { action: string }) => t.action === "assistant").pending, 1);
  // The second reminder is already due at +34 minutes. Only the assistant is missing.
  const { sample: due } = await acceptanceFixture(35, true);
  assert.deepEqual(evaluate({ ...due, now: due.now - 1 }).issues, []);
  assert.ok(evaluate(due).issues.length > 0);
});

const latencyOf = (result: { timerResults: Array<{ action: string; latencyMs: unknown }> }, action: string) =>
  result.timerResults.find(t => t.action === action)!.latencyMs;
const turnsOf = (result: { turnTimings: Array<{ turn: number }> }) => result.turnTimings.map(t => t.turn);

test("latency percentiles use nearest rank, and unsent or empty plans stay null", async () => {
  const { latencyStats } = await import(pathToFileURL(resolve("scripts/soak-workload.mjs")).href);
  assert.deepEqual(latencyStats([]), { count: 0, p50: null, p95: null, max: null });
  assert.deepEqual(latencyStats([42]), { count: 1, p50: 42, p95: 42, max: 42 });
  assert.deepEqual(latencyStats([300, 100, 200]), { count: 3, p50: 200, p95: 300, max: 300 });
  // 144 reversed samples: p50 takes the 72nd, p95 the ceil(0.95 * 144) = 137th sorted value.
  assert.deepEqual(latencyStats(Array.from({ length: 144 }, (_, i) => 144 - i)),
    { count: 144, p50: 72, p95: 137, max: 144 });

  const { sample, evaluate } = await acceptanceFixture(30, true);
  const pending = evaluate(sample);
  // The still-pending calculation has no sent receipt; nulls must not pretend 0.
  assert.deepEqual(latencyOf(pending, "assistant"), { count: 0, p50: null, p95: null, max: null });
  assert.deepEqual(latencyOf(pending, "reminder"), { count: 1, p50: 6000, p95: 6000, max: 6000 });
  const { sample: early } = await acceptanceFixture(3);
  const none = evaluate(early);
  assert.deepEqual(none.issues, []);
  assert.deepEqual(none.timerResults.map((t: { latencyMs: unknown }) => t.latencyMs),
    [{ count: 0, p50: null, p95: null, max: null }, { count: 0, p50: null, p95: null, max: null }]);
});

test("timer latency skips unpaired or invalid samples and keeps failing ones at real latency", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  // Fixture receipts[0..143] are reminder runs 1..144 and receipts[144..152] the nine
  // calculations, each sent 6 seconds after its due time.
  const due = (run: number) => first + (4 + (run - 1) * 30) * minute;
  const resend = (index: number, sentAt?: string) => {
    const clone = structuredClone(sample);
    const receipt = clone.receipts[index]!;
    const message = clone.messages.find(m => m.createdAt === receipt.sentAt);
    receipt.sentAt = sentAt as string;
    if (message) message.createdAt = sentAt as string;
    return clone;
  };
  const baseline = evaluate(sample);
  assert.deepEqual(baseline.issues, []);
  assert.deepEqual(latencyOf(baseline, "reminder"), { count: 144, p50: 6000, p95: 6000, max: 6000 });
  assert.deepEqual(latencyOf(baseline, "assistant"), { count: 9, p50: 6000, p95: 6000, max: 6000 });

  // A late delivery keeps its original verdict and still counts its real 120s latency.
  const late = evaluate(resend(1, new Date(due(2) + 120_000).toISOString()));
  assert.match(late.issues.join(","), /耐久验收 · 原文 未通过 投递时间/);
  assert.deepEqual(latencyOf(late, "reminder"), { count: 144, p50: 6000, p95: 6000, max: 120000 });

  // Negative latency, NaN and missing timestamps are excluded and still fail as before.
  for (const sentAt of [new Date(due(2) - 6000).toISOString(), "not-a-date", undefined]) {
    const invalid = evaluate(resend(1, sentAt));
    assert.match(invalid.issues.join(","), /耐久验收 · 原文 未通过 投递时间/, String(sentAt));
    assert.deepEqual(latencyOf(invalid, "reminder"), { count: 143, p50: 6000, p95: 6000, max: 6000 }, String(sentAt));
  }

  // Duplicate receipts cannot be paired with a single occurrence and are excluded.
  const duplicate = structuredClone(sample);
  duplicate.receipts.push({ ...duplicate.receipts[0]! });
  const doubled = evaluate(duplicate);
  assert.match(doubled.issues.join(","), /耐久验收 · 原文 未通过 发送回执/);
  assert.deepEqual(latencyOf(doubled, "reminder"), { count: 143, p50: 6000, p95: 6000, max: 6000 });

  // A stray sent receipt matches no occurrence: uncounted, and the original check still fails.
  const stray = structuredClone(sample);
  stray.receipts.push({ ...stray.receipts[0]!, outboxId: "out-timer-evt-unpaired" });
  const unpaired = evaluate(stray);
  assert.match(unpaired.issues.join(","), /存在未配对的定时回执或主聊天消息/);
  assert.deepEqual(latencyOf(unpaired, "reminder"), { count: 144, p50: 6000, p95: 6000, max: 6000 });

  // A body mismatch keeps its real latency; verdict and mismatch list are unchanged.
  const changed = structuredClone(sample);
  const receipt = changed.receipts[144]!;
  receipt.body = "余量 86\n补充说明";
  changed.messages.find(m => m.createdAt === receipt.sentAt)!.content = "**" + receipt.title + "**\n\n" + receipt.body;
  const mismatched = evaluate(changed);
  assert.deepEqual(mismatched.issues, ["耐久验收 · 核算 未通过 正文"]);
  assert.deepEqual(mismatched.timerResults.find((t: { action: string }) => t.action === "assistant")!.bodyMismatches, [1]);
  assert.deepEqual(latencyOf(mismatched, "assistant"), { count: 9, p50: 6000, p95: 6000, max: 6000 });
});

test("turnTimings keeps dispatch segments, direct-only end-to-end and never fabricates durations", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const result = evaluate(sample);
  assert.deepEqual(result.issues, []);
  const dispatch = { direct: false, dispatchMs: 60_000, taskMs: 120_000, endToEndMs: 180_000 };
  const direct = { direct: true, dispatchMs: null, taskMs: null, endToEndMs: 180_000 };
  assert.deepEqual(result.turnTimings, [
    { turn: 1, ...dispatch }, { turn: 2, ...direct }, { turn: 3, ...dispatch },
    { turn: 4, ...direct }, { turn: 5, ...dispatch }, { turn: 6, ...direct },
  ]);

  // Timeliness is independent of correctness: a wrong total fails the round but keeps its durations.
  sample.tasks[0]!.result.assistantText = "应收合计 999";
  const wrong = evaluate(sample);
  assert.ok(wrong.issues.length > 0);
  assert.deepEqual(wrong.turnTimings, result.turnTimings);
  sample.tasks[0]!.result.assistantText = "应收合计 1789";
  assert.deepEqual(evaluate(sample).issues, []);

  // Unfinished rounds never get fabricated durations: the whole turn is skipped.
  sample.tasks[2]!.status = "running";
  const running = evaluate(sample);
  assert.ok(running.issues.length > 0);
  assert.deepEqual(turnsOf(running), [1, 2, 3, 4, 6]);
  sample.tasks[2]!.status = "completed";

  const noAnswer = structuredClone(sample);
  noAnswer.messages = noAnswer.messages.filter(m => !(m.executorId === "qwen-code" && m.content === "76"));
  assert.ok(evaluate(noAnswer).issues.length > 0);
  assert.deepEqual(turnsOf(evaluate(noAnswer)), [1, 3, 4, 5, 6]);

  const noTask = structuredClone(sample);
  noTask.tasks = noTask.tasks.filter((t: { taskId: string }) => t.taskId !== "0");
  assert.ok(evaluate(noTask).issues.length > 0);
  assert.deepEqual(turnsOf(evaluate(noTask)), [2, 3, 4, 5, 6]);

  // A completed round with a missing timestamp keeps its entry and marks null, never 0.
  const answer = sample.messages.filter(m => m.executorId === "qwen-code")[1]!;
  const updatedAt = answer.updatedAt;
  answer.updatedAt = undefined;
  const missing = evaluate(sample);
  assert.ok(missing.issues.length > 0);
  assert.deepEqual(missing.turnTimings.find((t: { turn: number }) => t.turn === 2),
    { turn: 2, direct: true, dispatchMs: null, taskMs: null, endToEndMs: null });
  answer.updatedAt = updatedAt;
  assert.deepEqual(evaluate(sample).issues, []);

  // Rounds that never started do not appear.
  const { sample: early } = await acceptanceFixture(3);
  assert.deepEqual(evaluate(early).turnTimings, [{ turn: 1, ...dispatch }]);
});

test("latency rejects ambiguous links and impossible timestamps without hiding wrong answers", async () => {
  const { sample, evaluate } = await acceptanceFixture();
  const check = (edit: (copy: typeof sample) => void, missing: number[]) => {
    const copy = structuredClone(sample);
    edit(copy);
    assert.deepEqual(turnsOf(evaluate(copy)), [1, 2, 3, 4, 5, 6].filter(i => !missing.includes(i)));
  };
  const answers = sample.messages.flatMap((m, i) => m.executorId ? [i] : []);
  const firstAnswer = answers[0]!, secondAnswer = answers[1]!;
  const card = sample.messages.findIndex(m => m.role === "task_card");
  check(c => { c.messages.splice(firstAnswer, 1); }, [1]);
  check(c => { c.messages.splice(secondAnswer, 0, c.messages[secondAnswer]!); }, [2]);
  check(c => { c.messages[secondAnswer]!.sessionId = "other"; }, [2]);
  check(c => { c.messages.splice(card, 0, c.messages[card]!); }, [1]);
  check(c => { c.tasks.push(c.tasks[0]!); }, [1]);
  check(c => { c.messages.filter(m => m.role === "task_card")[1]!.taskId = "0"; }, [1, 3]);
  const inverted = structuredClone(sample);
  inverted.messages[secondAnswer]!.createdAt = new Date(first + 724 * minute).toISOString();
  assert.equal(evaluate(inverted).turnTimings[1].endToEndMs, null);
  const beforeTrigger = structuredClone(sample);
  beforeTrigger.events[0]!.payload.firedAt = new Date(first + 4 * minute + 7000).toISOString();
  const repeated = structuredClone(sample);
  repeated.events.push(repeated.events[0]!);
  for (const input of [beforeTrigger, repeated]) {
    const result = evaluate(input);
    assert.ok(result.issues.length);
    assert.deepEqual(latencyOf(result, "reminder"), { count: 143, p50: 6000, p95: 6000, max: 6000 });
  }
});

test("the acceptance report renders timeliness in human-readable ms/s with nulls as dashes", async () => {
  const { renderReport } = await import(pathToFileURL(resolve("scripts/soak-workload.mjs")).href);
  const { sample, evaluate } = await acceptanceFixture();
  const report = renderReport(evaluate(sample), true);
  assert.match(report, /## 时效/);
  assert.match(report, /\| 计划 \| 延迟样本 \| p50 \| p95 \| 最大 \|\n\| --- \| ---: \| ---: \| ---: \| ---: \|\n\| 原文提醒 \| 144 \| 6\.0 s \| 6\.0 s \| 6\.0 s \|\n\| 定时核算 \| 9 \| 6\.0 s \| 6\.0 s \| 6\.0 s \|/);
  assert.match(report, /\| 1 \| 自动派单 \| 60\.0 s \| 120\.0 s \| 180\.0 s \|/);
  assert.match(report, /\| 2 \| 直接回答 \| — \| — \| 180\.0 s \|/);
  const { sample: pending } = await acceptanceFixture(30, true);
  const early = renderReport(evaluate(pending), false);
  assert.match(early, /\| 定时核算 \| 0 \| — \| — \| — \|/);
});

test("legacy in-window observations remain visible without masking late delivery, failed checks or missing slots", async () => {
  const { checkWorkloads } = await import(pathToFileURL(resolve("scripts/soak-inspect.mjs")).href);
  const rows = Array.from({ length: 145 }, (_, index) => ({
    at: new Date(first + index * 30 * minute).toISOString(),
    status: index === 144 ? "passed" : "running",
    issues: [] as string[], timerResults: [] as object[],
  }));
  const early = rows[1]!;
  early.issues.push("耐久验收 · 核算 触发、发送或主聊天回执不符");
  early.timerResults.push({ action: "assistant", expected: 1, runs: 1, sent: 0, visible: 0 });
  assert.deepEqual(checkWorkloads(rows, first, 143, true), { issues: [], earlyChecks: [1] });
  assert.deepEqual(checkWorkloads(rows.slice(0, 2), first, 0, false), { issues: [], earlyChecks: [] });
  assert.ok(checkWorkloads(rows.slice(1), first, 143, true).issues.length);
  const bad = () => assert.ok(checkWorkloads(rows, first, 143, true).issues.length);
  rows[2]!.at = early.at;
  bad();
  rows[2]!.at = new Date(first + 60 * minute).toISOString();
  early.issues.push("主聊天出现错误");
  bad();
  early.issues.pop();
  early.at = new Date(first + 35 * minute).toISOString();
  bad();
  const { sample, evaluate } = await acceptanceFixture();
  const receipt = sample.receipts[144]!;
  const message = sample.messages.find(m => m.createdAt === receipt.sentAt)!;
  receipt.sentAt = message.createdAt = new Date(first + 31 * minute).toISOString();
  assert.deepEqual(evaluate(sample).issues, []);
  receipt.sentAt = message.createdAt = new Date(first + 35 * minute + 1).toISOString();
  assert.match(evaluate(sample).issues.join(","), /投递时间/);
});

test("independent inspection replays committed samples and sees failures after recovery without modifying the database", async t => {
  const root = directory(t);
  const home = join(root, "home");
  const results = join(root, "results");
  mkdirSync(home);
  mkdirSync(results);
  const { service, db } = TaskService.open(defaultConfig({}, home));
  t.after(() => service.close());
  const sessionId = new ChatStore(db).defaultSessionId();
  const timers = new TimerStore(db);
  timers.create({ name: "耐久验收 · 原文", prompt: "synthetic-test-only", action: "reminder", kind: "schedule", sessionId, intervalMs: 30 * minute });
  timers.create({ name: "耐久验收 · 核算", prompt: "synthetic-test-only", action: "assistant", kind: "schedule", sessionId, intervalMs: 480 * minute });
  const url = "http://127.0.0.1:18872";
  const { advance } = await import(pathToFileURL(script).href);
  const sample = { ...entry(0), at: Date.now(), url };
  const log = JSON.stringify(sample) + "\n";
  const state = { ...advance({}, sample), url, offset: Buffer.byteLength(log) };
  const save = (name: string, data: unknown) => writeFileSync(join(results, name), JSON.stringify(data));
  writeFileSync(join(root, "versions.json"), JSON.stringify({ url }));
  save("checkpoint.json", state);
  save("supervisor.json", { starts: 1, lastSlot: 0 });
  save("workload.ndjson", {
    at: new Date(sample.at).toISOString(), status: "running", issues: [],
    timerResults: [{ action: "reminder", latencyMs: { count: 99, note: "synthetic-test-only" } }],
    turnTimings: [{ turn: 1, endToEndMs: 9000, note: "synthetic-test-only" }],
  });
  writeFileSync(join(results, "samples.ndjson"), log + '{"uncommitted"');
  const cmd = [resolve("scripts/soak-inspect.mjs"), root];
  const changes = () => db.prepare("PRAGMA data_version").get();
  const before = changes();
  const inspected = await invoke(process.execPath, cmd);
  const replayed = JSON.parse(inspected.stdout);
  assert.equal(replayed.status, "running");
  // Recompute from the committed evidence, never echo arbitrary workload fields.
  assert.deepEqual(replayed.timerResults.map((t: { latencyMs: unknown }) => t.latencyMs),
    [{ count: 0, p50: null, p95: null, max: null }, { count: 0, p50: null, p95: null, max: null }]);
  assert.deepEqual(replayed.turnTimings, []);
  assert.doesNotMatch(inspected.stdout, /synthetic-test-only/);
  assert.deepEqual(changes(), before);
  assert.equal(readFileSync(join(results, "samples.ndjson"), "utf8"), log + '{"uncommitted"');
  const task = service.createTask({ requestId: "recover", kind: "review", requestText: "synthetic-test-only" });
  new EventLedger(db).append({ type: "task_failed", taskId: task.taskId, idempotencyKey: "earlier-attempt", payload: {} });
  service.completeAssistantChat(task.taskId, "fixture", "synthetic-test-only");
  assert.equal(service.getTask(task.taskId).status, "completed");
  save("checkpoint.json", { ...state, samples: 2 });
  await assert.rejects(invoke(process.execPath, cmd), (err: { code: number; stdout: string }) => {
    assert.equal(err.code, 1);
    const data = JSON.parse(err.stdout);
    assert.equal(data.failures, 1);
    assert.match(data.issues.join(","), /采样重放不符/);
    assert.doesNotMatch(err.stdout, /synthetic-test-only/);
    return true;
  });
  writeFileSync(join(results, "samples.ndjson"), "");
  await assert.rejects(invoke(process.execPath, cmd), { code: 2 });
});
