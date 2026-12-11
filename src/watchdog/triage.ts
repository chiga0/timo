import type { TaskStore } from "../store/tasks.js";
import type { TransitionWriter } from "../events/writer.js";
import type { TaskEvent } from "../events/types.js";
import type { WatchdogKind } from "./monitor.js";
import { toIso } from "../util.js";

/**
 * Second-level Chief-of-Staff Watchdog Triage (Step 5.2 / S08).
 *
 * Subscribes to first-level `watchdog_signal` events (which themselves never
 * enter the user's Inbox) and executes bounded autonomous recovery:
 * 1. For `loop` / `scope_drift` / `soft_deadline`: injects a focused corrective
 *    `steer` instruction if the live adapter supports steering and steer budget
 *    remains (ZERO user interruption);
 * 2. If steering is unsupported or already attempted and an alternate ready
 *    executor exists: triggers an immutable `g1 -> g2` handoff;
 * 3. If recovery cannot converge (or budget is exhausted): parks the task in
 *    `waiting(needs_human_decision)` and emits a single structured
 *    `decision_required` (`task_blocked_final`) card with blocker details,
 *    attempted actions, and concrete human choices.
 */

export interface TriageAction {
  taskId: string;
  signalKind: WatchdogKind;
  decision: "steered" | "handoff" | "escalated_blocked" | "ignored";
  detail: string;
  diagnosis?: string;
}

export interface ChiefTriageInput {
  taskId: string;
  signalKind: WatchdogKind;
  detail: string;
  currentExecutor: string;
  availableExecutors: string[];
  briefGoal: string;
  recentFailures: string[];
  triedActions: string[];
}

export interface ChiefTriageDecision {
  action: "steer" | "handoff" | "escalate";
  diagnosis: string;
  instruction?: string;
  targetExecutor?: string;
}

export interface WatchdogTriageDeps {
  store: TaskStore;
  writer: TransitionWriter;
  steer?: (taskId: string, message: string) => Promise<{ accepted: boolean; runId: string | null; reason?: string }>;
  handoff?: (taskId: string, toExecutor: string, reason: string) => Promise<{ toGeneration: number }>;
  /** Interrupts the currently running executor when escalating to waiting/blocked. */
  interrupt?: (taskId: string) => Promise<void>;
  /** Optional Chief-of-Staff LLM consultation for intelligent root-cause triage on stall/loop. */
  consultChief?: (input: ChiefTriageInput) => Promise<ChiefTriageDecision | null>;
  /** Lists currently ready executor ids for optional fallback handoff. */
  availableExecutors?: () => string[];
  /** Maximum automatic steer injections per task before escalating (default 1). */
  maxAutoSteers?: number;
  /** Maximum automatic handoffs per task before escalating (default 1). */
  maxAutoHandoffs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

export class WatchdogTriageEngine {
  private readonly pending = new Map<string, Promise<TriageAction>>();
  private readonly maxAutoSteers: number;
  private readonly maxAutoHandoffs: number;
  private readonly now: () => Date;

  constructor(private readonly deps: WatchdogTriageDeps) {
    this.maxAutoSteers = deps.maxAutoSteers ?? 1;
    this.maxAutoHandoffs = deps.maxAutoHandoffs ?? 1;
    this.now = deps.now ?? (() => new Date());
  }

  /** Handles one committed `watchdog_signal` event. */
  async handleSignal(event: TaskEvent): Promise<TriageAction> {
    // 同任务合并并发异常，避免 stall/loop 同时触发重复交接或重复审批。
    const existing = this.pending.get(event.taskId);
    if (existing) return existing;
    const promise = this.processSignal(event);
    this.pending.set(event.taskId, promise);
    try { return await promise; } finally { this.pending.delete(event.taskId); }
  }

