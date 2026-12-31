import { existsSync } from "node:fs";
import { join } from "node:path";
import { AuthorizationEvaluator } from "../auth/evaluator.js";
import type { StandingPolicy } from "../auth/policy.js";
import { enterpriseGitCredentialKeys, resolveEnterpriseGitConnection } from "../platform/adapter.js";
import type { ExecutorRegistry } from "../adapters/execution.js";
import type { CapabilityMcpGateway } from "../gateway/mcp-gateway.js";
import type { SettingsStore, TimoUserSettings } from "../settings.js";
import type { SkillRecord, SkillRegistry } from "../skills/registry.js";
import type { CapabilityEntry, CapabilitySnapshot, DispatchCapabilityId, ExternalCapabilityId } from "./types.js";

export const externalCapabilityIds = ["pull_request", "live_logs", "deploy_prod"] as const satisfies readonly ExternalCapabilityId[];

type DispatchIssue = {
  code: "executor_unavailable" | "capability_unavailable" | "git_target_required" | "credentials_missing" | "policy_denied";
  message: string;
};

export class CapabilityDispatchError extends Error {
  override readonly name = "CapabilityDispatchError";
  constructor(readonly issue: DispatchIssue) {
    super(issue.message);
  }
}

const dispatchActions = {
  chat: { label: "主对话", detail: "问答、讨论、查询进度与待办。" },
  review: { label: "后台只读分析", detail: "交办资料调研、方案比较或代码评审，完成后返回报告。" },
  repo_delivery: { label: "Git 仓库交付", detail: "在选定仓库的 worktree 中修改，按任务验收计划交付。" },
  sse_log: { label: "SSE 日志诊断", detail: "提交日志文本，诊断断连并核对日志引用。" },
} satisfies Record<DispatchCapabilityId, { label: string; detail: string }>;

/** Local preflight only. Probes and stored credentials never prove remote access. */
export class CapabilityInventory {
  constructor(
    private readonly deps: {
      settingsStore: SettingsStore;
      skillRegistry: SkillRegistry;
      executors: ExecutorRegistry;
      gateway: CapabilityMcpGateway;
      policy: StandingPolicy;
    },
  ) {}

  snapshot(input: {
    executorId?: string;
    settings?: TimoUserSettings;
    skills?: SkillRecord[];
  } = {}): CapabilitySnapshot {
    const settings = input.settings ?? this.deps.settingsStore.load();
    const skills = input.skills ?? this.deps.skillRegistry.list(settings);
    const executorId = input.executorId ?? settings.assistant.defaultExecutor;
    const gitFolders = (settings.folders ?? []).filter((folder) => folder.kind !== "docs" && hasGitCheckout(folder.path));
    const repoPaths = gitFolders.map((folder) => folder.path);
    const evaluator = new AuthorizationEvaluator(this.deps.policy);
    const gitWorkspaces = gitFolders.map(({ id, name }) => ({
      id, name,
      pullRequestPolicy: evaluator.classify({ action: "open_pull_request", environment: "dev", resource: name }).kind,
    }));
    const knowledgePaths = [
      ...settings.knowledge.filter((source) => source.enabled).map((source) => source.path),
      ...(settings.folders ?? []).filter((folder) => folder.kind === "docs").map((folder) => folder.path),
    ];
    const knowledgeCount = new Set(knowledgePaths.map((path) => path.replace(/\/+$/, ""))).size;
    const enabledSkillCount = skills.filter((skill) => skill.enabled).length;
    const credentials = new Set(this.deps.settingsStore.listCredentialStatuses().filter((status) => status.configured).map((status) => status.key));
    const connections = settings.connections.map(({ id, name, kind, credentialKey }): CapabilitySnapshot["connections"][number] => {
      switch (kind) {
        case "github":
          return { id, name, kind, state: "native_auth" };
        case "enterprise_git":
        case "gitlab":
          return {
            id, name, kind,
            state: enterpriseGitCredentialKeys(credentialKey).some((key) => credentials.has(key))
              ? "credentials_present" : "credentials_missing",
          };
        case "service_registry":
          return { id, name, kind, state: "context_only" };
        case "diagnostic_cli":
          return { id, name, kind, state: "native_auth" };
        case "log_service":
          return { id, name, kind, state: "unsupported" };
      }
    });

    const actions: CapabilityEntry[] = (Object.keys(dispatchActions) as DispatchCapabilityId[]).map((id) => {
      const issue = this.dispatchIssue(id, executorId, repoPaths);
      if (!issue) return { id, status: "ready", ...dispatchActions[id] };
      return {
        id,
        label: dispatchActions[id].label,
        status: issue.code === "capability_unavailable" ? "unavailable" : "needs_setup",
        detail: issue.code === "git_target_required"
          ? "添加 Git 工作区，或在输入框指定本地 Git 仓库。"
          : issue.message,
        ...(issue.code === "git_target_required" ? { settingsSection: "folders" }
          : issue.code === "executor_unavailable" ? { settingsSection: "assistant" } : {}),
      };
    });

    const prTool = this.hasExternalTool("pull_request", settings);
    const logsTool = this.hasExternalTool("live_logs", settings);
    const diagConnectors = settings.connections.filter((c) => c.kind === "diagnostic_cli" && c.command && c.allowedSubcommands?.length);
    const delivery = actions.find((action) => action.id === "repo_delivery")!;
    actions.push(
      {
        id: "pull_request", label: "提交 PR / MR",
        status: prTool ? (delivery.status === "ready" ? "conditional" : "needs_setup") : "unavailable",
        detail: !prTool ? "当前服务没有注册 PR / MR 提交工具。"
          : delivery.status !== "ready" ? delivery.detail
          : "按目标仓库核对平台连接与账号，并按当前策略取得提交授权。连接或凭据记录不代表已获授权。",
        ...(prTool ? { settingsSection: delivery.settingsSection ?? "connections" } : {}),
      },
      {
        id: "live_logs", label: "查询外部日志", status: logsTool ? "conditional" : "unavailable",
        detail: logsTool
          ? diagConnectors.length > 0
            ? `已接入受控只读诊断连接器（${diagConnectors.map((c) => `${c.name}[${c.environment ?? "staging"}]`).join("、")}），可通过后台分析任务按授权查询。`
            : "按日志目标、环境和当前任务授权核实。"
          : "当前服务没有可用的日志连接器。可以在设置中配置受控只读诊断 CLI，或提交已脱敏的 SSE 日志做本地诊断。",
        settingsSection: "connections",
      },
      { id: "deploy_prod", label: "生产发布", status: "unavailable", detail: "当前服务没有生产发布连接器。" },
    );

    return {
      executorId, actions, gitWorkspaces, knowledgeCount, enabledSkillCount, connections,
      readyExecutorIds: this.deps.executors.snapshot().filter((executor) => executor.available).map((executor) => executor.id),
    };
  }

