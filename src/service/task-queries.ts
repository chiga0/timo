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

function pendingQuestion(store: TaskStore, taskId: string) {
  if (store.get(taskId)?.waitingReason !== "clarification") return undefined;
  return store.getEvidence<{ id: string; text: string }>(taskId, "reviewQuestion");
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
  const reviewSteps = steps.map((step) => ({
    ...step,
    question: pendingQuestion(store, step.taskId),
    report: details && step.status === "completed" ? store.get(step.taskId)?.result?.assistantText : undefined,
  }));
  if (store.get(taskId)?.waitingReason === "coordinating") {
    const count = steps.filter((s) => s.status === "completed").length;
    progress.completed = `已完成 ${count}/${steps.length} 项分析`;
    progress.needsUser = reviewSteps.some((s) => s.question);
    progress.current = progress.needsUser ? "需要你补充信息" : `协作分析中 · ${progress.completed}`;
    progress.next = progress.needsUser ? "在下方回答问题后继续" : "各项分析完成后，将在这里汇总报告";
  }
  return { coordinated: true, progress, ...(details ? { reviewSteps } : {}) };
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
