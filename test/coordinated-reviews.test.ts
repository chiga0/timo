import { RunStreamStore } from "../src/workspace/run-stream.js";
import { inconsistentDifference, reportLimit } from "../src/service/report-text.js";
import { resolveReviewSteps } from "../src/service/review-preset.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { ExecutorRegistry, type SpawnRequest } from "../src/adapters/execution.js";
import { TaskService } from "../src/service/task-service.js";
import { TaskRunner } from "../src/service/runner.js";
import { TaskStore } from "../src/store/tasks.js";
import { ArtifactStore } from "../src/store/artifacts.js";

const request = { requestId: "review-fixture", kind: "review" as const, requestText: "审计合成样例", executorId: "fake" };
const steps = [
  { id: "first", requestText: "检查正确性" },
  { id: "second", requestText: "核查验收范围" },
  { id: "final", requestText: "复核证据", dependsOn: ["first", "second"] },
];

function fixture(t: TestContext, outputs: string[] = [], offsets: number[] = []) {
  const home = mkdtempSync(join(tmpdir(), "timo-review-dag-"));
  const config = defaultConfig({}, home);
  let opened = TaskService.open(config);
  t.after(() => { opened.service.close(); rmSync(home, { recursive: true, force: true }); });
  const calls: SpawnRequest[] = [];
  const runStreams = new RunStreamStore(home);
  const executors = new ExecutorRegistry();
  executors.register({
    id: "fake",
    async probe() { return { id: "fake", kind: "cli", available: true, capabilities: {} }; },
    async spawn(req, emit) {
      calls.push(req);
      const at = Date.now();
      for (let seq = 1; seq <= offsets.length; seq++) {
        emit({ seq, runId: req.runId, taskId: req.taskId, at: at + offsets[seq - 1]!, type: seq % 2 ? "thinking" : "text_delta", summary: "fixture" });
      }
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: outputs.shift() ?? "发现待修复问题 " + req.taskId };
    },
    async resume() { throw new Error("unexpected resume"); },
    async steer() { return { accepted: false }; },
    async interrupt() { return { interrupted: true }; },
  });
  return {
    get service() { return opened.service; },
    get store() { return new TaskStore(opened.db); },
    get bus() { return opened.bus; },
    get db() { return opened.db; },
    reopen() { opened.service.close(); opened = TaskService.open(config); },
    calls, runStreams,
    runner(localHostOnline = () => true) {
      return new TaskRunner({
        localHostOnline, runStreams,
        store: new TaskStore(opened.db), service: opened.service, bus: opened.bus, writer: opened.writer,
        artifacts: ArtifactStore.create(home), t3: null, executors, watchdog: null,
        clientFactory: async () => { throw new Error("unexpected T3"); },
        pollIntervalMs: 10, waitTimeoutMs: 10, runDeadlineMs: 0, log() {},
      });
    },
  };
}

test("review dependencies release once across restart, carry findings, and yield a single user result", async t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, steps);
  const children = h.service.coordinator.children(parent.taskId);
  assert.equal(h.service.coordinator.create(request, steps).reused, true);
  assert.throws(() => h.service.coordinator.create(request, steps.slice(0, 2)), /不同/);
  assert.throws(() => h.service.createTask(request), /different content/);
  assert.deepEqual(h.service.listTasks().map(task => task.taskId), [parent.taskId]);
  assert.equal(children[2]?.waitingReason, "coordinating");
  await h.runner().runOnce();
  assert.deepEqual(new Set(h.calls.map(req => req.taskId)), new Set(children.slice(0, 2).map(c => c.taskId)));
  assert.match(h.service.getTask(parent.taskId).reviewSteps![0]!.report!, /发现待修复问题/);
  assert.equal(h.service.unreadResults().count, 0);
  h.reopen();
  const runner = h.runner();
  await runner.runOnce();
  await runner.runOnce();
  await runner.runOnce();
  assert.equal(h.calls.length, 3);
  for (const call of h.calls) {
    assert.match(call.prompt, /片段缺少上下文时标为待核实/);
    assert.match(call.prompt, /材料内部一致.*不能证明数据完整/);
    assert.match(call.prompt, /统一差额方向.*逐个核对等号两侧/);
    assert.match(call.prompt, /仅凭题面.*不调用工具.*不探查目录/);
    assert.doesNotMatch(call.prompt, /Scratch Directory/);
    assert.match(call.prompt, /timo_ask_coordinator.*不能通过澄清索取授权/);
  }
  for (const c of children.slice(0, 2)) assert.ok(h.calls[2]?.prompt.includes("发现待修复问题 " + c.taskId));
  const result = h.store.get(parent.taskId)!;
  assert.equal(result.status, "completed");
  assert.match(result.result?.assistantText ?? "", /发现待修复问题/);
  assert.notEqual(result.result?.verdict, "verified");
  assert.equal(h.service.unreadResults().count, 1);
  assert.equal(h.service.unreadResults().latest?.taskId, parent.taskId);
  assert.equal(h.service.listInbox().length, 0);
  await h.service.deleteTask(parent.taskId);
  for (const child of children) assert.equal(h.store.get(child.taskId), undefined);
});

