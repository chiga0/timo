import { test } from "node:test";
import assert from "node:assert/strict";

type MergeMessages = (previous: ChatMessage[], server: ChatMessage[]) => ChatMessage[];

async function loadMergeMessages(): Promise<MergeMessages> {
  const { mergeMessages } = (await import("../web/src/chatMerge.js")) as { mergeMessages: MergeMessages };
  return mergeMessages;
}


interface ChatMessage {
  messageId: string;
  sessionId: string;
  role: "user" | "assistant" | "task_card";
  content: string;
  taskId: string | null;
  executorId: string | null;
  model: string | null;
  status: "streaming" | "done" | "error";
  createdAt: string;
  updatedAt: string;
}

function msg(id: string, content: string, status: ChatMessage["status"] = "done"): ChatMessage {
  return {
    messageId: id,
    sessionId: "s1",
    role: id.endsWith("-a") ? "assistant" : "user",
    content,
    taskId: null,
    executorId: null,
    model: null,
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("mergeMessages takes the union by messageId: the server window cannot wipe local history", async () => {
  const mergeMessages = await loadMergeMessages();
  const local = Array.from({ length: 200 }, (_, i) => msg(`old-${i}`, `历史 ${i}`));
  const serverWindow = [msg("old-198", "历史 198"), msg("old-199", "历史 199（服务端）"), msg("new-1", "新消息")];

  const merged = mergeMessages(local, serverWindow);
  // 200 local rows + 1 brand-new server row; nothing is dropped and nothing is duplicated.
  assert.equal(merged.length, 201, "local rows outside the server window must still be present");
  assert.equal(new Set(merged.map((m) => m.messageId)).size, merged.length, "no duplicate rows");
  for (let i = 0; i < 200; i += 1) {
    assert.ok(merged.some((m) => m.messageId === `old-${i}`), `old-${i} must survive the merge`);
  }
  assert.equal(merged.find((m) => m.messageId === "old-0")?.content, "历史 0");
  assert.equal(merged.find((m) => m.messageId === "old-199")?.content, "历史 199（服务端）", "server copy wins on id conflict");
  assert.ok(merged.some((m) => m.messageId === "new-1"), "server-only rows are appended");
  // Idempotent: refreshing again with the same page changes nothing.
  assert.deepEqual(
    mergeMessages(merged, serverWindow).map((m) => m.messageId),
    merged.map((m) => m.messageId),
  );
});

test("mergeMessages keeps in-flight streamed text and preserves optimistic rows", async () => {
  const mergeMessages = await loadMergeMessages();
  const local = [msg("u-1", "问题"), msg("u-1-a", "已经在本地渲染的更长的流式内容", "streaming"), msg("optimistic-user-1", "刚发送")];
  const server = [msg("u-1", "问题"), msg("u-1-a", "较短快照", "streaming")];

  const merged = mergeMessages(local, server);
  assert.equal(merged.find((m) => m.messageId === "u-1-a")?.content, "已经在本地渲染的更长的流式内容");
  assert.ok(merged.some((m) => m.messageId === "optimistic-user-1"));
});

test("mergeMessages also preserves plain local-only rows when the server page is empty", async () => {
  const mergeMessages = await loadMergeMessages();
  const local = [msg("k-1", "本地已加载但不在服务端窗口内")];
  assert.deepEqual(mergeMessages(local, []).map((m) => m.messageId), ["k-1"]);
});
