import type { StandingPolicy } from "../auth/policy.js";
import { JOB_DISPATCH } from "../events/writer.js";
import type { TransitionWriter } from "../events/writer.js";
import { isTerminal, type TaskStore } from "../store/tasks.js";
import { toIso } from "../util.js";
import { buildHandoffCapsule, serializeHandoffCapsule, type HandoffCapsule } from "../workspace/handoff.js";
import type { WorkspaceManager } from "../workspace/manager.js";

/** Absolute ceiling for one delivery plus its repairs. Explicit retry starts a new series. */
export interface DeliveryRepairBudget {
  fromGeneration: number;
  limit: number;
}

export interface HandoffTaskInput {
  recovery?: boolean;
  toExecutor: string;
  model?: string;
  reason?: string;
  workspaces: WorkspaceManager;
  mcpGateway?: { revoke(taskId: string, generation?: number): void };
  interruptActive?: (taskId: string) => Promise<void>;
}

export interface HandoffTaskResult {
  taskId: string;
  fromGeneration: number;
  toGeneration: number;
  fromExecutor: string;
  toExecutor: string;
  capsule: HandoffCapsule;
}

export interface HandoffErrors {
  notFound(msg: string): Error;
  conflict(code: "task_terminated" | "version_conflict" | "invalid_state" | "task_active", msg: string): Error;
  invalidInput(msg: string): Error;
}

/**
 * Immutable workspace handoff (`g1 -> g2`) use-case extracted from `TaskService`:
 * 1. Revokes `g1` Fencing Token & interrupts any live `g1` run;
 * 2. Freezes `g1` diff/untracked snapshot and materializes an isolated `g2` worktree;
 * 3. Builds a protocol-agnostic `HandoffCapsule` preserving remaining budget & MR/CI ops;
 * 4. Advances DB execution generation and enqueues `JOB_DISPATCH` for `g2`.
 */
