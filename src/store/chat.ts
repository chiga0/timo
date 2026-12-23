import type { LatestTaskProgress } from "../workspace/run-stream.js";
import type { Database } from "./database.js";
import type { ChatAttachment } from "./attachments.js";
import { newId, toIso } from "../util.js";

export type ChatRole = "user" | "assistant" | "task_card";
export type ChatMessageStatus = "streaming" | "done" | "error";

export interface ChatMessage {
  messageId: string;
  sessionId: string;
  sequence?: number;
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

export interface MainChatView {
  sessionId: string;
  hiddenThrough: number;
  viewVersion: number;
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
  rid?: number;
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
  return content.trim().replace(/^\/(?:会审|后台|交付\s+\S+|续办\s+[a-f0-9-]+)\s+/i, "")
    .replace(/\s+/g, " ").trim().slice(0, AUTO_TITLE_LENGTH);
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
    ...(row.rid !== undefined ? { sequence: Number(row.rid) } : {}),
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
export class ChatSessionNotFoundError extends Error {
  override readonly name = "ChatSessionNotFoundError";
}

export class ChatStore {

  constructor(private readonly db: Database) {}

  transaction<T>(work: () => T): T {
    return this.db.transaction(work);
  }

  /** Match a card in this conversation even when it is outside the current history window. */
  resolveCard(sessionId: string, prefix: string): string | undefined {
    if (!/^[a-f0-9-]{8,36}$/i.test(prefix)) return;
    const rows = this.db.prepare(
      "SELECT DISTINCT task_id FROM chat_messages WHERE session_id = ? AND role = 'task_card' AND task_id LIKE ? LIMIT 2",
    ).all(sessionId, prefix + "%") as { task_id: string }[];
    return rows.length === 1 ? rows[0]!.task_id : undefined;
  }

  /** Full history for the assistant and background jobs. A cleared display does not affect this query. */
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

  /** Conversation history preceding this user message, ordered even when timestamps tie. */
  contextBefore(sessionId: string, messageId: string, limit = 15): ChatMessage[] {
    const rows = this.db.prepare(
      `SELECT *, rowid AS rid FROM chat_messages
       WHERE session_id = ? AND rowid < (
         SELECT rowid FROM chat_messages WHERE message_id = ? AND session_id = ?
       ) AND trim(content) <> ''
       ORDER BY rowid DESC LIMIT ?`,
    ).all(sessionId, messageId, sessionId, limit) as ChatRow[];
    return rows.reverse().map(toMessage);
  }

