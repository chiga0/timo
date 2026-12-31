import type { GetTaskResponse, TaskKind } from "../config.js";
import type { TaskStatus, TaskStore } from "../store/tasks.js";
import type { TaskCoordinator } from "./task-coordinator.js";
import { taskProgress, type TaskProgressSummary } from "./task-progress.js";
import { TaskNotFoundError } from "./task-service.js";

const GENERIC_HEADING_RE =
  /^#{1,6}\s*(goal|objective|task|summary|background|context|目标|任务|需求|背景)\s*:?$/i;

export function summarizeTaskTitle(raw: string, kind: TaskKind, taskId: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !GENERIC_HEADING_RE.test(line));
  if (!firstLine) {
    return kind === "sse_log" ? `日志诊断 · ${taskId.slice(0, 8)}` : `开发任务 · ${taskId.slice(0, 8)}`;
  }
  const cleaned = firstLine.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "").trim();
  if (!cleaned) {
    return kind === "sse_log" ? `日志诊断 · ${taskId.slice(0, 8)}` : `开发任务 · ${taskId.slice(0, 8)}`;
  }
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

export function buildReviewSummary(
  store: TaskStore,
  coordinator: TaskCoordinator,
  taskId: string,
  details = true,
  preloadedSteps?: ReturnType<TaskCoordinator["children"]>,
) {
  const progress = taskProgress(store, taskId);
  const steps = preloadedSteps ?? coordinator.children(taskId);
  if (!steps.length) return { progress };
  const deliberation = store.getEvidence<string>(taskId, "reviewPreset") === "deliberation";
  const task = store.get(taskId);
  const coordinating = task?.waitingReason === "coordinating";
  const durations = details && steps.some(s => s.status === "completed")
    ? store.completedStepDurations(taskId) : undefined;
  const reviewSteps = steps.map((step) => {
    const child = coordinating || details ? store.get(step.taskId) : undefined;
    const activity = child && store.getEvidence<string>(step.taskId, "lastActivityAt");
    const lastActivityAt = child && activity && Date.parse(activity) > Date.parse(child.updatedAt)
      ? activity : child?.updatedAt;
    if (coordinating && lastActivityAt && Date.parse(lastActivityAt) > Date.parse(progress.lastActivityAt)) {
      progress.lastActivityAt = lastActivityAt;
    }
    return {
      ...step,
      durationMs: step.status === "completed" ? durations?.get(step.taskId) : undefined,
      lastActivityAt,
      question: step.waitingReason === "clarification"
        ? store.getEvidence<{ id: string; text: string }>(step.taskId, "reviewQuestion") : undefined,
      report: details && step.status === "completed" ? child?.result?.assistantText : undefined,
    };
  });
  if (coordinating) {
    const count = steps.filter((s) => s.status === "completed").length;
    const delivery = task.kind === "repo_delivery";
    const label = delivery ? "协作开发中" : deliberation ? "小队会审中" : "协作分析中";
    progress.completed = `已完成 ${count}/${steps.length} 项${delivery ? "开发" : deliberation ? "会审步骤" : "分析"}`;
    progress.needsUser = reviewSteps.some((s) => s.question);
    progress.current = progress.needsUser ? "需要你补充信息" : `${label} · ${progress.completed}`;
    progress.next = progress.needsUser ? "在协作分工中回答问题后继续" : delivery ? "合并各项改动后，独立验收组合结果" : deliberation ? "交叉评审和修订完成后，由裁决者汇总" : "各项分析完成后，将在这里汇总报告";
    if (deliberation && !progress.needsUser) {
      const phases = new Set<string>();
      for (const step of steps) {
        if (step.status !== "accepted" && step.status !== "running") continue;
        if (step.id.startsWith("proposal-")) phases.add("独立提案");
        else if (step.id.includes("-reviews-")) phases.add("交叉评审");
        else if (step.id === "revision") phases.add("修订方案");
        else if (step.id === "decision") phases.add("综合裁决");
      }
      if (phases.size) progress.current = `${[...phases].join("、")}中 · ${progress.completed}`;
    }
    if (!progress.needsUser && steps.some(s => s.waitingReason === "waiting_local_host")) {
      progress.current = `等待本机上线 · ${progress.completed}`;
      progress.next = "本机上线后自动继续未完成的分工，仍受协作时限约束";
    }
  }
  return { coordinated: true, progress, ...(details ? { reviewSteps, deliberation } : {}) };
}

