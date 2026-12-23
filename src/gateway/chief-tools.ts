import { previousReport } from "../service/chat-routing.js";
import { resolveReviewSteps } from "../service/review-preset.js";
import { externalCapabilityIds, type CapabilityInventory } from "../capabilities/inventory.js";
import type { ExternalCapabilityId } from "../capabilities/types.js";
import type { CapabilityMcpGateway } from "./mcp-gateway.js";
import type { TaskService } from "../service/task-service.js";
import type { SettingsStore } from "../settings.js";
import type { ChatStore, ChatStreamBus } from "../store/chat.js";
import type { RunStreamStore } from "../workspace/run-stream.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { VerificationPlan } from "../verify/pipeline.js";
import { inspectLocalFolder, resolveValidBaseRef } from "../workspace/inspect.js";
import { newId, sha256Hex, stableJson } from "../util.js";
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { MemoryCategory, MemoryStore } from "../memory/store.js";
import type { MemoryDreamer } from "../memory/dreamer.js";
import { parseMissedRunPolicy, parseTimerAction, type TimerStore } from "../always-on/timers.js";
import type { MessageOutboxStore, OutboxUrgency } from "../always-on/message-outbox.js";
import { redactLogText } from "../platform/adapter.js";

export interface ChiefToolsDeps {
  retry?: (taskId: string, input: { executorId?: string; model?: string }) => Promise<unknown>;
  service: TaskService;
  capabilities?: CapabilityInventory;
  settingsStore?: SettingsStore;
  skillRegistry?: SkillRegistry;
  chatStore?: ChatStore;
  chatBus?: ChatStreamBus;
  runStreams?: RunStreamStore;
  memoryStore?: MemoryStore;
  memoryDreamer?: MemoryDreamer;
  timerStore?: TimerStore;
  messageOutbox?: MessageOutboxStore;
  handoff?: (taskId: string, input: { executorId: string; model?: string; reason?: string }) => Promise<unknown>;
}

/**
 * Registers Timo Chief-of-Staff control-plane MCP tools strictly on `/mcp/chief/:nonce`.
 *
 * Design rules (`docs/architecture.md`):
 * - Read-only queries (`timo_list_tasks`, `timo_get_task_detail`, `timo_list_inbox`,
 *   `timo_list_skills`, `timo_read_skill`) execute immediately and never mutate state.
 * - Task delegation (`timo_delegate_task`) appends one live `task_card` for a
 *   background review or repository delivery.
 * - Sensitive mutations on existing tasks (`timo_propose_task_change`) follow
 *   two-phase Propose -> Commit, emitting a Diff confirmation card for human approval.
 * - Retry / Executor handoff (`timo_retry_or_handoff_task`) lets the Chief of Staff
 *   recover failed tasks or switch executors (`g1 -> g2`) on user request.
 */