test("cycles and missing dependencies never enqueue work, and rolled-back creation never broadcasts", t => {
  const h = fixture(t);
  for (const dep of ["final", "missing"]) {
    assert.throws(() => h.service.coordinator.create(request, [{ ...steps[0]!, dependsOn: [dep] }, ...steps.slice(1)]), /成环/);
  }
  assert.throws(() => h.service.createReview(request, [{ ...steps[0], steps }, steps[1]]), /嵌套/);
  assert.throws(() => h.db.transaction(() => {
    h.service.coordinator.create(request, steps);
    assert.equal(h.bus.publishedSeqs.length, 0);
    throw new Error("simulated rollback");
  }), /simulated rollback/);
  assert.equal(h.bus.publishedSeqs.length, 0);
  assert.equal(h.store.listPendingDispatches().length, 0);
});

test("failed child cancels pending siblings and leaves one actionable failure on the parent", async t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, steps);
  const children = h.service.coordinator.children(parent.taskId);
  h.store.setStatus(children[0]!.taskId, "failed", null, new Date().toISOString());
  const runner = h.runner();
  await runner.runOnce();
  await runner.runOnce();
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.get(parent.taskId)?.status, "failed");
  assert.deepEqual(h.service.coordinator.children(parent.taskId).map(c => c.status), ["failed", "stopped", "stopped"]);
  assert.deepEqual(h.service.listInbox().map(i => i.taskId), [parent.taskId]);
});

test("stopping a review survives restart, including held steps and late worker reports", async t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, steps);
  const children = h.service.coordinator.children(parent.taskId);
  const first = children[0]!.taskId;
  const now = new Date().toISOString();
  h.store.setStatus(first, "running", null, now);
  h.store.setRun(first, "unconfirmed", now);
  assert.match((await h.runner().steerTask(first, "other")).reason!, /协作计划/);
  h.service.stopTask(parent.taskId);
  h.reopen();
  const runner = h.runner();
  for (let i = 0; i < 3; i++) await runner.runOnce();
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.get(parent.taskId)?.status, "stopped");
  assert.equal(h.store.getEvidence<{ interrupted: boolean }>(parent.taskId, "stopReceipt")?.interrupted, false);
  assert.match(h.service.getTask(parent.taskId).progress!.current, /退出未确认/);
  await assert.rejects(h.service.handoffTask(first, { toExecutor: "fake", workspaces: {} as never }), /协作计划/);
  for (const child of children) {
    assert.equal(h.service.completeAssistantChat(child.taskId, "late", "late").status, "ignored_after_stop");
    assert.equal(h.store.get(child.taskId)?.status, "stopped");
  }
});

test("review slots and attempt ceiling are shared across siblings", t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, [...steps.slice(0, 2), {id:"third",requestText:"三"}, {id:"fourth",requestText:"四"}]);
  const children = h.service.coordinator.children(parent.taskId);
  assert.equal(children.filter(c => c.status === "accepted").length, 3);
  const now = new Date().toISOString();
  h.store.setEvidence(children[0]!.taskId, "attemptsUsed", h.service.standingPolicy.budget.maxAttempts - 1, now);
  assert.equal(h.service.coordinator.claimAttempt(children[1]!.taskId, now), true);
  h.reopen();
  assert.equal(h.service.coordinator.claimAttempt(children[2]!.taskId, now), false);
});

test("a deadline that elapsed while offline blocks every unstarted step after restart", async t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, steps);
  h.db.prepare("UPDATE tasks SET created_at = ? WHERE task_id = ?").run("2020-01-01T00:00:00.000Z", parent.taskId);
  h.reopen();
  const runner = h.runner();
  await runner.runOnce();
  await runner.runOnce();
  assert.equal(h.calls.length, 0);
  assert.match(h.store.get(parent.taskId)?.failureReason ?? "", /时限/);
});

