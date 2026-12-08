import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ExecutorRegistry } from "../src/adapters/execution.js";
import { defaultConfig } from "../src/config.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import { registerMemoryWorkerTools } from "../src/gateway/tools.js";
import { assembleTaskContext } from "../src/knowledge/context.js";
import { MemoryDreamer } from "../src/memory/dreamer.js";
import { MemoryStore } from "../src/memory/store.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { TaskService } from "../src/service/task-service.js";
import { defaultUserSettings, SettingsStore } from "../src/settings.js";
import { ChatStore, ChatStreamBus } from "../src/store/chat.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "timo-mem-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("MemoryStore CRUD, 0600 permissions, secret redaction, traversal guard, and lean index", async () => {
  await withTempDir((home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const store = new MemoryStore(home, db);

      // 1. Write instructions with a secret-like token -> redacted and stored with 0600 mode
      const inst = store.write({
        category: "instructions",
        title: "用户准则",
        content: "Always reply concisely.\nAuthorization: Bearer sk-secret-token-1234567890",
      });
      assert.equal(inst.memoryKey, "instructions");
      assert.equal(inst.version, 1);
      const mode = statSync(inst.filePath).mode & 0o777;
      assert.equal(mode, 0o600);
      const readBack = store.read("instructions");
      assert.ok(readBack);
      assert.ok(!readBack.content.includes("sk-secret-token-1234567890"), "secrets must be redacted");

      // 2. Write note -> index-only in prompt section (content not inlined)
      store.write({
        key: "note:api-gotcha",
        category: "note",
        title: "Order API Gotcha",
        summary: "Requires --experimental-test flag",
        content: "SECRET_BODY_DO_NOT_INLINE_IN_STARTUP_INDEX",
      });

      // 3. Path traversal rejection
      assert.throws(() =>
        store.write({
          key: "../escape",
          category: "note",
          title: "bad",
          content: "bad",
        }),
      );

      // 4. Past reports deduplication
      const r1 = store.appendPastReport({ dedupeKey: "mr:101", summary: "Reported MR 101 CI green" });
      const r2 = store.appendPastReport({ dedupeKey: "mr:101", summary: "Reported MR 101 CI green" });
      assert.equal(r1.appended, true);
      assert.equal(r2.duplicate, true);
      assert.equal(store.hasRecentReport("mr:101"), true);

      // 5. Lean index prompt section
      store.writeTaskProgress("task-abc123", "Step 1 done, running tests next", "Step 1 done");
      const prompt = store.buildIndexPromptSection({ currentTaskId: "task-abc123", readOnly: true });
      assert.match(prompt, /Always reply concisely/);
      assert.match(prompt, /note:api-gotcha/);
      assert.ok(!prompt.includes("SECRET_BODY_DO_NOT_INLINE_IN_STARTUP_INDEX"));
      assert.match(prompt, /Current Task Progress/);
      assert.match(prompt, /READ-ONLY/);
    } finally {
      service.close();
    }
  });
});

