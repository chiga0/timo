import type { CapabilityMcpGateway } from "./mcp-gateway.js";
import type { TaskStore } from "../store/tasks.js";
import { stableRequestId } from "../store/tasks.js";
import type { TaskService } from "../service/task-service.js";
import {
  PlatformEffectUnknownError,
  redactLogText,
  type MrReceipt,
  type PlatformAdapter,
} from "../platform/adapter.js";
import type { StepOutcome, VerificationContext, VerificationStep } from "../verify/pipeline.js";
import { toIso } from "../util.js";
import type { SettingsStore, WorkspaceFolderConfig } from "../settings.js";
import type { DeferredCallStore } from "../auth/deferred.js";
import {
  executeDiagnosticCommand,
  inferEffectiveEnvironment,
  validateDiagnosticArgs,
} from "./diagnostic-cli.js";
import type { WorkspaceManager } from "../workspace/manager.js";
import { inspectLocalFolder } from "../workspace/inspect.js";
import type { MemoryCategory, MemoryStore } from "../memory/store.js";

export interface PlatformToolsDeps {
  store: TaskStore;
  service: TaskService;
  platform: PlatformAdapter;
  maxLogBytes?: number;
}

/**
 * Registers the Step 4.2 controlled business tools on the local Capability MCP
 * Gateway:
 * - `timo_read_logs`: scoped read-only log queries with secret redaction & size cap;
 * - `timo_create_or_update_mr`: Intent-Before-Effect MR submission with durable
 *   idempotency key, receipt persistence, and `effect_unknown` guard;
 * - `timo_deploy_prod`: reserved red-line action with no deployment backend.
 */
