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

// Nearest-rank percentiles: sort ascending and take the ceil(q * count)-th sample (1-based).
// Empty samples report null instead of pretending 0.
export function latencyStats(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const rank = q => sorted[Math.ceil(q * sorted.length) - 1];
  return { count: sorted.length, p50: rank(0.5), p95: rank(0.95), max: sorted[sorted.length - 1] };
}

// The acceptance report renders ms/s for humans; artifact fields stay integer milliseconds.
const humanMs = value => value === null ? "—" : value < 1000 ? value + " ms" : (value / 1000).toFixed(1) + " s";

// Verify individual runs. A duplicate chat message must never make up for a missing one.
// The outbox transaction stamps the chat row and its receipt with exactly the same time.
function checkDeliveries(spec, sample, issues) {
  const { action, name, intervalMs, offset, prompt } = spec;
  const { startMs, now, timers, events, receipts, messages, sessionId } = sample;
  const expected = Math.max(0, 1 + Math.floor((now - startMs - offset) / intervalMs));
  const matches = timers.filter(t => t.name === name && t.action === action);
  const timer = matches[0];
  const runs = timer?.runCount ?? 0;
  let sent = 0, visible = 0, pending = 0;
  const bodyMismatches = [];
  const latencies = [];
  const invalid = new Set();
  if (matches.length !== 1 || !sessionId || !timer?.timerId || timer.sessionId !== sessionId ||
      runs > expected || timer.enabled === false || timer.lastSkippedAt) invalid.add("计划");
  const triggered = events.filter(e => e.payload?.timerId === timer?.timerId);
  if (triggered.length !== runs) invalid.add("触发次数");
  for (let index = 1; index <= expected; index++) {
    const due = startMs + offset + (index - 1) * intervalMs;
    const deadline = due + (action === "reminder" ? 90_000 : hour / 2);
    const occurrences = triggered.filter(e => e.payload.runCount === index);
    const event = occurrences[0];
    if (!event && index > runs && now < deadline) {
      pending++;
      continue;
    }
    const firedAt = Date.parse(event?.payload.firedAt);
    if (occurrences.length !== 1 || event.eventType !== "timer_fired" || event.source !== "timer" || event.sourceEventId !== timer?.timerId + ":run:" + index ||
        event.payload.action !== action || event.sessionId !== sessionId ||
        !Number.isFinite(firedAt) || firedAt < due) {
      invalid.add("触发记录");
      continue;
    }
    const linked = receipts.filter(r => r.outboxId === "out-timer-" + event.eventId);
    const receipt = linked[0];
    if (now < deadline && ["pending", "processing"].includes(event.status) &&
        (!receipt || receipt.status === "pending")) {
      pending++;
      continue;
    }
    if (event.status !== "done" || linked.length !== 1 || receipt.status !== "sent" ||
        receipt.category !== "timer_report" || receipt.channel !== "main_chat" || receipt.targetSessionId !== sessionId) {
      invalid.add("发送回执");
      continue;
    }
    sent++;
    const time = Date.parse(receipt.sentAt);
    const ordered = Number.isFinite(time) && time >= firedAt;
    if (!ordered || time > deadline) invalid.add("投递时间");
    // Late or body-mismatched deliveries still carry a real delay.
    if (ordered && time <= now && matches.length === 1 && timer.sessionId === sessionId && timer.timerId && sessionId)
      latencies.push(time - due);
    const correct = action === "reminder" ? receipt.body === prompt
      : /^余量\s*[：:]?\s*86\s*件?[。.]?$/u.test(String(receipt.body).replaceAll("**", "").trim());
    if (!correct) {
      bodyMismatches.push(index);
      invalid.add("正文");
    }
    const content = "**" + receipt.title + "**\n\n" + receipt.body;
    const chatRows = messages.filter(m => m.role === "assistant" && !m.executorId && m.sessionId === sessionId &&
      m.status === "done" && m.createdAt === receipt.sentAt && m.content === content);
    if (chatRows.length === 1) visible++;
    else invalid.add("主聊天投递");
  }
  if (invalid.size) issues.push(name + " 未通过 " + [...invalid].join("、"));
  return { action, expected, runs, sent, visible, pending, bodyMismatches, latencyMs: latencyStats(latencies) };
}

