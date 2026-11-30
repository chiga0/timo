import type { TaskSummary } from "./api.js";

export const STATUS_LABEL: Record<string, string> = {
  accepted: "已接单",
  running: "执行中",
  waiting: "等待中",
  verifying: "验收中",
  stopping: "停止中",
  stopped: "已停止",
  completed: "已完成",
  failed: "失败",
};

export const WAITING_REASON_LABEL: Record<string, string> = {
  needs_human_decision: "等待你批准",
  needs_cos_triage: "总助理会诊中",
  waiting_external_ci: "等待 CI",
  effect_unknown: "待核查外部结果",
  runtime_unavailable: "执行器不可用",
  auth_expired: "凭据已过期",
  input_incomplete: "输入不完整",
  retrying: "准备重试",
  budget_exhausted: "预算已达上限",
};

export function formatTaskStatus(status: string, waitingReason?: string | null): string {
  if (status === "waiting" && waitingReason && WAITING_REASON_LABEL[waitingReason]) {
    return WAITING_REASON_LABEL[waitingReason]!;
  }
  return STATUS_LABEL[status] ?? status;
}

export function statusDot(status: string): string {
  if (status === "completed") return "dot dot-success";
  if (status === "failed") return "dot dot-error";
  if (status === "waiting" || status === "running" || status === "verifying" || status === "accepted") {
    return "dot dot-warning";
  }
  return "dot";
}

export function isTerminalStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

/**
 * Single source of truth for describing a completed task's outcome across
 * Task Cards, Minimap previews, Sidebar tooltips, and Task Detail views.
 */
export function describeTaskOutcome(task: Pick<TaskSummary, "kind" | "repoNames"> | undefined): string {
  const repos = task?.repoNames && task.repoNames.length > 0 ? task.repoNames.join("、") : "";
  if (task?.kind === "review") {
    return "已完成只读分析";
  }
  if (task?.kind === "sse_log") {
    return "已完成日志诊断并核验引用";
  }
  if (task?.kind === "repo_delivery") {
    return repos ? `${repos} · 已通过独立验收` : "已完成交付并通过独立验收";
  }
  return "已完成";
}