test("unanswered clarification blocks its dependants but allows independent review work", async t => {
  const h = fixture(t);
  const parent = h.service.coordinator.create(request, steps);
  const first = h.service.coordinator.children(parent.taskId)[0]!;
  h.store.setStatus(first.taskId, "running", null, new Date().toISOString());
  h.service.askCoordinator(first.taskId, "需要审核哪个版本？", true);
  h.reopen();
  const runner = h.runner();
  await runner.runOnce();
  await runner.runOnce();
  assert.equal(h.calls.length, 1);
  assert.equal(h.service.listInbox()[0]?.taskId, parent.taskId);
  const question = h.service.getTask(parent.taskId).reviewSteps?.[0]?.question;
  assert.ok(question);
  h.service.answerCoordinator(parent.taskId, question.id, "合成样例 v2");
  assert.throws(() => h.service.answerCoordinator(parent.taskId, question.id, "旧答复"));
  for (let i = 0; i < 3; i++) await runner.runOnce();
  assert.equal(h.calls.length, 3);
  assert.ok(h.calls[1]?.prompt.includes("合成样例 v2"));
  assert.equal(h.store.get(parent.taskId)?.status, "completed");
  assert.equal(h.service.listInbox().length, 0);
});

test("clarifications survive restart, share one parent decision and cannot revive a stopped review", async t => {
  const h = fixture(t);
  const { taskId } = h.service.createReview(request, steps);
  const [a,b] = h.service.coordinator.children(taskId);
  for (const child of [a!, b!]) {
    h.store.setStatus(child.taskId, "running", null, new Date().toISOString());
    assert.equal(h.service.askCoordinator(child.taskId, "总目标？", false).goal, request.requestText);
    assert.equal(h.service.askCoordinator(child.taskId, "用哪个基线？", true).waiting, true);
  }
  h.reopen();
  h.service.coordinator.tick();
  assert.deepEqual(h.service.listInbox().map(i => i.taskId), [taskId]);
  const [first, second] = h.service.getTask(taskId).reviewSteps!;
  const id = first!.question!.id;
  h.service.answerCoordinator(taskId, id, "使用样例 A");
  assert.throws(() => h.service.answerCoordinator(taskId, id, "重复"), /问题已处理/);
  assert.equal(h.service.listInbox().length, 1);
  await h.runner().runOnce();
  assert.ok(h.calls.some(c => c.prompt.includes("使用样例 A")));
  h.service.stopTask(taskId);
  assert.throws(() => h.service.answerCoordinator(taskId, second!.question!.id, "迟到"), /问题已处理/);
  assert.equal(h.service.listInbox().length, 0);
});

test("deliberation keeps proposals independent, passes cross-reviews to revision and publishes one decision after restart", async t => {
  const h = fixture(t);
  const plan = resolveReviewSteps({ reviewPreset: "deliberation" });
  const { taskId } = h.service.createReview(request, plan);
  assert.equal(h.service.createReview(request, plan).reused, true);
  assert.throws(() => h.service.createReview(request, JSON.parse(JSON.stringify(plan))), /不同/);
  const children = h.service.coordinator.children(taskId);
  assert.equal(children.length, 6);
  const runner = h.runner();
  await runner.runOnce();
  assert.equal(h.calls.length, 2);
  h.reopen();
  const next = h.runner();
  for (let i = 0; i < 10 && h.store.get(taskId)?.status === "waiting"; i++) await next.runOnce();
  assert.equal(h.calls.length, 6);
  const report = (i: number) => "发现待修复问题 " + children[i]!.taskId;
  const prompt = (i: number) => h.calls.find((call) => call.taskId === children[i]!.taskId)!.prompt;
  assert.ok(!prompt(0).includes(report(1)) && !prompt(1).includes(report(0)));
  assert.ok(prompt(2).includes(report(1)) && !prompt(2).includes(report(0)));
  assert.ok(prompt(3).includes(report(0)) && !prompt(3).includes(report(1)));
  for (const i of [4, 5]) for (let j = 0; j < i; j++) assert.ok(prompt(i).includes(report(j)));
  assert.equal(h.store.get(taskId)?.result?.assistantText, report(5));
  assert.equal(h.service.getTask(taskId).reviewSteps?.filter(s => s.report).length, 6);
  assert.equal(h.service.getTask(taskId).deliberation, true);
  assert.equal(h.service.unreadResults().count, 1);
});