export function registerChiefTools(gateway: CapabilityMcpGateway, deps: ChiefToolsDeps): void {
  gateway.registerChiefTool({
    name: "timo_list_tasks",
    description: "List Timo background tasks with status, optional repos, executor, and result/failure summary.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional status filter (accepted|running|waiting|verifying|completed|failed|stopped)" },
        includeArchived: { type: "boolean", description: "Whether to include archived tasks (default false)" },
        limit: { type: "number", description: "Max tasks to return (default 20)" },
      },
    },
    handler: async (args) => {
      const status = typeof args.status === "string" && args.status.trim() !== "" ? args.status.trim() : undefined;
      const archived = args.includeArchived === true ? "all" : "exclude";
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(100, Math.floor(args.limit)) : 20;
      const tasks = deps.service.listTasks(limit, status, { archived }).map((t) => ({
        taskId: t.taskId,
        title: t.title,
        status: t.status,
        waitingReason: t.waitingReason,
        executorId: t.executorId,
        repos: t.repoNames,
        archivedAt: t.archivedAt,
        resultSummaryPreview: t.resultSummary ? t.resultSummary.slice(0, 320) : null,
        failureReason: t.failureReason,
        updatedAt: t.updatedAt,
      }));
      return { data: { count: tasks.length, tasks } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_get_task_detail",
    description: "Inspect full details of a specific Timo task: original request, repos/MR/CI, independent verification findings, final conclusion, and recent execution stream events.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Full or prefix Task ID" },
      },
      required: ["taskId"],
    },
    handler: async (args) => {
      const rawId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      if (!rawId) return { isError: true, data: { code: "INVALID_INPUT", message: "taskId is required" } };
      const resolvedId = resolveTaskId(deps.service, rawId);
      if (!resolvedId) return { isError: true, data: { code: "NOT_FOUND", message: `task ${rawId} not found` } };
      const detail = deps.service.getTask(resolvedId);
      const runs = deps.runStreams?.listRuns(resolvedId) ?? [];
      const recentEvents =
        runs[0] && deps.runStreams
          ? deps.runStreams
              .read(resolvedId, runs[0], 0)
              .filter((e) => e.type !== "text_delta")
              .slice(-25)
              .map((e) => ({ seq: e.seq, type: e.type, summary: e.summary, at: new Date(e.at).toISOString() }))
          : [];
      return { data: { detail, runs, recentEvents } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_list_inbox",
    description: "List all items currently in '待我处理' (pending human redline decisions, unrecoverable failures, unknown external effects).",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const items = deps.service.listInbox();
      return { data: { count: items.length, items } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_list_skills",
    description: "List Timo's unified executor-agnostic Skills catalog (managed in ~/.timo/skills and mounted external skill directories).",
    inputSchema: {
      type: "object",
      properties: {
        includeDisabled: { type: "boolean", description: "Include disabled skills (default true)" },
      },
    },
    handler: async (args) => {
      if (!deps.skillRegistry) return { data: { managedDir: null, count: 0, skills: [] } };
      const settings = deps.settingsStore?.load();
      const all = deps.skillRegistry.list(settings);
      const filtered = args.includeDisabled === false ? all.filter((s) => s.enabled) : all;
      return {
        data: {
          managedDir: deps.skillRegistry.managedDir,
          count: filtered.length,
          skills: filtered.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            scope: s.scope,
            enabled: s.enabled,
            source: s.source,
            sourceLabel: s.sourceLabel,
            filePath: s.filePath,
          })),
        },
      };
    },
  });

  gateway.registerChiefTool({
    name: "timo_read_skill",
    description: "Read the full Markdown instructions of a Timo-managed skill by id or name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill id or name (e.g. code-review)" },
      },
      required: ["name"],
    },
    handler: async (args) => {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return { isError: true, data: { code: "INVALID_INPUT", message: "name is required" } };
      if (!deps.skillRegistry) return { isError: true, data: { code: "UNSUPPORTED", message: "skill registry not configured" } };
      const found = deps.skillRegistry.readFull(name, deps.settingsStore?.load());
      if (!found) return { isError: true, data: { code: "NOT_FOUND", message: `skill '${name}' not found` } };
      return { data: { skill: found.skill, body: found.body } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_discover_external_skills",
    description: "Discover skills installed in local agent runtimes (~/.qwen/skills, ~/.codex/skills, ~/.claude/skills, ~/.agents/skills, ~/.pi/agent/skills) that can be imported into Timo.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      if (!deps.skillRegistry) return { data: { sources: [] } };
      const sources = deps.skillRegistry.discoverExternalSources();
      return { data: { managedDir: deps.skillRegistry.managedDir, sources } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_import_skills",
    description: "Import skills into Timo's unified managed directory (~/.timo/skills) with secret redaction. Pass either `sourceDir` (and optional `skillIds`) OR just `skillIds` to auto-locate and import matching skills across all local agent skill directories.",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: { type: "string", description: "Optional source skill directory path (omit to search all discovered local agent skill dirs)" },
        skillIds: {
          type: "array",
          items: { type: "string" },
          description: "Specific skill ids/names to import (omit with sourceDir to import all skills from sourceDir)",
        },
        overwrite: { type: "boolean", description: "Overwrite existing managed skill with same id (default false)" },
      },
    },
    handler: async (args) => {
      if (!deps.skillRegistry) return { isError: true, data: { code: "UNSUPPORTED", message: "skill registry not configured" } };
      const sourceDir = typeof args.sourceDir === "string" ? args.sourceDir.trim() : "";
      const skillIds = Array.isArray(args.skillIds)
        ? args.skillIds.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
        : [];
      const overwrite = args.overwrite === true;
      const settings = deps.settingsStore?.load();
      if (sourceDir) {
        const outcome = deps.skillRegistry.importFromDir(sourceDir, {
          skillIds: skillIds.length > 0 ? skillIds : undefined,
          overwrite,
        });
        return { data: { ...outcome, totalManaged: deps.skillRegistry.list(settings).length } };
      }
      if (skillIds.length === 0) {
        return {
          isError: true,
          data: { code: "INVALID_INPUT", message: "provide either sourceDir or a non-empty skillIds array" },
        };
      }
      const outcome = deps.skillRegistry.importByNames(skillIds, {
        overwrite,
        extraDirs: settings?.skillDirs,
      });
      return { data: { ...outcome, totalManaged: deps.skillRegistry.list(settings).length } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_resync_skills",
    description:
      "Re-sync already-managed skills in ~/.timo/skills from their external source directories (managed copies are real copies, so upstream edits do not propagate automatically). Returns a per-skill diff summary (unchanged / updated / missing-source); pass dryRun to preview without writing.",
    inputSchema: {
      type: "object",
      properties: {
        sourceDirs: { type: "array", items: { type: "string" }, description: "Optional extra source skill dirs to search for matching skill ids" },
        skillIds: { type: "array", items: { type: "string" }, description: "Optional subset of managed skill ids/names to resync" },
        dryRun: { type: "boolean", description: "Only compute the diff summary, do not write (default false)" },
      },
    },
    handler: async (args) => {
      if (!deps.skillRegistry) return { isError: true, data: { code: "UNSUPPORTED", message: "skill registry not configured" } };
      const sourceDirs = Array.isArray(args.sourceDirs)
        ? args.sourceDirs.filter((d): d is string => typeof d === "string" && d.trim() !== "").map((d) => d.trim())
        : undefined;
      const skillIds = Array.isArray(args.skillIds)
        ? args.skillIds.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
        : undefined;
      const report = deps.skillRegistry.resyncManaged({
        sourceDirs,
        skillIds: skillIds && skillIds.length > 0 ? skillIds : undefined,
        dryRun: args.dryRun === true,
      });
      return { data: report };
    },
  });

  gateway.registerChiefTool({
    name: "timo_save_skill",
    description: "Create or update a Timo-managed skill in ~/.timo/skills/<id>/SKILL.md so it works across all executors.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional slug id" },
        name: { type: "string", description: "Skill name" },
        description: { type: "string", description: "One-line purpose summary" },
        content: { type: "string", description: "Full Markdown body instructions" },
        scope: { type: "string", description: "global | chat | task | repo:<name>" },
      },
      required: ["name", "description", "content"],
    },
    handler: async (args) => {
      if (!deps.skillRegistry) return { isError: true, data: { code: "UNSUPPORTED", message: "skill registry not configured" } };
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const description = typeof args.description === "string" ? args.description.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!name || !description || !content) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "name, description, and content are required" } };
      }
      const saved = deps.skillRegistry.saveManaged({
        id: typeof args.id === "string" ? args.id.trim() : undefined,
        name,
        description,
        content,
        scope: typeof args.scope === "string" ? args.scope.trim() : undefined,
      });
      return { data: { skill: saved } };
    },
  });

  if (deps.capabilities) {
    gateway.registerChiefTool({
      name: "timo_list_capabilities",
      description: "Read currently available capabilities, setup blockers and conditional actions. Does not request authorization or contact external platforms.",
      inputSchema: { type: "object", properties: {} },
      handler: async (_args, { session }) => ({
        data: deps.capabilities!.snapshot({ executorId: session.executorId }),
      }),
    });
  }

  gateway.registerChiefTool({
    name: "timo_delegate_task",
    description:
      "Delegate a supported background task and post one live Task Card. Decide automatically. Use mode='review' for delegated multi-step analysis, research or review even without a repository or an explicit request for a worker. Answer simple questions directly. Use mode='repo_delivery' for verified changes to registered Git repositories.",
    inputSchema: {
      type: "object",
      properties: {
        useCurrentMessage: { type: "boolean", description: "Set true for a self-contained chat request or scheduled assignment. Timo passes the exact request with secrets redacted. Omit requestText." },
        requestText: { type: "string", description: "Required unless useCurrentMessage is true. Use for a subtask or a request needing extra context." },
        mode: {
          type: "string",
          enum: ["repo_delivery", "review"],
          description: "Use repo_delivery with registered Git repositories, or review for read-only analysis with optional context folders. Omitted mode defaults to repo_delivery for compatibility.",
        },
        reviewPreset: {
          type: "string", enum: ["deliberation"],
          description: "Only for review when a complex decision benefits from competing proposals, cross-review, revision and a final decision. Six read-only runs. Do not supply steps.",
        },
        teamExecutors: {
          type: "array", minItems: 2, maxItems: 3,
          items: { type: "string", enum: ["codex", "qwen-code", "pi", "opencode"] },
          description: "Optional for deliberation only. Two proponents and optionally a judge. Omit to use the user's configured team.",
        },
        steps: {
          type: "array", minItems: 2, maxItems: 6,
          description: "Optional ONLY for multi-angle review or multi-worker repo_delivery. Up to 3 workers in parallel. Use dependsOn for downstream steps.",
          items: { type: "object", required: ["id", "requestText"], additionalProperties: false, properties: {
            id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,48}$" },
            requestText: { type: "string", maxLength: 4000 },
            executorId: { type: "string" },
            dependsOn: { type: "array", items: { type: "string" } },
            repoNames: { type: "array", items: { type: "string" } },
          } },
        },
        executionLocation: {
          type: "string",
          enum: ["local_only", "remote_allowed"],
          description: "Execution location boundary: local_only (default) waits when local host is offline; remote_allowed may run on always-on remote hosts.",
        },
        repoNames: {
          type: "array",
          items: { type: "string" },
          description: "Registered folder names: Git repositories for repo_delivery, optional context folders for review",
        },
        executorId: { type: "string", description: "Optional executor id (qwen-code|pi|codex|opencode)" },
        baseRef: {
          type: "string",
          description:
            "Optional Git base branch/ref override for repo_delivery (e.g. a feature branch name or commit SHA). Defaults to the folder's configured baseRef.",
        },
        branch: {
          type: "string",
          description:
            "Optional target branch name for reusable flat branch worktree mode (e.g. feat/my-feature).",
        },
        workspaceMode: {
          type: "string",
          enum: ["branch", "isolated"],
          description:
            "Workspace allocation mode: 'branch' (default, reusable flat worktree) or 'isolated' (fresh per-task worktree).",
        },
        checkCommand: { type: "string", description: "Optional custom verification command (repo_delivery only)" },
        continueFrom: { type: "string", description: "Explicit follow-up only. Task ID or unique prefix (8+ chars) of a completed, unarchived task in this chat. Carries a bounded summary, never credentials, permissions or workspaces." },
        requiredCapabilities: {
          type: "array",
          items: { type: "string", enum: externalCapabilityIds },
          description: "External actions explicitly required by the user. Listing an action does not authorize it.",
        },
      },
    },
    handler: async (args, { session }) => {
      if (session.sessionId && !deps.chatStore?.getSession(session.sessionId)) {
        return { isError: true, data: { code: "SESSION_NOT_FOUND", message: "发起会话已删除。" } };
      }
      if (args.useCurrentMessage !== undefined && typeof args.useCurrentMessage !== "boolean") {
        return { isError: true, data: { code: "INVALID_INPUT", message: "useCurrentMessage 需要布尔值。" } };
      }
      const source = args.useCurrentMessage ? session.currentMessage : args.requestText;
      if (typeof source !== "string" || !source.trim()) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "缺少交办内容，请提供 requestText 或引用本轮交办。" } };
      }
      if (args.useCurrentMessage && args.requestText !== undefined &&
          (typeof args.requestText !== "string" || args.requestText.trim() !== source.trim())) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "交办范围冲突。完整交办请省略 requestText，子任务请只传 requestText。" } };
      }
      // Resolve and redact before hashing. Retrying with equivalent text must reuse the same card.
      const originalRequest = redactLogText(source.trim()).text;
      args = { ...args, currentMessage: undefined, useCurrentMessage: undefined, requestText: originalRequest };
      let requestText = originalRequest;
      let priorExecutor: string | undefined;
      if (args.continueFrom !== undefined) {
        if (!session.sessionId || !deps.chatStore || typeof args.continueFrom !== "string" || session.proactiveState) {
          return { isError: true, data: { code: "INVALID_INPUT", message: "续办需在原会话中指定原任务与新目标。" } };
        }
        try {
          const prior = previousReport(deps.chatStore, deps.service, session.sessionId, args.continueFrom);
          requestText += prior.context;
          priorExecutor = prior.executorId ?? undefined;
        } catch {
          return { isError: true, data: { code: "INVALID_INPUT", message: "请核对原会话、任务编号和完成状态。" } };
        }
      }
      const mode = args.mode === undefined ? "repo_delivery" : args.mode;
      if (mode !== "repo_delivery" && mode !== "review") {
        return { isError: true, data: { code: "INVALID_INPUT", message: "mode must be repo_delivery or review" } };
      }
      if (mode !== "review" && (args.reviewPreset !== undefined || args.teamExecutors !== undefined)) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "reviewPreset and teamExecutors require review" } };
      }
      const pinned = args.reviewPreset === "deliberation" && session.pinnedReviewTeam;
      if (pinned) {
        // 本轮会审以用户设置为准。忽略的覆盖参数也不能在重试时派生另一张任务卡。
        args = { ...args, teamExecutors: undefined, executorId: undefined, model: undefined };
        priorExecutor = undefined;
      }
      const repoNames = Array.isArray(args.repoNames)
        ? args.repoNames.filter((n): n is string => typeof n === "string" && n.trim() !== "").map((n) => n.trim())
        : [];
      if (mode === "repo_delivery" && repoNames.length === 0) {
        return {
          isError: true,
          data: {
            code: "INVALID_INPUT",
            message: "non-empty repoNames are required for repo_delivery (or pass mode: 'review')",
          },
        };
      }
      const settings = deps.settingsStore?.load();
      const folders = settings?.folders ?? [];
      const matched = repoNames.map((name) => {
        const key = name.toLowerCase();
        const ids = folders.filter(f => f.id.toLowerCase() === key);
        const matches = ids.length ? ids : folders.filter(f => f.name.toLowerCase() === key);
        return { name, folder: matches[0], ambiguous: matches.length > 1 };
      });
      if (matched.some(m => m.ambiguous)) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "工作区名称不唯一，请使用明确的工作区 ID。" } };
      }
      const missing = matched.filter((m) => !m.folder).map((m) => m.name);
      if (missing.length > 0) {
        return {
          isError: true,
          data: {
            code: "REPO_NOT_REGISTERED",
            missing,
            availableFolders: folders.map((f) => f.name),
            message: `Unregistered workspace repos: ${missing.join(", ")}`,
          },
        };
      }
      const selectedFolders = matched.map(({ folder }) => folder!);
      const explicitExecutor = typeof args.executorId === "string" ? args.executorId.trim() : "";
      const priorAvailable = priorExecutor && !deps.capabilities?.dispatchIssue(mode, priorExecutor, selectedFolders.map(f => f.path));
      const executorId = explicitExecutor || (priorAvailable && priorExecutor) || session.executorId || settings?.assistant.defaultExecutor || "qwen-code";
      const model = executorId === session.executorId && session.model
        ? session.model
        : settings?.assistant.executorModels[executorId];
      const issue = deps.capabilities?.dispatchIssue(mode, executorId, selectedFolders.map((folder) => folder.path));
      if (issue) return { isError: true, data: { code: issue.code, message: issue.message } };
      const requirements = args.requiredCapabilities === undefined ? [] : args.requiredCapabilities;
      if (!Array.isArray(requirements) || !requirements.every(
        (id): id is ExternalCapabilityId => externalCapabilityIds.some((known) => known === id),
      )) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "requiredCapabilities must list known external capabilities" } };
      }
      if (requirements.length > 0) {
        if (!deps.capabilities || !settings) {
          return { isError: true, data: { code: "capability_unavailable", message: "当前服务未配置外部能力预检。" } };
        }
        const externalIssue = deps.capabilities.externalIssue(requirements, mode, selectedFolders.map((folder) => folder.name), settings);
        if (externalIssue) return { isError: true, data: { code: externalIssue.code, message: externalIssue.message } };
      }

      const inspectedFolders = mode === "repo_delivery"
        ? selectedFolders.map((folder) => ({ folder, inspection: inspectLocalFolder(folder.path) }))
        : [];
      const nonGit = inspectedFolders.filter(({ inspection }) => inspection.kind !== "git");
      if (nonGit.length > 0) {
        return {
          isError: true,
          data: {
            code: "INVALID_INPUT",
            message: `repo_delivery requires Git repositories: ${nonGit.map(({ folder }) => folder.name).join(", ")}`,
          },
        };
      }
      const explicitBaseRef = typeof args.baseRef === "string" ? args.baseRef.trim() : "";
      const explicitBranch = typeof args.branch === "string" ? args.branch.trim() : "";
      const workspaceMode: "branch" | "isolated" | undefined =
        args.workspaceMode === "branch" || args.workspaceMode === "isolated" ? args.workspaceMode : undefined;
      const repos = selectedFolders.map((folder) => ({
        sourcePath: folder.path,
        baseRef:
          mode === "repo_delivery"
            ? resolveValidBaseRef(folder.path, explicitBaseRef || folder.baseRef)
            : explicitBaseRef || folder.baseRef || "HEAD",
        name: folder.name,
        ...(explicitBranch ? { branch: explicitBranch } : {}),
        ...(workspaceMode ? { workspaceMode } : {}),
      }));

      const executionLocation = args.executionLocation === "remote_allowed" ? "remote_allowed" : "local_only";
      const create = () =>
        mode === "review"
          ? deps.service.createReview({
              requestId: session.idempotencyScope
                ? `chief-review-${sha256Hex(Buffer.from(stableJson({ scope: session.idempotencyScope, args })))}`
                : `chief-review-${newId()}`,
              kind: "review",
              executionLocation,
              requestText,
              executorId,
              model,
              repos,
            }, resolveReviewSteps(args, session.pinnedReviewTeam ?? settings?.assistant.teamExecutors), id => {
              const issue = deps.capabilities?.dispatchIssue("review", id);
              if (issue) throw new Error(issue.message);
            })
          : (() => {
              const checkCmd = typeof args.checkCommand === "string" ? args.checkCommand.trim() : "";
              const detectedSteps = inspectedFolders
                .map(({ folder, inspection }) => ({ repo: folder.name, cmd: folder.checkCommand || inspection.detectedCheckCommand }))
                .filter((s): s is { repo: string; cmd: string } => Boolean(s.cmd))
                .map((s) => ({ type: "command_check" as const, name: `verify-${s.repo}`, command: s.cmd, repo: s.repo }));
              const verificationPlan: VerificationPlan = checkCmd
                ? {
                    version: "chief-check-v1",
                    steps: [
                      { type: "command_check", name: "verify", command: checkCmd, ...(repos.length === 1 ? { repo: repos[0]!.name } : {}) },
                    ],
                  }
                : {
                    version: "auto-workspace-v1",
                    steps:
                      detectedSteps.length > 0
                        ? detectedSteps
                        : [
                            {
                              type: "human_signoff" as const,
                              name: "confirm-changes",
                              prompt: "该仓库未检测到自动化验收命令，请核对改动摘要与 Diff 后确认交付。",
                            },
                          ],
                  };
              return deps.service.createDelivery({
                requestId: session.idempotencyScope
                  ? `chief-task-${sha256Hex(Buffer.from(stableJson({ scope: session.idempotencyScope, args })))}`
                  : `chief-task-${newId()}`,
                kind: "repo_delivery",
                executionLocation,
                requestText,
                executorId,
                model,
                repos,
                verificationPlan,
                maxRepairRounds: settings?.assistant.defaultMaxRepairRounds ?? 2,
              }, args.steps);
            })();

      const dispatch = () => {
        const created = create();
        if (!created.reused && mode === "review" && session.reviewAttachments?.length) {
          deps.service.bindReviewAttachments(created.taskId, session.reviewAttachments);
        }
        const card = !created.reused && deps.chatBus ? deps.chatStore?.append({
          sessionId: session.sessionId,
          role: "task_card",
          content: originalRequest,
          taskId: created.taskId,
          executorId,
          model: model ?? null,
          status: "done",
        }) : undefined;
        return { created, card };
      };
      const { created, card } = deps.chatStore ? deps.chatStore.transaction(dispatch) : dispatch();
      if (card) deps.chatBus?.publish({ event: "chat_message", data: card });

      return {
        data: {
          taskId: created.taskId,
          status: created.status,
          executorId,
          repos: repos.map((r) => r.name),
        },
      };
    },
  });

  gateway.registerChiefTool({
    name: "timo_propose_task_change",
    description: "Two-phase Propose -> Commit: draft a goal/brief amendment Diff proposal card on an active task without mutating it until the user clicks confirm.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Full or prefix Task ID" },
        newGoal: { type: "string", description: "Proposed updated goal for the task" },
        reason: { type: "string", description: "Why this change is proposed" },
      },
      required: ["taskId", "newGoal"],
    },
    handler: async (args) => {
      const rawId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      const newGoal = typeof args.newGoal === "string" ? args.newGoal.trim() : "";
      if (!rawId || !newGoal) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "taskId and newGoal are required" } };
      }
      const resolvedId = resolveTaskId(deps.service, rawId);
      if (!resolvedId) return { isError: true, data: { code: "NOT_FOUND", message: `task ${rawId} not found` } };
      const current = deps.service.getBrief(resolvedId);
      const proposal = deps.service.proposeChange(resolvedId, {
        change: {
          kind: "brief",
          brief: { ...current, goal: newGoal },
          diff: [{ field: "goal", before: current.goal, after: newGoal }],
        },
        reason: typeof args.reason === "string" && args.reason.trim() !== "" ? args.reason.trim() : "chief-of-staff proposed goal amendment",
      });
      return { data: { proposal, note: "Diff proposal created; user must confirm in Task Detail page to take effect." } };
    },
  });

  gateway.registerChiefTool({
    name: "timo_retry_or_handoff_task",
    description: "Retry a failed/stopped/waiting task, or hand off an active repo_delivery task to another ready executor (g1 -> g2 immutable handoff).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Full or prefix Task ID" },
        action: { type: "string", enum: ["retry", "handoff"], description: "'retry' to re-run a failed/stopped task, or 'handoff' to switch executor" },
        executorId: { type: "string", description: "Target executor id (required for handoff, optional for retry)" },
        reason: { type: "string", description: "Optional reason for handoff" },
      },
      required: ["taskId", "action"],
    },
    handler: async (args) => {
      const rawId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      const action = args.action === "handoff" ? "handoff" : args.action === "retry" ? "retry" : "";
      if (!rawId || !action) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "taskId and action ('retry' | 'handoff') are required" } };
      }
      const resolvedId = resolveTaskId(deps.service, rawId);
      if (!resolvedId) return { isError: true, data: { code: "NOT_FOUND", message: `task ${rawId} not found` } };
      const executorId = typeof args.executorId === "string" && args.executorId.trim() !== "" ? args.executorId.trim() : undefined;
      if (action === "retry") {
        const res = deps.retry ? await deps.retry(resolvedId, { executorId }) : deps.service.retryTask(resolvedId, { executorId });
        return { data: res };
      }
      if (!executorId) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "executorId is required for handoff" } };
      }
      if (!deps.handoff) {
        return { isError: true, data: { code: "UNSUPPORTED", message: "handoff is not enabled on this server" } };
      }
      const res = await deps.handoff(resolvedId, {
        executorId,
        reason: typeof args.reason === "string" ? args.reason : "chief-of-staff handoff",
      });
      return { data: res };
    },
  });

  // ---- Layered Persistent Memory & On-Demand Knowledge Read ----

  if (deps.memoryStore) {
    const mem = deps.memoryStore;

    gateway.registerChiefTool({
      name: "timo_memory_list",
      description: "List persistent memory entries (instructions, notes, past_reports, task_progress).",
      inputSchema: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["instructions", "note", "past_reports", "task_progress"] },
        },
      },
      handler: async (args) => {
        const cat = typeof args.category === "string" ? (args.category as MemoryCategory) : undefined;
        return { data: { entries: mem.list(cat) } };
      },
    });

    gateway.registerChiefTool({
      name: "timo_memory_read",
      description: "Read a persistent memory entry by memoryKey (e.g. 'instructions', 'note:slug', 'task:<id>').",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string", description: "Memory key" },
        },
        required: ["key"],
      },
      handler: async (args) => {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) return { isError: true, data: { code: "INVALID_INPUT", message: "key is required" } };
        const entry = mem.read(key);
        if (!entry) return { isError: true, data: { code: "NOT_FOUND", message: `memory '${key}' not found` } };
        return { data: entry };
      },
    });

    gateway.registerChiefTool({
      name: "timo_memory_write",
      description: "Save or update a persistent memory entry (instructions, note, or task_progress). Store pointers rather than copying large external docs.",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string", description: "Optional memory key (e.g. 'instructions', 'note:conventions', 'task:<id>')" },
          category: { type: "string", enum: ["instructions", "note", "task_progress"], description: "Memory category" },
          title: { type: "string", description: "Short human-readable title" },
          summary: { type: "string", description: "Optional one-line index summary" },
          content: { type: "string", description: "Markdown body content" },
        },
        required: ["category", "title", "content"],
      },
      handler: async (args) => {
        const category = args.category;
        if (category !== "instructions" && category !== "note" && category !== "task_progress") {
          return { isError: true, data: { code: "INVALID_INPUT", message: "category must be instructions, note, or task_progress" } };
        }
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const content = typeof args.content === "string" ? args.content.trim() : "";
        if (!title || !content) {
          return { isError: true, data: { code: "INVALID_INPUT", message: "title and content are required" } };
        }
        try {
          const meta = mem.write({
            key: typeof args.key === "string" ? args.key.trim() : undefined,
            category,
            title,
            summary: typeof args.summary === "string" ? args.summary.trim() : undefined,
            content,
            updatedBy: "chief_of_staff",
          });
          return { data: { meta } };
        } catch (error) {
          return { isError: true, data: { code: "INVALID_INPUT", message: error instanceof Error ? error.message : String(error) } };
        }
      },
    });

    gateway.registerChiefTool({
      name: "timo_memory_delete",
      description: "Delete a persistent memory entry by key.",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string", description: "Memory key to delete" },
        },
        required: ["key"],
      },
      handler: async (args) => {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) return { isError: true, data: { code: "INVALID_INPUT", message: "key is required" } };
        const deleted = mem.delete(key);
        return { data: { deleted, key } };
      },
    });
  }

  if (deps.memoryDreamer) {
    gateway.registerChiefTool({
      name: "timo_memory_dream",
      description: "Run a memory curation ('Dreaming') cycle: prune stale terminal task notes, dedupe past reports, and update recurring task patterns.",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const report = await deps.memoryDreamer!.runDreamCycle();
        return { data: report };
      },
    });
  }

  gateway.registerChiefTool({
    name: "timo_read_knowledge",
    description: "Read a registered knowledge base or docs-folder file on demand (redacted and size-capped).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path shown in the Knowledge Index" },
        maxBytes: { type: "number", description: "Optional max bytes to read (default 12288)" },
      },
      required: ["path"],
    },
    handler: async (args) => {
      const target = typeof args.path === "string" ? args.path.trim() : "";
      if (!target) return { isError: true, data: { code: "INVALID_INPUT", message: "path is required" } };
      const settings = deps.settingsStore?.load();
      const allowedRoots = [
        ...(settings?.knowledge ?? []).filter((k) => k.enabled).map((k) => resolve(k.path)),
        ...(settings?.folders ?? []).filter((f) => f.kind === "docs").map((f) => resolve(f.path)),
      ]
        .filter((r) => existsSync(r))
        .map((r) => {
          try {
            return realpathSync(r);
          } catch {
            return r;
          }
        });
      const resolvedTarget = resolve(target);
      if (!existsSync(resolvedTarget)) {
        return { isError: true, data: { code: "NOT_FOUND", message: `file not found: ${target}` } };
      }
      let realTarget: string;
      try {
        realTarget = realpathSync(resolvedTarget);
      } catch {
        return { isError: true, data: { code: "NOT_FOUND", message: `file not found: ${target}` } };
      }
      const allowed = allowedRoots.some(
        (root) => realTarget === root || realTarget.startsWith(root === "/" ? "/" : `${root}/`),
      );
      if (!allowed) {
        return { isError: true, data: { code: "PERMISSION_DENIED", message: "path is outside configured knowledge sources" } };
      }
      const st = statSync(realTarget);
      if (!st.isFile()) {
        return { isError: true, data: { code: "NOT_FOUND", message: `file not found: ${target}` } };
      }
      const cap = typeof args.maxBytes === "number" && args.maxBytes > 0 ? Math.min(32 * 1024, Math.floor(args.maxBytes)) : 12 * 1024;
      const toRead = Math.min(st.size, cap);
      const buf = Buffer.allocUnsafe(toRead);
      const fd = openSync(realTarget, "r");
      let bytesRead = 0;
      try {
        bytesRead = toRead > 0 ? readSync(fd, buf, 0, toRead, 0) : 0;
      } finally {
        closeSync(fd);
      }
      const slice = buf.subarray(0, bytesRead);
      if (slice.subarray(0, Math.min(slice.length, 512)).includes(0)) {
        return { isError: true, data: { code: "INVALID_INPUT", message: "binary file is not supported" } };
      }
      const truncated = st.size > bytesRead;
      const decoded = slice.toString("utf8").replace(/\uFFFD+$/, "");
      const safe = redactLogText(decoded);
      return { data: { path: realTarget, truncated, redacted: safe.redacted, content: safe.text } };
    },
  });

  // ---- Always-On Timers & Proactive Outbox ----

  if (deps.timerStore) {
    const timers = deps.timerStore;

    gateway.registerChiefTool({
      name: "timo_set_timer",
      description: "Schedule a one-shot follow-up timer (kind='followup', delayMinutes or runAt) or recurring schedule (kind='schedule', cronExpr or intervalMinutes).",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["followup", "schedule"] },
          name: { type: "string", description: "Short label for this timer" },
          prompt: { type: "string", description: "Exact text to deliver for a reminder or a self-contained instruction for the assistant" },
          missedRunPolicy: {
            type: "object",
            description: "On wake: skip after 1 minute, latest within graceMinutes (default 180), always catch up once regardless of delay. Default always.",
            properties: {
              strategy: { type: "string", enum: ["skip", "latest", "always"] },
              graceMinutes: { type: "integer", minimum: 1, maximum: 525600 },
            },
            required: ["strategy"],
          },
          action: { type: "string", enum: ["reminder", "assistant"], description: "reminder delivers the prompt as text, without calling a model. assistant runs the requested work at the scheduled time (default)." },
          delayMinutes: { type: "number", description: "Minutes from now (for followup)" },
          runAt: { type: "string", description: "ISO timestamp (for followup)" },
          cronExpr: { type: "string", description: "5-field cron expression e.g. '0 9 * * 1-5' (for schedule)" },
          intervalMinutes: { type: "number", description: "Repeat interval in minutes (for schedule)" },
          taskId: { type: "string", description: "Optional related Task ID" },
        },
        required: ["kind", "name", "prompt"],
      },
      handler: async (args, { session }) => {
        const kind = args.kind;
        if (kind !== "followup" && kind !== "schedule") {
          return { isError: true, data: { code: "INVALID_INPUT", message: "kind must be followup or schedule" } };
        }
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (!name || !prompt) {
          return { isError: true, data: { code: "INVALID_INPUT", message: "name and prompt are required" } };
        }
        const delayMs = typeof args.delayMinutes === "number" && args.delayMinutes > 0 ? Math.round(args.delayMinutes * 60_000) : undefined;
        const intervalMs =
          typeof args.intervalMinutes === "number" && args.intervalMinutes > 0 ? Math.round(args.intervalMinutes * 60_000) : undefined;
        try {
          const warning = deps.settingsStore?.load().notifications?.proactiveEnabled === false
            ? "后台主动唤醒已关闭。请在自动跟进中启用并保存，否则定时跟进不会执行。" : undefined;
          const timer = timers.create({
            action: parseTimerAction(args),
            missedRunPolicy: args.missedRunPolicy === undefined ? undefined : parseMissedRunPolicy(args.missedRunPolicy),
            idempotencyKey: session.idempotencyScope ? stableJson({ scope: session.idempotencyScope, args }) : undefined,
            kind,
            name,
            prompt,
            delayMs,
            nextRunAt: typeof args.runAt === "string" ? args.runAt.trim() : undefined,
            cronExpr: typeof args.cronExpr === "string" ? args.cronExpr.trim() : undefined,
            intervalMs,
            sessionId: session.sessionId ?? null,
            taskId: typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : null,
            executorId: session.executorId ?? null,
            model: session.model ?? null,
          });
          return { data: { timer, warning } };
        } catch (error) {
          return { isError: true, data: { code: "INVALID_INPUT", message: error instanceof Error ? error.message : String(error) } };
        }
      },
    });

    gateway.registerChiefTool({
      name: "timo_list_timers",
      description: "List active (and optionally done/cancelled) follow-up and schedule timers.",
      inputSchema: {
        type: "object",
        properties: {
          includeDone: { type: "boolean", description: "Include completed or cancelled timers (default false)" },
        },
      },
      handler: async (args) => {
        const list = timers.list({ includeDone: args.includeDone === true });
        return { data: { count: list.length, timers: list } };
      },
    });

    gateway.registerChiefTool({
      name: "timo_cancel_timer",
      description: "Cancel an active timer by timerId.",
      inputSchema: {
        type: "object",
        properties: { timerId: { type: "string" } },
        required: ["timerId"],
      },
      handler: async (args) => {
        const timerId = typeof args.timerId === "string" ? args.timerId.trim() : "";
        if (!timerId) return { isError: true, data: { code: "INVALID_INPUT", message: "timerId is required" } };
        return { data: { cancelled: timers.cancel(timerId), timerId } };
      },
    });

    gateway.registerChiefTool({
      name: "timo_toggle_timer",
      description: "Enable or disable a timer by timerId.",
      inputSchema: {
        type: "object",
        properties: {
          timerId: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["timerId", "enabled"],
      },
      handler: async (args) => {
        const timerId = typeof args.timerId === "string" ? args.timerId.trim() : "";
        if (!timerId || typeof args.enabled !== "boolean") {
          return { isError: true, data: { code: "INVALID_INPUT", message: "timerId and enabled (boolean) are required" } };
        }
        const updated = timers.update(timerId, { enabled: args.enabled });
        if (!updated) return { isError: true, data: { code: "NOT_FOUND", message: `timer '${timerId}' not found` } };
        return { data: { timer: updated } };
      },
    });
  }

  gateway.registerChiefTool({
    name: "timo_proactive_noop",
    description: "Explicitly end a proactive wake-up run silently when nothing needs the user's attention.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Brief internal reason for staying quiet" },
      },
    },
    handler: async (args, { session }) => {
      if (session.proactiveState) {
        session.proactiveState.noopCalled = true;
      }
      return {
        data: { status: "stay_quiet", reason: typeof args.reason === "string" ? args.reason : "no_action_needed" },
      };
    },
  });

  if (deps.messageOutbox) {
    const outbox = deps.messageOutbox;
    gateway.registerChiefTool({
      name: "timo_outbox_send",
      description: "Queue a user-facing proactive message through Timo's Message Outbox (respects quiet hours, digest pacing, and deduplication).",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string" },
          urgency: { type: "string", enum: ["low", "normal", "urgent"] },
          dedupeKey: { type: "string" },
          taskId: { type: "string" },
        },
        required: ["title", "body"],
      },
      handler: async (args, { session }) => {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!title || !body) {
          return { isError: true, data: { code: "INVALID_INPUT", message: "title and body are required" } };
        }
        const urgency: OutboxUrgency =
          args.urgency === "low" || args.urgency === "urgent" ? args.urgency : "normal";
        const timerEventId = session.proactiveState && session.idempotencyScope?.startsWith("timer:")
          ? session.idempotencyScope.slice(6) : undefined;
        if (timerEventId && (!deps.timerStore?.canReport(timerEventId, session.sessionId) ||
          deps.settingsStore?.load().notifications?.proactiveEnabled === false)) {
          return { isError: true, data: { code: "TIMER_STOPPED", message: "本次跟进已结束，不能再发送消息。" } };
        }
        const res = outbox.enqueue({
          timerEventId,
          targetSessionId: session.sessionId ?? null,
          taskId: typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : null,
          category: timerEventId ? "timer_report" : "proactive_update",
          urgency: timerEventId ? "normal" : urgency,
          dedupeKey: timerEventId ? `event-message:timer:${timerEventId}` : session.idempotencyScope
            ? `event-message:${sha256Hex(Buffer.from(stableJson({ scope: session.idempotencyScope, args })))}`
            : typeof args.dedupeKey === "string" ? args.dedupeKey.trim() : null,
          title,
          body,
        });
        if (session.proactiveState) {
          session.proactiveState.outboxIds.push(res.message.outboxId);
        }
        return { data: res };
      },
    });
  }
}

function resolveTaskId(service: TaskService, idOrPrefix: string): string | null {
  try {
    service.getTask(idOrPrefix);
    return idOrPrefix;
  } catch {
    const tasks = service.listTasks(200, undefined, { archived: "all" });
    const matches = tasks.filter((t) => t.taskId.startsWith(idOrPrefix));
    return matches.length === 1 ? matches[0]!.taskId : null;
  }
}