// This probe checks the stated total only. A full reconciliation still needs review.
function hasTotal(text, expected) {
  const normalized = String(text ?? "").replace(/[*_\x60]/gu, "").replace(/(\d)[,，](?=\d{3}\b)/gu, "$1");
  // Only the two positive whole-yuan terms in this workload are supported.
  // A total must end the field. The first operand alone is never evidence.
  const label = /(应收(?:款|金额)?(?:总额|总计|合计)?|总应收|(?<![\p{L}\p{N}])(?:总计|合计))(?:金额)?[ \t|:：=＝为是共计约￥¥]*/u;
  const sum = /(?:([1-9]\d*)(?:\.0+)?[ \t]*[+＋][ \t]*([1-9]\d*)(?:\.0+)?[ \t]*[=＝][ \t]*)?/u;
  const value = /(\d+)(?:\.0+)?[ \t]*元?[ \t]*(?=$|[，,。；;、|（）()])/u;
  const total = new RegExp(label.source + sum.source + value.source, "gmu");
  for (const match of normalized.matchAll(total)) {
    const [, field, a, b, amount] = match;
    if (amount !== expected || (a && (!field.includes("应收") || Number(a) + Number(b) !== Number(amount)))) continue;
    const prefix = normalized.slice(0, match.index).split(/[，。；、\n]/u).at(-1);
    if (!/排除|错误|误算|不应|并非|不是|误写|否定/u.test(prefix)) return true;
  }
  return false;
}

export function evaluate(sample) {
  const { startMs, now, timers, messages, receipts, tasks, final } = sample;
  const issues = [];
  const count = predicate => messages.filter(predicate).length;
  const delivered = receipts.filter(r => r.category === "timer_report" && r.status === "sent");
  const direct = [], reviews = [], turnTimings = [];
  const linked = new Set();
  // Durations use finite timestamps only, end never before start; missing dimensions stay null.
  const span = (fromMs, toMs) => Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs && toMs <= now ? toMs - fromMs : null;
  for (let i = 0; i < 6; i++) {
    const test = exercise(i);
    const opens = startMs + i * 12 * hour;
    const deadline = opens + hour / 2;
    const due = now >= deadline;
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
    const answers = turn.filter(m => m.role === "assistant" && m.executorId);
    const answer = answers[0];
    const task = tasks.find(t => t.taskId === cards[0]?.taskId);
    const user = messages[indices[0]];
    const sentAt = Date.parse(user.createdAt);
    const inTurn = row => Date.parse(row.createdAt) >= sentAt && Date.parse(row.createdAt) <= deadline;
    const completed = row => inTurn(row) && Date.parse(row.updatedAt) >= Date.parse(row.createdAt) &&
      Date.parse(row.updatedAt) <= deadline;
    const validRow = row => row?.sessionId === sample.sessionId && row?.status === "done" && inTurn(row);
    const ok = sentAt >= opens && validRow(user) && answers.length === 1 &&
      answer.executorId === executorId && validRow(answer) && completed(answer) && (test.direct
        ? !cards.length && answer.content.trim() === test.expected
        : cards.length === 1 && validRow(cards[0]) && task?.taskId && !linked.has(task.taskId) &&
          task.kind === "review" && task.status === "completed" && completed(task) &&
          hasTotal(task.result?.assistantText, test.expected));
    if (ok && !test.direct) linked.add(task.taskId);
    if (ok) (test.direct ? direct : reviews).push(i + 1);
    else if (due) issues.push("第 " + (i + 1) + " 轮路由或结果未通过");
    // Keep late and incorrect results, but never choose arbitrarily between competing links.
    const belongs = row => row.sessionId === sample.sessionId && row.status === "done";
    if (indices.length !== 1 || !belongs(user) || answers.length !== 1 ||
        !belongs(answer) || answer.executorId !== executorId) continue;
    if (test.direct && !cards.length) {
      const createdAt = Date.parse(answer.createdAt), completedAt = Date.parse(answer.updatedAt);
      turnTimings.push({ turn: i + 1, direct: true, dispatchMs: null, taskMs: null,
        endToEndMs: createdAt >= sentAt && completedAt >= createdAt ? span(sentAt, completedAt) : null });
    } else if (!test.direct && cards.length === 1 && belongs(cards[0]) && task?.taskId &&
        task.kind === "review" && task.status === "completed" &&
        tasks.filter(t => t.taskId === task.taskId).length === 1 &&
        count(m => m.role === "task_card" && m.taskId === task.taskId) === 1) {
      const createdAt = Date.parse(task.createdAt), completedAt = Date.parse(task.updatedAt);
      turnTimings.push({ turn: i + 1, direct: false, dispatchMs: span(sentAt, createdAt),
        taskMs: span(createdAt, completedAt), endToEndMs: span(sentAt, completedAt) });
    }
  }
  const timerResults = schedules.map(spec => checkDeliveries(spec, sample, issues));
  const sent = timerResults.reduce((sum, result) => sum + result.sent, 0);
  const visible = timerResults.reduce((sum, result) => sum + result.visible, 0);
  // In this isolated workload only scheduled messages have no executor. Count unmatched
  // rows as well as exact matches, including duplicates posted with a different timestamp.
  if (delivered.length !== sent || count(m => m.role === "assistant" && !m.executorId && m.status === "done") !== visible) {
    issues.push("存在未配对的定时回执或主聊天消息");
  }
  if (tasks.some(t => t.status === "failed" || t.reviewSteps?.some(s => s.status === "failed"))) issues.push("任务或协作步骤失败");
  if (count(m => m.status === "error")) issues.push("主聊天出现错误");
  if (final && (direct.length !== 3 || reviews.length !== 3 || tasks.length !== 3 || tasks.some(t => !linked.has(t.taskId)) ||
      count(m => m.role === "task_card") !== 3 || timers.length !== 2 || delivered.length !== 153 ||
      receipts.some(m => m.category === "timer_report" && m.status !== "sent"))) issues.push("终态数量或投递状态不符");
  return { at: new Date(now).toISOString(), direct, reviews, timerResults, turnTimings, issues };
}

