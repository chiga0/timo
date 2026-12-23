// 独立复核由旧版或当前版本生成的验收数据。只读，不发请求、不启动服务、不修改验收结论。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { advance } from "./soak-72h.mjs";
import { evaluate } from "./soak-workload.mjs";
import { ChatStore } from "../dist/src/store/chat.js";
import { TaskStore } from "../dist/src/store/tasks.js";
import { TimerStore } from "../dist/src/always-on/timers.js";
import { EventInboxStore } from "../dist/src/always-on/event-inbox.js";
import { MessageOutboxStore } from "../dist/src/always-on/message-outbox.js";

const minute = 60_000;
const windowMs = 72 * 60 * minute;
const url = "http://127.0.0.1:18872";

// In the original run the half-hour poll saw only 25 minutes of a 30-minute
// delivery window. Keep these observations visible. evaluate() independently
// verifies the actual deadline, delivery time, content and matching chat row.
function earlyCalculation(row, startMs) {
  const calc = row.timerResults.find(t => t.action === "assistant");
  if (!calc || calc.pending !== undefined || !Number.isInteger(calc.expected) || calc.expected < 1 ||
      calc.runs !== calc.expected || calc.sent !== calc.expected - 1 || calc.visible !== calc.sent) return false;
  const due = startMs + (5 + (calc.expected - 1) * 480) * minute;
  const at = Date.parse(row.at);
  return at >= due && at < due + 30 * minute;
}

export function checkWorkloads(rows, startMs, lastSlot, terminal) {
  const issues = [], earlyChecks = [];
  const length = lastSlot + 1 + Number(terminal);
  // The append happens before the supervisor records a successful exit.
  if (rows.length < length || rows.length > length + Number(!terminal)) issues.push("功能采样数量不符");
  for (let index = 0; index < Math.min(length, rows.length); index++) {
    const row = rows[index];
    const final = index > lastSlot;
    const elapsed = Date.parse(row.at) - startMs;
    const valid = final ? row.status === "passed" && elapsed === windowMs :
      row.status === "running" && Math.floor(elapsed / (30 * minute)) === index;
    if (!valid) issues.push("功能采样时段或状态不符 " + index);
    for (const issue of row.issues) {
      if (!final && issue === "耐久验收 · 核算 触发、发送或主聊天回执不符" && earlyCalculation(row, startMs)) {
        earlyChecks.push(index);
      } else issues.push("功能检查记录异常 " + index);
    }
  }
  return { issues, earlyChecks };
}

function inspect(root) {
  const read = path => readFileSync(join(root, path), "utf8");
  const manifest = JSON.parse(read("versions.json"));
  const checkpoint = JSON.parse(read("results/checkpoint.json"));
  const supervisor = JSON.parse(read("results/supervisor.json"));
  if (manifest.url !== url || checkpoint.url !== url || !checkpoint.serviceStartedAt ||
      checkpoint.deadlineMs !== checkpoint.startMs + windowMs) throw Error();
  const terminal = Boolean(supervisor.finishedAt);
  // The last line may have been appended while checkpoint.json was being replaced.
  // Verify exactly the committed prefix. After shutdown no trailing data is allowed.
  const bytes = readFileSync(join(root, "results/samples.ndjson"));
  if (!Number.isSafeInteger(checkpoint.offset) || bytes.length < checkpoint.offset ||
      (terminal && bytes.length !== checkpoint.offset)) throw Error();
  const rows = bytes.subarray(0, checkpoint.offset).toString("utf8").trim().split("\n");
  const state = rows.reduce((state, line) => {
    const entry = JSON.parse(line);
    if (entry.url !== url || state.status && state.status !== "running") throw Error();
    return advance(state, entry);
  }, {});
  const issues = [];
  for (const field of ["startMs", "lastMs", "samples", "maxGapMs", "gaps", "restarts", "requestErrors", "status", "serviceStartedAt"]) {
    if (checkpoint[field] !== state[field]) issues.push("采样重放不符 " + field);
  }
  const db = new DatabaseSync(join(root, "home/timo.sqlite"), { readOnly: true });
  try {
    // One consistent snapshot, even when a timer fires during inspection.
    db.exec("BEGIN");
    const { session_id: sessionId, hidden_through: hidden } = db.prepare("SELECT * FROM main_chat_view").get();
    const now = Date.now();
    const result = evaluate({
      startMs: state.startMs, now: Math.min(now, checkpoint.deadlineMs), final: terminal, sessionId,
      timers: new TimerStore(db).list({ includeDone: true }),
      events: new EventInboxStore(db).list({ source: "timer", limit: 500 }),
      receipts: new MessageOutboxStore(db).list({ limit: 500 }),
      messages: new ChatStore(db).page(sessionId, { hiddenThrough: hidden, limit: 500 }).messages,
      tasks: new TaskStore(db).listTasks(100, undefined, { archived: "all" }),
    });
    const failures = db.prepare("SELECT COUNT(*) AS total FROM task_events WHERE type = 'task_failed'").get().total;
    if (failures) issues.push("任务事件中出现失败，含协作步骤和重试前的失败");
    if (state.gaps || state.restarts || state.requestErrors || state.failedIds.length ||
        (state.status === "running" && now - state.lastMs > 90_000)) issues.push("采样异常或中断");
    if (supervisor.starts !== 1 || supervisor.aborted || supervisor.serviceExits || supervisor.monitorExits ||
        supervisor.skipped || supervisor.workloadFailures) issues.push("监督进程记录异常");
    const lastSlot = supervisor.lastSlot ?? -1;
    if (lastSlot < Math.min(143, Math.floor((now - state.startMs - 3 * minute) / (30 * minute))))
      issues.push("功能采样缺失或超时");
    const workload = lastSlot >= 0 || terminal
      ? read("results/workload.ndjson").trim().split("\n").map(line => JSON.parse(line)) : [];
    const history = checkWorkloads(workload, state.startMs, lastSlot, terminal);
    issues.push(...history.issues);
    if (terminal) {
      if (state.status !== "passed" || supervisor.finalExitCode !== 0 || lastSlot !== 143)
        issues.push("终验或期间功能检查未通过");
    } else if (now > checkpoint.deadlineMs + 3 * minute) issues.push("收尾超时");
    result.issues.push(...issues);
    return { ...result, inspectedAt: new Date(now).toISOString(), samples: state.samples,
      lastSlot, failures, earlyChecks: history.earlyChecks, maxGapMs: state.maxGapMs,
      status: result.issues.length ? "check" : terminal ? "passed" : "running" };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error();
    const summary = inspect(process.argv[2]);
    console.log(JSON.stringify(summary));
    if (summary.issues.length) process.exitCode = 1;
  } catch {
    console.error("无法核对独立验收实例。请检查构建、验收目录、检查点和日志完整性。");
    process.exitCode = 2;
  }
}
