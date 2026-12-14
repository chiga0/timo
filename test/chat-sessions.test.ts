import { test } from "node:test";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CapabilityMcpGateway } from "../src/gateway/mcp-gateway.js";
import { registerChiefTools } from "../src/gateway/chief-tools.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/store/database.js";
import { DEFAULT_CHAT_SESSION_ID, ChatStore, ChatStreamBus } from "../src/store/chat.js";
import { migrate } from "../src/store/migrations.js";
import { TaskService } from "../src/service/task-service.js";
import { MainChatRunner } from "../src/service/chat-runner.js";
import { ExecutorRegistry, type ExecutionAdapter, type RunStreamEvent, type SpawnRequest, type SpawnResult } from "../src/adapters/execution.js";
import { defaultConfig } from "../src/config.js";
import { Router, newSessionToken, startListener } from "../src/http/server.js";
import { registerApi } from "../src/http/routes.js";

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "timo-chat-sessions-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function openDb(dir: string): Database {
  const db = new Database(join(dir, "timo.sqlite"));
  migrate(db);
  return db;
}

/** Minimal fake executor that streams one deterministic reply per turn. */
function echoAdapter(replies: Record<string, string>): { adapter: ExecutionAdapter; prompts: string[] } {
  const prompts: string[] = [];
  const adapter: ExecutionAdapter = {
    id: "qwen-code",
    async probe() {
      return {
        id: "qwen-code",
        displayName: "Qwen Code",
        kind: "cli",
        available: true,
        capabilities: { streaming: true, steer: false, resume: false, mcpGateway: false },
      };
    },
    async spawn(req: SpawnRequest, onEvent: (event: RunStreamEvent) => void): Promise<SpawnResult> {
      prompts.push(req.prompt);
      // Match against the current user message rather than the conversation history.
      const current = req.prompt.slice(req.prompt.lastIndexOf("## 用户最新消息"));
      const key = Object.keys(replies).find((k) => current.includes(k));
      const text = (key && replies[key]) || "好的。";
      onEvent({ seq: 1, runId: req.runId, taskId: req.taskId, type: "text_delta", at: Date.now(), summary: text });
      return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: text };
    },
    async resume(runId: string) {
      return { runId, externalId: null, status: "failed", exitCode: 1, output: "" };
    },
    async steer() {
      return { accepted: false };
    },
    async interrupt() {
      return { interrupted: true };
    },
  };
  return { adapter, prompts };
}