// The acceptance report renders separately so synthetic summaries can verify the layout.
export function renderReport(summary, final) {
  const label = action => action === "reminder" ? "原文提醒" : "定时核算";
  return [
    "# Timo 72 小时功能验收 · " + (final ? (summary.issues.length ? "未通过" : "通过") : "进行中"), "",
    "最近检查 " + summary.at + "，请结合 [持续运行采样](report.md) 和监督进程退出记录一起核对。", "",
    "直接回答且未建任务 " + summary.direct.length + " / 3 轮。自动派单、完成且应收合计正确 " + summary.reviews.length + " / 3 轮。", "",
    "| 类型 | 应触发 | 实际触发 | 发送成功 | 主聊天可见 | 时限内待投递 |", "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...summary.timerResults.map(t => "| " + [label(t.action), t.expected, t.runs, t.sent, t.visible, t.pending].join(" | ") + " |"),
    "", "## 时效", "",
    "延迟从计划时间算到发送回执。派单耗时从用户发出请求算到任务创建，任务耗时从创建算到完成。端到端耗时从用户发出请求算到收到回答或任务完成。空白值以「—」表示。", "",
    "| 计划 | 延迟样本 | p50 | p95 | 最大 |", "| --- | ---: | ---: | ---: | ---: |",
    ...summary.timerResults.map(t => "| " + [label(t.action), t.latencyMs.count, humanMs(t.latencyMs.p50), humanMs(t.latencyMs.p95), humanMs(t.latencyMs.max)].join(" | ") + " |"),
    "", "| 轮次 | 类型 | 派单耗时 | 任务耗时 | 端到端 |", "| ---: | --- | ---: | ---: | ---: |",
    ...summary.turnTimings.map(t => "| " + [t.turn, t.direct ? "直接回答" : "自动派单", humanMs(t.dispatchMs), humanMs(t.taskMs), humanMs(t.endToEndMs)].join(" | ") + " |"),
    "", ...summary.issues.map(issue => "- " + issue), "",
    "数字匹配只验证关键结果，报告的完整性和解释质量需要另行审阅。", "",
  ].join("\n");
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
  const { events } = await api("events/inbox?source=timer&limit=500");
  const { messages: receipts } = await api("outbox?limit=500");
  const { tasks: list } = await api("tasks?archived=all&limit=100");
  const tasks = await Promise.all(list.map(t => api("tasks/" + encodeURIComponent(t.taskId))));
  const summary = evaluate({ startMs: state.startMs, now: Math.min(now, state.deadlineMs), timers, events, messages, receipts, tasks, sessionId, final });
  const supervisor = read("supervisor.json");
  if (supervisor.serviceExits || supervisor.monitorExits || supervisor.workloadFailures || supervisor.skipped ||
      supervisor.starts !== 1 || (final && supervisor.lastSlot !== 143)) summary.issues.push("监督进程记录异常或缺少检查轮次");
  if (state.status === "failed" || state.gaps || state.requestErrors || state.restarts || state.failedIds.length ||
      now - state.lastMs > 90_000) summary.issues.push("耐久采样异常");
  summary.status = final ? (summary.issues.length ? "failed" : "passed") : "running";
  appendFileSync(join(dir, "workload.ndjson"), JSON.stringify(summary) + "\n", { mode: 0o600, flush: true });
  const report = renderReport(summary, final);
  writeFileSync(join(dir, "acceptance.tmp"), report, { mode: 0o600 });
  renameSync(join(dir, "acceptance.tmp"), join(dir, "acceptance.md"));
  if (final && summary.issues.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(() => { process.exitCode = 1; });
}
