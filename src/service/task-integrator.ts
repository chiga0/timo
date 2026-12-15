import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RepoDeliveryState } from "../config.js";
import type { TransitionWriter } from "../events/writer.js";
import type { TaskStore } from "../store/tasks.js";
import { newId, toIso } from "../util.js";
import type { PipelineOutcome, RepoCandidateRef, VerificationContext, VerificationPlan } from "../verify/pipeline.js";
import type { WorkspaceManager } from "../workspace/manager.js";
import type { VerificationCheckpoint } from "./task-recovery.js";
import type { TaskService } from "./task-service.js";

export interface TaskIntegratorDeps {
  store: TaskStore;
  service: TaskService;
  writer: TransitionWriter;
  workspaces?: WorkspaceManager;
  platformVerifier?: VerificationContext["platformVerifier"];
  log: (line: string) => void;
  runVerification: (taskId: string, plan: VerificationPlan, context: VerificationContext) => Promise<PipelineOutcome | null>;
  commitFailure: (taskId: string, input: { reason: string; detail: string }) => void;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Timo Integrator",
  GIT_AUTHOR_EMAIL: "timo-integrator@local",
  GIT_COMMITTER_NAME: "Timo Integrator",
  GIT_COMMITTER_EMAIL: "timo-integrator@local",
};

