import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { defaultConfig } from "../src/config.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { TaskStore } from "../src/store/tasks.js";
import { TaskService } from "../src/service/task-service.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { SettingsStore } from "../src/settings.js";

type Delegation = { isError?: boolean; data: { taskId?: string; code?: string } };
type Args = Record<string, unknown>;

async function setup(t: TestContext, chief = "pi") {
  const home = mkdtempSync(join(tmpdir(), "timo-routing-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  const chatStore = new ChatStore(db);
  const chatBus = new ChatStreamBus();
  const settingsStore = new SettingsStore(home, {});
  const gateway = new CapabilityMcpGateway({ service });
  registerChiefTools(gateway, { service, chatStore, chatBus, settingsStore });
  await gateway.start();
  const executors = new ExecutorRegistry();
  let planned: Args[] = [];
  let prompt = "";
  const calls: Delegation[] = [];
  executors.register({
    id: chief,
    async probe() { return { id: chief, kind: "cli", available: true, capabilities: {} }; },
    async spawn(req) {
      prompt = req.prompt;
      for (const args of planned) {
        const response = await fetch(req.mcpGatewayUrl + "/call", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ tool: "timo_delegate_task", args }),
        });
        calls.push(await response.json() as Delegation);
      }
      return { runId: req.runId, status: "succeeded", externalId: null, exitCode: 0, output: "已答复" };
    },
    async resume() { throw new Error("unexpected resume"); },
    async steer() { return { accepted: false }; },
    async interrupt() { return { interrupted: false }; },
  });
  await executors.probeAll();
  const runner = new MainChatRunner({ home, service, settingsStore, chatStore, chatBus, executors, mcpGateway: gateway });
  t.after(async () => {
    await runner.shutdown();
    await gateway.close();
    service.close();
    rmSync(home, { recursive: true, force: true });
  });

  // Script the chief's decisions, independent of message syntax. All tool calls use the live turn's token.
  async function turn(text: string, actions: Args[] = [], sessionId?: string) {
    prompt = "";
    planned = actions;
    calls.length = 0;
    const done = new Promise<void>((resolve) => {
      const off = chatBus.subscribe(frame => {
        if (frame.event === "chat_done") { off(); resolve(); }
      });
    });
    const sent = runner.send({ text, sessionId, executorId: chief });
    assert.equal(sent.kind, "chat");
    await done;
    assert.equal(chatStore.get(sent.assistantMessage.messageId)?.status, "done");
    assert.ok(prompt.includes(text), "the chief receives the user's message");
    assert.match(prompt, /useCurrentMessage=true.*省略 requestText.*原样保留字数.*不添加例外/);
    assert.equal(calls.length, actions.length);
    return [...calls];
  }
  const cards = (sessionId?: string) => chatStore.list(1000, sessionId).filter(m => m.role === "task_card");
  return { turn, service, chatStore, cards, settingsStore, home, store: new TaskStore(db) };
}

function created(result: Delegation | undefined): string {
  assert.ok(result?.data.taskId && !result.isError, JSON.stringify(result));
  return result.data.taskId;
}

test("slash text does not bypass the chief or create tasks on its own", async t => {
  const { turn, service, cards } = await setup(t);
  for (const text of ["/后台 分析试用数据", "/会审 比较方案", "/续办 01234567 检查", "/交付 demo 修改文件", "看看仓库的进展"]) {
    await turn(text);
  }
  assert.equal(service.listTasks().length, 0);
  assert.equal(cards().length, 0);
});

