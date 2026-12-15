import type { TaskCoordinator } from "./task-coordinator.js";
import { TaskConflictError } from "./task-service.js";

export type TaskAction =
  | "amend"
  | "retry"
  | "retry_steps"
  | "propose"
  | "handoff"
  | "delete_child";

/**
 * Unified capability guard for standalone vs coordinated review tasks.
 * Centralizes the ownership rules so routes and service methods do not
 * scatter ad-hoc `isMember` checks across the codebase.
 */
export function assertTaskActionAllowed(
  coordinator: Pick<TaskCoordinator, "isMember" | "parentOf">,
  taskId: string,
  action: TaskAction,
  options: { recoveryHandoff?: boolean } = {},
): void {
  if (action === "retry_steps") {
    if (coordinator.parentOf(taskId)) {
      throw new TaskConflictError("invalid_state", "请在总任务中重试未完成步骤。");
    }
    return;
  }

  if (options.recoveryHandoff) return;

  if (coordinator.isMember(taskId)) {
    throw new TaskConflictError("invalid_state", "协作计划已固定，请在总任务中停止或重新交办。");
  }
}