test("migration adopts every legacy chat message into one default session titled after the first prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "timo-chat-migration-"));
  try {
    const path = join(dir, "legacy.sqlite");
    // Build a genuine pre-multi-session database by replaying the historical
    // migrations, then insert real rows and upgrade.
    const legacy = new Database(path);
    legacy.raw.exec(`
      CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE chat_messages (
        message_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        task_id TEXT,
        executor_id TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'done',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        attachments_json TEXT
      );
      INSERT INTO chat_messages VALUES ('m1','user','帮我梳理一下主对话的历史消息留存策略',NULL,NULL,NULL,'done','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z',NULL);
      INSERT INTO chat_messages VALUES ('m2','assistant','好的，我来梳理。',NULL,NULL,NULL,'done','2026-11-01T00:00:01.000Z','2026-11-01T00:00:01.000Z',NULL);
      INSERT INTO schema_migrations VALUES ('0001-init','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0002-notification-dedupe','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0003-event-ledger','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0004-execution-revocation','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0005-policy-inbox-proposals','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0006-inbox-action','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0007-task-pipeline','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0008-task-management','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0009-main-chat','2026-11-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES ('0010-chat-attachments','2026-11-01T00:00:00Z');
    `);

    const result = migrate(legacy);
    assert.equal(result.applied[0], "0011-chat-sessions");

    const store = new ChatStore(legacy);
    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.sessionId, DEFAULT_CHAT_SESSION_ID);
    assert.equal(sessions[0]?.messageCount, 2);
    assert.equal(sessions[0]?.title, "帮我梳理一下主对话的历史消息留存策略".slice(0, 30));

    const adopted = store.list(50, DEFAULT_CHAT_SESSION_ID);
    assert.deepEqual(adopted.map((m) => m.messageId), ["m1", "m2"]);
    assert.ok(adopted.every((m) => m.sessionId === DEFAULT_CHAT_SESSION_ID));
    // Bare list() falls back to the most recent session, so legacy callers keep working.
    assert.equal(store.list(50).length, 2);

    // Idempotent: replaying the migration never duplicates the default session.
    const replay = migrate(legacy);
    assert.equal(replay.applied.length, 0);
    assert.equal(store.listSessions().length, 1);
    legacy.raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChatStore isolates sessions, auto-titles on the first prompt and cascades deletes", () => {
  const dir = mkdtempSync(join(tmpdir(), "timo-chat-store-"));
  try {
    const db = openDb(dir);
    const store = new ChatStore(db);
    const a = store.createSession();
    const b = store.createSession("已命名的会话");
    assert.equal(a.title, "");

    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const u1 = store.append({ sessionId: a.sessionId, role: "user", content: "第一个会话的第一个问题", now: at(1) });
    store.append({ sessionId: a.sessionId, role: "assistant", content: "回答 A1", status: "done", now: at(2) });
    store.append({ sessionId: b.sessionId, role: "user", content: "B 会话的问题", now: at(3) });
    // The first meaningful prompt backfills an empty title; a second one must not overwrite it.
    store.append({ sessionId: a.sessionId, role: "user", content: "第二个问题", now: at(4) });

    assert.equal(store.getSession(a.sessionId)?.title, "第一个会话的第一个问题");
    assert.equal(store.getSession(b.sessionId)?.title, "已命名的会话");
    assert.equal(store.get(u1.messageId)?.sessionId, a.sessionId);

    assert.deepEqual(
      store.list(50, a.sessionId).map((m) => m.content),
      ["第一个会话的第一个问题", "回答 A1", "第二个问题"],
    );
    assert.deepEqual(
      store.list(50, b.sessionId).map((m) => m.content),
      ["B 会话的问题"],
    );

    const listed = store.listSessions();
    assert.equal(listed.length, 2);
    // Most recently updated session first, with real message counts.
    assert.equal(listed[0]?.sessionId, a.sessionId);
    assert.equal(listed[0]?.messageCount, 3);
    assert.equal(listed[1]?.messageCount, 1);
    assert.equal(store.defaultSessionId(), a.sessionId);

    const renamed = store.renameSession(b.sessionId, "  改名了  ");
    assert.equal(renamed?.title, "改名了");

    const removed = store.deleteSession(a.sessionId);
    assert.equal(removed.deleted, true);
    assert.equal(removed.removedMessages, 3);
    assert.equal(store.getSession(a.sessionId), undefined);
    assert.equal(store.list(50, a.sessionId).length, 0);
    assert.equal(store.list(50, b.sessionId).length, 1, "deleting one session must not touch another");
    assert.equal(store.listSessions().length, 1);
    db.raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChatStore cursor paging walks backwards without gaps or duplicates", () => {
  const dir = mkdtempSync(join(tmpdir(), "timo-chat-paging-"));
  try {
    const db = openDb(dir);
    const store = new ChatStore(db);
    const session = store.createSession("分页");
    for (let i = 1; i <= 25; i += 1) {
      store.append({
        sessionId: session.sessionId,
        role: i % 2 === 1 ? "user" : "assistant",
        content: `m${i}`,
        now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }

    // Newest page, exactly one page of data -> cursor is null (no more history).
    const newest = store.page(session.sessionId, { limit: 25 });
    assert.equal(newest.messages.length, 25);
    assert.equal(newest.hasMore, false);
    assert.equal(newest.nextBefore, null);

    // Walk the whole timeline two pages at a time and reassemble it.
    const collected: string[] = [];
    let page = store.page(session.sessionId, { limit: 10 });
    collected.push(...page.messages.map((m) => m.content));
    let guard = 0;
    while (page.nextBefore && guard < 10) {
      page = store.page(session.sessionId, { limit: 10, before: page.nextBefore });
      collected.unshift(...page.messages.map((m) => m.content));
      guard += 1;
      if (!page.hasMore) assert.equal(page.nextBefore, null);
    }
    assert.deepEqual(collected, Array.from({ length: 25 }, (_, idx) => `m${idx + 1}`));

    // Exactly one full page before the cursor -> hasMore false, nextBefore null.
    const second = store.page(session.sessionId, { limit: 20 });
    assert.equal(second.messages.length, 20);
    assert.ok(second.nextBefore);
    const tail = store.page(session.sessionId, { limit: 5, before: second.nextBefore });
    assert.deepEqual(tail.messages.map((m) => m.content), ["m1", "m2", "m3", "m4", "m5"]);
    assert.equal(tail.hasMore, false);
    assert.equal(tail.nextBefore, null);
    db.raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MainChatRunner keeps message streams and conversation history in the originating session", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const config = defaultConfig({}, home);
    const { service, db } = TaskService.open(config);
    try {
      const chatStore = new ChatStore(db);
      const chatBus = new ChatStreamBus();
      const { adapter, prompts } = echoAdapter({ "会话A的问题": "A 的回答", "会话B的问题": "B 的回答" });
      const registry = new ExecutorRegistry();
      registry.register(adapter);
      await registry.probeAll();
      const runner = new MainChatRunner({ home, chatStore, chatBus, service, executors: registry });

      const sessionA = chatStore.createSession().sessionId;
      const firstA = runner.send({ text: "会话A的问题", executorId: "qwen-code", sessionId: sessionA });
      assert.equal(firstA.kind, "chat");
      await new Promise((resolve) => setTimeout(resolve, 60));

      // A different session sends next; its own stream must stay separate.
      const sessionB = chatStore.createSession().sessionId;
      const firstB = runner.send({ text: "会话B的问题", executorId: "qwen-code", sessionId: sessionB });
      assert.equal(firstB.kind, "chat");
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.equal(firstA.kind === "chat" ? firstA.assistantMessage.sessionId : "", sessionA);
      assert.equal(firstB.kind === "chat" ? firstB.assistantMessage.sessionId : "", sessionB);
      assert.deepEqual(chatStore.list(50, sessionA).map((m) => m.content), ["会话A的问题", "A 的回答"]);
      assert.deepEqual(chatStore.list(50, sessionB).map((m) => m.content), ["会话B的问题", "B 的回答"]);
      const promptB = prompts.at(-1) ?? "";
      const currentB = promptB.slice(promptB.lastIndexOf("## 用户最新消息"));
      assert.match(currentB, /会话B的问题/);
      assert.doesNotMatch(promptB, /会话A的问题|A 的回答/, "a new topic must not inherit another session transcript");
      assert.equal(chatStore.getSession(sessionA)?.title, "会话A的问题");

      // Switching back resumes that topic's own earlier conversation.
      runner.send({ text: "接着上一个问题再说一点", executorId: "qwen-code", sessionId: sessionA });
      await new Promise((resolve) => setTimeout(resolve, 60));
      runner.send({ text: "再补充一下", executorId: "qwen-code", sessionId: sessionA });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const promptA3 = prompts.at(-1) ?? "";
      const currentA3 = promptA3.slice(promptA3.lastIndexOf("## 用户最新消息"));
      assert.match(promptA3, /## 最近主对话上下文/);
      assert.match(promptA3, /会话A的问题/);
      assert.match(promptA3, /A 的回答/);
      assert.match(currentA3, /再补充一下/, "the turn's own message is what the executor answers");
      assert.doesNotMatch(promptA3, /会话B的问题|B 的回答/, "another session is excluded from history");
      chatStore.deleteSession(sessionB);
      assert.throws(() => runner.send({ text: "过期请求", sessionId: sessionB }), { name: "ChatSessionNotFoundError" });
      assert.equal(chatStore.getSession(sessionB), undefined);
    } finally {
      service.close();
    }
  });
});

test("HTTP API lists, creates, pages, renames and deletes sessions", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const config = defaultConfig({}, home);
    const { service, db, writer, bus } = TaskService.open(config);
    const token = newSessionToken();
    const deps = {
      service,
      ledger: writer.ledger,
      bus,
      startedAt: new Date().toISOString(),
      t3Configured: false,
      chatStore: new ChatStore(db),
    };
    const router = new Router();
    registerApi(router, deps);
    const listener = await startListener({ router, target: { host: "127.0.0.1", port: 0 }, token });
    const base = `http://127.0.0.1:${listener.port}`;
    const call = (path: string, method = "GET", body?: unknown): Promise<{ status: number; body: any }> =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
        const req = request(
          `${base}${path}`,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => (text += chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text === "" ? undefined : JSON.parse(text) }));
          },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      });

    try {
      const created = await call("/api/chat/sessions", "POST", { title: "" });
      assert.equal(created.status, 201);
      const sessionId = created.body.session.sessionId as string;

      // Seed 45 messages through the store so paging has enough to walk.
      const store = new ChatStore(db);
      for (let i = 1; i <= 45; i += 1) {
        store.append({
          sessionId,
          role: i % 2 === 1 ? "user" : "assistant",
          content: i === 1 ? "  长会话  起点  " : `msg-${i}`,
          now: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        });
      }

      const sessions = await call("/api/chat/sessions");
      assert.equal(sessions.status, 200);
      const summary = sessions.body.sessions.find((s: { sessionId: string }) => s.sessionId === sessionId);
      assert.ok(summary);
      assert.equal(summary.messageCount, 45);
      assert.equal(summary.title, "长会话 起点", "title is backfilled from the first prompt");

      const firstPage = await call(`/api/chat?sessionId=${sessionId}&limit=20`);
      assert.equal(firstPage.status, 200);
      assert.equal(firstPage.body.messages.length, 20);
      assert.equal(firstPage.body.hasMore, true);
      assert.equal(firstPage.body.messages.at(-1).content, "msg-45");
      assert.equal(firstPage.body.sessionTitle, "长会话 起点");

      const older = await call(`/api/chat?sessionId=${sessionId}&limit=20&before=${encodeURIComponent(firstPage.body.nextBefore)}`);
      assert.equal(older.status, 200);
      assert.equal(older.body.messages.at(-1).content, "msg-25");
      const oldest = await call(`/api/chat?sessionId=${sessionId}&limit=20&before=${encodeURIComponent(older.body.nextBefore)}`);
      assert.equal(oldest.body.messages.length, 5);
      assert.equal(oldest.body.hasMore, false);
      assert.equal(oldest.body.nextBefore, null);
      assert.equal(oldest.body.messages[0].content, "  长会话  起点  ");

      const bad = await call(`/api/chat?sessionId=${sessionId}&before=not-a-cursor`);
      assert.equal(bad.status, 400);

      const renamed = await call(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, "PATCH", { title: "改过的标题" });
      assert.equal(renamed.body.session.title, "改过的标题");

      const removed = await call(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, "DELETE");
      assert.equal(removed.status, 200);
      assert.equal(removed.body.removedMessages, 45);
      assert.ok(removed.body.defaultSessionId);
      const missing = await call(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, "DELETE");
      assert.equal(missing.status, 404);

      // Cross-session switching keeps each stream intact: the remaining default session is empty.
      const remaining = await call("/api/chat");
      assert.equal(remaining.status, 200);
      assert.equal(remaining.body.messages.length, 0);
      assert.equal(remaining.body.sessionId, removed.body.defaultSessionId);
    } finally {
      await listener.close();
      service.close();
    }
  });
});

