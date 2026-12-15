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
  coordinating: "协作分析中",
  clarification: "等待补充信息",
  needs_human_decision: "需要你处理",
  needs_cos_triage: "总助理会诊中",
  waiting_external_ci: "等待 CI",
  waiting_local_host: "等待本机上线",
  effect_unknown: "待核查外部结果",
  runtime_unavailable: "执行器不可用",
  auth_expired: "凭据已过期",
  input_incomplete: "输入不完整",
  retrying: "准备重试",
  budget_exhausted: "预算已达上限",
  t3_auth: "需要重新登录",
  t3_unavailable: "等待执行环境恢复",
};

export function formatTaskStatus(status: string, waitingReason?: string | null): string {
  if (status === "waiting" && waitingReason && WAITING_REASON_LABEL[waitingReason]) {
    return WAITING_REASON_LABEL[waitingReason]!;
  }
  return STATUS_LABEL[status] ?? status;
}

export function formatWaitingReason(reason: string | null): string {
  return reason ? WAITING_REASON_LABEL[reason] ?? "等待执行条件就绪" : "";
}

export function describeBlocker(detail: string): string {
  if (/budget|attempt.*limit|尝试上限|预算/i.test(detail)) return "本次自动尝试已达上限，请检查已有成果后调整目标或继续处理。";
  if (/auth|model_not_found|登录|凭据/i.test(detail)) return "代理登录或模型配置需要检查，请恢复后重试。";
  if (/verification|command_failed|验收|检查失败/i.test(detail)) return "检查仍未通过，自动修复未能收敛。请查看检查结果后决定下一步。";
  if (/stall|no activity|静默/i.test(detail)) return "执行长时间没有反馈，Timo 已尝试恢复。请检查执行环境或换代理继续。";
  if (/loop|重复失败|重复错误/i.test(detail)) return "执行反复遇到同类问题，自动恢复已停止。请补充信息、调整目标或换代理继续。";
  return "自动恢复未能完成，已有成果已保留。请查看详情后重试、调整目标或停止任务。";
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