  /**
   * Cursor paging backwards (towards older messages). `before` is the
   * `(created_at, rowid)` cursor of the oldest message the client already holds;
   * omit it to read the newest page. Returns the page oldest-first plus the
   * `nextBefore` cursor to request the previous page (`null` = no more history).
   */
  page(
    sessionId: string,
    opts: { limit?: number; hiddenThrough?: number; before?: { createdAt: string; rowid: number } | null } = {},
  ): { messages: ChatMessage[]; nextBefore: { createdAt: string; rowid: number } | null; hasMore: boolean } {
    const limit = opts.limit && opts.limit > 0 ? opts.limit : 200;
    const hiddenThrough = opts.hiddenThrough ?? 0;
    const rows = (
      opts.before
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, rowid AS rid FROM chat_messages
                 WHERE session_id = ? AND rowid > ? AND (created_at < ? OR (created_at = ? AND rowid < ?))
                 ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, rid ASC`,
            )
            .all(sessionId, hiddenThrough, opts.before.createdAt, opts.before.createdAt, opts.before.rowid, limit + 1)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, rowid AS rid FROM chat_messages
                 WHERE session_id = ? AND rowid > ?
                 ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, rid ASC`,
            )
            .all(sessionId, hiddenThrough, limit + 1)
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
    const row = this.db.prepare("SELECT *, rowid AS rid FROM chat_messages WHERE message_id = ?").get(messageId) as ChatRow | undefined;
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
        // Deleting the newest task card can free its rowid. Never reuse a sequence hidden by a clear.
        `INSERT INTO chat_messages (rowid, message_id, session_id, role, content, task_id, executor_id, model, status, attachments_json, created_at, updated_at)
         VALUES (MAX(COALESCE((SELECT MAX(rowid) FROM chat_messages), 0),
                     COALESCE((SELECT hidden_through FROM main_chat_view), 0)) + 1,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    return this.mainView().sessionId;
  }

  /** Pin once. Activity, title edits and deliveries in legacy topics cannot move the main chat. */
  mainView(): MainChatView {
    const read = () => this.db.prepare(
      "SELECT session_id AS sessionId, hidden_through AS hiddenThrough, view_version AS viewVersion FROM main_chat_view",
    ).get() as MainChatView | undefined;
    return read() ?? this.db.transaction(() => {
      const existing = read();
      if (existing) return existing;
      const chosen = this.db.prepare(`
        SELECT session_id FROM chat_sessions
        ORDER BY EXISTS(SELECT 1 FROM chat_messages WHERE session_id = chat_sessions.session_id) DESC,
                 updated_at DESC, rowid DESC LIMIT 1
      `).get() as { session_id: string } | undefined;
      const sessionId = chosen?.session_id ?? this.createSession().sessionId;
      this.db.prepare("INSERT INTO main_chat_view (singleton, session_id) VALUES (1, ?)").run(sessionId);
      return read()!;
    });
  }

  /** A display boundary only. Keep message identity, context, task links and pending replies intact. */
  setMainView(action: "clear" | "restore", expected: Partial<MainChatView> = {}): MainChatView | undefined {
    return this.db.transaction(() => {
      const current = this.mainView();
      if ((expected.sessionId !== undefined && expected.sessionId !== current.sessionId) ||
          (expected.viewVersion !== undefined && expected.viewVersion !== current.viewVersion)) return undefined;
      const hiddenThrough = action === "clear"
        ? (this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS last FROM chat_messages WHERE session_id = ?")
            .get(current.sessionId) as { last: number }).last
        : 0;
      if (current.hiddenThrough !== hiddenThrough) {
        this.db.prepare("UPDATE main_chat_view SET hidden_through = ?, view_version = view_version + 1 WHERE singleton = 1")
          .run(hiddenThrough);
      }
      return this.mainView();
    });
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
      // Stop session-bound reminders and assistant timers, including deliveries deferred by quiet hours.
      // Ordinary proactive messages keep their existing fallback to the default session.
      const now = toIso(new Date());
      this.db.prepare("UPDATE timers SET enabled = 0, updated_at = ? WHERE session_id = ? AND timer_action IN ('reminder','assistant') AND status = 'active'")
        .run(now, sessionId);
      this.db.prepare(`UPDATE message_outbox SET status = 'suppressed', updated_at = ?
        WHERE target_session_id = ? AND status IN ('pending', 'deferred_quiet')
        AND category = 'timer_report' AND (dedupe_key LIKE 'event-message:briefing:%' OR dedupe_key LIKE 'event-message:timer:%')`).run(now, sessionId);
      const removedMessages = this.removeBySessionId(sessionId);
      const res = this.db.prepare("DELETE FROM chat_sessions WHERE session_id = ?").run(sessionId) as { changes?: number };
      return { deleted: Number(res.changes ?? 0) > 0, removedMessages };
    });
  }

  /** Creates an explicitly supplied session for trusted store callers, if needed. */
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
    this.setMainView("clear");
  }
}

export type ChatStreamFrame =
  | { event: "chat_view"; data: MainChatView }
  | { event: "chat_message"; data: ChatMessage }
  | { event: "chat_delta"; data: { messageId: string; delta: string; content: string } }
  | { event: "chat_step"; data: { messageId: string; type: string; summary: string; at: number } }
  | { event: "chat_done"; data: ChatMessage }
  | { event: "task_progress"; data: LatestTaskProgress };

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