export function registerPlatformTools(gateway: CapabilityMcpGateway, deps: PlatformToolsDeps): void {
  const maxLogBytes = deps.maxLogBytes ?? 16 * 1024;

  const readLogs = deps.platform.readLogs?.bind(deps.platform);
  if (readLogs) gateway.registerTool({
    name: "timo_read_logs",
    description: "Read-only query of scoped application logs (redacted and size-capped).",
    requiredAction: "read_logs",
    requiredEnvironment: "staging",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string", description: "Target environment: dev, staging, or prod" },
        service: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        limit: { type: "number" },
      },
      required: ["environment"],
    },
    handler: async (args, ctx) => {
      const environment = typeof args.environment === "string" ? args.environment.trim() : "";
      if (environment === "") {
        return { isError: true, data: { code: "INVALID_INPUT", message: "environment is required" } };
      }

      // Enforce environment scope: production logs require explicit `read_prod_logs` grant!
      if (environment === "prod") {
        const view = ctx.service.getTaskView(ctx.taskId);
        const hasProdGrant = view?.grants.some((g) => g.action === "read_prod_logs") === true;
        if (!hasProdGrant) {
          return {
            isError: true,
            data: {
              code: "PERMISSION_DENIED",
              requiredAction: "read_prod_logs",
              message: "reading prod logs is a Tier 2 red line; request grant via timo_request_grant first",
            },
          };
        }
      }

      const result = await readLogs(
        {
          environment,
          service: typeof args.service === "string" ? args.service : undefined,
          since: typeof args.since === "string" ? args.since : undefined,
          until: typeof args.until === "string" ? args.until : undefined,
          limit: typeof args.limit === "number" ? args.limit : 100,
        },
        ctx.credentials,
      );

      let totalBytes = 0;
      let redactedCount = 0;
      let capped = result.truncated;
      const safeLines: string[] = [];
      for (const line of result.lines) {
        const cleaned = redactLogText(line);
        if (cleaned.redacted) redactedCount += 1;
        const size = Buffer.byteLength(cleaned.text, "utf8");
        if (totalBytes + size > maxLogBytes) {
          capped = true;
          break;
        }
        totalBytes += size;
        safeLines.push(cleaned.text);
      }

      return {
        data: {
          environment,
          lines: safeLines,
          lineCount: safeLines.length,
          redactedCount,
          truncated: capped,
        },
      };
    },
  });

  gateway.registerTool({
    name: "timo_create_or_update_mr",
    description: "Create or update an MR/PR for a task repository using Intent-Before-Effect and a stable idempotency key.",
    requiredAction: "open_pull_request",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repository name in this task" },
        title: { type: "string" },
        body: { type: "string" },
        headSha: { type: "string", description: "Exact candidate commit SHA to bind to the MR" },
      },
      required: ["repo", "title"],
    },
    handler: async (args, ctx) => {
      const repoName = typeof args.repo === "string" ? args.repo.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const body = typeof args.body === "string" ? args.body : "";
      if (!repoName || !title) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "repo and title are required" } };
      }

      const view = ctx.service.getTaskView(ctx.taskId);
      if (!view) {
        return { isError: true, data: { code: "TASK_NOT_FOUND", message: `task ${ctx.taskId} not found` } };
      }
      const repoState = view.task.repos.find((r) => r.name === repoName);
      if (!repoState) {
        return { isError: true, data: { code: "REPO_NOT_FOUND", message: `repo ${repoName} is not part of task ${ctx.taskId}` } };
      }

      const headSha = (typeof args.headSha === "string" && args.headSha.trim() !== "" ? args.headSha.trim() : repoState.headSha) ?? "";
      if (!headSha) {
        return { isError: true, data: { code: "MISSING_HEAD_SHA", message: `repo ${repoName} has no candidate headSha` } };
      }

      const kind = `mr:${repoName}`;
      const operationKey = `${ctx.taskId}:mr:${repoName}`;
      const clientRequestId = stableRequestId(operationKey);
      const operationId = `${ctx.taskId}:mr:${repoName}`;
      const now = toIso(new Date());

      // Step 1: Intent-Before-Effect — persist operation row before any platform I/O.
      const { operation } = deps.store.ensureOperationIntent({
        operationId,
        taskId: ctx.taskId,
        kind,
        operationKey,
        clientRequestId,
        payload: {
          repo: repoName,
          branch: repoState.branch ?? `timo/${ctx.taskId.slice(0, 8)}/${repoName}`,
          baseRef: repoState.baseRef,
          headSha,
          title,
        },
        now,
      });

      // Step 2: Refuse blind resend when prior outcome is unknown.
      if (operation.status === "unknown") {
        return {
          isError: true,
          data: {
            code: "EFFECT_UNKNOWN",
            operationId: operation.operationId,
            operationKey: operation.operationKey,
            message: `MR operation for ${repoName} is in effect_unknown; reconcile with platform before retrying`,
          },
        };
      }

      // Step 3: If already completed for this exact SHA, reuse saved receipt (zero duplicates!).
      const existingReceipt = operation.receipt as MrReceipt | null;
      if (operation.status === "done" && existingReceipt && existingReceipt.headSha === headSha) {
        return { data: { reused: true, operationId: operation.operationId, receipt: existingReceipt } };
      }

      // Step 4: Mark in_flight before external network call (never hold DB tx across I/O).
      deps.store.setOperationStatus(operation.operationId, "in_flight", undefined, now);
      const attemptId = `${operation.operationId}:a:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;

      try {
        const receipt = await deps.platform.createOrUpdateMr(
          {
            repo: repoName,
            branch: repoState.branch ?? `timo/${ctx.taskId.slice(0, 8)}/${repoName}`,
            baseRef: repoState.baseRef,
            headSha,
            title,
            body,
            clientRequestId,
          },
          ctx.credentials,
        );
        const doneAt = toIso(new Date());
        deps.store.setOperationStatus(operation.operationId, "done", receipt, doneAt);
        deps.store.recordAttempt(attemptId, operation.operationId, null, receipt, doneAt);

        // Update repo delivery state with the durable MR receipt.
        const freshView = ctx.service.getTaskView(ctx.taskId);
        if (freshView) {
          const nextRepos = freshView.task.repos.map((r) =>
            r.name === repoName
              ? { ...r, headSha, mrId: receipt.mrId, mrUrl: receipt.url, mrHeadSha: receipt.headSha, ciStatus: r.ciStatus ?? "pending" }
              : r,
          );
          ctx.service.updateRepoStates(ctx.taskId, nextRepos);
        }
        return { data: { reused: false, operationId: operation.operationId, receipt } };
      } catch (error) {
        const errAt = toIso(new Date());
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof PlatformEffectUnknownError) {
          deps.store.setOperationStatus(operation.operationId, "unknown", { error: message, headSha, repo: repoName }, errAt);
          deps.store.recordAttempt(attemptId, operation.operationId, "effect_unknown", { error: message }, errAt);
          ctx.service.markWaiting(ctx.taskId, "effect_unknown", errAt);
          return {
            isError: true,
            data: {
              code: "EFFECT_UNKNOWN",
              operationId: operation.operationId,
              operationKey,
              message,
            },
          };
        }
        deps.store.setOperationStatus(operation.operationId, "failed", { error: message }, errAt);
        deps.store.recordAttempt(attemptId, operation.operationId, "platform_rejected", { error: message }, errAt);
        return {
          isError: true,
          data: { code: "MR_FAILED", operationId: operation.operationId, message },
        };
      }
    },
  });

  // Registered intentionally with Tier 2 `deploy_prod` guard so Tool Visibility
  // Pruning hides it from `tools/list` whenever production deploy is forbidden.
  gateway.registerTool({
    name: "timo_deploy_prod",
    description: "Reserved production deployment action. No deployment backend is available.",
    requiredAction: "deploy_prod",
    requiredEnvironment: "prod",
    inputSchema: {
      type: "object",
      properties: {
        releaseId: { type: "string" },
      },
      required: ["releaseId"],
    },
    handler: async () => ({
      isError: true,
      data: { code: "UNSUPPORTED", message: "No production deployment backend is configured" },
    }),
  });
}

/**
 * Registers Timo-managed workspace & worktree MCP tools so agents can inspect
 * directory rules, register required folders automatically, and inspect managed
 * worktrees without touching raw user working copies.
 */
export function registerWorkspaceTools(
  gateway: CapabilityMcpGateway,
  deps: { settingsStore: SettingsStore; workspaces: WorkspaceManager },
): void {
  gateway.registerTool({
    name: "timo_workspace_list",
    description: "List all registered workspace folders and the user's directory & operation rules.",
    requiredAction: "read_worktree",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const settings = deps.settingsStore.load();
      return {
        data: {
          workspaceRules: settings.workspaceRules ?? "",
          folders: settings.folders ?? [],
        },
      };
    },
  });

  gateway.registerTool({
    name: "timo_workspace_register_folder",
    description: "Inspect a local folder path and register it into Timo's managed workspace.",
    requiredAction: "write_worktree",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute local directory path" },
        description: { type: "string", description: "Optional note describing the folder's role" },
      },
      required: ["path"],
    },
    handler: async (args) => {
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) return { isError: true, data: { code: "INVALID_INPUT", message: "path is required" } };
      const inspected = inspectLocalFolder(rawPath);
      if (!inspected.exists || !inspected.isDirectory) {
        return { isError: true, data: { code: "NOT_FOUND", message: `folder does not exist: ${rawPath}` } };
      }
      const settings = deps.settingsStore.load();
      const existing = settings.folders ?? [];
      const already = existing.find((f) => f.path.replace(/\/+$/, "") === inspected.path);
      if (already) {
        return { data: { added: false, folder: already } };
      }
      const item: WorkspaceFolderConfig = {
        id: inspected.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || `dir-${Date.now()}`,
        name: inspected.name,
        path: inspected.path,
        kind: inspected.kind,
        ...(inspected.baseRef ? { baseRef: inspected.baseRef } : {}),
        ...(inspected.detectedCheckCommand ? { checkCommand: inspected.detectedCheckCommand } : {}),
        ...(inspected.remoteHost ? { remoteHost: inspected.remoteHost } : {}),
        ...(inspected.remoteRepo ? { remoteRepo: inspected.remoteRepo } : {}),
        ...(typeof args.description === "string" && args.description.trim() ? { description: args.description.trim() } : {}),
      };
      const saved = deps.settingsStore.save({ ...settings, folders: [...existing, item] });
      const stored = (saved.folders ?? []).find((f) => f.path === item.path) ?? item;
      return { data: { added: true, folder: stored } };
    },
  });

  gateway.registerTool({
    name: "timo_worktree_list",
    description: "List all Timo-managed reusable branch worktrees and task generation worktrees currently on disk.",
    requiredAction: "read_worktree",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      return {
        data: {
          branchWorktrees: deps.workspaces.listBranchWorktrees(),
          worktrees: deps.workspaces.listWorkspaces(),
        },
      };
    },
  });
}

/**
 * Reconciles an `effect_unknown` MR operation by querying the platform with the
 * original stable `clientRequestId`. If found, binds the receipt and moves the
 * operation to `done`; if not found, preserves `unknown` without blind resend.
 */
export async function reconcileMrOperation(
  operationId: string,
  deps: { store: TaskStore; service: TaskService; platform: PlatformAdapter; credentials?: Record<string, string | undefined> },
): Promise<{
  operationId: string;
  reconciled: boolean;
  status: string;
  receipt: MrReceipt | null;
  message: string;
}> {
  const op = deps.store.getOperationById(operationId);
  if (!op) throw new Error(`operation ${operationId} not found`);
  const repo = typeof op.payload.repo === "string" ? op.payload.repo : "";
  const now = toIso(new Date());

  const found = await deps.platform.findMrByOperationKey(repo, op.clientRequestId, deps.credentials);
  if (found) {
    deps.store.setOperationStatus(op.operationId, "done", found, now, now);
    const view = deps.service.getTaskView(op.taskId);
    if (view) {
      const nextRepos = view.task.repos.map((r) =>
        r.name === repo
          ? { ...r, mrId: found.mrId, mrUrl: found.url, mrHeadSha: found.headSha, ciStatus: r.ciStatus ?? "pending" }
          : r,
      );
      deps.service.updateRepoStates(op.taskId, nextRepos);
    }
    deps.service.resumeAfterEffectResolution(op.taskId);
    return {
      operationId: op.operationId,
      reconciled: true,
      status: "done",
      receipt: found,
      message: `reconciled existing MR ${found.mrId} for ${repo} without creating a duplicate`,
    };
  }

  // Still cannot confirm on platform: stay in `unknown`, never blindly resend.
  deps.store.setOperationStatus(op.operationId, "unknown", undefined, now, now);
  return {
    operationId: op.operationId,
    reconciled: false,
    status: "unknown",
    receipt: null,
    message: `no MR found for operationKey=${op.operationKey ?? op.clientRequestId}; staying in effect_unknown`,
  };
}

/**
 * Human resolution for an `effect_unknown` operation when the platform itself
 * cannot confirm idempotency (Step 5.2 / S04):
 * - `confirmed_exists`: binds the operator-supplied external MR receipt and marks `done`;
 * - `confirmed_absent`: marks the operation `failed` so a fresh explicit retry is permitted.
 */
export function resolveMrOperation(
  operationId: string,
  input: { resolution: "confirmed_exists" | "confirmed_absent"; mrId?: string; url?: string; headSha?: string; reason?: string },
  deps: { store: TaskStore; service: TaskService },
): { operationId: string; status: string; message: string } {
  const op = deps.store.getOperationById(operationId);
  if (!op) throw new Error(`operation ${operationId} not found`);
  const repo = typeof op.payload.repo === "string" ? op.payload.repo : "";
  const now = toIso(new Date());

  if (input.resolution === "confirmed_exists") {
    if (!input.mrId?.trim()) throw new Error("mrId is required when resolution is confirmed_exists");
    const headSha = input.headSha ?? (typeof op.payload.headSha === "string" ? op.payload.headSha : "");
    const receipt: MrReceipt = {
      mrId: input.mrId.trim(),
      repo,
      url: input.url?.trim() || `manual://${repo}/${input.mrId.trim()}`,
      branch: typeof op.payload.branch === "string" ? op.payload.branch : "",
      baseRef: typeof op.payload.baseRef === "string" ? op.payload.baseRef : "main",
      headSha,
      clientRequestId: op.clientRequestId,
    };
    deps.store.setOperationStatus(op.operationId, "done", receipt, now, now);
    const view = deps.service.getTaskView(op.taskId);
    if (view) {
      const nextRepos = view.task.repos.map((r) =>
        r.name === repo ? { ...r, mrId: receipt.mrId, mrUrl: receipt.url, mrHeadSha: receipt.headSha, ciStatus: r.ciStatus ?? "pending" } : r,
      );
      deps.service.updateRepoStates(op.taskId, nextRepos);
    }
    deps.service.resumeAfterEffectResolution(op.taskId);
    return { operationId: op.operationId, status: "done", message: `operator confirmed MR ${receipt.mrId} for ${repo}` };
  }

  deps.store.setOperationStatus(
    op.operationId,
    "failed",
    { resolvedBy: "operator", resolution: "confirmed_absent", reason: input.reason ?? "confirmed absent on platform" },
    now,
    now,
  );
  deps.service.resumeAfterEffectResolution(op.taskId);
  return { operationId: op.operationId, status: "failed", message: `operator confirmed no MR exists for ${repo}; retry is now allowed` };
}

