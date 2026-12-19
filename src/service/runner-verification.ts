import { JOB_POLL_CI, type TransitionWriter } from "../events/writer.js";
import type { TaskStore } from "../store/tasks.js";
import { newId, toIso } from "../util.js";
import type {
  PipelineOutcome,
  RepoCandidateRef,
  VerificationContext,
  VerificationPlan,
  VerifierRegistry,
} from "../verify/pipeline.js";
import type { WorkspaceManager } from "../workspace/manager.js";
import { parkRecoveryFailure, type VerificationCheckpoint } from "./task-recovery.js";
import type { DeliveryRepairBudget } from "./task-handoff.js";
import type { TaskService } from "./task-service.js";

export interface RunnerVerificationDeps {
  store: TaskStore;
  service: TaskService;
  writer: TransitionWriter;
  workspaces?: WorkspaceManager;
  verifiers?: VerifierRegistry;
  platformVerifier?: VerificationContext["platformVerifier"];
  ciPollIntervalMs?: number;
  verificationControllers: Map<string, AbortController>;
  isClosed: () => boolean;
  recoverNativeTask: (taskId: string, reason?: string) => Promise<void>;
}

export async function runPipelineVerification(
  deps: RunnerVerificationDeps,
  taskId: string,
  plan: VerificationPlan,
  context: VerificationContext,
): Promise<PipelineOutcome | null> {
  const controller = new AbortController();
  deps.verificationControllers.set(taskId, controller);
  try {
    const result = await (deps.verifiers ?? deps.service.verifiers).run(plan, { ...context, signal: controller.signal });
    return controller.signal.aborted || deps.isClosed() ? null : result;
  } catch (error) {
    if (controller.signal.aborted || deps.isClosed()) return null;
    throw error;
  } finally {
    deps.verificationControllers.delete(taskId);
  }
}

export async function resumeTaskVerification(deps: RunnerVerificationDeps, taskId: string): Promise<void> {
  const { store, service, workspaces } = deps;
  const task = store.get(taskId);
  if (!task || task.status !== "verifying") return;
  const checkpoint = store.getEvidence<VerificationCheckpoint>(taskId, "verificationCheckpoint");
  const generation = store.executionFor(taskId)?.generation ?? 1;
  const briefVersion = store.view(taskId)?.briefVersion ?? 1;
  if (
    !checkpoint ||
    checkpoint.generation !== generation ||
    checkpoint.briefVersion !== briefVersion ||
    (task.runId !== null && checkpoint.runId !== task.runId)
  ) {
    await deps.recoverNativeTask(taskId);
    return;
  }
  try {
    const outcome = await runPipelineVerification(deps, taskId, checkpoint.plan, {
      taskId,
      briefVersion,
      repos: checkpoint.repos,
      requireRepoChanges: true,
      workspaces,
      platformVerifier: deps.platformVerifier,
    });
    if (!outcome) return;
    const rejected = outcome.status === "rejected" || outcome.status === "incomplete";
    const budget = store.getEvidence<DeliveryRepairBudget>(taskId, `deliveryRepairBudget:g${generation}`);
    const exhausted = budget && service.coordinator.attemptsUsed(taskId) >= Math.min(budget.limit, service.standingPolicy.budget.maxAttempts);
    const verdict = service.recordPipelineVerification(taskId, checkpoint.runId, outcome, {
      expectedGeneration: generation,
      expectedBriefVersion: briefVersion,
      assistantText: checkpoint.assistantText,
      finalFailure: rejected && exhausted,
    });
    if (rejected && verdict.status === outcome.status && store.get(taskId)?.status === "verifying") {
      await deps.recoverNativeTask(taskId);
    }
  } catch (error) {
    if (!deps.isClosed()) {
      parkRecoveryFailure(store, deps.writer, taskId, `重新验收失败：${String(error)}`);
    }
  }
}

/**
 * 0-Token CI polling: re-runs the declarative verification pipeline for a task
 * waiting on external CI without invoking an LLM or ExecutionAdapter.
 */
export async function pollTaskExternalCi(deps: RunnerVerificationDeps, taskId: string): Promise<void> {
  const { store, service, workspaces } = deps;
  const task = store.get(taskId);
  if (!task || task.status !== "waiting" || task.waitingReason !== "waiting_external_ci") return;
  if (!task.verificationPlan) return;

  const candidateRefs: RepoCandidateRef[] = task.repos.map((repo) => ({
    name: repo.name,
    sourcePath: repo.sourcePath,
    baseRef: repo.baseRef,
    baseSha: repo.baseSha ?? "",
    headSha: repo.headSha ?? repo.baseSha ?? "",
    worktreePath: repo.worktreePath ?? undefined,
    branch: repo.branch ?? undefined,
  }));

  const view = store.view(taskId);
  const generation = view?.execution?.generation ?? 1;
  const outcome = await runPipelineVerification(deps, taskId, task.verificationPlan, {
    taskId,
    briefVersion: view?.briefVersion ?? 1,
    repos: candidateRefs,
    workspaces,
    platformVerifier: deps.platformVerifier,
  });
  const current = store.get(taskId);
  if (
    !outcome ||
    store.executionFor(taskId)?.generation !== generation ||
    current?.status !== "waiting" ||
    current.waitingReason !== "waiting_external_ci" ||
    current.runId !== task.runId
  ) {
    return;
  }
  const evidenceOptions = {
    expectedGeneration: generation,
    expectedBriefVersion: view?.briefVersion,
    assistantText: store.getEvidence<VerificationCheckpoint>(taskId, "verificationCheckpoint")?.assistantText,
  };

  const runId = task.runId ?? `ci-poll-${newId().slice(0, 6)}`;
  if (outcome.status === "accepted") {
    service.recordPipelineVerification(taskId, runId, outcome, evidenceOptions);
  } else if (outcome.status === "rejected") {
    const repairs = store.getEvidence<number>(taskId, "ciRepairCount") ?? 0;
    const canRepair = repairs < task.maxRepairRounds;
    const verdict = service.recordPipelineVerification(taskId, runId, outcome, {
      ...evidenceOptions,
      finalFailure: !canRepair,
    });
    if (canRepair && verdict.status === "rejected") {
      store.setEvidence(taskId, "ciRepairCount", repairs + 1, toIso(new Date()));
      await deps.recoverNativeTask(taskId, "外部检查失败：已保留失败依据，自动修复后重新验收");
    }
  } else if (outcome.status === "waiting_external") {
    const delay = deps.ciPollIntervalMs ?? 2_000;
    const runAfter = toIso(new Date(Date.now() + delay));
    deps.writer.outbox.enqueue({
      taskId,
      kind: JOB_POLL_CI,
      dedupeKey: `ci-poll:${Date.now()}:${newId().slice(0, 6)}`,
      runAfter,
      now: toIso(new Date()),
    });
  }
}