export async function executeHandoffTask(
  deps: {
    store: TaskStore;
    writer: TransitionWriter;
    policy: StandingPolicy;
    now: () => Date;
    errors: HandoffErrors;
  },
  taskId: string,
  input: HandoffTaskInput,
): Promise<HandoffTaskResult> {
  const { store, writer, policy, now: getNow, errors } = deps;
  const view = store.view(taskId);
  if (!view) throw errors.notFound(`task ${taskId} not found`);
  if (view.task.status === "completed" || view.task.status === "stopping") {
    throw errors.conflict("task_terminated", `task ${taskId} is ${view.task.status} and cannot be handed off`);
  }
  const toExecutor = input.toExecutor.trim();
  if (!toExecutor) throw errors.invalidInput("toExecutor is required");

  const fromGeneration = view.execution?.generation ?? 1;
  const toGeneration = fromGeneration + 1;
  const fromExecutor = view.task.executorId ?? view.execution?.providerInstanceId ?? "unknown";
  const now = toIso(getNow());

  if (store.getEvidence<number>(taskId, "handoffFromGeneration") === fromGeneration) {
    throw errors.conflict("task_active", "该任务正在交接，请等待当前交接完成");
  }
  store.setEvidence(taskId, "handoffFromGeneration", fromGeneration, now);

  input.mcpGateway?.revoke(taskId, fromGeneration);
  if (input.interruptActive) {
    await input.interruptActive(taskId);
  }

  let snapshot;
  try { snapshot = input.workspaces.handoff(taskId, fromGeneration, toGeneration); }
  catch (error) { store.setEvidence(taskId, "handoffFromGeneration", null, now); throw error; }

  const totalAttemptsLimit = policy.budget.maxAttempts;
  const attemptsUsed = store.getEvidence<number>(taskId, "attemptsUsed") ?? view.runs.length;
  let budget = store.getEvidence<DeliveryRepairBudget>(taskId, `deliveryRepairBudget:g${fromGeneration}`);
  if (budget && !input.recovery) {
    // Failed/stopped tasks may be explicitly retried with a snapshot. A pure runtime
    // failure before any candidate also retains the existing one-time failover.
    const checkpoint = store.getEvidence<{ generation: number }>(taskId, "verificationCheckpoint");
    const runtimeOnly = view.task.status === "running" && attemptsUsed >= budget.limit &&
      (!checkpoint || checkpoint.generation < budget.fromGeneration);
    if (isTerminal(view.task.status) || runtimeOnly) {
      budget = { fromGeneration: toGeneration, limit: attemptsUsed + 1 + view.task.maxRepairRounds };
    }
  }
  const remainingAttempts = Math.max(0, Math.min(totalAttemptsLimit, budget?.limit ?? totalAttemptsLimit) - attemptsUsed);

  const existingOperations = store
    .listOperations(taskId)
    .filter((op) => op.kind !== "dispatch")
    .map((op) => {
      const receipt = op.receipt && typeof op.receipt === "object" ? (op.receipt as Record<string, unknown>) : null;
      const externalIds: Record<string, string | number> = {};
      if (receipt && typeof receipt.mrId === "string") externalIds.mrId = receipt.mrId;
      if (receipt && typeof receipt.headSha === "string") externalIds.headSha = receipt.headSha;
      return {
        id: op.operationId,
        kind: op.kind,
        status: op.status,
        ...(Object.keys(externalIds).length > 0 ? { externalIds } : {}),
        ...(op.operationKey ? { detail: op.operationKey } : {}),
      };
    });

  const lastVerificationFailure =
    view.verification && view.verification.result !== "accepted"
      ? {
          result: view.verification.result,
          verifierVersion: view.verification.verifierVersion,
          createdAt: view.verification.createdAt,
          findings: view.verification.findings.map((f) => ({ code: f.code, detail: f.detail })),
          summary: view.verification.findings.map((f) => `${f.code}: ${f.detail}`).join("; "),
        }
      : null;

  const capsule = buildHandoffCapsule({
    taskId,
    fromGeneration,
    toGeneration,
    fromExecutor,
    toExecutor,
    briefVersion: view.briefVersion,
    goal: view.brief.goal,
    must: view.brief.must,
    mustNot: view.brief.mustNot,
    remainingAttempts,
    grants: view.grants,
    repos: snapshot.repos,
    existingOperations,
    lastVerificationFailure,
    frozenAt: snapshot.frozenAt,
  });

  const nextRepos = view.task.repos.map((repo) => {
    const migrated = snapshot.repos.find((r) => r.name === repo.name);
    if (!migrated) return repo;
    return {
      ...repo,
      baseSha: migrated.baseSha,
      headSha: migrated.headSha,
      worktreePath: migrated.worktreePath,
      branch: migrated.branch,
    };
  });

  writer.commit({
    taskId,
    type: "run_observed",
    payload: {
      handoff: {
        fromGeneration,
        toGeneration,
        fromExecutor,
        toExecutor,
        remainingAttempts,
        reason: input.reason ?? "executor_switch",
      },
    },
    options: {
      idempotencyKey: `handoff:g${fromGeneration}->g${toGeneration}`,
      now,
      enqueue: [{ kind: JOB_DISPATCH, dedupeKey: `handoff:g${toGeneration}`, runAfter: now }],
    },
    project: () => {
      store.advanceExecutionGeneration(taskId, {
        environment: toExecutor,
        providerInstanceId: toExecutor,
        model: input.model ?? view.execution?.model ?? "default",
        now,
      });
      store.setEvidence(taskId, "handoffFromGeneration", null, now);
      store.setRepos(taskId, nextRepos, now);
      store.setFailure(taskId, null, now);
      store.setEvidence(taskId, `handoffCapsule:g${toGeneration}`, capsule, now);
      store.setEvidence(taskId, "latestHandoffCapsule", serializeHandoffCapsule(capsule), now);
      if (budget) store.setEvidence(taskId, `deliveryRepairBudget:g${toGeneration}`, budget, now);
      store.setEvidence(taskId, "attemptsUsed", attemptsUsed, now);
      store.setEvidence(taskId, "runStartedAt", null, now);
      store.setEvidence(taskId, "recentFailures", [], now);
      store.setEvidence(taskId, "changedFiles", [], now);
      store.setEvidence(taskId, "lastActivityAt", now, now);
      store.setOperationStatus(`${taskId}:dispatch`, "pending", { handedOffTo: toGeneration }, now);
      store.setStatus(taskId, "waiting", "retrying", now);
    },
  });

  return { taskId, fromGeneration, toGeneration, fromExecutor, toExecutor, capsule };
}
