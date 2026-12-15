import type { Database } from "../store/database.js";
import type { ChatStore, ChatStreamBus } from "../store/chat.js";
import type { MemoryStore } from "../memory/store.js";
import type { NotificationChannelHub } from "./notification-channels.js";
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences, type SettingsStore } from "../settings.js";
import { newId, toIso } from "../util.js";

export type OutboxCategory = "proactive_update" | "timer_report" | "digest" | "webhook_alert";
export type OutboxUrgency = "low" | "normal" | "urgent";
export type OutboxStatus = "pending" | "deferred_quiet" | "sent" | "suppressed" | "failed";

export interface OutboxMessageRecord {
  outboxId: string;
  channel: string;
  targetSessionId: string | null;
  taskId: string | null;
  category: OutboxCategory;
  urgency: OutboxUrgency;
  dedupeKey: string | null;
  title: string;
  body: string;
  status: OutboxStatus;
  deliverAfter: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
  updatedAt: string;
}

export interface EnqueueOutboxMessageInput {
  /** Stable identity of an automatic timer report, independent of generated prose. */
  timerEventId?: string;
  channel?: string;
  targetSessionId?: string | null;
  taskId?: string | null;
  category: OutboxCategory;
  urgency?: OutboxUrgency;
  dedupeKey?: string | null;
  title: string;
  body: string;
  now?: Date;
}

interface OutboxRow {
  outbox_id: string;
  channel: string;
  target_session_id: string | null;
  task_id: string | null;
  category: OutboxCategory;
  urgency: OutboxUrgency;
  dedupe_key: string | null;
  title: string;
  body: string;
  status: OutboxStatus;
  deliver_after: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
  updated_at: string;
}

function toRecord(row: OutboxRow): OutboxMessageRecord {
  return {
    outboxId: row.outbox_id,
    channel: row.channel,
    targetSessionId: row.target_session_id,
    taskId: row.task_id,
    category: row.category,
    urgency: row.urgency,
    dedupeKey: row.dedupe_key,
    title: row.title,
    body: row.body,
    status: row.status,
    deliverAfter: row.deliver_after,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    updatedAt: row.updated_at,
  };
}

function parseHhMm(hhmm: string, fallbackMin: number): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return fallbackMin;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallbackMin;
  return h * 60 + min;
}

export function isWithinQuietHours(date: Date, prefs: NotificationPreferences): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const startMin = parseHhMm(prefs.quietHoursStart, 22 * 60);
  const endMin = parseHhMm(prefs.quietHoursEnd, 8 * 60);
  if (startMin === endMin) return false;
  const curMin = date.getHours() * 60 + date.getMinutes();
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  // Overnight quiet window (e.g. 22:00 -> 08:00)
  return curMin >= startMin || curMin < endMin;
}

