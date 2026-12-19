import { ChatStore } from "../store/chat.js";
import { locationQuery, parseDailyBriefing, type DailyBriefing } from "./daily-briefings.js";
import type { Database } from "../store/database.js";
import type { EventInboxStore } from "./event-inbox.js";
import { newId, sha256Hex, toIso } from "../util.js";

export type TimerKind = "followup" | "schedule";
export type TimerStatus = "active" | "done" | "cancelled";

export type MissedRunPolicy =
  | { strategy: "skip" | "always" }
  | { strategy: "latest"; graceMinutes?: number };

export function parseMissedRunPolicy(value: unknown): MissedRunPolicy {
  if (value === undefined) return { strategy: "always" };
  if (!value || typeof value !== "object") throw new Error("invalid missedRunPolicy");
  const { strategy, graceMinutes } = value as Record<string, unknown>;
  if (strategy === "always" || strategy === "skip") {
    if (graceMinutes !== undefined) throw new Error("graceMinutes requires strategy latest");
    return { strategy };
  }
  if (strategy !== "latest") throw new Error("missedRunPolicy requires skip, latest or always");
  const minutes = graceMinutes === undefined ? 180 : graceMinutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 525600) {
    throw new Error("graceMinutes must be an integer from 1 to 525600");
  }
  return { strategy, graceMinutes: minutes };
}

