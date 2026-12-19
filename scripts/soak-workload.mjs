// 由隔离实例的监督进程每 30 分钟唤起。所有操作只针对本次验收的合成数据。
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const hour = 3600000;
const executorId = "qwen-code";
const schedules = [
  { action: "reminder", name: "耐久验收 · 原文", prompt: "验收提醒 R72", intervalMs: hour / 2, offset: 4 * 60000 },
  { action: "assistant", name: "耐久验收 · 核算", prompt: "每次只做一次计算。虚拟库存 129 件，发出 43 件。只回复「余量」和数字，不要调用工具。", intervalMs: 8 * hour, offset: 5 * 60000 },
];

// 各轮数据独立，既检查过度派单，也检查应当派单时未派单的情况。
export function exercise(i) {
  const label = "验收批次 T72-" + (i + 1);
  if (i % 2) return { direct: true, expected: String(75 + i), text: label + "。请问 " + (32 + i) + " 加 43 等于几？只回答数字。" };
  return { direct: false, expected: String(1789 + i), text: label +
    "。请帮我把这两批虚拟订单做成一份可复核的对账报告。甲批原价 " + (1250 + i) +
    " 元，满千减 200，另付运费 15，实收 1060。乙批原价 860 元，打九折后退款 50，实收 730。" +
    "逐笔核算，交叉核对两批应收合计，查出差额给出排查顺序和验收结论。只用本轮数据，无需联网或写文件。" };
}

export function evaluate({ startMs, now, timers, messages, receipts, tasks, final }) {
  const issues = [];
  const count = predicate => messages.filter(predicate).length;
  const delivered = receipts.filter(r => r.category === "timer_report" && r.status === "sent");
  const direct = [], reviews = [];
  for (let i = 0; i < 6; i++) {
    const test = exercise(i);
    const due = now >= startMs + i * 12 * hour + hour / 2;
    const indices = messages.flatMap((m, index) => m.role === "user" && m.content === test.text ? [index] : []);
    if (indices.length > 1) issues.push("重复发送第 " + (i + 1) + " 轮");
    if (indices.length === 0) {
      if (due) issues.push("缺少第 " + (i + 1) + " 轮");
      continue;
    }
    const tail = messages.slice(indices[0] + 1);
    const next = tail.findIndex(m => m.role === "user");
    const turn = next === -1 ? tail : tail.slice(0, next);
    const cards = turn.filter(m => m.role === "task_card");
    const answer = turn.find(m => m.role === "assistant" && m.executorId === executorId);
    const task = tasks.find(t => t.taskId === cards[0]?.taskId);
    const deadline = startMs + i * 12 * hour + hour / 2;
    const finishedAt = Date.parse(test.direct ? answer?.updatedAt : task?.updatedAt);
    const ok = finishedAt <= deadline && answer?.status === "done" && (test.direct
      ? !cards.length && answer.content.trim() === test.expected
      : cards.length === 1 && task?.kind === "review" && task.status === "completed" &&
        new RegExp("(?<![0-9.])" + test.expected + "(?:[.]0+)?(?![0-9]|[.][0-9])")
          .test(String(task.result?.assistantText ?? "").replaceAll(",", "")));
    if (ok) (test.direct ? direct : reviews).push(i + 1);
    else if (due) issues.push("第 " + (i + 1) + " 轮路由或结果未通过");
  }
  const timerResults = schedules.map(({ action, name, intervalMs, offset, prompt }) => {
    const expected = Math.max(0, 1 + Math.floor((now - startMs - offset) / intervalMs));
    const matches = timers.filter(t => t.name === name && t.action === action);
    const runs = matches[0]?.runCount ?? 0;
    const valid = text => action === "reminder" ? text.includes(prompt) : /余量\D*86(?!\d)/u.test(text);
    const times = delivered.filter(m => valid(m.body)).map(m => Date.parse(m.sentAt)).sort((a, b) => a - b);
    const sent = times.length;
    if (times.some((at, i) => {
      const delay = at - (startMs + offset + i * intervalMs);
      return !Number.isFinite(delay) || delay < 0 || delay > (action === "reminder" ? 90_000 : hour / 2);
    })) issues.push(name + " 投递时间超出验收范围");
    const visible = count(m => m.role === "assistant" && valid(m.content));
    if (matches.length !== 1 || runs !== expected || sent !== expected || visible !== expected)
      issues.push(name + " 触发、发送或主聊天回执不符");
    return { action, expected, runs, sent, visible };
  });
  if (count(m => m.status === "error")) issues.push("主聊天出现错误");
  if (final && (direct.length !== 3 || reviews.length !== 3 || tasks.length !== 3 ||
      count(m => m.role === "task_card") !== 3 || timers.length !== 2 || delivered.length !== 153 ||
      receipts.some(m => m.category === "timer_report" && m.status !== "sent"))) issues.push("终态数量或投递状态不符");
  return { at: new Date(now).toISOString(), direct, reviews, timerResults, issues };
}

