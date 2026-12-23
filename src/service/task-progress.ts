import type { TaskStore } from "../store/tasks.js";

export interface TaskProgressSummary {
  current: string;
  completed: string;
  next: string;
  needsUser: boolean;
  lastActivityAt: string;
}

/** 基于持久事实生成产品进展，避免把原始工具输出当作当前状态。 */
export function taskProgress(store: TaskStore, taskId: string): TaskProgressSummary {
  const task = store.get(taskId)!;
  const changed = store.getEvidence<string[]>(taskId, "changedFiles") ?? [];
  const attempts = store.getEvidence<number>(taskId, "attemptsUsed") ?? 0;
  const lastActivityAt = store.getEvidence<string>(taskId, "lastActivityAt") ?? task.updatedAt;
  const completed = changed.length ? `已有 ${changed.length} 个文件的改动记录` : attempts > 0 ? "已启动执行并保存过程记录" : "已保存任务目标";
  const result = (current: string, next: string, needsUser = false): TaskProgressSummary => ({ current, completed, next, needsUser, lastActivityAt });
  switch (task.status) {
    case "accepted": return result("已接单，正在准备执行", "Timo 将自动开始，无需操作");
    case "running": {
      const phase = store.getEvidence<string>(taskId, "executionPhase");
      if (phase === "checking") return result("正在复核报告中的计算", "交付前会再次核对算式，无需操作");
      if (phase === "shortening") return result("正在按要求精简报告", "交付前会再次检查篇幅，无需操作");
      if (phase === "settling") {
        return result("代理已生成结果，正在收尾", task.kind === "repo_delivery" ? "正式结束后会独立检查改动，暂时无需操作" : "Timo 会在执行结束后汇报，暂时无需操作");
      }
      const triage = store.getEvidence<{ decision?: string; at?: string }>(taskId, "lastTriageAction");
      if (triage?.decision === "steered" && triage.at && Date.parse(lastActivityAt) - Date.parse(triage.at) < 60_000) return result("已发现执行异常，正在纠偏", "Timo 正在核对恢复结果，暂时无需操作");
      return result(task.kind === "repo_delivery" ? "正在处理开发任务" : task.kind === "sse_log" ? "正在诊断日志并核对引用" : "正在查阅资料并整理分析", "Timo 会继续执行并检查结果，暂时无需操作");
    }
    case "verifying": return result("正在独立检查已提交的改动", "检查失败会在预算内自动修复，暂时无需操作");
    case "stopping": return result("正在停止任务并保留现场", "Timo 正在结束执行和验收进程");
    case "stopped":
      if (store.getEvidence<{ interrupted: boolean }>(taskId, "stopReceipt")?.interrupted === false) {
        return result("已停止派发，执行退出未确认", "如需重新交办，请先核对原执行是否结束");
      }
      return result("任务已停止，已有成果保留", "可查看已有成果");
    case "failed":
      if (task.failureReason?.endsWith("未作为完成结果发布。") && task.kind === "review") {
        return result(task.failureReason, "请核对原始数据和篇幅要求后重试", true);
      }
      return result("自动处理未能完成", "请查看阻塞说明；检查环境后重试，或调整任务目标", true);
    case "completed": return result(task.kind === "review" ? "分析报告已完成" : "任务已完成", "可查看结论与依据，无需确认");
    case "waiting":
      switch (String(task.waitingReason)) {
        case "waiting_external_ci": return result("已提交改动，正在等待检查结果", "Timo 会自动查询检查状态，无需反复刷新");
        case "waiting_local_host": return result("等待本机上线", "该任务仅限本机执行，不会上传至远端；本机恢复后自动继续");
        case "retrying": return result("正在恢复执行", "已有成果已保存，Timo 将继续完成");
        case "needs_cos_triage": return result("正在诊断执行异常", "Timo 正在选择恢复方法，暂时无需操作");
        case "effect_unknown": return result("需要核查外部操作是否成功", "请先核查平台真实结果，避免重复提交", true);
        case "needs_human_decision": return result("需要你的决定", "请阅读决定事项后选择；Timo 已保存现场", true);
        case "input_incomplete": return result("缺少继续执行所需的信息", "请补充任务要求或输入资料", true);
        case "auth_expired": case "t3_auth": return result("执行账号需要重新登录", "请恢复登录后重试", true);
        case "budget_exhausted": return result("已达到本次任务的尝试上限", "请检查已有结果，调整目标或预算后重试", true);
        default: return result("正在等待执行环境恢复", "Timo 会继续检查；可展开技术详情查看原因");
      }
  }
}