test("Worker MCP enforces read-only personal memory while Chief MCP has full memory CRUD", async () => {
  await withTempDir(async (home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const memoryStore = new MemoryStore(home, db);
    const memoryDreamer = new MemoryDreamer({ memoryStore, taskStore: new (await import("../src/store/tasks.js")).TaskStore(db) });
    const gateway = new CapabilityMcpGateway({ service });
    registerMemoryWorkerTools(gateway, { memoryStore });
    registerChiefTools(gateway, { service, memoryStore, memoryDreamer });
    await gateway.start();

    const task = service.createTask({ requestId: "mem-mcp-1", kind: "review", requestText: "Inspect codebase" });
    const otherTask = service.createTask({ requestId: "mem-mcp-2", kind: "review", requestText: "Other" });

    const workerClient = new McpClient({ name: "worker", version: "1" });
    const chiefClient = new McpClient({ name: "chief", version: "1" });
    try {
      const workerUrl = gateway.issueUrl(task.taskId, 1);
      await workerClient.connect(new StreamableHTTPClientTransport(new URL(workerUrl)));
      const workerTools = (await workerClient.listTools()).tools.map((t) => t.name);
      assert.ok(workerTools.includes("timo_memory_list"));
      assert.ok(workerTools.includes("timo_memory_read"));
      assert.ok(workerTools.includes("timo_update_task_progress"));
      assert.ok(!workerTools.includes("timo_memory_write"), "Worker must NOT see timo_memory_write");
      assert.ok(!workerTools.includes("timo_memory_delete"), "Worker must NOT see timo_memory_delete");

      // Worker updates its own task progress
      const progRes = await workerClient.callTool({
        name: "timo_update_task_progress",
        arguments: { content: "Found root cause in retry.ts", summary: "Found root cause" },
      });
      assert.equal(progRes.isError, false);
      assert.ok(memoryStore.read(`task:${task.taskId}`)?.content.includes("retry.ts"));
      assert.equal(memoryStore.read(`task:${otherTask.taskId}`), null);

      // Chief writes instructions & notes
      const chiefToken = gateway.issueChiefToken({ sessionId: "default" });
      await chiefClient.connect(new StreamableHTTPClientTransport(new URL(chiefToken.url)));
      const writeRes = await chiefClient.callTool({
        name: "timo_memory_write",
        arguments: { category: "note", key: "note:deploy", title: "Deploy Note", content: "Never deploy on Friday" },
      });
      assert.equal(writeRes.isError, false);
      assert.ok(memoryStore.read("note:deploy")?.content.includes("Never deploy on Friday"));
    } finally {
      await workerClient.close();
      await chiefClient.close();
      await gateway.close();
      service.close();
    }
  });
});

test("MemoryDreamer prunes stale terminal task memories, dedupes past reports, and updates dream patterns", async () => {
  await withTempDir(async (home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const { TaskStore } = await import("../src/store/tasks.js");
    const taskStore = new TaskStore(db);
    const memoryStore = new MemoryStore(home, db);
    const dreamer = new MemoryDreamer({ memoryStore, taskStore });
    try {
      // Create an old completed task & a deleted task memory
      const t = service.createTask({ requestId: "dream-t1", kind: "review", requestText: "Old review" });
      const oldIso = "2026-01-01T00:00:00.000Z";
      taskStore.setStatus(t.taskId, "completed", null, oldIso);
      memoryStore.writeTaskProgress(t.taskId, "old progress", "old", "worker", oldIso);
      memoryStore.writeTaskProgress("nonexistent-task-id", "orphan progress", "orphan", "worker", oldIso);

      const report = await dreamer.runDreamCycle({ now: new Date("2026-12-08T12:00:00.000Z"), retainTaskDays: 7 });
      assert.ok(report.prunedTaskMemories.includes(`task:${t.taskId}`));
      assert.ok(report.prunedTaskMemories.includes("task:nonexistent-task-id"));
      assert.equal(report.updatedPatternsNote, true);
      assert.ok(memoryStore.read("note:dream-patterns"));
    } finally {
      service.close();
    }
  });
});

