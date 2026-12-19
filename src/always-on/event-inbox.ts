import type { Database } from "../store/database.js";
import { newId, toIso } from "../util.js";

export type InboxEventStatus = "pending" | "processing" | "done" | "dead";

export interface InboxEventRecord {
  eventId: string;
  inboxKey: string;
  source: string;
  sourceEventId: string | null;
  eventType: string;
  sessionId: string | null;
  taskId: string | null;
  payload: unknown;
  status: InboxEventStatus;
  attempts: number;
  maxAttempts: number;
  leaseUntil: string | null;
  leaseOwner: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueInboxEventInput {
  inboxKey: string;
  source: string;
  sourceEventId?: string | null;
  eventType: string;
  sessionId?: string | null;
  taskId?: string | null;
  payload: unknown;
  maxAttempts?: number;
  now?: string;
}

export interface ClaimBatchOptions {
  owner: string;
  inboxKey?: string;
  eventTypes?: string[];
  limit?: number;
  leaseMs?: number;
  now?: string;
}

interface InboxEventRow {
  event_id: string;
  inbox_key: string;
  source: string;
  source_event_id: string | null;
  event_type: string;
  session_id: string | null;
  task_id: string | null;
  payload_json: string;
  status: InboxEventStatus;
  attempts: number;
  max_attempts: number;
  lease_until: string | null;
  lease_owner: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function toRecord(row: InboxEventRow): InboxEventRecord {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json) as unknown;
  } catch {
    payload = null;
  }
  return {
    eventId: row.event_id,
    inboxKey: row.inbox_key,
    source: row.source,
    sourceEventId: row.source_event_id,
    eventType: row.event_type,
    sessionId: row.session_id,
    taskId: row.task_id,
    payload,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    leaseUntil: row.lease_until,
    leaseOwner: row.lease_owner,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable event inbox (Anthropic always-on primitive #1):
 * - Every external trigger (user message, timer, webhook) is persisted before processing.
 * - Source deduplication via `(source, source_event_id)` prevents duplicate runs.
 * - Single-active-worker-per-`inboxKey` ensures two runs never race on the same session/resource.
 * - Pending events on the same `inboxKey` are claimed as a batch so the agent handles them in one run.
 */
export class EventInboxStore {
  constructor(private readonly db: Database) {}

  enqueue(input: EnqueueInboxEventInput): { event: InboxEventRecord; deduplicated: boolean } {
    const now = input.now ?? toIso(new Date());
    const sourceEventId = input.sourceEventId?.trim() || null;
    return this.db.transaction(() => {
      if (sourceEventId) {
        const existing = this.db
          .prepare("SELECT * FROM event_inbox WHERE source = ? AND source_event_id = ?")
          .get(input.source, sourceEventId) as InboxEventRow | undefined;
        if (existing) {
          return { event: toRecord(existing), deduplicated: true };
        }
      }
      const eventId = `evt-${newId()}`;
      this.db
        .prepare(
          `INSERT INTO event_inbox (
             event_id, inbox_key, source, source_event_id, event_type, session_id, task_id,
             payload_json, status, attempts, max_attempts, lease_until, lease_owner, last_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          eventId,
          input.inboxKey,
          input.source,
          sourceEventId,
          input.eventType,
          input.sessionId ?? null,
          input.taskId ?? null,
          JSON.stringify(input.payload ?? null),
          input.maxAttempts ?? 5,
          now,
          now,
        );
      const row = this.db.prepare("SELECT * FROM event_inbox WHERE event_id = ?").get(eventId) as InboxEventRow;
      return { event: toRecord(row), deduplicated: false };
    });
  }

  get(eventId: string): InboxEventRecord | undefined {
    const row = this.db.prepare("SELECT * FROM event_inbox WHERE event_id = ?").get(eventId) as InboxEventRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  /**
   * Claims a batch of due events for a single `inboxKey`.
   * Enforces single-active-worker-per-inboxKey: if an unexpired `processing`
   * lease exists on that `inboxKey`, nothing is claimed for it.
   */
  claimBatch(options: ClaimBatchOptions): InboxEventRecord[] {
    const now = options.now ?? toIso(new Date());
    const leaseMs = options.leaseMs ?? 120_000;
    const limit = options.limit ?? 20;
    const leaseUntil = toIso(new Date(Date.parse(now) + leaseMs));

    return this.db.transaction(() => {
      // Sweep any expired processing rows that already exhausted max_attempts so
      // they never stay stuck in 'processing' forever.
      this.db
        .prepare(
          `UPDATE event_inbox
           SET status = 'dead', lease_until = NULL, lease_owner = NULL,
               last_error = COALESCE(last_error, 'lease expired on final attempt'), updated_at = ?
           WHERE status = 'processing' AND lease_until <= ? AND attempts >= max_attempts`,
        )
        .run(now, now);

      const typeFilter =
        options.eventTypes && options.eventTypes.length > 0
          ? `AND event_type IN (${options.eventTypes.map(() => "?").join(", ")})`
          : "";
      const typeParams = options.eventTypes ?? [];

      let targetKey = options.inboxKey;
      if (!targetKey) {
        const candidate = this.db
          .prepare(
            `SELECT e.inbox_key
             FROM event_inbox e
             WHERE ((e.status = 'pending' AND (e.lease_until IS NULL OR e.lease_until <= ?)) OR (e.status = 'processing' AND e.lease_until <= ?))
               AND e.attempts < e.max_attempts
               ${typeFilter}
               AND NOT EXISTS (
                 SELECT 1 FROM event_inbox active
                 WHERE active.inbox_key = e.inbox_key
                   AND active.status = 'processing'
                   AND active.lease_until > ?
               )
             ORDER BY e.created_at ASC
             LIMIT 1`,
          )
          .get(now, now, ...typeParams, now) as { inbox_key: string } | undefined;
        if (!candidate) return [];
        targetKey = candidate.inbox_key;
      } else {
        const busy = this.db
          .prepare(
            `SELECT 1 FROM event_inbox
             WHERE inbox_key = ? AND status = 'processing' AND lease_until > ?
             LIMIT 1`,
          )
          .get(targetKey, now);
        if (busy) return [];
      }

      const rows = this.db
        .prepare(
          `SELECT * FROM event_inbox
           WHERE inbox_key = ?
             AND ((status = 'pending' AND (lease_until IS NULL OR lease_until <= ?)) OR (status = 'processing' AND lease_until <= ?))
             AND attempts < max_attempts
             ${typeFilter}
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        // A timer occurrence owns its notification key across all retries.
        // Keep the same per-timer lease, but never regroup different runs.
        .all(targetKey, now, now, ...typeParams, targetKey.startsWith("timer:") ? 1 : limit) as InboxEventRow[];

      const claimed: InboxEventRecord[] = [];
      for (const row of rows) {
        const res = this.db
          .prepare(
            `UPDATE event_inbox
             SET status = 'processing', attempts = attempts + 1, lease_until = ?, lease_owner = ?, updated_at = ?
             WHERE event_id = ? AND (status = 'pending' OR (status = 'processing' AND lease_until <= ?))`,
          )
          .run(leaseUntil, options.owner, now, row.event_id, now) as { changes?: number };
        if (Number(res.changes ?? 0) === 0) continue;
        const updated = this.get(row.event_id);
        if (updated) claimed.push(updated);
      }
      return claimed;
    });
  }

  renewLease(eventIds: string[], owner: string, leaseMs: number, now = toIso(new Date())): void {
    if (eventIds.length === 0) return;
    const leaseUntil = toIso(new Date(Date.parse(now) + leaseMs));
    const placeholders = eventIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE event_inbox
         SET lease_until = ?, updated_at = ?
         WHERE event_id IN (${placeholders}) AND status = 'processing' AND lease_owner = ?`,
      )
      .run(leaseUntil, now, ...eventIds, owner);
  }

  completeBatch(eventIds: string[], now = toIso(new Date()), owner?: string): void {
    if (eventIds.length === 0) return;
    const placeholders = eventIds.map(() => "?").join(", ");
    if (owner) {
      this.db
        .prepare(
          `UPDATE event_inbox
           SET status = 'done', lease_until = NULL, lease_owner = NULL, last_error = NULL, updated_at = ?
           WHERE event_id IN (${placeholders}) AND (lease_owner IS NULL OR lease_owner = ?)`,
        )
        .run(now, ...eventIds, owner);
      return;
    }
    this.db
      .prepare(
        `UPDATE event_inbox
         SET status = 'done', lease_until = NULL, lease_owner = NULL, last_error = NULL, updated_at = ?
         WHERE event_id IN (${placeholders})`,
      )
      .run(now, ...eventIds);
  }

  failBatch(eventIds: string[], error: string, now = toIso(new Date()), owner?: string): void {
    if (eventIds.length === 0) return;
    this.db.transaction(() => {
      for (const id of eventIds) {
        const row = this.get(id);
        if (!row) continue;
        if (owner && row.leaseOwner && row.leaseOwner !== owner) continue;
        const status: InboxEventStatus = row.attempts >= row.maxAttempts ? "dead" : "pending";
        const retryAt = status === "pending"
          ? toIso(new Date(Date.parse(now) + Math.min(60_000, 1_000 * 2 ** Math.min(row.attempts - 1, 6))))
          : null;
        this.db
          .prepare(
            `UPDATE event_inbox
             SET status = ?, lease_until = ?, lease_owner = NULL, last_error = ?, updated_at = ?
             WHERE event_id = ?`,
          )
          .run(status, retryAt, error.slice(0, 500), now, id);
      }
    });
  }

  cancelBySession(
    sessionId: string,
    options: { eventTypes?: string[]; now?: string } | string = {},
  ): number {
    const now = typeof options === "string" ? options : options.now ?? toIso(new Date());
    const eventTypes = typeof options === "object" ? options.eventTypes : undefined;
    if (eventTypes && eventTypes.length > 0) {
      const placeholders = eventTypes.map(() => "?").join(", ");
      const res = this.db
        .prepare(
          `UPDATE event_inbox
           SET status = 'done', lease_until = NULL, lease_owner = NULL, updated_at = ?
           WHERE session_id = ? AND status IN ('pending', 'processing') AND event_type IN (${placeholders})`,
        )
        .run(now, sessionId, ...eventTypes) as { changes?: number };
      return Number(res.changes ?? 0);
    }
    const res = this.db
      .prepare(
        `UPDATE event_inbox
         SET status = 'done', lease_until = NULL, lease_owner = NULL, updated_at = ?
         WHERE session_id = ? AND status IN ('pending', 'processing')`,
      )
      .run(now, sessionId) as { changes?: number };
    return Number(res.changes ?? 0);
  }

  /** Freeze the dispatched prompt and history boundary under the final user message's scope. */
  pinChatTurn(eventId: string, userText: string, contextBeforeMessageId: string): void {
    this.db.prepare(`
      UPDATE event_inbox SET payload_json = json_set(payload_json, '$.userText', ?, '$.contextBeforeMessageId', ?)
      WHERE event_id = ? AND event_type = 'chat_user_message'
    `).run(userText, contextBeforeMessageId, eventId);
  }

  listPendingByTypes(eventTypes: string[], limit = 100): InboxEventRecord[] {
    if (eventTypes.length === 0) return [];
    const placeholders = eventTypes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM event_inbox
         WHERE status IN ('pending', 'processing') AND event_type IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(...eventTypes, limit) as InboxEventRow[];
    return rows.map(toRecord);
  }

  list(options: { status?: InboxEventStatus; source?: string; limit?: number } = {}): InboxEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number | null> = [];
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.source) {
      clauses.push("source = ?");
      params.push(options.source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = options.limit ?? 100;
    const rows = this.db
      .prepare(`SELECT * FROM event_inbox ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as InboxEventRow[];
    return rows.map(toRecord);
  }
}

export interface EventInboxWorkerOptions {
  onDeadLetters?: (events: InboxEventRecord[]) => void;
  store: EventInboxStore;
  eventTypes: string[];
  handler: (batch: InboxEventRecord[]) => Promise<void>;
  pollIntervalMs?: number;
  concurrency?: number;
  leaseMs?: number;
  owner?: string;
  onError?: (error: unknown) => void;
}

/**
 * Background worker that drains matching `event_inbox` batches with
 * single-active-worker-per-inboxKey isolation and reactive `wake()`.
 */
export class EventInboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private pumping = false;
  private readonly inflight = new Set<Promise<void>>();
  private readonly owner: string;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;

  constructor(private readonly options: EventInboxWorkerOptions) {
    this.owner = options.owner ?? `inbox-worker-${process.pid}-${newId().slice(0, 6)}`;
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.leaseMs = options.leaseMs ?? 120_000;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => {
      void this.pump();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.pump();
  }

  async stop(waitMs = 2_000): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflight.size > 0 && waitMs > 0) {
      await Promise.race([
        Promise.allSettled([...this.inflight]),
        new Promise<void>((resolve) => setTimeout(resolve, waitMs)),
      ]);
    }
  }

  wake(): void {
    if (!this.started) return;
    void this.pump();
  }

  async pump(): Promise<number> {
    if (this.pumping) return 0;
    this.pumping = true;
    let processed = 0;
    try {
      const dead = this.options.store.list({ status: "dead", limit: 100 }).filter((e) => this.options.eventTypes.includes(e.eventType));
      if (dead.length) this.options.onDeadLetters?.(dead);
      while (this.inflight.size < this.concurrency) {
        const batch = this.options.store.claimBatch({
          owner: this.owner,
          eventTypes: this.options.eventTypes,
          leaseMs: this.leaseMs,
        });
        if (batch.length === 0) break;
        processed += batch.length;
        const job = this.runBatch(batch);
        this.inflight.add(job);
        void job.finally(() => {
          this.inflight.delete(job);
          if (this.started) void this.pump();
        });
      }
    } finally {
      this.pumping = false;
    }
    return processed;
  }

  private async runBatch(batch: InboxEventRecord[]): Promise<void> {
    const ids = batch.map((e) => e.eventId);
    const renewMs = Math.max(5_000, Math.floor(this.leaseMs / 3));
    const renewTimer = setInterval(() => {
      if (!this.started) return;
      try {
        this.options.store.renewLease(ids, this.owner, this.leaseMs);
      } catch {
        // ignore if DB closed during shutdown
      }
    }, renewMs);
    renewTimer.unref?.();
    try {
      await this.options.handler(batch);
      try {
        this.options.store.completeBatch(ids, toIso(new Date()), this.owner);
      } catch {
        // ignore if DB closed during shutdown
      }
    } catch (error) {
      this.options.onError?.(error);
      try {
        this.options.store.failBatch(ids, error instanceof Error ? error.message : String(error), toIso(new Date()), this.owner);
      } catch {
        // ignore if DB closed during shutdown
      }
    } finally {
      clearInterval(renewTimer);
    }
  }
}