/**
 * `platform_mr` verification step handler (Step 4.2):
 * - Verifies that the repo has a confirmed MR receipt bound to the exact latest candidate SHA;
 * - Polls external CI status with 0 model calls;
 * - Rejects green CI whose `headSha` does NOT match the latest candidate SHA!
 * - Returns `waiting_external` while CI is pending so the task parks in
 *   `waiting(waiting_external_ci)` and Outbox polls at 0-Token cost.
 */
export function createPlatformMrVerifier(deps: {
  store: TaskStore;
  service: TaskService;
  platform: PlatformAdapter;
  credentials?: Record<string, string | undefined>;
}): NonNullable<VerificationContext["platformVerifier"]> {
  return async (step: Extract<VerificationStep, { type: "platform_mr" }>, context: VerificationContext): Promise<StepOutcome> => {
    const stepName = step.name ?? `platform_mr:${step.repo}`;
    const repo = (context.repos ?? []).find((r) => r.name === step.repo);
    if (!repo) {
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        findings: [{ code: "repo_not_found", detail: `repo ${step.repo} not present in task` }],
      };
    }

    const op = deps.store.getOperation(context.taskId, `mr:${step.repo}`);
    if (!op) {
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [{ code: "mr_missing", detail: `no MR operation recorded for ${step.repo}` }],
      };
    }
    if (op.status === "unknown") {
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [{ code: "effect_unknown", detail: `MR operation ${op.operationId} is in effect_unknown` }],
      };
    }
    const receipt = op.receipt as MrReceipt | null;
    if (op.status !== "done" || !receipt || !receipt.mrId) {
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [{ code: "mr_not_ready", detail: `MR operation for ${step.repo} has status ${op.status}` }],
      };
    }

    // MR receipt must correspond to the exact latest candidate SHA.
    if (receipt.headSha !== repo.headSha) {
      updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "stale", ciHeadSha: receipt.headSha });
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [
          {
            code: "stale_mr_sha",
            detail: `MR ${receipt.mrId} is at ${receipt.headSha.slice(0, 10)} but latest candidate is ${repo.headSha.slice(0, 10)}`,
          },
        ],
      };
    }

    const ci = await deps.platform.getCiStatus(
      { repo: step.repo, mrId: receipt.mrId, expectedHeadSha: repo.headSha },
      deps.credentials,
    );

    // Crucial S05 / Step 4.2 rule: green CI on an OLDER SHA must be rejected!
    if (ci.headSha !== repo.headSha) {
      updateRepoCi(deps.service, context.taskId, step.repo, {
        ciStatus: "stale",
        ciHeadSha: ci.headSha,
        ciChecks: ci.checks,
      });
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [
          {
            code: "stale_ci_sha",
            detail: `CI status (${ci.status}) for MR ${receipt.mrId} is bound to older SHA ${ci.headSha.slice(0, 10)}, expected ${repo.headSha.slice(0, 10)}`,
          },
        ],
      };
    }

    // Verify required checks if declared.
    if (step.requiredChecks && step.requiredChecks.length > 0) {
      for (const reqCheck of step.requiredChecks) {
        const found = ci.checks.find((c) => c.name === reqCheck);
        if (!found || found.status === "queued" || found.status === "in_progress") {
          updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "pending", ciHeadSha: ci.headSha, ciChecks: ci.checks });
          return {
            stepName,
            stepType: "platform_mr",
            status: "waiting_external",
            verifierVersion: "platform-mr-v1",
            boundCommits: { [repo.name]: repo.headSha },
            findings: [],
          };
        }
        if (found.status === "failed") {
          updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "failed", ciHeadSha: ci.headSha, ciChecks: ci.checks });
          return {
            stepName,
            stepType: "platform_mr",
            status: "rejected",
            verifierVersion: "platform-mr-v1",
            boundCommits: { [repo.name]: repo.headSha },
            findings: [{ code: "ci_check_failed", detail: `required CI check ${reqCheck} failed on ${step.repo}` }],
          };
        }
      }
    }

    if (ci.status === "pending") {
      updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "pending", ciHeadSha: ci.headSha, ciChecks: ci.checks });
      return {
        stepName,
        stepType: "platform_mr",
        status: "waiting_external",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [],
      };
    }

    if (ci.status === "failed") {
      updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "failed", ciHeadSha: ci.headSha, ciChecks: ci.checks });
      return {
        stepName,
        stepType: "platform_mr",
        status: "rejected",
        verifierVersion: "platform-mr-v1",
        boundCommits: { [repo.name]: repo.headSha },
        findings: [{ code: "ci_failed", detail: `CI failed for MR ${receipt.mrId} on ${step.repo}` }],
      };
    }

    updateRepoCi(deps.service, context.taskId, step.repo, { ciStatus: "passed", ciHeadSha: ci.headSha, ciChecks: ci.checks });
    return {
      stepName,
      stepType: "platform_mr",
      status: "accepted",
      verifierVersion: "platform-mr-v1",
      boundCommits: { [repo.name]: repo.headSha },
      findings: [],
      detail: { mrId: receipt.mrId, mrUrl: receipt.url, headSha: ci.headSha, checks: ci.checks },
    };
  };
}

