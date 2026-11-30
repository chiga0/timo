import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExecutorRegistry, type SpawnRequest } from "../src/adapters/execution.js";
import { DEFAULT_POLICY } from "../src/auth/policy.js";
import { CapabilityInventory } from "../src/capabilities/inventory.js";
import type { CapabilitySnapshot } from "../src/capabilities/types.js";
import { defaultConfig } from "../src/config.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerPlatformTools } from "../src/gateway/tools.js";
import { registerApi } from "../src/http/routes.js";
import { Router, startListener } from "../src/http/server.js";
import { DynamicPlatformAdapter } from "../src/platform/adapter.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { TaskService } from "../src/service/task-service.js";
import { SettingsStore } from "../src/settings.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { TaskStore } from "../src/store/tasks.js";

test("capability snapshot follows live configuration and blocks unavailable work before creating tasks", async () => {
  const root = mkdtempSync(join(tmpdir(), "timo-capabilities-"));
  const home = join(root, "home");
  const { service, db, bus, writer } = TaskService.open(defaultConfig({}, home), {
    policy: {
      source: "file",
      policy: {
        ...DEFAULT_POLICY,
        tier1: DEFAULT_POLICY.tier1.filter((rule) => rule.action !== "open_pull_request"),
        tier2: [...DEFAULT_POLICY.tier2, { action: "open_pull_request" }],
      },
    },
  });
  const settingsStore = new SettingsStore(home, {});
  const skillRegistry = new SkillRegistry(home, {});
  const executors = new ExecutorRegistry();
  const chatStore = new ChatStore(db);
  const chatBus = new ChatStreamBus();
  const gateway = new CapabilityMcpGateway({ service });
  const platform = new DynamicPlatformAdapter(() => null);
  registerPlatformTools(gateway, { service, store: new TaskStore(db), platform });
  const capabilities = new CapabilityInventory({ settingsStore, skillRegistry, executors, gateway, policy: service.standingPolicy });
  registerChiefTools(gateway, { service, settingsStore, skillRegistry, chatStore, chatBus, capabilities });

  let capture!: (request: SpawnRequest) => void;
  const captured = new Promise<SpawnRequest>((resolve) => { capture = resolve; });
  executors.register({
    id: "pi",
    async probe() { return { id: "pi", kind: "cli", available: true, capabilities: { stream: true } }; },
    async spawn(request) {
      capture(request);
      return { runId: request.runId, externalId: request.runId, status: "succeeded", exitCode: 0, output: "当前能力已读取。" };
    },
    async resume() { throw new Error("unexpected resume"); },
    async steer() { return { accepted: false }; },
    async interrupt() { return { interrupted: true }; },
  });
  await executors.probeAll();
  const chatRunner = new MainChatRunner({ home, service, executors, settingsStore, skillRegistry, mcpGateway: gateway, chatStore, chatBus, capabilities });
  const router = new Router();
  registerApi(router, {
    service, ledger: writer.ledger, bus, startedAt: new Date().toISOString(), t3Configured: false,
    settingsStore, skillRegistry, chatStore, chatBus, chatRunner, capabilities, mcpGateway: gateway,
  });
  const token = "local-capabilities-fixture";
  const listener = await startListener({ router, target: { host: "127.0.0.1", port: 0 }, token });
  await gateway.start();
  const request = (path: string, body?: object) => fetch(`http://127.0.0.1:${listener.port}${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const readSnapshot = async () => {
    const result = await request("/api/capabilities");
    assert.equal(result.status, 200);
    return (await result.json() as { capabilities: CapabilitySnapshot }).capabilities;
  };
  const callChief = (url: string, tool: string, args: object = {}) => fetch(`${url}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, args }),
  });
  try {
    const initial = await readSnapshot();
    assert.deepEqual(initial.readyExecutorIds, ["pi"]);
    assert.equal(initial.actions.find((action) => action.id === "chat")?.status, "needs_setup");
    assert.equal(initial.actions.find((action) => action.id === "live_logs")?.status, "unavailable");
    assert.equal(gateway.hasWorkerTool("timo_read_logs"), false);
    const rejectedChat = await request("/api/chat/send", { text: "测试", executorId: "qwen-code" });
    assert.equal(rejectedChat.status, 409);
    assert.equal(chatStore.list(10).length, 0);

    const turn = gateway.issueChiefToken({ executorId: "pi", model: "fixture-model" });
    const fromTool = await callChief(turn.url, "timo_list_capabilities");
    const toolSnapshot = (await fromTool.json() as { data: CapabilitySnapshot }).data;
    assert.equal(toolSnapshot.actions.find((action) => action.id === "review")?.status, "ready");
    assert.equal(toolSnapshot.actions.find((action) => action.id === "repo_delivery")?.status, "needs_setup");
    const invalidTarget = await request("/api/chat/send", { text: "修改资料", executorId: "pi", sourcePath: root });
    assert.equal(invalidTarget.status, 409);
    assert.equal((await invalidTarget.json() as { error: { code: string } }).error.code, "git_target_required");
    assert.equal(chatStore.list(10).length, 0);

    const repo = join(root, "example");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
    const settings = settingsStore.load();
    settingsStore.save({
      ...settings,
      assistant: { ...settings.assistant, defaultExecutor: "pi" },
      folders: [{ id: "example", name: "example", path: repo, kind: "git" }],
      connections: [{ id: "enterprise", name: "测试 Git", kind: "gitlab", baseUrl: "https://git.example.test", credentialKey: "FIXTURE_TOKEN" }],
    });
    skillRegistry.saveManaged({ name: "fixture-skill", description: "fixture", content: "测试资料" });
    const configured = await readSnapshot();
    const chatRes = await request("/api/chat");
    assert.deepEqual((await chatRes.json() as { contextSummary: { capabilities: CapabilitySnapshot } }).contextSummary.capabilities, configured);
    assert.equal(configured.enabledSkillCount, 1);
    assert.equal(configured.actions.find((action) => action.id === "repo_delivery")?.status, "ready");
    assert.equal(configured.connections[0]?.state, "credentials_missing");
    assert.equal(configured.gitWorkspaces[0]?.pullRequestPolicy, "needs_human");

    const requestText = "提交调整后的版本";
    for (const [requirements, expected] of [
      [["deploy_prod"], "capability_unavailable"],
      [["pull_request"], "credentials_missing"],
    ] as const) {
      const response = await callChief(turn.url, "timo_delegate_task", {
        mode: "repo_delivery", repoNames: ["example"], requestText, requiredCapabilities: requirements,
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json() as { data: { code: string } }).data.code, expected);
    }
    assert.deepEqual(service.listTasks(), []);
    const secret = "synthetic-credential-test-only";
    settingsStore.setCredential("FIXTURE_TOKEN", secret);
    const ready = await readSnapshot();
    assert.equal(ready.connections[0]?.state, "credentials_present");
    assert.equal(JSON.stringify(ready).includes(secret), false);
    assert.equal(JSON.stringify(ready).includes("FIXTURE_TOKEN"), false);
    const chat = await request("/api/chat/send", { text: "目前有什么能力？", executorId: "pi" });
    assert.equal(chat.status, 201);
    const prompt = (await captured).prompt;
    assert.match(prompt, /当前能力清单（服务生成）/);
    assert.match(prompt, /"pullRequestPolicy":"needs_human"/);
    assert.ok(!prompt.includes(secret));

    const saved = settingsStore.load();
    settingsStore.save({ ...saved, assistant: { ...saved.assistant, defaultExecutor: "qwen-code" } });
    const response = await callChief(turn.url, "timo_delegate_task", {
      mode: "repo_delivery", repoNames: ["example"], requestText, requiredCapabilities: ["pull_request"],
    });
    assert.equal(response.status, 200);
    const created = (await response.json() as { data: { taskId: string; executorId: string } }).data;
    assert.equal(created.executorId, "pi");
    assert.equal(service.getTaskView(created.taskId)?.grants.some((grant) => grant.action === "open_pull_request"), false);
  } finally {
    await chatRunner.stop();
    await listener.close();
    await gateway.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
