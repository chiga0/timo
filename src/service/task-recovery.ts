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

/** 仅记录可证实的进程状态。发送中断请求本身不能证明进程已经退出。 */
export interface ExecutionObservation {
  state: "start_unknown" | "running" | "exited" | "lost" | "stop_unknown";
  generation: number;
  runId: string;
  observedAt: string;
}

export function observeExecution(
  store: TaskStore, taskId: string, generation: number, runId: string, state: ExecutionObservation["state"],
): void {
  const task = store.get(taskId);
  if (!task) return;
  const key = `executionObservation:${runId}`;
  const previous = store.getEvidence<ExecutionObservation>(taskId, key);
  if (previous?.state === "exited" || previous?.state === state) return;
  if (previous?.state === "stop_unknown" && state !== "exited") return;
  const observedAt = new Date().toISOString();
  const observation: ExecutionObservation = { state, generation, runId, observedAt };
  store.setEvidence(taskId, key, observation, observedAt);
  if (task.runId === runId && store.executionFor(taskId)?.generation === generation) {
    store.setEvidence(taskId, "executionObservation", observation, observedAt);
  }
}