function gitRun(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function integrateCoordinatedDelivery(deps: TaskIntegratorDeps, parentId: string): Promise<void> {
  const { store, service, workspaces } = deps;
  const parent = store.get(parentId);
  if (!parent || parent.status !== "verifying") return;
  if (!service.taskExecutionReachable(parentId)) return;
  if (!workspaces) {
    deps.commitFailure(parentId, { reason: "integration_unavailable", detail: "缺少工作区管理器，无法执行多 Worker 集成" });
    return;
  }

  const children = service.coordinator.children(parentId);
  if (children.length === 0 || !children.every((c) => c.status === "completed")) return;

  const view = store.view(parentId);
  const generation = view?.execution?.generation ?? 1;
  const briefVersion = view?.briefVersion ?? 1;
  const round = store.getEvidence<number>(parentId, "reviewRetryRound") ?? 0;
  const integrationRoot = join(workspaces.rootFor(parentId, generation), `integration-r${round}`);
  const now = toIso(new Date());

  const integratedRepos: RepoDeliveryState[] = [];
  const candidateRefs: RepoCandidateRef[] = [];

  for (const repo of parent.repos) {
    let baseSha = repo.baseSha ?? "";
    if (!baseSha) {
      try {
        baseSha = gitRun(["rev-parse", `${repo.baseRef}^{commit}`], repo.sourcePath);
      } catch {
        baseSha = gitRun(["rev-parse", "HEAD"], repo.sourcePath);
      }
    }

    const contributions: Array<{ stepId: string; headSha: string }> = [];
    for (const child of children) {
      const childRow = store.get(child.taskId);
      const childRepo = childRow?.repos.find((r) => r.name === repo.name);
      if (childRepo?.headSha && childRepo.headSha !== (childRepo.baseSha ?? baseSha)) {
        contributions.push({ stepId: child.id, headSha: childRepo.headSha });
      }
    }

    const worktreeDir = join(integrationRoot, repo.name);
    if (existsSync(worktreeDir)) {
      try {
        gitRun(["worktree", "remove", "--force", worktreeDir], repo.sourcePath);
      } catch {
        rmSync(worktreeDir, { recursive: true, force: true });
      }
    }
    mkdirSync(integrationRoot, { recursive: true });
    gitRun(["worktree", "add", "--detach", worktreeDir, baseSha], repo.sourcePath);

    let integratedHead = baseSha;
    if (contributions.length === 1) {
      gitRun(["reset", "--hard", contributions[0]!.headSha], worktreeDir);
      integratedHead = gitRun(["rev-parse", "HEAD"], worktreeDir);
    } else if (contributions.length > 1) {
      for (const item of contributions) {
        try {
          gitRun(["merge", "--no-edit", item.headSha], worktreeDir);
        } catch (err) {
          const stderr = err instanceof Error ? err.message : String(err);
          let conflicts: string[] = [];
          try {
            const raw = gitRun(["diff", "--name-only", "--diff-filter=U"], worktreeDir);
            conflicts = raw ? raw.split(/\r?\n/).filter(Boolean) : [];
          } catch {
            // best effort
          }
          try {
            gitRun(["merge", "--abort"], worktreeDir);
          } catch {
            // best effort
          }
          store.setEvidence(
            parentId,
            "integrationConflict",
            {
              repo: repo.name,
              stepId: item.stepId,
              commitSha: item.headSha,
              files: conflicts,
              detail: stderr,
            },
            now,
          );
          deps.writer.commit({
            taskId: parentId,
            type: "task_failed",
            payload: {
              reason: "integration_conflict",
              detail: `集成步骤 ${item.stepId}（仓库 ${repo.name}）时发生合并冲突${conflicts.length ? `：${conflicts.join("、")}` : ""}`,
            },
            options: { idempotencyKey: `integrate:conflict:g${generation}:r${round}:${item.stepId}`, now },
            project: () => {
              const detail = `集成步骤 ${item.stepId}（仓库 ${repo.name}）时发生合并冲突${conflicts.length ? `：${conflicts.join("、")}` : ""}`;
              store.setFailure(parentId, detail, now);
              store.setStatus(parentId, "failed", null, now);
              store.setEvidence(parentId, "integrationState", "conflict", now);
              store.enqueueNotification(parentId, "task_failed", { reason: "integration_conflict", detail }, now);
            },
          });
          return;
        }
      }
      integratedHead = gitRun(["rev-parse", "HEAD"], worktreeDir);
    }

    const branch = repo.branch?.trim() || `timo/integrate/${parentId.slice(0, 8)}-r${round}`;
    integratedRepos.push({
      ...repo,
      baseSha,
      headSha: integratedHead,
      worktreePath: worktreeDir,
      branch,
      workspaceMode: "isolated",
    });
    candidateRefs.push({
      name: repo.name,
      sourcePath: repo.sourcePath,
      baseRef: repo.baseRef,
      baseSha,
      headSha: integratedHead,
      worktreePath: worktreeDir,
      branch,
    });
  }

  service.updateRepoStates(parentId, integratedRepos);

  const stepSections = children.map((c) => {
    const childRow = store.get(c.taskId);
    const summary = childRow?.result?.assistantText?.trim() || "已完成本步改动";
    const commits = (childRow?.repos ?? [])
      .filter((r) => r.headSha)
      .map((r) => `${r.name}@${r.headSha!.slice(0, 8)}`)
      .join(", ");
    return `## ${c.id} · ${c.executorId}${commits ? ` (${commits})` : ""}\n\n${summary}`;
  });
  const assistantText = stepSections.join("\n\n---\n\n");

  const plan: VerificationPlan = parent.verificationPlan ?? {
    version: "pipeline-v1",
    steps: [{ type: "command_check", name: "combo-check", command: "npm test", combo: true }],
  };
  const integrationRunId = `integrate:${parentId}:r${round}:${newId().slice(0, 6)}`;
  store.setRun(parentId, integrationRunId, now);
  store.setEvidence(parentId, "assistantText", assistantText, now);
  store.setEvidence(parentId, "integrationState", "verifying", now);

  const checkpoint: VerificationCheckpoint = {
    runId: integrationRunId,
    generation,
    briefVersion,
    repos: candidateRefs,
    plan,
    assistantText,
  };
  store.setEvidence(parentId, "verificationCheckpoint", checkpoint, now);

  const outcome = await deps.runVerification(parentId, plan, {
    taskId: parentId,
    briefVersion,
    repos: candidateRefs,
    requireRepoChanges: true,
    workspaces,
    platformVerifier: deps.platformVerifier,
  });
  if (!outcome || !service.taskExecutionReachable(parentId)) return;

  const finalFailure = outcome.status === "rejected" || outcome.status === "incomplete";
  const verdict = service.recordPipelineVerification(parentId, integrationRunId, outcome, {
    expectedGeneration: generation,
    expectedBriefVersion: briefVersion,
    assistantText,
    finalFailure,
  });
  store.setEvidence(
    parentId,
    "integrationState",
    verdict.status === "accepted" ? "completed" : verdict.status,
    toIso(new Date()),
  );
  deps.log(`coordinated delivery ${parentId}: integrated & verified (${verdict.status})`);
}
