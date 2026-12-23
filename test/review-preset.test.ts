import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerApi } from "../src/http/routes.js";
import { Router, startListener } from "../src/http/server.js";
import { TaskService } from "../src/service/task-service.js";
import { SettingsStore } from "../src/settings.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";

test("HTTP and chief MCP support deliberation through the same preset and reject mixed modes", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "timo-preset-"));
  const { service, db, writer, bus } = TaskService.open(defaultConfig({}, home));
  const settingsStore = new SettingsStore(home, {});
  const chatStore = new ChatStore(db);
  const gateway = new CapabilityMcpGateway({ service });
  const router = new Router();
  registerApi(router, {
    service, settingsStore, ledger: writer.ledger, bus, startedAt: new Date().toISOString(), t3Configured: false,
  });
  registerChiefTools(gateway, { service, settingsStore, chatStore, chatBus: new ChatStreamBus() });
  const token = "review-fixture";
  const listener = await startListener({ router, target: { host: "127.0.0.1", port: 0 }, token });
  t.after(async () => {
    await listener.close();
    await gateway.close();
    service.close();
    rmSync(home, { recursive: true, force: true });
  });
  await gateway.start();

  const teamExecutors = ["codex", "pi", "opencode"];
  settingsStore.save({ assistant: { teamExecutors } });
  assert.deepEqual(settingsStore.load().assistant.teamExecutors, teamExecutors);
  const post = (options: object) => fetch(`http://127.0.0.1:${listener.port}/api/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ requestId: "fixture", requestText: "比较两套备选方案", kind: "review", reviewPreset: "deliberation", ...options }),
  });
  for (const invalid of [
    { kind: "repo_delivery", reviewPreset: undefined, steps: [] },
    { kind: "assistant_chat" }, { kind: "repo_delivery" }, { steps: [] }, { reviewPreset: "other" },
    { teamExecutors: ["codex"] }, { teamExecutors: ["t3", "pi"] }, { teamExecutors: null },
    { reviewPreset: undefined, teamExecutors },
  ]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal(service.listTasks().length, 0);
  const roles = (taskId: string) => service.coordinator.children(taskId).map(c => c.executorId);
  const response = await post({});
  assert.equal(response.status, 201);
  assert.deepEqual(roles((await response.json() as { taskId: string }).taskId), ["codex", "pi", "codex", "pi", "codex", "opencode"]);
  assert.equal((await post({ teamExecutors: ["pi", "codex"] })).status, 409);
  const override = { requestId: "explicit-team", teamExecutors: ["opencode", "codex"], executorId: "pi" };
  const explicit = await post(override);
  assert.equal(explicit.status, 201);
  const explicitId = (await explicit.json() as { taskId: string }).taskId;
  assert.deepEqual(roles(explicitId), ["opencode", "codex", "opencode", "codex", "opencode", "pi"]);
  const repeated = await (await post(override)).json() as { taskId: string; reused: boolean };
  assert.equal(repeated.taskId, explicitId);
  assert.equal(repeated.reused, true);
  const ordinary = await post({ requestId: "ordinary", reviewPreset: undefined });
  assert.equal(ordinary.status, 201);
  assert.deepEqual(roles((await ordinary.json() as { taskId: string }).taskId), []);

  const chief = gateway.issueChiefToken({ executorId: "qwen-code", sessionId: chatStore.defaultSessionId() });
  const call = (mode: string) => fetch(`${chief.url}/call`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool: "timo_delegate_task", args: {
      requestText: "拟定方案", reviewPreset: "deliberation", teamExecutors: ["pi", "codex"], mode,
    } }),
  });
  assert.equal((await (await call("repo_delivery")).json() as { isError: boolean }).isError, true);
  const created = await (await call("review")).json() as { data: { taskId: string } };
  assert.deepEqual(roles(created.data.taskId), ["pi", "codex", "pi", "codex", "pi", "qwen-code"]);
  assert.equal(chatStore.list().filter((message) => message.role === "task_card").length, 1);
});