function updateRepoCi(
  service: TaskService,
  taskId: string,
  repoName: string,
  patch: { ciStatus: "pending" | "passed" | "failed" | "stale" | "unknown"; ciHeadSha: string; ciChecks?: Array<{ name: string; status: string }> },
): void {
  const view = service.getTaskView(taskId);
  if (!view) return;
  const next = view.task.repos.map((r) => (r.name === repoName ? { ...r, ...patch } : r));
  service.updateRepoStates(taskId, next);
}

/**
 * Registers read-only personal memory tools plus a strictly self-scoped
 * `timo_update_task_progress` tool on the Worker MCP Gateway.
 * Workers can NEVER write `instructions`, `note:*`, or another task's progress.
 */
export function registerMemoryWorkerTools(gateway: CapabilityMcpGateway, deps: { memoryStore: MemoryStore }): void {
  gateway.registerTool({
    name: "timo_memory_list",
    description: "List persistent memory entries (user instructions, notes index, past reports, task progress).",
    requiredAction: "read_worktree",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["instructions", "note", "past_reports", "task_progress"] },
      },
    },
    handler: async (args) => {
      const cat = typeof args.category === "string" ? (args.category as MemoryCategory) : undefined;
      const entries = deps.memoryStore.list(cat).map(({ filePath: _omit, ...rest }) => rest);
      return { data: { entries } };
    },
  });

  gateway.registerTool({
    name: "timo_memory_read",
    description: "Read a persistent memory entry by memoryKey (read-only).",
    requiredAction: "read_worktree",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Memory key (e.g. 'instructions', 'note:api-conventions', 'task:<id>')" },
      },
      required: ["key"],
    },
    handler: async (args) => {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (!key) return { isError: true, data: { code: "INVALID_INPUT", message: "key is required" } };
      const entry = deps.memoryStore.read(key);
      if (!entry) return { isError: true, data: { code: "NOT_FOUND", message: `memory '${key}' not found` } };
      const { filePath: _omit, ...safeMeta } = entry.meta;
      return { data: { meta: safeMeta, content: entry.content } };
    },
  });

  gateway.registerTool({
    name: "timo_update_task_progress",
    description: "Update the persistent progress summary for the current task only (what is done, what remains, pointers). Personal memory remains read-only.",
    requiredAction: "write_worktree",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Concise Markdown progress summary for this task" },
        summary: { type: "string", description: "Optional one-line summary" },
      },
      required: ["content"],
    },
    handler: async (args, ctx) => {
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!content) return { isError: true, data: { code: "INVALID_INPUT", message: "content is required" } };
      const summary = typeof args.summary === "string" ? args.summary.trim() : undefined;
      const meta = deps.memoryStore.writeTaskProgress(ctx.taskId, content, summary, "worker");
      return { data: { meta } };
    },
  });
}