test("coordinated summaries show the latest worker activity without exposing intermediate reports", t => {
  const h = fixture(t);
  const { taskId } = h.service.coordinator.create(request, steps);
  const [a, b] = h.service.coordinator.children(taskId);
  const heartbeat = new Date(Date.now() + 60_000).toISOString();
  h.store.setEvidence(a!.taskId, "lastActivityAt", heartbeat, heartbeat);
  h.store.setEvidence(b!.taskId, "lastActivityAt", "2001-01-01T00:00:00.000Z", heartbeat);
  const detail = h.service.getTask(taskId);
  assert.equal(detail.progress?.lastActivityAt, heartbeat);
  assert.equal(detail.reviewSteps?.[0]?.lastActivityAt, heartbeat);
  assert.equal(detail.reviewSteps?.[1]?.lastActivityAt, h.store.get(b!.taskId)?.updatedAt);
  const list = h.service.listTasks();
  assert.equal(list.length, 1);
  assert.equal(list[0]?.progress.lastActivityAt, heartbeat);
  assert.equal(list[0]?.resultSummary, null);
});

test("deliberation preflights every role before creating tasks", t => {
  const h = fixture(t);
  const plan = resolveReviewSteps({ reviewPreset: "deliberation" }, ["codex", "pi", "opencode"]);
  assert.throws(() => h.service.createReview(request, plan, (id) => {
    if (id === "opencode") throw new Error("unavailable judge");
  }), /unavailable judge/);
  assert.equal(h.service.listTasks().length, 0);
});

test("cross-executor reports are redacted before clipping, persisting downstream briefs and publishing", t => {
  const h = fixture(t);
  const { taskId } = h.service.createReview(request, [
    { id: "draft", executorId: "codex", requestText: "提案" },
    { id: "audit", executorId: "pi", requestText: "审查", dependsOn: ["draft"] },
  ]);
  const [draft, audit] = h.service.coordinator.children(taskId);
  const finish = (id: string, text: string) => {
    const now = new Date().toISOString();
    h.store.setStatus(id, "running", null, now);
    h.store.setRun(id, "synthetic-run-" + id, now);
    h.service.completeAssistantChat(id, "synthetic-run-" + id, text);
    h.service.coordinator.tick();
  };
  finish(draft!.taskId, "意见 http://127.0.0.1:12345/mcp/chief/fixture-nonce " + "x".repeat(5920) + " token=" + "fixture-".repeat(50));
  const goal = h.store.view(audit!.taskId)!.brief.goal;
  assert.match(goal, /意见.*已隐藏工具地址.*REDACTED/);
  assert.doesNotMatch(goal, /fixture-/);
  finish(audit!.taskId, "审查结论 password=fixture-password");
  const combined = h.store.get(taskId)!.result!.assistantText!;
  assert.match(combined, /审查结论 password=\[REDACTED\]/);
  assert.doesNotMatch(combined, /fixture-/);
});

test("a burst of streamed tokens does not write one activity record per token", async t => {
  const h = fixture(t, [], Array(1000).fill(0));
  h.db.exec(`CREATE TEMP TABLE activity_writes (id INTEGER);
    CREATE TEMP TRIGGER count_activity BEFORE INSERT ON evidence
    WHEN NEW.name = 'lastActivityAt' BEGIN INSERT INTO activity_writes VALUES (1); END;`);
  const { taskId } = h.service.createTask(request);
  await h.runner().runOnce();
  assert.equal(h.store.get(taskId)?.status, "completed");
  const writes = h.db.prepare("SELECT * FROM activity_writes").all().length;
  assert.equal(writes, 2);
  assert.equal(h.runStreams.read(taskId, h.calls[0]!.runId).length, 1000);
});

test("an overlong report gets one bounded correction and only the compliant answer is published", async t => {
  const h = fixture(t, ["超长的第一版报告", "通过✅"]);
  const { taskId } = h.service.createTask({ ...request, requestText: "核验。报告最多 3 字。" });
  await h.runner().runOnce();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1]!.prompt, /超长的第一版报告/);
  assert.equal(h.store.get(taskId)?.result?.assistantText, "通过✅");
  assert.equal(h.service.unreadResults().count, 1);
});