test("Hybrid Knowledge Index & Prompt-Cache prefix ordering keep static prefix before dynamic suffix", async () => {
  await withTempDir(async (home) => {
    const docsDir = join(home, "docs");
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, "a-small.md"), "Small doc content\n".repeat(35));
    writeFileSync(join(docsDir, "b-large.md"), "Large doc content\n".repeat(600));

    const settings = defaultUserSettings();
    settings.knowledge = [{ id: "k1", name: "Docs", path: docsDir, scope: "global", enabled: true }];
    const assembled = assembleTaskContext(settings, [], { inlineThresholdBytes: 512, maxTotalBytes: 32_000 });
    assert.ok(assembled.knowledgeSnippets.some((s) => s.filePath.includes("a-small.md")));
    assert.ok(assembled.knowledgeIndex.some((e) => e.filePath.includes("b-large.md") && !e.inlined));

    // Verify MainChatRunner places memory/skills prefix before active tasks & user message
    const { service, db } = TaskService.open(defaultConfig({}, home));
    try {
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const memoryStore = new MemoryStore(home, db);
      memoryStore.write({ category: "instructions", title: "Rules", content: "STATIC_MEMORY_PREFIX" });
      const settingsStore = new SettingsStore(home);
      settingsStore.save(settings);

      let capturedPrompt = "";
      const registry = new ExecutorRegistry();
      registry.register({
        id: "pi",
        async probe() {
          return { id: "pi", kind: "cli", available: true, capabilities: {} };
        },
        async spawn(req) {
          capturedPrompt = req.prompt;
          return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "ok" };
        },
        async resume() {
          return { runId: "r", externalId: null, status: "succeeded", exitCode: 0, output: "ok" };
        },
        async steer() {
          return { accepted: false };
        },
        async interrupt() {
          return { interrupted: true };
        },
      });
      await registry.probeAll();

      const runner = new MainChatRunner({
        home,
        chatStore,
        chatBus,
        service,
        executors: registry,
        settingsStore,
        memoryStore,
      });
      runner.send({ executorId: "pi", text: "DYNAMIC_USER_SUFFIX" });
      await new Promise((r) => setTimeout(r, 30));

      const memIdx = capturedPrompt.indexOf("STATIC_MEMORY_PREFIX");
      const msgIdx = capturedPrompt.indexOf("DYNAMIC_USER_SUFFIX");
      assert.ok(memIdx > 0 && msgIdx > memIdx, "static memory prefix must precede dynamic user suffix");
    } finally {
      service.close();
    }
  });
});

test("Audit regressions: timo_read_knowledge blocks symlink escape, slugify handles '..', Worker memory strips filePath", async () => {
  await withTempDir(async (home) => {
    const docsDir = join(home, "docs");
    mkdirSync(docsDir, { recursive: true });
    const secretFile = join(home, "outside-secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_ROOT");
    symlinkSync(secretFile, join(docsDir, "escape.md"));

    const settingsStore = new SettingsStore(home);
    const settings = defaultUserSettings();
    settings.knowledge = [{ id: "k1", name: "Docs", path: docsDir, scope: "global", enabled: true }];
    settingsStore.save(settings);

    const { service, db } = TaskService.open(defaultConfig({}, home));
    const memoryStore = new MemoryStore(home, db);
    const gateway = new CapabilityMcpGateway({ service });
    registerMemoryWorkerTools(gateway, { memoryStore });
    registerChiefTools(gateway, { service, settingsStore, memoryStore });
    await gateway.start();

    const task = service.createTask({ requestId: "sym-1", kind: "review", requestText: "Check" });
    const chiefClient = new McpClient({ name: "chief-sym", version: "1" });
    const workerClient = new McpClient({ name: "worker-sym", version: "1" });
    try {
      const note = memoryStore.write({ category: "note", title: "v1..v2..notes", content: "safe body" });
      assert.ok(!note.memoryKey.includes(".."));

      await workerClient.connect(new StreamableHTTPClientTransport(new URL(gateway.issueUrl(task.taskId, 1))));
      const wRead = await workerClient.callTool({ name: "timo_memory_read", arguments: { key: note.memoryKey } });
      assert.equal(wRead.isError, false);
      const wJson = JSON.parse((wRead.content as Array<{ text: string }>)[0]!.text) as { meta: Record<string, unknown> };
      assert.equal("filePath" in wJson.meta, false, "Worker must not receive host filePath");

      await chiefClient.connect(new StreamableHTTPClientTransport(new URL(gateway.issueChiefToken({ sessionId: "default" }).url)));
      const symRes = await chiefClient.callTool({ name: "timo_read_knowledge", arguments: { path: join(docsDir, "escape.md") } });
      assert.equal(symRes.isError, true);
      const symText = (symRes.content as Array<{ text: string }>)[0]!.text;
      assert.match(symText, /PERMISSION_DENIED/);
      assert.ok(!symText.includes("TOP_SECRET_OUTSIDE_ROOT"));
    } finally {
      await workerClient.close();
      await chiefClient.close();
      await gateway.close();
      service.close();
    }
  });
});