export function buildTaskDetail(
  store: TaskStore,
  coordinator: TaskCoordinator,
  taskId: string,
): GetTaskResponse {
  const view = store.view(taskId);
  if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
  const { task } = view;
  const operations = store.listOperations(taskId);
  const requestText = store.latestRequestText(taskId);
  const title = task.titleOverride?.trim() || summarizeTaskTitle(requestText || view.brief.goal, task.kind, task.taskId);
  return {
    ...buildReviewSummary(store, coordinator, taskId),
    executionObservation: store.getEvidence(taskId, "executionObservation"),
    taskId: task.taskId,
    title,
    archivedAt: task.archivedAt,
    requestText,
    kind: task.kind,
    executionLocation: task.executionLocation,
    executorId: task.executorId,
    status: task.status,
    waitingReason: task.waitingReason,
    inputDigest: task.inputDigest,
    threadId: task.threadId,
    runId: task.runId,
    result: task.result,
    failureReason: task.failureReason,
    verification: view.verification
      ? {
          result: view.verification.result,
          verifierVersion: view.verification.verifierVersion,
          findings: view.verification.findings,
          createdAt: view.verification.createdAt,
          stale: view.verification.stale,
          candidateDigest: view.verification.candidateDigest,
        }
      : null,
    repos: task.repos,
    verificationPlan: task.verificationPlan,
    operations: operations.map((op) => ({
      operationId: op.operationId,
      kind: op.kind,
      status: op.status,
      operationKey: op.operationKey,
      clientRequestId: op.clientRequestId,
      receipt: op.receipt,
      reconciledAt: op.reconciledAt,
    })),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastObservedAt: task.updatedAt,
    briefVersion: view.briefVersion,
  };
}

export function listTaskSummaries(
  store: TaskStore,
  coordinator: TaskCoordinator,
  limit = 50,
  status?: string,
  options?: { archived?: "exclude" | "only" | "all" },
): Array<{
  taskId: string;
  title: string;
  archivedAt: string | null;
  kind: TaskKind;
  executionLocation: string;
  executorId: string | null;
  repoNames: string[];
  status: TaskStatus;
  waitingReason: string | null;
  inputDigest: string;
  resultSummary: string | null;
  progress: TaskProgressSummary;
  coordinated?: boolean;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}> {
  const rows = store.listTasks(limit, status, options);
  const stepsByParent = coordinator.childrenBatch(rows.map((r) => r.taskId));
  return rows.map((task) => {
    const rawText = store.latestRequestText(task.taskId);
    const assistantText =
      task.result && typeof task.result === "object" && typeof task.result.assistantText === "string"
        ? task.result.assistantText.trim()
        : "";
    return {
      taskId: task.taskId,
      title: task.titleOverride?.trim() || summarizeTaskTitle(rawText, task.kind, task.taskId),
      archivedAt: task.archivedAt,
      kind: task.kind,
      executionLocation: task.executionLocation,
      executorId: task.executorId,
      repoNames: task.repos.map((r) => r.name),
      status: task.status,
      waitingReason: task.waitingReason,
      inputDigest: task.inputDigest,
      resultSummary: assistantText || null,
      ...buildReviewSummary(store, coordinator, task.taskId, false, stepsByParent.get(task.taskId) ?? []),
      failureReason: task.failureReason,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  });
}

export function buildUnreadResults(store: TaskStore): {
  count: number;
  latest: { notificationId: string; taskId: string; title: string; summary: string | null } | null;
} {
  const { count, latest } = store.unreadCompletionSnapshot();
  if (!latest) return { count, latest: null };
  const task = store.get(latest.taskId)!;
  const title = task.titleOverride?.trim() || summarizeTaskTitle(store.latestRequestText(task.taskId), task.kind, task.taskId);
  const text =
    task.result && "assistantText" in task.result && typeof task.result.assistantText === "string"
      ? task.result.assistantText.replace(/\s+/g, " ").trim()
      : "";
  const summary = text.length > 140 ? `${text.slice(0, 140)}…` : text || null;
  return { count, latest: { ...latest, title, summary } };
}