test("native MCP and the HTTP bridge attach task cards to the issuing session", async () => {
  await withTempDir(async (home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const chatStore = new ChatStore(db);
    const gateway = new CapabilityMcpGateway({ service });
    registerChiefTools(gateway, { service, chatStore, chatBus: new ChatStreamBus() });
    const client = new McpClient({ name: "session-test", version: "1" });
    await gateway.start();
    try {
      const a = chatStore.createSession("A", { now: "2026-01-01T00:00:00.000Z" });
      const b = chatStore.createSession("B", { now: "2026-01-01T00:01:00.000Z" });
      assert.equal(chatStore.defaultSessionId(), b.sessionId);
      const turn = gateway.issueChiefToken({ sessionId: a.sessionId, executorId: "pi", model: "test-model" });
      const request = (text: string) => ({ mode: "review", requestText: text });
      const bridge = await fetch(`${turn.url}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "timo_delegate_task", args: request("HTTP 合成分析") }),
      });
      assert.equal(bridge.status, 200);
      await client.connect(new StreamableHTTPClientTransport(new URL(turn.url)));
      const native = await client.callTool({ name: "timo_delegate_task", arguments: { ...request("MCP 合成分析"),
        steps: [{ id: "a", requestText: "第一视角" }, { id: "b", requestText: "第二视角" }],
      } });
      assert.equal(native.isError, false);
      const cards = chatStore.list(10, a.sessionId);
      assert.deepEqual(cards.map((message) => [message.role, message.executorId, message.model]), [
        ["task_card", "pi", "test-model"], ["task_card", "pi", "test-model"],
      ]);
      assert.deepEqual(chatStore.list(10, b.sessionId), []);
      const coordinated = cards.find(card => card.content === "MCP 合成分析")!;
      assert.equal(service.getTask(coordinated.taskId!).reviewSteps?.length, 2);

      chatStore.deleteSession(a.sessionId);
      const late = await fetch(`${turn.url}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "timo_delegate_task", args: request("删除后迟到的请求") }),
      });
      assert.equal(late.status, 400);
      assert.equal(chatStore.getSession(a.sessionId), undefined);
      assert.equal(service.listTasks().length, 2, "deleting chat does not delete tasks and late requests do not add them");
    } finally {
      await client.close();
      await gateway.close();
      service.close();
    }
  });
});