test("a second overlong report is not published or retried after restart", async t => {
  const h = fixture(t, ["第一份仍超标", "第二份仍超标"]);
  const { taskId } = h.service.createTask({ ...request, requestText: "核验。最终结论限 3 字。" });
  await h.runner().runOnce();
  h.reopen();
  await h.runner().runOnce();
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.get(taskId)?.status, "failed");
  assert.equal(h.service.unreadResults().count, 0);
});

test("offline deliberation survives restart and only corrects the final answer", async t => {
  const h = fixture(t, ["提案一详细", "提案二详细", "审查一详细", "审查二详细", "修订版详细", "最终结论超长", "可行"]);
  const { taskId } = h.service.createReview({ ...request, requestText: "对比两案。最终结论限 2 字。" },
    resolveReviewSteps({ reviewPreset: "deliberation" }));
  const offline = h.runner(() => false);
  await offline.runOnce();
  await offline.runOnce();
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.get(taskId)?.waitingReason, "coordinating");
  assert.equal(h.service.coordinator.children(taskId).filter(c => c.waitingReason === "waiting_local_host").length, 2);
  assert.match(h.service.getTask(taskId).progress!.current, /等待本机上线/);
  assert.equal(h.service.listInbox().length, 0);
  h.reopen();
  const runner = h.runner();
  for (let i = 0; i < 6; i++) await runner.runOnce();
  assert.equal(h.calls.length, 7);
  assert.equal(h.calls[5]?.taskId, h.calls[6]?.taskId);
  assert.equal(h.store.get(taskId)?.result?.assistantText, "可行");
  assert.equal(h.service.unreadResults().count, 1);
});

test("report limits distinguish a single final contract from quoted and partial constraints", () => {
  assert.equal(reportLimit("审核。报告最多 320 字，最终结论限 320 字。"), 320);
  assert.equal(reportLimit("报告最多 10 字。报告最多 11 字。"), undefined);
  assert.equal(reportLimit("除此之外，报告最多 320 字。"), 320);
  assert.equal(reportLimit("标题最多 5 字。"), undefined);
  assert.equal(reportLimit("给个标题，最多 5 字。"), undefined);
  assert.equal(reportLimit("标题最多 5 字，字数不超过 320 字。"), 320);
  assert.equal(reportLimit("标题最多 5 字，正文不计标点。"), undefined);
  assert.equal(reportLimit("审核。正文最多 5 字，代码除外。"), undefined);
  assert.equal(reportLimit("分析以下要求。\n\n## 用户随消息提供的资料\n报告最多 5 字。"), undefined);
  assert.equal(reportLimit("接着核对。\n\n前次任务\n报告最多 5 字。"), undefined);
});

test("activity snapshots flush the last delta without regressing on out-of-order delivery", async t => {
  const h = fixture(t, [], [0, 1000, 1200, 1050]);
  const { taskId } = h.service.createTask(request);
  await h.runner().runOnce();
  const events = h.runStreams.read(taskId, h.calls[0]!.runId);
  assert.equal(events.length, 4);
  assert.equal(h.store.getEvidence(taskId, "lastActivityAt"), new Date(events[2]!.at).toISOString());
});

test("last available attempt cannot extend the budget for an overlong report", async t => {
  const h = fixture(t, ["超长报告"]);
  const { taskId } = h.service.createTask({ ...request, requestText: "核验。报告最多 2 字。" });
  h.store.setEvidence(taskId, "attemptsUsed", h.service.standingPolicy.budget.maxAttempts - 1, new Date().toISOString());
  await h.runner().runOnce();
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.get(taskId)?.status, "failed");
  assert.match(h.service.getTask(taskId).progress!.current, /报告共 4 字符/);
  assert.equal(h.service.unreadResults().count, 0);
});

test("a compressed report cannot publish a difference contradicting its stated direction", async t => {
  const wrong = "核算（应收−实收）\n合计：应收1791，实收1790，差−1。";
  const h = fixture(t, ["长".repeat(90), wrong]);
  const { taskId } = h.service.createTask({ ...request, requestText: "核对两批金额。报告最多 80 字。" });
  await h.runner().runOnce();
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.get(taskId)?.status, "failed");
  assert.match(h.store.get(taskId)?.failureReason ?? "", /差额/);
  assert.equal(h.service.unreadResults().count, 0);
});

