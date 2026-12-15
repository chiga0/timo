import { timingSafeEqual } from "node:crypto";
import { CapabilityDispatchError, type CapabilityInventory } from "../../capabilities/inventory.js";
import type { ExecutorRegistry } from "../../adapters/execution.js";
import type { EventInboxStore } from "../../always-on/event-inbox.js";
import type { MessageOutboxDispatcher, MessageOutboxStore } from "../../always-on/message-outbox.js";
import type { NotificationChannelHub, NotificationDeliveryStore } from "../../always-on/notification-channels.js";
import type { ProactiveEventRunner } from "../../always-on/proactive-runner.js";
import type { TimerStore } from "../../always-on/timers.js";
import { ProposalConflictError } from "../../auth/proposals.js";
import type { TypedEventBus } from "../../events/bus.js";
import type { EventLedger } from "../../events/ledger.js";
import { RouteError } from "../../http/server.js";
import { CommandError } from "../../ipc.js";
import type { MemoryDreamer } from "../../memory/dreamer.js";
import type { MemoryStore } from "../../memory/store.js";
import type { SandboxPool } from "../../sandbox/provider.js";
import type { MainChatRunner } from "../../service/chat-runner.js";
import { InvalidInputError, TaskConflictError, TaskNotFoundError, type TaskService } from "../../service/task-service.js";
import type { SettingsStore } from "../../settings.js";
import type { SkillRegistry } from "../../skills/registry.js";
import type { AttachmentStore } from "../../store/attachments.js";
import { ChatSessionNotFoundError, type ChatStore, type ChatStreamBus } from "../../store/chat.js";
import { RequestConflictError } from "../../store/tasks.js";
import type { WorkspaceManager } from "../../workspace/manager.js";
import type { RunStreamStore } from "../../workspace/run-stream.js";

export interface ApiDeps {
  retry?: (taskId: string, input: { executorId?: string; model?: string }) => Promise<unknown>;
  service: TaskService;
  capabilities?: CapabilityInventory;
  ledger: EventLedger;
  bus: TypedEventBus;
  /** Heartbeat interval for SSE streams, in ms. */
  heartbeatMs?: number;
  /** Human-readable service start time, for `/api/health`. */
  startedAt: string;
  t3Configured: boolean;
  /** Probed executor registry (Step 3.2). */
  executors?: ExecutorRegistry;
  /** Extensible sandbox pool (local + future cloud providers). */
  sandboxPool?: SandboxPool;
  /** Live run stream store (Step 3.2). */
  runStreams?: RunStreamStore;
  /** Workspace, assistant, knowledge & isolated credential settings store. */
  settingsStore?: SettingsStore;
  /** Executor-agnostic Timo Unified Skills registry (`~/.timo/skills`). */
  skillRegistry?: SkillRegistry;
  /** Autonomous multi-repo worktree manager for inspection & managed cleanup. */
  workspaces?: WorkspaceManager;
  /** Gateway token revocation hook when force-deleting an active task. */
  mcpGateway?: { revoke(taskId: string, generation?: number): void; listChiefToolNames?(): string[] };
  /** Interrupts an in-flight run (used on force-delete). */
  interruptActive?: (taskId: string) => Promise<void>;
  /** Live steering hook into the runner (Step 3.2). */
  steer?: (taskId: string, message: string) => Promise<{ accepted: boolean; runId: string | null; reason?: string }>;
  /** Fixed Main Chat store, attachments, SSE bus, and runner. */
  chatStore?: ChatStore;
  attachments?: AttachmentStore;
  chatBus?: ChatStreamBus;
  chatRunner?: MainChatRunner;
  /** Operation reconciliation hook (Step 4.2). */
  reconcileOperation?: (operationId: string) => Promise<unknown>;
  /** Operator resolution for effect_unknown (Step 5.2). */
  resolveOperation?: (
    operationId: string,
    input: { resolution: "confirmed_exists" | "confirmed_absent"; mrId?: string; url?: string; headSha?: string; reason?: string },
  ) => unknown;
  /** Immutable g1 -> g2 executor handoff hook (Step 5.1). */
  handoff?: (taskId: string, input: { executorId: string; model?: string; reason?: string }) => Promise<unknown>;
  /** Always-On primitives (Memory, Event Inbox, Timers, Message Outbox, Proactive Runner). */
  memoryStore?: MemoryStore;
  memoryDreamer?: MemoryDreamer;
  eventInbox?: EventInboxStore;
  timerStore?: TimerStore;
  messageOutbox?: MessageOutboxStore;
  outboxDispatcher?: MessageOutboxDispatcher;
  externalChannels?: NotificationChannelHub;
  notificationDeliveryStore?: NotificationDeliveryStore;
  proactiveRunner?: ProactiveEventRunner;
}

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const;

/** Maps application errors to HTTP status codes and stable error codes. */
export function withMappedErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw toRouteError(error);
  }
}

export function toRouteError(error: unknown): RouteError {
  if (error instanceof RouteError) return error;
  if (error instanceof ChatSessionNotFoundError) return new RouteError(404, "not_found", error.message);
  if (error instanceof TaskNotFoundError) return new RouteError(404, "not_found", error.message);
  if (error instanceof TaskConflictError) return new RouteError(409, error.code, error.message, error.details);
  if (error instanceof ProposalConflictError) return new RouteError(409, error.code, error.message);
  if (error instanceof RequestConflictError) return new RouteError(409, "request_conflict", error.message);
  if (error instanceof CapabilityDispatchError) return new RouteError(409, error.issue.code, error.issue.message);
  if (error instanceof InvalidInputError) return new RouteError(400, "invalid_input", error.message);
  if (error instanceof CommandError) {
    const status = error.code === "not_found" ? 404 : error.code === "request_conflict" ? 409 : error.code === "unsupported" ? 405 : 400;
    return new RouteError(status, error.code, error.message);
  }
  return new RouteError(500, "internal", error instanceof Error ? error.message : String(error));
}

export function readHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | null {
  if (!headers) return null;
  const val = headers[name.toLowerCase()];
  if (typeof val === "string" && val.trim() !== "") return val.trim();
  if (Array.isArray(val) && typeof val[0] === "string" && val[0].trim() !== "") return val[0].trim();
  return null;
}

export function safeStrEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new RouteError(400, "invalid_input", `${field} is required`);
  return value;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

export interface ChatCursor {
  createdAt: string;
  rowid: number;
}

/** Encodes the oldest-message cursor of a page as `createdAt~rowid` (opaque to clients). */
export function formatChatCursor(cursor: ChatCursor | null): string | null {
  return cursor ? `${cursor.createdAt}~${cursor.rowid}` : null;
}

export function parseChatCursor(raw: string | null): ChatCursor | null {
  if (!raw) return null;
  const sep = raw.lastIndexOf("~");
  if (sep <= 0) throw new RouteError(400, "invalid_input", "before must be a cursor returned by a previous page");
  const createdAt = raw.slice(0, sep);
  const rowid = Number(raw.slice(sep + 1));
  if (!createdAt || !Number.isInteger(rowid) || rowid <= 0) {
    throw new RouteError(400, "invalid_input", "before must be a cursor returned by a previous page");
  }
  return { createdAt, rowid };
}

export function parsePositiveInt(raw: string | null, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function parseNonNegativeInt(raw: string | null, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}