export function nextQuietHoursEnd(date: Date, prefs: NotificationPreferences): Date {
  const endMin = parseHhMm(prefs.quietHoursEnd, 8 * 60);
  const endHour = Math.floor(endMin / 60);
  const endMinute = endMin % 60;
  const target = new Date(date.getTime());
  target.setHours(endHour, endMinute, 0, 0);
  if (target.getTime() <= date.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target;
}

/**
 * User-facing Message Outbox (Anthropic always-on primitive #5):
 * - Decouples proactive agent output from immediate UI interruption.
 * - Enforces quiet-hours deferral (urgent bypasses), low-urgency digest pacing,
 *   and duplicate suppression against `MemoryStore` past reports.
 * - NEVER writes to `inbox_items` (「待我处理」), preserving Timo Product Invariant #3.
 */
export class MessageOutboxStore {
  transaction<T>(fn: () => T): T { return this.db.transaction(fn); }
  hasDedupeKey(key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM message_outbox WHERE dedupe_key = ? LIMIT 1").get(key));
  }
  constructor(
    private readonly db: Database,
    private readonly deps: {
      settingsStore?: SettingsStore;
      memoryStore?: MemoryStore;
      preferences?: () => NotificationPreferences;
    } = {},
  ) {}

  private getPrefs(): NotificationPreferences {
    if (this.deps.preferences) return this.deps.preferences();
    return this.deps.settingsStore?.load().notifications ?? DEFAULT_NOTIFICATION_PREFERENCES;
  }

  enqueue(input: EnqueueOutboxMessageInput): {
    message: OutboxMessageRecord;
    deduplicated: boolean;
    suppressed: boolean;
  } {
    const nowDate = input.now ?? new Date();
    const nowIso = toIso(nowDate);
    const channel = input.channel?.trim() || "main_chat";
    const urgency: OutboxUrgency = input.urgency ?? "normal";
    const dedupeKey = input.dedupeKey?.trim() || null;
    const title = input.title.trim();
    const body = input.body.trim();
    if (!title || !body) throw new Error("outbox title and body are required");

    const prefs = this.getPrefs();

    return this.db.transaction(() => {
      const outboxId = input.timerEventId ? `out-timer-${input.timerEventId}` : `out-${newId()}`;
      if (input.timerEventId) {
        const prior = this.get(outboxId);
        if (prior) return { message: prior, deduplicated: true, suppressed: prior.status === "sent" || prior.status === "suppressed" };
      }
      let duplicatePending = false;
      if (dedupeKey) {
        const existing = this.db
          .prepare(
            "SELECT * FROM message_outbox WHERE dedupe_key = ? AND (status IN ('pending', 'deferred_quiet') OR (? = 1 AND status != 'failed')) LIMIT 1",
          )
          .get(dedupeKey, dedupeKey.startsWith("event-message:") ? 1 : 0) as OutboxRow | undefined;
        // Retain a suppressed receipt for this occurrence even if a previous
        // occurrence already queued the same prose. A retry may rephrase it.
        duplicatePending = Boolean(existing);
        if (existing && !input.timerEventId) {
          return { message: toRecord(existing), deduplicated: true, suppressed: existing.status === "sent" || existing.status === "suppressed" };
        }
      }

      const alreadyReported =
        dedupeKey && this.deps.memoryStore ? this.deps.memoryStore.hasRecentReport(dedupeKey) : false;

      let status: OutboxStatus = "pending";
      let deliverAfter = nowIso;

      if (duplicatePending || alreadyReported) {
        status = "suppressed";
      } else if (prefs.quietHoursEnabled && urgency !== "urgent" && isWithinQuietHours(nowDate, prefs)) {
        status = "deferred_quiet";
        deliverAfter = toIso(nextQuietHoursEnd(nowDate, prefs));
      } else if (urgency === "low" && prefs.digestIntervalMinutes > 0) {
        deliverAfter = toIso(new Date(nowDate.getTime() + prefs.digestIntervalMinutes * 60_000));
      }

      this.db
        .prepare(
          `INSERT INTO message_outbox (
             outbox_id, channel, target_session_id, task_id, category, urgency, dedupe_key,
             title, body, status, deliver_after, attempts, max_attempts, last_error, created_at, sent_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 5, NULL, ?, NULL, ?)`,
        )
        .run(
          outboxId,
          channel,
          input.targetSessionId ?? null,
          input.taskId ?? null,
          input.category,
          urgency,
          dedupeKey,
          title,
          body,
          status,
          deliverAfter,
          nowIso,
          nowIso,
        );

      const created = this.get(outboxId)!;
      return { message: created, deduplicated: duplicatePending, suppressed: status === "suppressed" };
    });
  }

  get(outboxId: string): OutboxMessageRecord | undefined {
    const row = this.db.prepare("SELECT * FROM message_outbox WHERE outbox_id = ?").get(outboxId) as OutboxRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  list(options: { status?: OutboxStatus; limit?: number } = {}): OutboxMessageRecord[] {
    const where = options.status ? "WHERE status = ?" : "";
    const params = options.status ? [options.status] : [];
    const limit = options.limit ?? 100;
    const rows = this.db
      .prepare(`SELECT * FROM message_outbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as OutboxRow[];
    return rows.map(toRecord);
  }

  listDue(now = new Date(), limit = 50): OutboxMessageRecord[] {
    const nowIso = toIso(now);
    const rows = this.db
      .prepare(
        `SELECT * FROM message_outbox
         WHERE status IN ('pending', 'deferred_quiet') AND deliver_after <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as OutboxRow[];
    return rows.map(toRecord);
  }

  markSent(outboxIds: string[], now = toIso(new Date())): void {
    if (outboxIds.length === 0) return;
    const placeholders = outboxIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE message_outbox
         SET status = 'sent', sent_at = ?, updated_at = ?
         WHERE outbox_id IN (${placeholders})`,
      )
      .run(now, now, ...outboxIds);
  }

  markFailed(outboxId: string, error: string, now = toIso(new Date())): void {
    const existing = this.get(outboxId);
    if (!existing) return;
    const attempts = existing.attempts + 1;
    const status: OutboxStatus = attempts >= existing.maxAttempts ? "failed" : "pending";
    const backoffMs = Math.min(300_000, 10_000 * Math.pow(2, existing.attempts));
    const deliverAfter = toIso(new Date(Date.parse(now) + backoffMs));
    this.db
      .prepare(
        "UPDATE message_outbox SET status = ?, attempts = ?, deliver_after = ?, last_error = ?, updated_at = ? WHERE outbox_id = ?",
      )
      .run(status, attempts, deliverAfter, error.slice(0, 500), now, outboxId);
  }
}

export interface MessageOutboxDispatcherOptions {
  outboxStore: MessageOutboxStore;
  chatStore: ChatStore;
  chatBus: ChatStreamBus;
  memoryStore?: MemoryStore;
  externalChannels?: NotificationChannelHub;
  pollIntervalMs?: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
}

/**
 * Background dispatcher that delivers due outbox messages to Main Chat sessions,
 * coalesces multiple due `low`-urgency items into a single Digest, and logs
 * delivered summaries into `MemoryStore` (`past_reports`).
 */
export class MessageOutboxDispatcher {
  private interval: NodeJS.Timeout | null = null;
  private started = false;
  private flushing = false;
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;

  private deliver(messages: OutboxMessageRecord[], sessionId: string | null, content: string, now: string): void {
    const appended = this.options.outboxStore.transaction(() => {
      const message = this.options.chatStore.append({
        sessionId: sessionId ?? undefined, role: "assistant", content,
        taskId: messages.length === 1 ? messages[0]!.taskId : null, status: "done", now,
      });
      this.options.outboxStore.markSent(messages.map((message) => message.outboxId), now);
      return message;
    });
    this.options.chatBus.publish({ event: "chat_message", data: appended });
    const first = messages[0]!;
    const title = messages.length === 1 ? first.title : `定期汇总（${messages.length} 项）`;
    const body = messages.length === 1 ? first.body : content;
    const deliveryKey =
      messages.length === 1 ? `outbox:${first.outboxId}` : `digest:${messages.map((m) => m.outboxId).join(",")}`;
    void this.options.externalChannels?.dispatch({
      deliveryKey,
      outboxId: first.outboxId,
      title,
      body,
      category: messages.length === 1 ? first.category : "digest",
      urgency: messages.some((m) => m.urgency === "urgent") ? "urgent" : first.urgency,
      taskId: messages.length === 1 ? first.taskId : null,
      sentAt: now,
    });
  }

  constructor(private readonly options: MessageOutboxDispatcherOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.interval = setInterval(() => {
      this.flush();
    }, this.pollIntervalMs);
    this.interval.unref?.();
    this.flush();
  }

  stop(): void {
    this.started = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  flush(at = this.now(), opts: { forceAll?: boolean } = {}): { delivered: number; coalescedDigests: number } {
    if (this.flushing) return { delivered: 0, coalescedDigests: 0 };
    this.flushing = true;
    try {
      return this.flushInternal(at, opts);
    } finally {
      this.flushing = false;
    }
  }

  private flushInternal(at: Date, opts: { forceAll?: boolean }): { delivered: number; coalescedDigests: number } {
    const nowIso = toIso(at);
    const due = opts.forceAll
      ? [
          ...this.options.outboxStore.list({ status: "pending", limit: 50 }),
          ...this.options.outboxStore.list({ status: "deferred_quiet", limit: 50 }),
        ].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : this.options.outboxStore.listDue(at, 50);

    if (due.length === 0) return { delivered: 0, coalescedDigests: 0 };

    let delivered = 0;
    let coalescedDigests = 0;

    // Group low-urgency items by target session for digest coalescing.
    const lowBySession = new Map<string, OutboxMessageRecord[]>();
    const immediate: OutboxMessageRecord[] = [];
    for (const msg of due) {
      const sessionKey =
        msg.targetSessionId && this.options.chatStore.getSession(msg.targetSessionId)
          ? msg.targetSessionId
          : this.options.chatStore.defaultSessionId();
      if (msg.urgency === "low") {
        const list = lowBySession.get(sessionKey) ?? [];
        list.push(msg);
        lowBySession.set(sessionKey, list);
      } else {
        immediate.push({ ...msg, targetSessionId: sessionKey });
      }
    }

    for (const msg of immediate) {
      try {
        const content = `**${msg.title}**\n\n${msg.body}`;
        this.deliver([msg], msg.targetSessionId, content, nowIso);
        delivered += 1;
        this.recordPastReportSafe({
          dedupeKey: msg.dedupeKey ?? msg.outboxId,
          summary: `${msg.title}: ${msg.body.slice(0, 140)}`,
          taskId: msg.taskId ?? undefined,
          now: nowIso,
        });
      } catch (error) {
        this.options.onError?.(error);
        this.options.outboxStore.markFailed(msg.outboxId, error instanceof Error ? error.message : String(error), nowIso);
      }
    }

    for (const [sessionId, group] of lowBySession.entries()) {
      if (group.length === 1) {
        const single = group[0]!;
        try {
          this.deliver([single], sessionId, `**${single.title}**\n\n${single.body}`, nowIso);
          delivered += 1;
          this.recordPastReportSafe({
            dedupeKey: single.dedupeKey ?? single.outboxId,
            summary: `${single.title}: ${single.body.slice(0, 140)}`,
            taskId: single.taskId ?? undefined,
            now: nowIso,
          });
        } catch (error) {
          this.options.onError?.(error);
          this.options.outboxStore.markFailed(single.outboxId, error instanceof Error ? error.message : String(error), nowIso);
        }
        continue;
      }

      // Coalesce multiple low-urgency updates into one clean Markdown digest.
      const digestBody = [
        `### 定期汇总（${group.length} 项）`,
        ...group.map((item, idx) => `${idx + 1}. **${item.title}** — ${item.body}`),
      ].join("\n\n");
      try {
        this.deliver(group, sessionId, digestBody, nowIso);
        delivered += group.length;
        coalescedDigests += 1;
        for (const item of group) {
          this.recordPastReportSafe({
            dedupeKey: item.dedupeKey ?? item.outboxId,
            summary: `${item.title}: ${item.body.slice(0, 120)}`,
            taskId: item.taskId ?? undefined,
            now: nowIso,
          });
        }
      } catch (error) {
        this.options.onError?.(error);
        for (const item of group) {
          this.options.outboxStore.markFailed(item.outboxId, error instanceof Error ? error.message : String(error), nowIso);
        }
      }
    }

    return { delivered, coalescedDigests };
  }

  private recordPastReportSafe(entry: { dedupeKey?: string; summary: string; taskId?: string; now?: string }): void {
    try {
      this.options.memoryStore?.appendPastReport(entry);
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}