test("separate sessions run concurrently, while same-session turns queue and deletion stays scoped", async () => {
  await withTempDir(async (home) => {
    const { service, db } = TaskService.open(defaultConfig({}, home));
    const chatStore = new ChatStore(db);
    const chatBus = new ChatStreamBus();
    const registry = new ExecutorRegistry();
    const { adapter } = echoAdapter({});
    let releaseA!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseA = resolve; });
    const calls: string[] = [];
    registry.register({
      ...adapter,
      async spawn(req) {
        const current = req.prompt.slice(req.prompt.lastIndexOf("## 用户最新消息"));
        calls.push(current);
        if (current.includes("慢会话 A")) await blocked;
        return { runId: req.runId, externalId: null, status: "succeeded", exitCode: 0, output: "回复" };
      },
    });
    await registry.probeAll();
    const runner = new MainChatRunner({ home, service, chatStore, chatBus, executors: registry });
    const a = chatStore.createSession("A");
    const b = chatStore.createSession("B");
    try {
      runner.send({ sessionId: a.sessionId, text: "慢会话 A" });
      runner.send({ sessionId: a.sessionId, text: "排队等待 A" });
      assert.equal(calls.length, 1);
      runner.send({ sessionId: b.sessionId, text: "独立会话 B" });
      assert.equal(calls.length, 2);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(chatStore.list(10, b.sessionId).at(-1)?.status, "done");
      chatStore.deleteSession(a.sessionId);
      await runner.stop({ sessionId: a.sessionId });
      releaseA();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(calls.length, 2);
      assert.match(calls[1]!, /独立会话 B/);
      assert.equal(chatStore.getSession(a.sessionId), undefined);
      assert.deepEqual(chatStore.list(10, b.sessionId).map((message) => [message.content, message.status]), [
        ["独立会话 B", "done"], ["回复", "done"],
      ]);
    } finally {
      releaseA();
      await runner.stop();
      service.close();
    }
  });
});