export interface TimerRecord {
  dailyBriefing?: DailyBriefing;
  city?: string;
  missedRunPolicy: MissedRunPolicy;
  lastSkippedAt: string | null;
  timerId: string;
  kind: TimerKind;
  name: string;
  prompt: string;
  cronExpr: string | null;
  intervalMs: number | null;
  nextRunAt: string;
  lastRunAt: string | null;
  sessionId: string | null;
  taskId: string | null;
  executorId: string | null;
  model: string | null;
  enabled: boolean;
  status: TimerStatus;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTimerInput {
  dailyBriefing?: DailyBriefing;
  city?: string;
  missedRunPolicy?: MissedRunPolicy;
  idempotencyKey?: string;
  kind: TimerKind;
  name: string;
  prompt: string;
  cronExpr?: string | null;
  intervalMs?: number | null;
  nextRunAt?: string;
  delayMs?: number;
  sessionId?: string | null;
  taskId?: string | null;
  executorId?: string | null;
  model?: string | null;
  enabled?: boolean;
  now?: string;
}

interface TimerRow {
  daily_briefing: DailyBriefing | null;
  city: string | null;
  missed_run_strategy: MissedRunPolicy["strategy"];
  grace_minutes: number | null;
  last_skipped_at: string | null;
  timer_id: string;
  kind: TimerKind;
  name: string;
  prompt: string;
  cron_expr: string | null;
  interval_ms: number | null;
  next_run_at: string;
  last_run_at: string | null;
  session_id: string | null;
  task_id: string | null;
  executor_id: string | null;
  model: string | null;
  enabled: number;
  status: TimerStatus;
  run_count: number;
  created_at: string;
  updated_at: string;
}

function toTimer(row: TimerRow): TimerRecord {
  return {
    missedRunPolicy: parseMissedRunPolicy({ strategy: row.missed_run_strategy, graceMinutes: row.grace_minutes ?? undefined }),
    lastSkippedAt: row.last_skipped_at,
    dailyBriefing: row.daily_briefing ?? undefined,
    city: row.city ?? undefined,
    timerId: row.timer_id,
    kind: row.kind,
    name: row.name,
    prompt: row.prompt,
    cronExpr: row.cron_expr,
    intervalMs: row.interval_ms !== null ? Number(row.interval_ms) : null,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    sessionId: row.session_id,
    taskId: row.task_id,
    executorId: row.executor_id,
    model: row.model,
    enabled: Number(row.enabled) === 1,
    status: row.status,
    runCount: Number(row.run_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency 5-field Cron parser (minute hour dom month dow)
// ---------------------------------------------------------------------------

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseCronField(token: string, min: number, max: number, normalizeDow = false): { values: Set<number>; wildcard: boolean } {
  const raw = token.trim();
  if (!raw) throw new Error("empty cron field");
  const wildcard = raw === "*";
  const values = new Set<number>();

  for (const part of raw.split(",")) {
    const seg = part.trim();
    if (!seg) throw new Error(`invalid cron segment '${token}'`);
    const [rangePart = "", stepPart] = seg.split("/");
    if (seg.split("/").length > 2) throw new Error(`invalid cron step '${seg}'`);
    if (stepPart !== undefined && stepPart.trim() === "") throw new Error(`invalid cron step '${seg}'`);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step '${seg}'`);

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !bounds[0]?.trim() || !bounds[1]?.trim()) {
        throw new Error(`invalid cron range '${seg}'`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      if (!rangePart.trim()) throw new Error(`invalid cron value '${seg}'`);
      start = Number(rangePart);
      end = Number(rangePart);
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`cron value out of range [${min}..${max}] in '${seg}'`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) throw new Error(`empty cron field '${token}'`);
  return { values, wildcard };
}

export function parseCronExpr(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron expression must have 5 fields (minute hour dom month dow), got ${parts.length}`);
  }
  const min = parseCronField(parts[0]!, 0, 59);
  const hour = parseCronField(parts[1]!, 0, 23);
  const dom = parseCronField(parts[2]!, 1, 31);
  const month = parseCronField(parts[3]!, 1, 12);
  const dow = parseCronField(parts[4]!, 0, 7, true);
  return {
    minutes: min.values,
    hours: hour.values,
    doms: dom.values,
    months: month.values,
    dows: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

export function validateCronExpr(expr: string): void {
  parseCronExpr(expr);
}

/**
 * Computes the next occurrence strictly after `afterDate` (minute granularity, local time).
 */
export function nextCronOccurrence(expr: string, afterDate: Date): Date {
  const parsed = parseCronExpr(expr);
  const candidate = new Date(afterDate.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  // Search up to 4 years + 4 days ahead (covers leap-year Feb 29, fails fast on impossible dates like Feb 31).
  const maxTime = afterDate.getTime() + (4 * 366 + 4) * 86_400_000;
  const maxIterations = 527_040;
  for (let i = 0; i < maxIterations; i += 1) {
    if (!Number.isFinite(candidate.getTime()) || candidate.getTime() > maxTime) {
      break;
    }
    const month = candidate.getMonth() + 1;
    if (!parsed.months.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    const dom = candidate.getDate();
    const dow = candidate.getDay();
    const domMatch = parsed.doms.has(dom);
    const dowMatch = parsed.dows.has(dow);
    const dayMatches =
      parsed.domWildcard || parsed.dowWildcard ? domMatch && dowMatch : domMatch || dowMatch;
    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    const hour = candidate.getHours();
    if (!parsed.hours.has(hour)) {
      candidate.setHours(hour + 1, 0, 0, 0);
      continue;
    }
    const minute = candidate.getMinutes();
    if (!parsed.minutes.has(minute)) {
      candidate.setMinutes(minute + 1, 0, 0);
      continue;
    }
    return candidate;
  }
  throw new Error(`unable to find next cron occurrence for '${expr}' within 1 year`);
}

// Find the most recent due occurrence inside the grace window. Search by minute
// rather than replaying an unbounded number of missed cron ticks.
function latestDue(timer: TimerRecord, nowMs: number, graceMs: number): number {
  const first = Date.parse(timer.nextRunAt);
  if (timer.kind === "followup") return first;
  if (!timer.cronExpr && timer.intervalMs) {
    return first + Math.floor((nowMs - first) / timer.intervalMs) * timer.intervalMs;
  }
  if (!timer.cronExpr || (nowMs - first < 60_000 && first % 60_000 === 0)) return first;
  let latest = first;
  let low = Math.ceil(Math.max(first + 1, nowMs - graceMs) / 60_000);
  let high = Math.floor(nowMs / 60_000);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const due = nextCronOccurrence(timer.cronExpr, new Date(mid * 60_000 - 1)).getTime();
    if (due <= nowMs) {
      latest = due;
      low = Math.max(mid, Math.floor(due / 60_000)) + 1;
    } else {
      high = mid - 1;
    }
  }
  return latest;
}

function briefingTimeKey(expr: string): string {
  const cron = parseCronExpr(expr);
  const fields = [cron.minutes, cron.hours, cron.doms, cron.months, cron.dows];
  return JSON.stringify([cron.domWildcard || cron.dowWildcard, ...fields.map(field => [...field].sort((a, b) => a - b))]);
}

function validateBriefingTime(cron: string): void {
  if (!/^\d+\s+\d+\s/.test(cron)) throw new Error("快捷简报请指定每天的一个固定时刻。");
}

/**
 * Durable timer store for both one-shot Follow-ups and recurring Schedules.
 * Firing a timer NEVER invokes an LLM directly — it updates timer state and
 * writes a single event into `event_inbox` inside the same SQLite transaction.
 */
export class TimerStore {
  constructor(private readonly db: Database) {}

  private matchingBriefing(kind: DailyBriefing, city: string | undefined, sessionId: string | null, cron: string, exceptId?: string) {
    const key = briefingTimeKey(cron);
    const place = locationQuery(city ?? "").toLowerCase();
    return this.list().find(t => t.timerId !== exceptId && t.dailyBriefing === kind && t.sessionId === sessionId &&
      locationQuery(t.city ?? "").toLowerCase() === place && t.cronExpr && briefingTimeKey(t.cronExpr) === key);
  }

  create(input: CreateTimerInput): TimerRecord {
    const timerId = input.idempotencyKey ? `tmr-${sha256Hex(Buffer.from(input.idempotencyKey))}` : `tmr-${newId()}`;
    const existing = this.get(timerId);
    if (existing) return existing;
    const nowDate = input.now ? new Date(input.now) : new Date();
    const nowIso = toIso(nowDate);
    const name = input.name.trim();
    const { dailyBriefing, city } = parseDailyBriefing(input.dailyBriefing, input.city);
    if (dailyBriefing && (input.kind !== "schedule" || !input.cronExpr || input.intervalMs || input.nextRunAt || input.delayMs)) {
      throw new Error("快捷简报需要按日历时间定期安排。");
    }
    const prompt = dailyBriefing === "weather" ? `查询${city}当日天气（Open-Meteo）`
      : dailyBriefing === "work" ? "汇总 Timo 近期任务和待我处理" : input.prompt.trim();
    if (!name || !prompt) throw new Error("timer name and prompt are required");

    let cronExpr: string | null = input.cronExpr?.trim() || null;
    let intervalMs: number | null = typeof input.intervalMs === "number" && Number.isFinite(input.intervalMs) && input.intervalMs > 0 ? Math.floor(input.intervalMs) : null;
    let nextRunAt = "";
    if (input.nextRunAt?.trim()) {
      const parsedMs = Date.parse(input.nextRunAt.trim());
      if (!Number.isFinite(parsedMs)) throw new Error(`invalid nextRunAt timestamp: '${input.nextRunAt}'`);
      nextRunAt = toIso(new Date(parsedMs));
    }

    if (input.kind === "schedule") {
      if (!cronExpr && !intervalMs) {
        throw new Error("schedule timer requires cronExpr or intervalMs");
      }
      if (cronExpr) {
        validateCronExpr(cronExpr);
        if (dailyBriefing) validateBriefingTime(cronExpr);
        if (!nextRunAt) {
          nextRunAt = toIso(nextCronOccurrence(cronExpr, nowDate));
        }
      } else if (intervalMs) {
        if (intervalMs < 1_000) throw new Error("intervalMs must be >= 1000");
        if (!nextRunAt) {
          nextRunAt = toIso(new Date(nowDate.getTime() + intervalMs));
        }
      }
    } else {
      cronExpr = null;
      intervalMs = null;
      if (!nextRunAt) {
        const delayMs = typeof input.delayMs === "number" && input.delayMs > 0 ? input.delayMs : 0;
        if (delayMs <= 0) throw new Error("followup timer requires nextRunAt or positive delayMs");
        nextRunAt = toIso(new Date(nowDate.getTime() + delayMs));
      }
    }

    const policy = parseMissedRunPolicy(input.missedRunPolicy ?? (dailyBriefing ? { strategy: "latest" } : undefined));
    let sessionId = input.sessionId ?? null;
    if (dailyBriefing) {
      // Resolve the destination once, never from whichever chat is active at delivery time.
      const chats = new ChatStore(this.db);
      sessionId ??= chats.defaultSessionId();
      if (!chats.getSession(sessionId)) throw new Error("简报会话已删除，请在其他会话重新安排。");
      const existing = this.matchingBriefing(dailyBriefing, city, sessionId, cronExpr!);
      if (existing) {
        if (!existing.enabled) throw new Error("已有同一时刻的简报已暂停，请启用原简报或先取消。");
        if (input.enabled === false || (input.missedRunPolicy && JSON.stringify(existing.missedRunPolicy) !== JSON.stringify(policy))) {
          throw new Error("同一时刻已有简报，启用状态或补发策略不同，请先取消原简报再安排。");
        }
        return existing;
      }
    }
    const enabled = input.enabled === false ? 0 : 1;
    this.db
      .prepare(
        `INSERT INTO timers (
           timer_id, kind, name, prompt, cron_expr, interval_ms, next_run_at, last_run_at,
           session_id, task_id, executor_id, model, enabled, status, run_count, created_at, updated_at, missed_run_strategy, grace_minutes, daily_briefing, city
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        timerId,
        input.kind,
        name,
        prompt,
        cronExpr,
        intervalMs,
        nextRunAt,
        sessionId,
        input.taskId ?? null,
        input.executorId ?? null,
        input.model ?? null,
        enabled,
        nowIso,
        nowIso,
        policy.strategy,
        policy.strategy === "latest" ? policy.graceMinutes! : null,
        dailyBriefing ?? null,
        city ?? null,
      );
    return this.get(timerId)!;
  }

  get(timerId: string): TimerRecord | undefined {
    const row = this.db.prepare("SELECT * FROM timers WHERE timer_id = ?").get(timerId) as TimerRow | undefined;
    return row ? toTimer(row) : undefined;
  }

  list(options: { status?: TimerStatus; includeDone?: boolean } = {}): TimerRecord[] {
    let where = "";
    const params: Array<string | number | null> = [];
    if (options.status) {
      where = "WHERE status = ?";
      params.push(options.status);
    } else if (!options.includeDone) {
      where = "WHERE status = 'active'";
    }
    const rows = this.db
      .prepare(`SELECT * FROM timers ${where} ORDER BY next_run_at ASC, created_at DESC`)
      .all(...params) as TimerRow[];
    return rows.map(toTimer);
  }

  update(
    timerId: string,
    patch: { missedRunPolicy?: MissedRunPolicy; name?: string; prompt?: string; enabled?: boolean; cronExpr?: string; intervalMs?: number; nextRunAt?: string; now?: string },
  ): TimerRecord | undefined {
    const existing = this.get(timerId);
    if (!existing) return undefined;
    const policy = patch.missedRunPolicy === undefined ? existing.missedRunPolicy : parseMissedRunPolicy(patch.missedRunPolicy);
    if (existing.dailyBriefing && patch.enabled && !new ChatStore(this.db).getSession(existing.sessionId ?? "")) {
      throw new Error("简报会话已删除，请在其他会话重新安排。");
    }
    if (existing.dailyBriefing && (patch.prompt !== undefined || patch.intervalMs !== undefined)) {
      throw new Error("请重新安排简报以变更内容或类型。");
    }
    const nowDate = patch.now ? new Date(patch.now) : new Date();
    const nowIso = toIso(nowDate);
    const nextCron = patch.cronExpr !== undefined ? patch.cronExpr.trim() || null : existing.cronExpr;
    if (nextCron) validateCronExpr(nextCron);
    if (nextCron && existing.dailyBriefing) {
      validateBriefingTime(nextCron);
      if (patch.cronExpr && this.matchingBriefing(existing.dailyBriefing, existing.city, existing.sessionId, nextCron, timerId)) {
        throw new Error("该时刻已安排相同简报，请选择其他时间。");
      }
    }
    let nextInterval = existing.intervalMs;
    if (patch.intervalMs !== undefined) {
      if (!Number.isFinite(patch.intervalMs) || patch.intervalMs < 1_000) {
        throw new Error("intervalMs must be a finite number >= 1000");
      }
      nextInterval = Math.floor(patch.intervalMs);
    }

    if (existing.kind === "schedule" && !nextCron && !nextInterval) {
      throw new Error("schedule timer requires cronExpr or intervalMs");
    }
    let nextRunAt = existing.nextRunAt;
    if (patch.nextRunAt !== undefined && patch.nextRunAt.trim() !== "") {
      const parsedMs = Date.parse(patch.nextRunAt.trim());
      if (!Number.isFinite(parsedMs)) throw new Error(`invalid nextRunAt timestamp: '${patch.nextRunAt}'`);
      nextRunAt = toIso(new Date(parsedMs));
    } else if (existing.kind === "schedule" && (patch.cronExpr !== undefined || patch.intervalMs !== undefined ||
      (existing.dailyBriefing && !existing.enabled && patch.enabled))) {
      if (nextCron) {
        nextRunAt = toIso(nextCronOccurrence(nextCron, nowDate));
      } else if (nextInterval) {
        nextRunAt = toIso(new Date(nowDate.getTime() + nextInterval));
      }
    }

    return this.db.transaction(() => {
      if (existing.dailyBriefing && patch.enabled === false) this.stopBriefing(timerId, nowIso);
      this.db
        .prepare(
          `UPDATE timers
           SET name = ?, prompt = ?, enabled = ?, cron_expr = ?, interval_ms = ?, next_run_at = ?, updated_at = ?, missed_run_strategy = ?, grace_minutes = ?
           WHERE timer_id = ?`,
        )
        .run(
          patch.name?.trim() || existing.name,
          patch.prompt?.trim() || existing.prompt,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
          nextCron,
          nextInterval,
          nextRunAt,
          nowIso,
          policy.strategy,
          policy.strategy === "latest" ? policy.graceMinutes! : null,
          timerId,
        );
      return this.get(timerId);
    });
  }

  /** A stopped report must not return on resume, a lease retry, or at the end of quiet hours. */
  private stopBriefing(timerId: string, now: string): void {
    const key = "timer:" + timerId;
    this.db.prepare(`UPDATE event_inbox SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ?
      WHERE inbox_key = ? AND event_type = 'timer_fired' AND status IN ('pending', 'processing')`).run(now, key);
    this.db.prepare(`UPDATE message_outbox SET status = 'suppressed', updated_at = ?
      WHERE status IN ('pending', 'deferred_quiet') AND dedupe_key IN (
        SELECT 'event-message:briefing:' || event_id FROM event_inbox WHERE inbox_key = ?)`).run(now, key);
  }

  cancel(timerId: string, now = toIso(new Date())): boolean {
    return this.db.transaction(() => {
      if (this.get(timerId)?.dailyBriefing) this.stopBriefing(timerId, now);
      const res = this.db
        .prepare("UPDATE timers SET status = 'cancelled', enabled = 0, updated_at = ? WHERE timer_id = ? AND status = 'active'")
        .run(now, timerId);
      return Number(res.changes) > 0;
    });
  }

  delete(timerId: string): boolean {
    return this.db.transaction(() => {
      if (this.get(timerId)?.dailyBriefing) this.stopBriefing(timerId, toIso(new Date()));
      const res = this.db.prepare("DELETE FROM timers WHERE timer_id = ?").run(timerId);
      return Number(res.changes) > 0;
    });
  }

  scanDue(now = new Date()): TimerRecord[] {
    const nowIso = toIso(now);
    const rows = this.db
      .prepare(
        `SELECT * FROM timers
         WHERE status = 'active' AND enabled = 1 AND next_run_at <= ?
         ORDER BY next_run_at ASC`,
      )
      .all(nowIso) as TimerRow[];
    return rows.map(toTimer);
  }

  /**
   * Fires a timer atomically: updates its next run / done status and enqueues
   * a single `timer_fired` event into `event_inbox`.
   * For `schedule` timers, `nextRunAt` always advances strictly past `now` so
   * an offline/asleep machine never triggers a backlog storm on wake.
   */
  fireTimer(
    timerId: string,
    eventInbox: EventInboxStore,
    now = new Date(),
    options: { force?: boolean } = {},
  ): { timer: TimerRecord; eventId: string; deduplicated: boolean } | null {
    const nowIso = toIso(now);
    return this.db.transaction(() => {
      const timer = this.get(timerId);
      if (!timer || timer.status !== "active") return null;
      if (timer.dailyBriefing && !new ChatStore(this.db).getSession(timer.sessionId ?? "")) return null;
      if (!options.force && (!timer.enabled || timer.nextRunAt > nowIso)) return null;

      let nextStatus: TimerStatus = timer.status;
      let nextRunAt = timer.nextRunAt;
      if (timer.kind === "followup") {
        nextStatus = "done";
      } else if (timer.cronExpr) {
        nextRunAt = toIso(nextCronOccurrence(timer.cronExpr, now));
      } else if (timer.intervalMs) {
        const first = Date.parse(timer.nextRunAt);
        const next = options.force ? now.getTime() + timer.intervalMs
          : first + (Math.floor((now.getTime() - first) / timer.intervalMs) + 1) * timer.intervalMs;
        nextRunAt = toIso(new Date(next));
      }

      const policy = timer.missedRunPolicy;
      let expiresAt: string | undefined;
      if (!options.force && policy.strategy !== "always") {
        const graceMs = (policy.strategy === "latest" ? policy.graceMinutes! : 1) * 60_000;
        const deadline = latestDue(timer, now.getTime(), graceMs) + graceMs;
        if (now.getTime() > deadline) {
          this.db.prepare(
            "UPDATE timers SET status = ?, next_run_at = ?, last_skipped_at = ?, updated_at = ? WHERE timer_id = ?",
          ).run(nextStatus, nextRunAt, nowIso, nowIso, timerId);
          return null;
        }
        // Once another occurrence is due, a queued "latest" event is obsolete,
        // even when the two entries are consumed in separate batches.
        const expiry = policy.strategy === "latest" && timer.kind === "schedule"
          ? Math.min(deadline, Date.parse(nextRunAt) - 1) : deadline;
        expiresAt = toIso(new Date(expiry));
      }

      const nextCount = timer.runCount + 1;
      this.db
        .prepare(
          `UPDATE timers
           SET status = ?, next_run_at = ?, last_run_at = ?, run_count = ?, updated_at = ?
           WHERE timer_id = ?`,
        )
        .run(nextStatus, nextRunAt, nowIso, nextCount, nowIso, timerId);

      const enqueued = eventInbox.enqueue({
        inboxKey: `timer:${timerId}`,
        source: "timer",
        sourceEventId: `${timerId}:run:${nextCount}`,
        eventType: "timer_fired",
        sessionId: timer.sessionId,
        taskId: timer.taskId,
        payload: {
          timerId: timer.timerId,
          kind: timer.kind,
          name: timer.name,
          prompt: timer.prompt,
          dailyBriefing: timer.dailyBriefing,
          city: timer.city,
          executorId: timer.executorId,
          model: timer.model,
          runCount: nextCount,
          firedAt: nowIso,
          expiresAt,
        },
        now: nowIso,
      });

      return {
        timer: this.get(timerId)!,
        eventId: enqueued.event.eventId,
        deduplicated: enqueued.deduplicated,
      };
    });
  }
}

export interface TimerSchedulerOptions {
  timerStore: TimerStore;
  eventInbox: EventInboxStore;
  pollIntervalMs?: number;
  now?: () => Date;
  onFired?: (count: number) => void;
  onError?: (error: unknown) => void;
}

/**
 * 0-Token background scheduler that polls due timers and pushes `timer_fired`
 * events into `EventInboxStore`.
 */
export class TimerScheduler {
  private interval: NodeJS.Timeout | null = null;
  private started = false;
  private readonly pollIntervalMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: TimerSchedulerOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.interval = setInterval(() => {
      this.tick();
    }, this.pollIntervalMs);
    this.interval.unref?.();
    this.tick();
  }

  stop(): void {
    this.started = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  tick(at = this.now()): number {
    let fired = 0;
    try {
      const due = this.options.timerStore.scanDue(at);
      for (const timer of due) {
        const res = this.options.timerStore.fireTimer(timer.timerId, this.options.eventInbox, at);
        if (res) fired += 1;
      }
      if (fired > 0) this.options.onFired?.(fired);
    } catch (error) {
      this.options.onError?.(error);
    }
    return fired;
  }
}