  /** Shared by the inventory and user-facing dispatch entry points before any Task is created. */
  dispatchIssue(id: DispatchCapabilityId, executorId: string, repoPaths: readonly string[] = []): DispatchIssue | null {
    if (id === "review" && !this.deps.gateway.listChiefToolNames().includes("timo_delegate_task")) {
      return { code: "capability_unavailable", message: "当前服务没有可用的后台分析派发工具。" };
    }
    const executor = this.deps.executors.snapshot().find((candidate) => candidate.id === executorId);
    if (!executor?.available) {
      return { code: "executor_unavailable", message: `执行器 ${executorId} 未就绪，请在设置中检查或选择可用执行器。` };
    }
    if (id === "repo_delivery" && (repoPaths.length === 0 || repoPaths.some((path) => !hasGitCheckout(path)))) {
      return { code: "git_target_required", message: "仓库交付需要指定存在的 Git 工作区。" };
    }
    return null;
  }

  /** Checks declared requirements. Approval remains on the task grant path. */
  externalIssue(
    requirements: readonly ExternalCapabilityId[],
    mode: "repo_delivery" | "review",
    repoNames: readonly string[],
    settings: TimoUserSettings,
  ): DispatchIssue | null {
    for (const id of requirements) {
      if (!this.hasExternalTool(id, settings)) {
        return { code: "capability_unavailable", message: `当前服务未接入能力 ${id}。` };
      }
      if (id !== "pull_request") continue;
      if (mode !== "repo_delivery") {
        return { code: "git_target_required", message: "提交 PR / MR 需要仓库交付任务。" };
      }
      const configured = new Set(this.deps.settingsStore.listCredentialStatuses().filter((status) => status.configured).map((status) => status.key));
      const evaluator = new AuthorizationEvaluator(this.deps.policy);
      for (const name of repoNames) {
        const connection = resolveEnterpriseGitConnection(settings, name);
        if (connection && !enterpriseGitCredentialKeys(connection.credentialKey).some((key) => configured.has(key))) {
          return { code: "credentials_missing", message: `仓库 ${name} 使用的连接「${connection.name}」缺少凭据。` };
        }
        if (evaluator.classify({ action: "open_pull_request", environment: "dev", resource: name }).kind === "deny") {
          return { code: "policy_denied", message: `当前常设策略未委派仓库 ${name} 的开发环境 PR / MR 提交。` };
        }
      }
    }
    return null;
  }

  private hasExternalTool(id: ExternalCapabilityId, settings?: TimoUserSettings): boolean {
    // Production deployment remains reserved until a real connector exists.
    if (id === "deploy_prod") return false;
    if (id === "pull_request") return this.deps.gateway.hasWorkerTool("timo_create_or_update_mr");
    if (this.deps.gateway.hasWorkerTool("timo_read_logs")) return true;
    const activeSettings = settings ?? this.deps.settingsStore.load();
    return this.deps.gateway.hasWorkerTool("timo_run_diagnostic") &&
      activeSettings.connections.some((c) => c.kind === "diagnostic_cli" && Boolean(c.command) && Boolean(c.allowedSubcommands?.length));
  }
}

function hasGitCheckout(path: string): boolean {
  return existsSync(join(path, ".git"));
}