export interface DiagnosticToolsDeps {
  settingsStore: SettingsStore;
  deferredCalls?: DeferredCallStore;
  maxOutputBytes?: number;
}

/**
 * Registers `timo_run_diagnostic`, a host-side read-only diagnostic CLI tool
 * guarded by per-connector subcommand whitelists, destructive-verb blocking,
 * secret redaction, output size caps, and Tier 2 approval for `prod`.
 */
export function registerDiagnosticTools(gateway: CapabilityMcpGateway, deps: DiagnosticToolsDeps): void {
  gateway.registerTool({
    name: "timo_run_diagnostic",
    description:
      "Run a configured read-only diagnostic CLI on the host (e.g., querying logs or runtime status). Only whitelisted read-only subcommands are permitted; production queries require human approval.",
    requiredAction: "read_logs",
    requiredEnvironment: "staging",
    inputSchema: {
      type: "object",
      properties: {
        connectorId: { type: "string", description: "Configured diagnostic_cli connector id" },
        args: {
          type: "array",
          items: { type: "string" },
          description: "CLI arguments array passed without a shell (e.g. ['sls', 'GetLogs', ...])",
        },
        environment: { type: "string", enum: ["dev", "staging", "prod"], description: "Optional target environment" },
      },
      required: ["connectorId", "args"],
    },
    handler: async (args, ctx) => {
      const connectorId = typeof args.connectorId === "string" ? args.connectorId.trim() : "";
      if (!connectorId) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "connectorId is required" } };
      }
      const settings = deps.settingsStore.load();
      const conn = settings.connections.find((c) => c.id === connectorId && c.kind === "diagnostic_cli");
      if (!conn || !conn.command || !conn.allowedSubcommands?.length) {
        return {
          isError: true,
          data: { code: "CONNECTOR_NOT_FOUND", message: `diagnostic_cli connector '${connectorId}' is not configured` },
        };
      }
      const checked = validateDiagnosticArgs(args.args, conn.allowedSubcommands);
      if (!checked.ok) {
        return { isError: true, data: { code: "INVALID_ARGS", message: checked.message } };
      }
      const requestedEnv = typeof args.environment === "string" ? args.environment.trim() : undefined;
      const effectiveEnv = inferEffectiveEnvironment(conn.environment, requestedEnv, checked.args);

      if (effectiveEnv === "prod") {
        const view = ctx.service.getTaskView(ctx.taskId);
        const nowMs = Date.now();
        const hasUserGrant =
          view?.grants.some((g) => {
            if (g.identity !== "user" || g.action !== "read_prod_logs") return false;
            if (g.expiresAt && Date.parse(g.expiresAt) <= nowMs) return false;
            if (g.environment && g.environment !== "prod") return false;
            return true;
          }) === true;
        const hasApprovedDeferred =
          deps.deferredCalls?.hasApprovedOrResumedCall(ctx.taskId, "timo_run_diagnostic", args) === true;

        if (!hasUserGrant && !hasApprovedDeferred) {
          const reason = `只读诊断连接器「${conn.name}」请求查询生产环境（${conn.command} ${checked.matchedPrefix}）`;
          const outcome = ctx.service.requestAuthorization(
            ctx.taskId,
            { action: "read_prod_logs", environment: "prod", resource: conn.id },
            { forceTier2: true, reason },
          );
          const deferred =
            outcome.decision === "needs_human"
              ? deps.deferredCalls?.create({
                  taskId: ctx.taskId,
                  generation: ctx.generation,
                  toolName: "timo_run_diagnostic",
                  action: "read_prod_logs",
                  environment: "prod",
                  resource: conn.id,
                  args,
                  callerRunId: view?.task.runId ?? null,
                  callerThreadId: view?.task.threadId ?? null,
                })
              : undefined;
          return {
            isError: outcome.decision === "deny",
            data: {
              ...outcome,
              paused: outcome.decision === "needs_human",
              deferredCallId: deferred?.callId ?? null,
              connectorId: conn.id,
              environment: effectiveEnv,
              message:
                outcome.decision === "needs_human"
                  ? "查询生产日志需要用户在「待我处理」批准 read_prod_logs 授权；任务已暂停等待确认。"
                  : "生产环境诊断授权被拒绝。",
            },
          };
        }
      }

      const timeoutMs = (conn.timeoutSec ?? 30) * 1000;
      const execResult = await executeDiagnosticCommand({
        command: conn.command,
        args: checked.args,
        timeoutMs,
        maxOutputBytes: deps.maxOutputBytes,
      });
      return {
        isError: !execResult.ok,
        data: {
          connectorId: conn.id,
          command: conn.command,
          matchedSubcommand: checked.matchedPrefix,
          environment: effectiveEnv,
          ...execResult,
        },
      };
    },
  });
}