async function run() {
  const { TIMO_SOAK_URL: url, TIMO_SOAK_DIR: dir, TIMO_SOAK_TOKEN: token, TIMO_HOME: home } = process.env;
  const final = process.env.TIMO_SOAK_FINAL === "1";
  if (url !== "http://127.0.0.1:18872" || !dir || !home || !token || dir !== join(home, "../results") ||
      token !== readFileSync(join(home, "../session-token"), "utf8").trim()) throw Error("需要独立验收实例");
  const read = name => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const state = read("checkpoint.json");
  const now = Date.now();
  if (state.url !== url || !state.serviceStartedAt || state.deadlineMs !== state.startMs + 72 * hour ||
      final !== (state.status !== "running") || final !== (now >= state.deadlineMs)) throw Error("验收窗口无效");
  const api = async (path, body) => {
    const response = await fetch(url + "/api/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(12000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw Error("HTTP " + response.status);
    return response.json();
  };
  const { messages, sessionId } = await api("chat?limit=500");
  const { timers } = await api("timers?includeDone=1");
  if (!final) {
    for (const { offset, ...spec } of schedules) {
      if (timers.some(t => t.name === spec.name)) continue;
      const nextRunAt = new Date(state.startMs + offset).toISOString();
      timers.push((await api("timers", { ...spec, executorId, nextRunAt, sessionId, kind: "schedule", missedRunPolicy: { strategy: "skip" } })).timer);
    }
    const index = Math.floor((now - state.startMs) / (12 * hour));
    const { text } = exercise(index);
    if (!messages.some(m => m.role === "user" && m.content === text)) {
      await api("chat/send", { text, executorId, sessionId, mode: "auto" });
    }
  }
  const { messages: receipts } = await api("outbox?limit=500");
  const { tasks: list } = await api("tasks?archived=all&limit=100");
  const tasks = await Promise.all(list.map(t => api("tasks/" + encodeURIComponent(t.taskId))));
  const summary = evaluate({ startMs: state.startMs, now: Math.min(now, state.deadlineMs), timers, messages, receipts, tasks, final });
  const supervisor = read("supervisor.json");
  if (supervisor.serviceExits || supervisor.monitorExits || supervisor.workloadFailures || supervisor.skipped ||
      supervisor.starts !== 1 || (final && supervisor.lastSlot !== 143)) summary.issues.push("监督进程记录异常或缺少检查轮次");
  if (state.status === "failed") summary.issues.push("耐久采样未通过");
  summary.status = final ? (summary.issues.length ? "failed" : "passed") : "running";
  appendFileSync(join(dir, "workload.ndjson"), JSON.stringify(summary) + "\n", { mode: 0o600, flush: true });
  const report = [
    "# Timo 72 小时功能验收 · " + (final ? (summary.issues.length ? "未通过" : "通过") : "进行中"), "",
    "最近检查 " + summary.at + "，请结合 [持续运行采样](report.md) 和监督进程退出记录一起核对。", "",
    "直接回答且未建任务 " + summary.direct.length + " / 3 轮。自动派单、完成且应收合计正确 " + summary.reviews.length + " / 3 轮。", "",
    "| 类型 | 应触发 | 实际触发 | 发送成功 | 主聊天可见 |", "| --- | ---: | ---: | ---: | ---: |",
    ...summary.timerResults.map(t => "| " + [t.action, t.expected, t.runs, t.sent, t.visible].join(" | ") + " |"),
    "", ...summary.issues.map(issue => "- " + issue), "",
    "数字匹配只验证关键结果，报告的完整性和解释质量需要另行审阅。", "",
  ].join("\n");
  writeFileSync(join(dir, "acceptance.tmp"), report, { mode: 0o600 });
  renameSync(join(dir, "acceptance.tmp"), join(dir, "acceptance.md"));
  if (final && summary.issues.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => { process.exitCode = 1; });
}