test("the chief can pass the exact current request without generating a second specification", async t => {
  const { turn, service, cards } = await setup(t);
  const text = "核对两份导出，差额用实收减应收。\n最多 350 字，不执行命令。";
  const args = { mode: "review", useCurrentMessage: true };
  const [conflict] = await turn("核对并提交报告", [{ ...args, requestText: "只核对，不提交" }]);
  assert.ok(conflict?.isError);
  assert.equal(cards().length, 0);
  assert.equal(service.listTasks().length, 0);
  const results = await turn(text, [args, { ...args, requestText: text }, { mode: "review", requestText: text }]);
  const id = created(results[0]);
  assert.deepEqual(results.map(created), [id, id, id]);
  assert.equal(service.getTask(id).requestText, text);
  assert.deepEqual(cards().map(m => m.content), [text]);
  const secret = "再核对样本 token=synthetic-secret";
  const [automatic, explicit] = await turn(secret, [args, { mode: "review", requestText: secret }]);
  const next = created(automatic);
  assert.equal(created(explicit), next);
  assert.equal(service.getTask(next).requestText, "再核对样本 token=[REDACTED]");
  assert.doesNotMatch(cards().map(m => m.content).join(""), /synthetic-secret/);
  const rejected = await turn("核对", [{ ...args, useCurrentMessage: "yes" }, { mode: "review" }]);
  assert.ok(rejected.every(r => r.isError));
  assert.equal(cards().length, 2);
  const continuation = { ...args, continueFrom: id.slice(0, 8) };
  assert.ok((await turn("接着核对", [continuation]))[0]?.isError);
  service.completeAssistantChat(id, "fixture", "第一轮结论");
  const follow = created((await turn("接着核对，保留原始单位。", [continuation]))[0]);
  assert.match(service.getTask(follow).requestText!, /^接着核对，保留原始单位。.*第一轮结论/s);
});

test("the chief can delegate a deliberation once per turn despite repeated tool calls", async t => {
  const { turn, service, chatStore, cards, settingsStore } = await setup(t);
  const settings = settingsStore.load();
  settings.assistant.teamExecutors = ["opencode", "pi", "codex"];
  settingsStore.save(settings);
  const args = { mode: "review", reviewPreset: "deliberation", requestText: "比较两个方案" };
  const [first, repeated] = await turn("请让小队交叉审查这两个方案", [args, args]);
  const taskId = created(first);
  assert.equal(created(repeated), taskId);
  assert.equal(service.listTasks().length, 1);
  assert.equal(chatStore.list().filter(m => m.role === "user").length, 1);
  assert.deepEqual(cards().map(m => m.taskId), [taskId]);
  const children = service.coordinator.children(taskId);
  assert.deepEqual(children.map(s => s.executorId), ["opencode", "pi", "opencode", "pi", "opencode", "codex"]);
  assert.equal(children.filter(s => s.status === "accepted").length, 2);
  assert.notEqual(created((await turn("按相同要求重新审查", [args]))[0]), taskId);
});

test("configured deliberation ignores model-supplied overrides and preserves the main chat judge across retries", async t => {
  const { turn, service, cards, settingsStore, store } = await setup(t, "qwen-code");
  const settings = settingsStore.load();
  settings.assistant.defaultExecutor = "codex";
  settings.assistant.executorModels["qwen-code"] = "fixture-chief";
  settings.assistant.teamExecutors = ["pi", "opencode"];
  settingsStore.save(settings);

  const args = { mode: "review", reviewPreset: "deliberation", requestText: "交叉审查两个备选方案" };
  const results = await turn("让多名代理交叉审查两个备选方案", [
    { ...args, teamExecutors: ["codex", "qwen-code", "pi"], executorId: "codex", model: "wrong-model" },
    args,
    { ...args, teamExecutors: ["opencode", "codex"], executorId: "pi", model: "another-model" },
    { ...args, model: "ignored" },
  ]);
  const taskId = created(results[0]);
  assert.deepEqual(results.map(created), Array(4).fill(taskId));
  assert.deepEqual(cards().map(m => m.taskId), [taskId]);
  assert.equal(service.listTasks().length, 1);
  const children = service.coordinator.children(taskId);
  assert.deepEqual(children.map(s => s.executorId), ["pi", "opencode", "pi", "opencode", "pi", "qwen-code"]);
  assert.equal(store.executionFor(children.at(-1)!.taskId)?.model, "fixture-chief");
});

