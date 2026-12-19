import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("functional acceptance checks all scheduled receipts, automatic routes and key results independently of uptime", async () => {
  const { exercise, evaluate } = await import(pathToFileURL(resolve("scripts/soak-workload.mjs")).href);
  const text = "验收提醒 R72";
  const receipts = Array.from({ length: 153 }, (_, i) => ({
    category: "timer_report", status: "sent", body: i < 144 ? text : "余量 86",
    sentAt: new Date(first + minute * (i < 144 ? 4 + i * 30 : 5 + (i - 144) * 480)).toISOString(),
  }));
  const messages: Array<{ role: string; content: string; taskId?: string; executorId?: string; status?: string; updatedAt?: string }> = [];
  const tasks = [];
  for (let i = 0; i < 6; i++) {
    const { expected, direct, text } = exercise(i);
    const updatedAt = new Date(first + minute * (i * 720 + 3)).toISOString();
    messages.push({ role: "user", content: text });
    messages.push({ role: "assistant", updatedAt, executorId: "qwen-code", status: "done", content: direct ? expected : "开始核对" });
    if (!direct) {
      messages.push({ role: "task_card", taskId: String(i), content: "对账" });
      tasks.push({ taskId: String(i), updatedAt, kind: "review", status: "completed", result: { assistantText: "应收合计 " + expected } });
    }
  }
  messages.push(...receipts.map(m => ({ role: "assistant", content: m.body })));
  const sample = {
    startMs: first, now: first + 4320 * minute, final: true, messages, receipts, tasks,
    timers: [{ action: "reminder", name: "耐久验收 · 原文", runCount: 144 },
      { action: "assistant", name: "耐久验收 · 核算", runCount: 9 }],
  };
  assert.deepEqual(evaluate(sample).issues, []);
  for (const patch of [
    { messages: messages.slice(1) }, { messages: messages.slice(0, -1) }, { messages: [messages[0], ...messages] },
    { receipts: receipts.slice(1) }, { receipts: [...receipts, receipts[0]] }, { tasks: [] },
    { timers: sample.timers.slice(1) },
  ]) assert.ok(evaluate({ ...sample, ...patch }).issues.length > 0);
  const late = receipts.map((r, i) => i ? r : { ...r, sentAt: new Date(first + 8 * minute).toISOString() });
  assert.ok(evaluate({ ...sample, receipts: late }).issues.length > 0);
  tasks[0]!.result.assistantText = "账面合计错误 11789.01";
  assert.equal(evaluate(sample).reviews.length, 2);
});