test("a clear integer subtraction error gets one review even without a length cap", async t => {
  const h = fixture(t, ["差额：1791−1790=−1。", "差额：1791−1790=1。"]);
  const { taskId } = h.service.createTask(request);
  await h.runner().runOnce();
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.get(taskId)?.result?.assistantText, "差额：1791−1790=1。");
});

test("integer checks respect direction, skip ambiguous units and ignore quoted examples", () => {
  assert.equal(inconsistentDifference("差额（预算-支出）\n合计：支出90，预算100，差额-10。"), true);
  assert.equal(inconsistentDifference("核算（实收−应收）\n合计：应收1791，实收1790，差−1。"), false);
  assert.equal(inconsistentDifference("合计：-3+5=2"), false);
  assert.equal(inconsistentDifference("合计：1.25+2.25=5"), false);
  assert.equal(inconsistentDifference("差值：3元-1美元=2"), false);
  assert.equal(inconsistentDifference("> 差额：2-1=-1。\n~~~\n合计：1+1=3\n~~~"), false);
});

test("review prompts never promote title, historical or quoted lengths to a whole report cap", async t => {
  const h = fixture(t);
  for (const goal of ["标题最多 5 字，正文不限。", "上次用了 25 字以内，评价这个结果。", "审查以下示例。\n```\n报告最多 5 字。\n```", "报告最多 5 字，报告最多 20 字。"]) {
    assert.equal(reportLimit(goal), undefined);
    h.service.createTask({ ...request, requestId: "case-" + h.calls.length, requestText: goal });
    await h.runner().runOnce();
    assert.doesNotMatch(h.calls.at(-1)!.prompt, /本轮输出总计不超过/);
  }
  assert.equal(reportLimit("评估。报告控制在 350 字以内。"), 350);
  assert.equal(reportLimit("评估。全文 350 字以内。"), 350);
});

test("only the decision inherits a final answer cap and the card identifies the active phase", async t => {
  const h = fixture(t);
  const { taskId } = h.service.createReview({ ...request, requestText: "标题最多 6 字。最终结论限 300 字。" },
    resolveReviewSteps({ reviewPreset: "deliberation" }));
  const phases = ["独立提案", "交叉评审", "修订", "裁决"];
  const runner = h.runner();
  for (const phase of phases) {
    h.service.coordinator.tick();
    assert.ok(h.service.getTask(taskId).progress?.current.includes(phase), phase);
    assert.ok(h.service.listTasks()[0]!.progress.current.includes(phase));
    assert.ok(h.service.getTask(taskId).reviewSteps!.filter(s => s.status !== "completed").every(s => s.durationMs === undefined));
    await runner.runOnce();
  }
  assert.equal(h.calls.length, 6);
  for (const call of h.calls.slice(0, 5)) assert.doesNotMatch(call.prompt, /本轮输出总计不超过/);
  assert.match(h.calls[5]!.prompt, /本轮输出总计不超过 300 字/);
  h.service.coordinator.tick();
  const durations = h.service.getTask(taskId).reviewSteps!.map(s => s.durationMs);
  assert.ok(durations.every(ms => ms !== undefined && ms >= 0));
  h.reopen();
  assert.deepEqual(h.service.getTask(taskId).reviewSteps!.map(s => s.durationMs), durations);
  assert.equal(h.service.getTask(taskId).status, "completed");
});

test("step and final constraints stay separate and exclude Markdown examples", () => {
  const goal = "每步最多 180 字。最终结论限 150 字。\n> 报告最多 9 字。\n~~~\n每步最多 12 字。\n~~~";
  assert.equal(reportLimit(goal, "step"), 180);
  assert.equal(reportLimit(goal), 150);
  assert.equal(reportLimit("每步 80 字内。"), undefined);
  assert.equal(reportLimit("每一步 80 字以内。", "step"), 80);
  assert.equal(reportLimit("最终结论限 150 字。", "step"), undefined);
});

test("overlapping phases are both visible and no elapsed time is invented without dispatch evidence", t => {
  const h = fixture(t);
  const { taskId } = h.service.createReview(request, resolveReviewSteps({ reviewPreset: "deliberation" }));
  const [first] = h.service.coordinator.children(taskId);
  h.service.completeAssistantChat(first!.taskId, "fixture", "首份提案");
  h.service.coordinator.tick();
  const task = h.service.getTask(taskId);
  assert.match(task.progress!.current, /独立提案、交叉评审/);
  assert.equal(task.reviewSteps![0]!.status, "completed");
  assert.equal(task.reviewSteps![0]!.durationMs, undefined);
});