test("deliberation continuation uses the main chat or configured judge, not the previous reviewer", async t => {
  const { turn, service, cards, settingsStore } = await setup(t, "qwen-code");
  const settings = settingsStore.load();
  settings.assistant.teamExecutors = ["pi", "opencode"];
  settingsStore.save(settings);
  const initial = created((await turn("先分析方案", [{ mode: "review", requestText: "分析方案", executorId: "pi" }]))[0]);
  assert.equal(service.getTask(initial).executorId, "pi");
  service.completeAssistantChat(initial, "fixture", "上次结论 F42");
  const followUp = { mode: "review", continueFrom: initial.slice(0, 8), requestText: "复核方案" };
  const args = { ...followUp, reviewPreset: "deliberation" };
  const override = { ...args, teamExecutors: ["codex", "pi", "opencode"], executorId: "opencode" };
  for (const judge of ["qwen-code", "codex"]) {
    if (judge === "codex") {
      settings.assistant.teamExecutors = ["pi", "opencode", judge];
      settingsStore.save(settings);
    }
    const before = cards().length;
    const [first, repeated] = await turn("接着让小队交叉复核上次的方案", [args, override]);
    const taskId = created(first);
    assert.equal(created(repeated), taskId);
    assert.deepEqual(cards().slice(before).map(m => m.taskId), [taskId]);
    assert.match(service.getTask(taskId).requestText!, /F42/);
    assert.deepEqual(service.coordinator.children(taskId).map(s => s.executorId),
      ["pi", "opencode", "pi", "opencode", "pi", judge]);
  }
  const ordinary = created((await turn("交回原代理复核", [followUp]))[0]);
  assert.equal(service.getTask(ordinary).executorId, "pi");
  assert.deepEqual(service.coordinator.children(ordinary), []);
});

test("continuation retains a bounded redacted result after paging and clearing, isolated to the original chat", async t => {
  const { turn, service, chatStore, cards } = await setup(t);
  const main = chatStore.defaultSessionId();
  const other = chatStore.createSession("话题乙").sessionId;
  const initial = created((await turn("分析试用数据", [{ mode: "review", requestText: "分析试用数据", executorId: "codex" }]))[0]);
  const followUp = { mode: "review", continueFrom: initial.slice(0, 8), requestText: "核对风险" };
  assert.equal((await turn("现在核对风险", [followUp]))[0]?.isError, true);
  service.completeAssistantChat(initial, "fixture", "待复核 F42 token=synthetic-secret " + "x".repeat(4000));
  for (let i = 0; i < 205; i++) chatStore.append({ role: "user", content: "其他话题" });
  chatStore.clear();
  assert.equal((await turn("核对风险", [followUp], other))[0]?.isError, true);
  assert.equal(cards(other).length, 0);
  assert.equal(service.listTasks().length, 1);
  const next = created((await turn("接着核对上次的风险", [followUp], main))[0]);
  assert.notEqual(initial, next);
  assert.equal(service.getTask(next).executorId, "codex");
  assert.equal(service.getTask(initial).status, "completed");
  const goal = service.getTask(next).requestText!;
  assert.match(goal, /F42/);
  assert.doesNotMatch(goal, /synthetic-secret/);
  assert.ok(goal.length < 3300);
  assert.equal(cards(main).at(-1)?.content, "核对风险");
  const rerouted = created((await turn("改用另一位代理复核", [{ ...followUp, executorId: "opencode" }]))[0]);
  assert.equal(service.getTask(rerouted).executorId, "opencode");
});

test("delivery resolves a registered Git workspace and rejects ambiguous or unknown targets before enqueue", async t => {
  const { turn, service, cards, settingsStore, home } = await setup(t);
  const path = join(home, "sample");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  execFileSync("git", ["-C", path, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base"]);
  const folder = { id: "demo", name: "example", path, baseRef: "main", checkCommand: "echo ok" };
  const settings = settingsStore.load();
  settings.folders = [folder, { ...folder, id: "other", path: join(home, "other") }];
  settingsStore.save(settings);
  const args = { mode: "repo_delivery", requestText: "修正文档", repoNames: ["demo"] };
  const invalid = ["example", "未知", path].map(name => ({ ...args, repoNames: [name] }));
  const rejected = await turn("核实目标仓库", invalid);
  assert.ok(rejected.every(result => result.isError));
  assert.equal(service.listTasks().length, 0);
  assert.equal(cards().length, 0);
  const [first, repeated] = await turn("请在 demo 中修正文档", [args, args]);
  const taskId = created(first);
  assert.equal(created(repeated), taskId);
  const task = service.getTask(taskId);
  assert.equal(task.kind, "repo_delivery");
  assert.equal(task.requestText, "修正文档");
  assert.equal(task.repos![0]!.name, "example");
  assert.deepEqual(cards().map(m => m.taskId), [taskId]);
  const delivery = { mode: "repo_delivery", useCurrentMessage: true };
  const [missing, accepted] = await turn("在 demo 只改示例文件", [delivery, { ...delivery, repoNames: ["demo"] }]);
  assert.equal(missing?.isError, true);
  assert.equal(service.getTask(created(accepted)).requestText, "在 demo 只改示例文件");
});
