import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { TaskService } from "../src/service/task-service.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { reviewCommand } from "../src/service/chat-routing.js";
import { SettingsStore } from "../src/settings.js";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "timo-routing-"));
  const { service, db } = TaskService.open(defaultConfig({}, home));
  t.after(() => { service.close(); rmSync(home, { recursive: true, force: true }); });
  const chatStore = new ChatStore(db);
  const settingsStore = new SettingsStore(home, {});
  const runner = new MainChatRunner({ home, service, settingsStore, chatStore, chatBus: new ChatStreamBus() });
  return { runner, service, chatStore, settingsStore, home };
}

test("only explicit analysis commands force delegation, one user turn and a single parent card", t => {
  const { runner, service, chatStore, settingsStore } = setup(t);
  for (const text of ["会审是什么意思？", "请介绍 /后台", "/后台开发", "/会审记录", "看看仓库的进展"]) {
    assert.equal(reviewCommand(text), undefined);
  }
  const settings = settingsStore.load();
  settings.assistant.teamExecutors = ["opencode", "pi", "codex"];
  settingsStore.save(settings);
  const created = runner.send({ text: "/会审 比较两个方案", executorId: "pi" });
  assert.equal(created.kind, "task");
  assert.equal(service.listTasks().length, 1);
  assert.equal(chatStore.getSession(created.userMessage.sessionId)?.title, "比较两个方案");
  assert.deepEqual(chatStore.list().map(m => m.role), ["user", "task_card"]);
  const children = service.coordinator.children(created.taskId);
  assert.deepEqual(children.map(s => s.executorId), ["opencode","pi","opencode","pi","opencode","codex"]);
  assert.equal(children.filter(s => s.status === "accepted").length, 2);
});

test("failed commands leave neither tasks nor messages", t => {
  const { runner, service, chatStore } = setup(t);
  for (const input of [{ text: "/会审" }, { text: "/会审 预算", executorId: "t3" }, { text: "/续办 旧任务" }]) {
    assert.throws(() => runner.send(input));
  }
  assert.equal(service.listTasks().length, 0);
  assert.equal(chatStore.list().length, 0);
});

test("continuation retains a bounded redacted result after paging, isolated to the originating session", t => {
  const { runner, service, chatStore } = setup(t);
  const a = chatStore.createSession("话题甲").sessionId;
  const b = chatStore.createSession("话题乙").sessionId;
  const initial = runner.send({ text: "/后台 分析试用数据", sessionId: a, executorId: "pi" });
  assert.equal(initial.kind, "task");
  const text = "/续办 " + initial.taskId.slice(0,8) + " 核对风险";
  assert.throws(() => runner.send({ text, sessionId: a }));
  service.completeAssistantChat(initial.taskId, "fixture", "待复核 F42 token=synthetic-secret " + "x".repeat(4000));
  for (let i = 0; i < 205; i++) chatStore.append({ sessionId: a, role: "user", content: "其他话题" });
  assert.throws(() => runner.send({ text, sessionId: b }));
  const next = runner.send({ text, sessionId: a });
  assert.equal(next.kind, "task");
  assert.notEqual(initial.taskId, next.taskId);
  assert.equal(service.getTask(next.taskId).executorId, "pi");
  assert.equal(service.getTask(initial.taskId).status, "completed");
  const goal = service.getTask(next.taskId).requestText!;
  assert.match(goal, /F42/);
  assert.doesNotMatch(goal, /synthetic-secret/);
  assert.ok(goal.length < 3300);
  assert.equal(next.taskCardMessage.content, "核对风险");
  const rerouted = runner.send({ text, sessionId: a, executorId: "opencode" });
  assert.equal(rerouted.kind, "task");
  assert.equal(service.getTask(rerouted.taskId).executorId, "opencode");
  assert.equal(chatStore.list(50, b).length, 0);
});

test("delivery is explicit, uses a registered Git workspace and rejects ambiguity before enqueue", t => {
  const { runner, service, chatStore, settingsStore, home } = setup(t);
  const path = join(home, "sample");
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  execFileSync("git", ["-C", path, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "base"]);
  const folder = { id: "demo", name: "example", path, baseRef: "main", checkCommand: "echo ok" };
  const settings = settingsStore.load();
  settings.folders = [folder, { ...folder, id: "other" }];
  settingsStore.save(settings);
  for (const text of ["/交付 demo", "/交付 example 验收", "/交付 未知 验收", "/交付 " + path + " 验收"]) {
    assert.throws(() => runner.send({ text }));
  }
  assert.equal(chatStore.list().length, 0);
  const created = runner.send({ text: "/交付 demo 修正文档", executorId: "pi" });
  assert.equal(created.kind, "task");
  const task = service.getTask(created.taskId);
  assert.equal(task.kind, "repo_delivery");
  assert.equal(task.requestText, "修正文档");
  assert.equal(task.repos![0]!.name, "example");
  assert.deepEqual(chatStore.list().map(m => m.role), ["user", "task_card"]);
});
