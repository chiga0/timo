import type { Database } from "./database.js";
import type { ChatAttachment } from "./attachments.js";
import { newId, toIso } from "../util.js";

export type ChatRole = "user" | "assistant" | "task_card";
export type ChatMessageStatus = "streaming" | "done" | "error";

export interface ChatMessage {
  messageId: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  taskId: string | null;
  executorId: string | null;
  model: string | null;
  status: ChatMessageStatus;
  attachments?: ChatAttachment[];
  createdAt: string;
  updatedAt: string;
}

export interface ChatSession {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatSessionSummary extends ChatSession {
  messageCount: number;
  lastMessageAt: string | null;
}

interface ChatRow {
  message_id: string;
  session_id?: string | null;
  role: ChatRole;
  content: string;
  task_id: string | null;
  executor_id: string | null;
  model: string | null;
  status: ChatMessageStatus;
  attachments_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface ChatSessionRow {
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
  last_message_at?: string | null;
}

/** Session adopted by legacy (pre-multi-session) rows; also the first-run fallback. */
export const DEFAULT_CHAT_SESSION_ID = "default";
const AUTO_TITLE_LENGTH = 30;

function autoTitle(content: string): string {
  return content.replace(/\s+/g, " ").trim().slice(0, AUTO_TITLE_LENGTH);
}

function toSession(row: ChatSessionRow): ChatSession {
  return {
    sessionId: row.session_id,
    title: row.title ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseAttachments(raw?: string | null): ChatAttachment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as ChatAttachment[]) : undefined;
  } catch {
    return undefined;
  }
}

function toMessage(row: ChatRow): ChatMessage {
  const attachments = parseAttachments(row.attachments_json);
  return {
    messageId: row.message_id,
    sessionId: row.session_id || DEFAULT_CHAT_SESSION_ID,
    role: row.role,
    content: row.content,
    taskId: row.task_id ?? null,
    executorId: row.executor_id ?? null,
    model: row.model ?? null,
    status: row.status,
    ...(attachments ? { attachments } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persistent timeline for the fixed global Main Chat (`User <-> Timo`).
 * Conversational Q&A lives here directly without polluting `tasks`; delegated
 * async jobs appear here as live-updating `task_card` entries linked to `taskId`.
 */
export class ChatStore {
  private legacySessionId: string | null = null;

  constructor(private readonly db: Database) {}

  /**
   * Tail of one session's timeline, oldest first. Falls back to the most recently
   * updated session so a bare `list()` (CLI, Chief-of-Staff context, legacy
   * callers) still sees the conversation the user is actually in.
   */
  list(limit = 200, sessionId = this.defaultSessionId()): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *, rowid AS rid FROM chat_messages
           WHERE session_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC, rid ASC`,
      )
      .all(sessionId, limit) as ChatRow[];
    return rows.map(toMessage);
  }

  /**
   * Most recent messages across ALL sessions, oldest first. Route A keeps one
   * shared Chief-of-Staff context, so recall spans sessions; the caller narrows
   * the window (e.g. to messages predating the current turn).
   */
  recentContext(limit = 32): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *, rowid AS rid FROM chat_messages
           ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC, rid ASC`,
      )
      .all(limit) as ChatRow[];
    return rows.map(toMessage);
  }

  /**
   * Cursor paging backwards (towards older messages). `before` is the
   * `(created_at, rowid)` cursor of the oldest message the client already holds;
   * omit it to read the newest page. Returns the page oldest-first plus the
   * `nextBefore` cursor to request the previous page (`null` = no more history).
   */
  page(
    sessionId: string,
    opts: { limit?: number; before?: { createdAt: string; rowid: number } | null } = {},
  ): { messages: ChatMessage[]; nextBefore: { createdAt: string; rowid: number } | null; hasMore: boolean } {
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 200;
    const rows = (
      opts.before
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, rowid AS rid FROM chat_messages
                 WHERE session_id = ? AND (created_at < ? OR (created_at = ? AND rowid < ?))
                 ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, rid ASC`,
            )
            .all(sessionId, opts.before.createdAt, opts.before.createdAt, opts.before.rowid, limit + 1)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, rowid AS rid FROM chat_messages
                 WHERE session_id = ?
                 ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, rid ASC`,
            )
            .all(sessionId, limit + 1)
    ) as Array<ChatRow & { rid: number }>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(rows.length - limit) : rows;
    const oldest = pageRows[0];
    return {
      messages: pageRows.map(toMessage),
      nextBefore: hasMore && oldest ? { createdAt: oldest.created_at, rowid: Number(oldest.rid) } : null,
      hasMore,
    };
  }

  get(messageId: string): ChatMessage | undefined {
    const row = this.db.prepare("SELECT * FROM chat_messages WHERE message_id = ?").get(messageId) as ChatRow | undefined;
    return row ? toMessage(row) : undefined;
  }

  append(input: {
    messageId?: string;
    sessionId?: string;
    role: ChatRole;
    content?: string;
    taskId?: string | null;
    executorId?: string | null;
    model?: string | null;
    status?: ChatMessageStatus;
    attachments?: ChatAttachment[];
    now?: string;
  }): ChatMessage {
    const id = input.messageId ?? newId();
    const now = input.now ?? toIso(new Date());
    const sessionId = input.sessionId ?? this.defaultSessionId();
    this.ensureSession(sessionId, { now });
    const attachmentsJson =
      input.attachments && input.attachments.length > 0 ? JSON.stringify(input.attachments) : null;
    this.db
      .prepare(
        `INSERT INTO chat_messages (message_id, session_id, role, content, task_id, executor_id, model, status, attachments_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        input.role,
        input.content ?? "",
        input.taskId ?? null,
        input.executorId ?? null,
        input.model ?? null,
        input.status ?? "done",
        attachmentsJson,
        now,
        now,
      );
    // Empty-titled sessions adopt the first meaningful prompt as their title
    // (attachments-only messages carry the auto-generated fallback text and are
    // skipped so a session is never named after its placeholder).
    if (input.role === "user" && !input.attachments?.length) {
      const title = autoTitle(input.content ?? "");
      if (title) {
        this.db
          .prepare("UPDATE chat_sessions SET title = ? WHERE session_id = ? AND title = ''")
          .run(title, sessionId);
      }
    }
    this.touchSession(sessionId, now);
    return this.get(id)!;
  }

  update(messageId: string, patch: { content?: string; status?: ChatMessageStatus; now?: string }): ChatMessage | undefined {
    const now = patch.now ?? toIso(new Date());
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (patch.content !== undefined) {
      sets.push("content = ?");
      params.push(patch.content);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      params.push(now);
      params.push(messageId);
      this.db.prepare(`UPDATE chat_messages SET ${sets.join(", ")} WHERE message_id = ?`).run(...params);
    }
    return this.get(messageId);
  }

  removeByTaskId(taskId: string): void {
    this.db.prepare("DELETE FROM chat_messages WHERE task_id = ?").run(taskId);
  }

  /** Deletes one message (used by `DELETE /api/chat?messageId=`). */
  remove(messageId: string): boolean {
    const res = this.db.prepare("DELETE FROM chat_messages WHERE message_id = ?").run(messageId) as { changes?: number };
    return Number(res.changes ?? 0) > 0;
  }

  removeBySessionId(sessionId: string): number {
    const res = this.db.prepare("DELETE FROM chat_messages WHERE session_id = ?").run(sessionId) as { changes?: number };
    return Number(res.changes ?? 0);
  }

  // ---- Sessions ----

  defaultSessionId(): string {
    const latest = this.db
      .prepare("SELECT session_id FROM chat_sessions ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get() as { session_id: string } | undefined;
    if (latest) return latest.session_id;
    if (this.legacySessionId) return this.legacySessionId;
    const created = this.createSession("", { id: DEFAULT_CHAT_SESSION_ID });
    this.legacySessionId = created.sessionId;
    return created.sessionId;
  }

  listSessions(): ChatSessionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, COUNT(m.message_id) AS message_count, MAX(m.updated_at) AS last_message_at
         FROM chat_sessions s LEFT JOIN chat_messages m ON m.session_id = s.session_id
         GROUP BY s.session_id
         ORDER BY s.updated_at DESC, s.rowid DESC`,
      )
      .all() as ChatSessionRow[];
    return rows.map((row) => ({
      ...toSession(row),
      messageCount: Number(row.message_count ?? 0),
      lastMessageAt: row.last_message_at ?? null,
    }));
  }

  getSession(sessionId: string): ChatSession | undefined {
    const row = this.db.prepare("SELECT * FROM chat_sessions WHERE session_id = ?").get(sessionId) as ChatSessionRow | undefined;
    return row ? toSession(row) : undefined;
  }

  createSession(title?: string, opts: { id?: string; now?: string } = {}): ChatSession {
    const id = opts.id ?? `sess-${newId()}`;
    const now = opts.now ?? toIso(new Date());
    this.db
      .prepare("INSERT INTO chat_sessions (session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run(id, (title ?? "").trim(), now, now);
    return this.getSession(id)!;
  }

  renameSession(sessionId: string, title: string, now = toIso(new Date())): ChatSession | undefined {
    this.db.prepare("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE session_id = ?").run(title.trim(), now, sessionId);
    return this.getSession(sessionId);
  }

  touchSession(sessionId: string, now = toIso(new Date())): void {
    this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE session_id = ?").run(now, sessionId);
  }

  /** Deletes a session and every message it owns. Returns the number of messages removed. */
  deleteSession(sessionId: string): { deleted: boolean; removedMessages: number } {
    return this.db.transaction(() => {
      const removedMessages = this.removeBySessionId(sessionId);
      const res = this.db.prepare("DELETE FROM chat_sessions WHERE session_id = ?").run(sessionId) as { changes?: number };
      return { deleted: Number(res.changes ?? 0) > 0, removedMessages };
    });
  }

  /** Creates the session row lazily; the Main Chat runner forwards sessionIds that may not exist yet. */
  ensureSession(sessionId: string, opts: { title?: string; now?: string } = {}): ChatSession {
    const existing = this.getSession(sessionId);
    if (existing) return existing;
    return this.createSession(opts.title ?? "", { id: sessionId, now: opts.now });
  }

  /** Marks any leftover `streaming` messages from a previous process crash/restart as `done`. */
  settleOrphanedStreaming(now = toIso(new Date())): number {
    const res = this.db
      .prepare(
        `UPDATE chat_messages
         SET status = 'done', updated_at = ?
         WHERE status = 'streaming'`,
      )
      .run(now) as { changes?: number };
    return Number(res.changes ?? 0);
  }

  clear(): void {
    this.db.prepare("DELETE FROM chat_messages").run();
  }
}

export type ChatStreamFrame =
  | { event: "chat_message"; data: ChatMessage }
  | { event: "chat_delta"; data: { messageId: string; delta: string; content: string } }
  | { event: "chat_step"; data: { messageId: string; type: string; summary: string; at: number } }
  | { event: "chat_done"; data: ChatMessage }
  | { event: "task_progress"; data: { taskId: string; runId: string; type: string; summary: string; at: number } };

/** In-process fan-out bus powering real-time SSE streaming to the Main Chat UI. */
export class ChatStreamBus {
  private readonly listeners = new Set<(frame: ChatStreamFrame) => void>();

  publish(frame: ChatStreamFrame): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(frame);
      } catch {
        // Ignore broken subscriber.
      }
    }
  }

  subscribe(listener: (frame: ChatStreamFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
