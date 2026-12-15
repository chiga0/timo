import type { Inbox } from "../auth/inbox.js";
import { ProposalConflictError, type Proposal, type ProposalChange, type ProposalStore } from "../auth/proposals.js";
import type { TransitionWriter } from "../events/writer.js";
import type { TaskStore } from "../store/tasks.js";
import { toIso } from "../util.js";
import { assertTaskActionAllowed } from "./task-capabilities.js";
import type { TaskCoordinator } from "./task-coordinator.js";
import { TaskConflictError, TaskNotFoundError } from "./task-service.js";

export interface ProposalOpsDeps {
  store: TaskStore;
  proposalStore: ProposalStore;
  writer: TransitionWriter;
  inboxStore: Inbox;
  coordinator: TaskCoordinator;
  now: () => Date;
}

export function listPendingProposals(deps: ProposalOpsDeps, taskId: string): Proposal[] {
  const task = deps.store.get(taskId);
  if (!task) throw new TaskNotFoundError(`task ${taskId} not found`);
  return deps.proposalStore.listPending(taskId);
}

export function createTaskProposal(
  deps: ProposalOpsDeps,
  taskId: string,
  input: { change: ProposalChange; reason: string },
): Proposal {
  assertTaskActionAllowed(deps.coordinator, taskId, "propose");
  const view = deps.store.view(taskId);
  if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
  if (view.task.status === "completed") {
    throw new TaskConflictError("task_terminated", `task ${taskId} is ${view.task.status} and cannot be changed`);
  }
  return deps.proposalStore.create({
    taskId,
    change: input.change,
    expectedBriefVersion: view.briefVersion,
    expectedGrantVersion: view.authorizationVersion,
    reason: input.reason,
  });
}

export function confirmTaskProposal(
  deps: ProposalOpsDeps,
  proposalId: string,
): { applied: boolean; briefVersion: number } {
  const proposal = deps.proposalStore.get(proposalId);
  if (!proposal) throw new TaskNotFoundError(`proposal ${proposalId} not found`);
  const view = deps.store.view(proposal.taskId);
  if (!view) throw new TaskNotFoundError(`task ${proposal.taskId} not found`);
  if (view.briefVersion !== proposal.expectedBriefVersion || view.authorizationVersion !== proposal.expectedGrantVersion) {
    throw new ProposalConflictError("stale_revision", `proposal ${proposalId} was drafted on an older revision`);
  }
  deps.proposalStore.markConfirmed(proposalId);
  const now = toIso(deps.now());
  let briefVersion = view.briefVersion;
  if (proposal.change.kind === "brief" && proposal.change.brief) {
    const brief = proposal.change.brief;
    deps.writer.commit({
      taskId: proposal.taskId,
      type: "task_amended",
      payload: { fromVersion: view.briefVersion, brief, proposalId },
      options: { idempotencyKey: `amended:${view.briefVersion + 1}`, now },
      project: () => {
        briefVersion = deps.store.appendBriefRevision(proposal.taskId, proposal.reason, brief, now);
      },
    });
  } else if (proposal.change.kind === "grant" && proposal.change.grants) {
    const grants = proposal.change.grants;
    deps.writer.commit({
      taskId: proposal.taskId,
      type: "run_observed",
      payload: { authorization: { granted: grants.length, proposalId } },
      options: { idempotencyKey: `grant-proposal:${proposalId}`, now },
      project: () => {
        deps.store.appendGrantRevision(proposal.taskId, [...view.grants, ...grants], now);
      },
    });
  }
  deps.inboxStore.resolve(proposal.taskId, "decision_required", now);
  return { applied: true, briefVersion };
}

export function cancelTaskProposal(deps: ProposalOpsDeps, proposalId: string): { status: string } {
  const proposal = deps.proposalStore.markCancelled(proposalId);
  return { status: proposal.status };
}