  private async processSignal(event: TaskEvent): Promise<TriageAction> {
    if (event.type !== "watchdog_signal") {
      return { taskId: event.taskId, signalKind: "stall", decision: "ignored", detail: "not a watchdog_signal" };
    }
    const payload = (event.payload ?? {}) as { kind?: WatchdogKind; detail?: string };
    const kind: WatchdogKind = payload.kind ?? "stall";
    const detail = payload.detail ?? "watchdog anomaly";
    const task = this.deps.store.get(event.taskId);
    const generation = this.deps.store.executionFor(event.taskId)?.generation;
    if (!task || task.status === "completed" || task.status === "failed" || task.status === "stopped" || task.status === "stopping") {
      return { taskId: event.taskId, signalKind: kind, decision: "ignored", detail: "task already terminal" };
    }

    const nowIso = toIso(this.now());
    const steerCount = this.deps.store.getEvidence<number>(event.taskId, "triageSteerCount") ?? 0;
    const handoffCount = this.deps.store.getEvidence<number>(event.taskId, "triageHandoffCount") ?? 0;
    const triedActions = this.deps.store.getEvidence<string[]>(event.taskId, "triageTriedActions") ?? [];

    // 范围预警：首次软警告且能 steer 时就地纠偏；若不支持 steer 且为越界写入或持续走偏（>=2 次），升级进入会诊/交接。
    if (kind === "scope_drift") {
      const driftCount = (this.deps.store.getEvidence<number>(event.taskId, "triageScopeDriftCount") ?? 0) + 1;
      this.deps.store.setEvidence(event.taskId, "triageScopeDriftCount", driftCount, nowIso);
      if (this.deps.steer && steerCount < this.maxAutoSteers) {
        const instruction = buildSteerInstruction(kind, detail);
        const result = await this.deps.steer(event.taskId, instruction);
        if (result.accepted) {
          this.deps.store.setEvidence(event.taskId, "triageSteerCount", steerCount + 1, nowIso);
          this.deps.store.setEvidence(event.taskId, "triageTriedActions", [...triedActions, `steer(${kind})`], nowIso);
          this.deps.store.setEvidence(event.taskId, "lastTriageAction", { decision: "steered", kind, instruction, at: nowIso }, nowIso);
          this.deps.log?.(`watchdog triage: steered ${event.taskId} for ${kind}`);
          return { taskId: event.taskId, signalKind: kind, decision: "steered", detail: instruction };
        }
      }
      const isWhitelistViolation = /outside allowed/i.test(detail);
      if (!isWhitelistViolation && driftCount < 2) {
        this.deps.store.setEvidence(event.taskId, "lastTriageAction", { decision: "ignored", kind, detail, at: nowIso }, nowIso);
        this.deps.log?.(`watchdog triage: soft warning ${kind} on ${event.taskId} (${detail}); keeping live run intact`);
        return { taskId: event.taskId, signalKind: kind, decision: "ignored", detail: `soft warning (${kind}): ${detail}` };
      }
    }

    // Consult Chief-of-Staff LLM on genuine stall/loop when wired; falls back
    // seamlessly to deterministic triage if unavailable or timed out.
    let chiefDecision: ChiefTriageDecision | null = null;
    if (this.deps.consultChief) {
      const view = this.deps.store.view(event.taskId);
      const recentFailures = this.deps.store.getEvidence<string[]>(event.taskId, "recentFailures") ?? [];
      try {
        chiefDecision = await this.deps.consultChief({
          taskId: event.taskId,
          signalKind: kind,
          detail,
          currentExecutor: task.executorId ?? "",
          availableExecutors: this.deps.availableExecutors?.() ?? [],
          briefGoal: view?.brief.goal ?? "",
          recentFailures,
          triedActions,
        });
        if (chiefDecision) {
          this.deps.log?.(`watchdog chief triage on ${event.taskId}: action=${chiefDecision.action} (${chiefDecision.diagnosis.slice(0, 120)})`);
        }
      } catch (error) {
        this.deps.log?.(`watchdog chief triage failed on ${event.taskId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const diagnosis = chiefDecision?.diagnosis?.trim();
    const latest = this.deps.store.get(event.taskId);
    if (!latest || latest.status !== "running" || this.deps.store.executionFor(event.taskId)?.generation !== generation) {
      return { taskId: event.taskId, signalKind: kind, decision: "ignored", detail: "任务已停止、挂起或由新执行代次接管" };
    }

    // 1. Try in-place steering when Chief recommends steer (or default fallback) and budget allows.
    const wantSteer = !chiefDecision || chiefDecision.action === "steer";
    if (wantSteer && this.deps.steer && steerCount < this.maxAutoSteers) {
      const instruction = chiefDecision?.instruction?.trim() || buildSteerInstruction(kind, detail);
      const result = await this.deps.steer(event.taskId, instruction);
      if (result.accepted) {
        this.deps.store.setEvidence(event.taskId, "triageSteerCount", steerCount + 1, nowIso);
        this.deps.store.setEvidence(event.taskId, "triageTriedActions", [...triedActions, `steer(${kind})`], nowIso);
        this.deps.store.setEvidence(
          event.taskId,
          "lastTriageAction",
          { decision: "steered", kind, instruction, ...(diagnosis ? { diagnosis } : {}), at: nowIso },
          nowIso,
        );
        this.deps.log?.(`watchdog triage: steered ${event.taskId} for ${kind}`);
        return { taskId: event.taskId, signalKind: kind, decision: "steered", detail: instruction, ...(diagnosis ? { diagnosis } : {}) };
      }
    }

    // 2. Try immutable g1->g2 handoff when Chief recommends handoff (or steer was rejected) and budget allows.
    const wantHandoff = !chiefDecision || chiefDecision.action === "handoff" || chiefDecision.action === "steer";
    if (wantHandoff && this.deps.handoff && this.deps.availableExecutors && handoffCount < this.maxAutoHandoffs) {
      const currentExec = task.executorId ?? "";
      const ready = this.deps.availableExecutors();
      const preferred =
        chiefDecision?.targetExecutor && ready.includes(chiefDecision.targetExecutor) && chiefDecision.targetExecutor !== currentExec
          ? chiefDecision.targetExecutor
          : ready.find((id) => id !== currentExec);
      if (preferred) {
        try {
          const reason = diagnosis
            ? `Chief 会诊交接（${kind}）：${diagnosis}${chiefDecision?.instruction ? `；建议：${chiefDecision.instruction}` : ""}`
            : `watchdog triage (${kind}): ${detail}`;
          const moved = await this.deps.handoff(event.taskId, preferred, reason);
          this.deps.store.setEvidence(event.taskId, "triageHandoffCount", handoffCount + 1, nowIso);
          this.deps.store.setEvidence(event.taskId, "triageTriedActions", [...triedActions, `handoff(${currentExec}->${preferred})`], nowIso);
          this.deps.store.setEvidence(
            event.taskId,
            "lastTriageAction",
            { decision: "handoff", kind, toExecutor: preferred, toGeneration: moved.toGeneration, ...(diagnosis ? { diagnosis } : {}), at: nowIso },
            nowIso,
          );
          this.deps.log?.(`watchdog triage: handed off ${event.taskId} to ${preferred} (g${moved.toGeneration})`);
          return {
            taskId: event.taskId,
            signalKind: kind,
            decision: "handoff",
            detail: `switched to ${preferred} (g${moved.toGeneration})`,
            ...(diagnosis ? { diagnosis } : {}),
          };
        } catch {
          // Fall through to structured human escalation.
        }
      }
    }

    // 3. Cannot converge automatically (or Chief decided human intervention is needed):
    //    escalate ONE structured blocked help card and stop the hung process.
    const kindHint =
      kind === "loop"
        ? "代理连续遇到相同错误"
        : kind === "scope_drift"
          ? "代理改动范围超出预期"
          : kind === "soft_deadline"
            ? "任务长时间未产出可用进展"
            : "代理长时间没有响应";
    const summary = diagnosis
      ? `Timo 尝试自动恢复未果，需要你帮忙处理：${diagnosis}${triedActions.length > 0 ? `（已尝试：${triedActions.join(" → ")}）` : ""}`
      : `自动会诊无法收敛（${kindHint}）：${detail}${triedActions.length > 0 ? `（已尝试：${triedActions.join(" → ")}）` : ""}`;
    const escalationCount = (this.deps.store.getEvidence<number>(event.taskId, "triageEscalations") ?? 0) + 1;
    this.deps.store.setEvidence(event.taskId, "triageEscalations", escalationCount, nowIso);
    this.deps.store.setEvidence(
      event.taskId,
      "lastTriageAction",
      { decision: "escalated_blocked", kind, summary, ...(diagnosis ? { diagnosis } : {}), at: nowIso },
      nowIso,
    );

    this.deps.writer.commit({
      taskId: event.taskId,
      type: "decision_required",
      payload: {
        kind: "task_blocked_final",
        action: "resolve_watchdog_block",
        signalKind: kind,
        reason: summary,
        ...(diagnosis ? { diagnosis } : {}),
        triedActions,
        options: ["人工接管", "换执行器继续", "停止任务"],
      },
      options: {
        idempotencyKey: `triage:blocked:${kind}:${escalationCount}`,
        now: nowIso,
      },
      project: () => {
        this.deps.store.setStatus(event.taskId, "waiting", "needs_human_decision", nowIso);
        this.deps.store.enqueueNotification(event.taskId, "task_blocked_final", { kind, summary, triedActions }, nowIso);
      },
    });
    if (this.deps.interrupt) {
      await this.deps.interrupt(event.taskId).catch(() => {});
    }
    this.deps.log?.(`watchdog triage: escalated ${event.taskId} (${kind}) to human`);
    return { taskId: event.taskId, signalKind: kind, decision: "escalated_blocked", detail: summary, ...(diagnosis ? { diagnosis } : {}) };
  }
}

function buildSteerInstruction(kind: WatchdogKind, detail: string): string {
  switch (kind) {
    case "loop":
      return `[Watchdog 会诊纠偏] 检测到连续重复失败（${detail}）。请立即停止重复相同尝试，改用其他排查思路或缩小改动范围，先定位最小复现再修复。`;
    case "scope_drift":
      return `[Watchdog 会诊纠偏] 检测到改动范围漂移（${detail}）。请回退无关目录修改，严格聚焦任务约定范围。`;
    case "soft_deadline":
      return `[Watchdog 会诊纠偏] 已超过软期限仍未产出候选（${detail}）。请收敛当前改动，提交最小可验证候选并运行验收命令。`;
    case "stall":
    default:
      return `[Watchdog 会诊纠偏] 检测到运行长时间静默（${detail}）。请汇报当前卡点或中断阻塞命令后继续推进。`;
  }
}
