import type { Database } from "../store/database.js";
import { newId, stableJson, toIso } from "../util.js";

export type DeferredCallStatus = "pending" | "approved" | "denied" | "resumed";

export interface DeferredCallRecord {
  callId: string;
  taskId: string;
  generation: number;
  toolName: string;
  action: string;
  environment: string | null;
  resource: string | null;
  args: Record<string, unknown>;
  callerRunId: string | null;
  callerThreadId: string | null;
  status: DeferredCallStatus;
  resolutionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

export interface CreateDeferredCallInput {
  taskId: string;
  generation?: number;
  toolName: string;
  action: string;
  environment?: string | null;
  resource?: string | null;
  args?: Record<string, unknown>;
  callerRunId?: string | null;
  callerThreadId?: string | null;
  now?: string;
}

interface DeferredCallRow {
  call_id: string;
  task_id: string;
  generation: number;
  tool_name: string;
  action: string;
  environment: string | null;
  resource: string | null;
  args_json: string;
  caller_run_id: string | null;
  caller_thread_id: string | null;
  status: DeferredCallStatus;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
  updated_at: string;
}

function toRecord(row: DeferredCallRow): DeferredCallRecord {
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.args_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    args = {};
  }
  return {
    callId: row.call_id,
    taskId: row.task_id,
    generation: Number(row.generation),
    toolName: row.tool_name,
    action: row.action,
    environment: row.environment,
    resource: row.resource,
    args,
    callerRunId: row.caller_run_id,
    callerThreadId: row.caller_thread_id,
    status: row.status,
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persists structured Deferred Tool Call state when a Worker hits a Tier-2
 * red line or RiskClassifier escalation, so resuming after human approval
 * carries the exact tool name, arguments, and caller reference.
 */
export class DeferredCallStore {
  constructor(private readonly db: Database) {}

  create(input: CreateDeferredCallInput): DeferredCallRecord {
    const now = input.now ?? toIso(new Date());
    const callId = `def-${newId()}`;
    this.db
      .prepare(
        `INSERT INTO deferred_calls (
           call_id, task_id, generation, tool_name, action, environment, resource,
           args_json, caller_run_id, caller_thread_id, status, resolution_note, created_at, resolved_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?)`,
      )
      .run(
        callId,
        input.taskId,
        input.generation ?? 1,
        input.toolName,
        input.action,
        input.environment ?? null,
        input.resource ?? null,
        JSON.stringify(input.args ?? {}),
        input.callerRunId ?? null,
        input.callerThreadId ?? null,
        now,
        now,
      );
    return this.get(callId)!;
  }

  get(callId: string): DeferredCallRecord | undefined {
    const row = this.db.prepare("SELECT * FROM deferred_calls WHERE call_id = ?").get(callId) as DeferredCallRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  listPending(taskId: string): DeferredCallRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM deferred_calls WHERE task_id = ? AND status = 'pending' ORDER BY created_at ASC")
      .all(taskId) as DeferredCallRow[];
    return rows.map(toRecord);
  }

  listByTask(taskId: string): DeferredCallRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM deferred_calls WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as DeferredCallRow[];
    return rows.map(toRecord);
  }

  hasApprovedOrResumedCall(taskId: string, toolName: string, args: Record<string, unknown>): boolean {
    const targetCanonical = stableJson(args ?? {});
    const rows = this.db
      .prepare(
        "SELECT args_json FROM deferred_calls WHERE task_id = ? AND tool_name = ? AND status IN ('approved', 'resumed')",
      )
      .all(taskId, toolName) as Array<{ args_json: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.args_json) as unknown;
        if (stableJson(parsed) === targetCanonical) return true;
      } catch {
        // ignore malformed row
      }
    }
    return false;
  }

  /** Must be called inside an active transaction (e.g. `TransitionWriter.commit` project callback). */
  resolveForTaskActionInTx(
    taskId: string,
    action: string,
    approved: boolean,
    note?: string,
    now = toIso(new Date()),
  ): DeferredCallRecord[] {
    const nextStatus: DeferredCallStatus = approved ? "approved" : "denied";
    const pending = this.db
      .prepare("SELECT * FROM deferred_calls WHERE task_id = ? AND action = ? AND status = 'pending'")
      .all(taskId, action) as DeferredCallRow[];
    if (pending.length === 0) return [];
    this.db
      .prepare(
        `UPDATE deferred_calls
         SET status = ?, resolution_note = ?, resolved_at = ?, updated_at = ?
         WHERE task_id = ? AND action = ? AND status = 'pending'`,
      )
      .run(nextStatus, note ?? null, now, now, taskId, action);
    return pending.map((row) => this.get(row.call_id)!);
  }

  resolveForTaskAction(
    taskId: string,
    action: string,
    approved: boolean,
    note?: string,
    now = toIso(new Date()),
  ): DeferredCallRecord[] {
    return this.db.transaction(() => this.resolveForTaskActionInTx(taskId, action, approved, note, now));
  }

  markResumed(callIds: string[], now = toIso(new Date())): void {
    if (callIds.length === 0) return;
    const placeholders = callIds.map(() => "?").join(", ");
    this.db
      .prepare(`UPDATE deferred_calls SET status = 'resumed', updated_at = ? WHERE call_id IN (${placeholders})`)
      .run(now, ...callIds);
  }
}

export function formatResolvedDeferredCallsBlock(calls: DeferredCallRecord[]): string {
  if (calls.length === 0) return "";
  const lines = calls.map((c, idx) => {
    const argsStr = JSON.stringify(c.args);
    const note = c.resolutionNote ? ` (note: ${c.resolutionNote})` : "";
    return `${idx + 1}. tool=\`${c.toolName}\` action=\`${c.action}\`${c.environment ? ` env=${c.environment}` : ""}${c.resource ? ` resource=${c.resource}` : ""} args=${argsStr}${note}`;
  });
  return [
    "[Resolved Deferred Tool Calls — Approved by User, Continue From Here]",
    "The following previously deferred tool call(s) have now been approved. Resume your work and invoke them if still needed:",
    ...lines,
  ].join("\n");
}
