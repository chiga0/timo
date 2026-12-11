import type { TaskStore } from "../store/tasks.js";
import { isTerminal } from "../store/tasks.js";
import type { TransitionWriter } from "../events/writer.js";
import type { RepoCandidateRef, VerificationPlan } from "../verify/pipeline.js";

/** 在进入验收前持久化，重启只重验冻结提交，不重新运行模型。 */
export interface VerificationCheckpoint {
  runId: string;
  generation: number;
  briefVersion: number;
  repos: RepoCandidateRef[];
  plan: VerificationPlan;
  assistantText: string;
}

export function parkRecoveryFailure(
  store: TaskStore, writer: TransitionWriter, taskId: string, detail: string,
): void {
  const task = store.get(taskId);
  if (!task || isTerminal(task.status) || task.status === "stopping") return;
  const now = new Date().toISOString();
  writer.commit({
    taskId, type: "task_failed", payload: {
      reason: "recovery_unavailable", detail,
      summary: "自动恢复未能完成，已有文件已保留。请检查执行环境后重试，或停止此任务。",
    },
    options: { idempotencyKey: `recovery-failed:g${store.executionFor(taskId)?.generation ?? 1}`, now },
    project: () => {
      store.setFailure(taskId, detail, now);
      store.setStatus(taskId, "failed", null, now);
      store.enqueueNotification(taskId, "task_failed", { reason: "recovery_unavailable", detail }, now);
    },
  });
}
