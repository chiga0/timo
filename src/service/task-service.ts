import { TaskCoordinator } from "./task-coordinator.js";
import type { Database } from "../store/database.js";
import { Database as DatabaseClass } from "../store/database.js";
import { migrate } from "../store/migrations.js";
import {
  TaskStore,
  RequestConflictError,
  canStop,
  isTerminal,
  type BriefRequirements,
  type TaskResult,
  type TaskRow,
  type TaskStatus,
  type WaitingReason,
} from "../store/tasks.js";
import { ArtifactStore } from "../store/artifacts.js";
import { analyzeLog, verifyCandidate as verifyCandidateSync, SSE_VERIFIER_VERSION, type Finding } from "../sse/contract.js";
import { sha256Hex, newId, toIso, stableJson } from "../util.js";
import { ensureHome } from "../home.js";
import { TypedEventBus } from "../events/bus.js";
import { TransitionWriter, JOB_DISPATCH, JOB_POLL_CI } from "../events/writer.js";
import type { ServiceConfig, CreateTaskRequest, CreateTaskResponse, GetTaskResponse, RepoDeliveryState, TaskKind } from "../config.js";
import { AuthorizationEvaluator } from "../auth/evaluator.js";
import { DEFAULT_POLICY, describePolicy, type LoadedPolicy, type StandingPolicy } from "../auth/policy.js";
import { Inbox, type InboxItem } from "../auth/inbox.js";
import { ProposalStore, ProposalConflictError, type Proposal, type ProposalChange } from "../auth/proposals.js";
import { DeferredCallStore, type DeferredCallRecord } from "../auth/deferred.js";
import { taskProgress, type TaskProgressSummary } from "./task-progress.js";
import type { EventInboxStore } from "../always-on/event-inbox.js";
import {
  VerifierRegistry,
  computeRepoCandidateDigest,
  type PipelineOutcome,
  type VerificationFinding,
  type VerificationPlan,
} from "../verify/pipeline.js";
import type { HandoffCapsule } from "../workspace/handoff.js";
import { executeHandoffTask } from "./task-handoff.js";
import type { WorkspaceManager } from "../workspace/manager.js";
import { computeAggregateMetrics, computeTaskMetrics, type AggregateEfficiencyMetrics, type TaskEfficiencyMetrics } from "../metrics/efficiency.js";
import { basename } from "node:path";

export class TaskNotFoundError extends Error {
  override readonly name = "TaskNotFoundError";
}

/** Input shorter or larger than the contract goes to `invalid_input` (exit 2). */
export class InvalidInputError extends Error {
  override readonly name = "InvalidInputError";
}

export interface TaskServiceDeps {
  db: Database;
  store: TaskStore;
  artifacts: ArtifactStore;
  config: ServiceConfig;
  writer: TransitionWriter;
  /** Loaded standing policy; defaults apply when no file is present. */
  policy?: LoadedPolicy;
  /** Declarative verification registry; defaults to built-in plugins. */
  verifiers?: VerifierRegistry;
  now?: () => Date;
}

/**
 * Business entry point shared by the CLI server and any future assistant
 * entry. It never talks to T3; the background runner does, under the same
 * store so that state transitions stay single-writer. Every transition goes
 * through `TransitionWriter`, so the event ledger, the projection and the
 * follow-up jobs commit together and broadcast only after commit.
 */
export class TaskService {
  readonly coordinator: TaskCoordinator;
  private readonly db: Database;
  private readonly store: TaskStore;
  private readonly artifacts: ArtifactStore;
  private readonly writer: TransitionWriter;
  private readonly now: () => Date;
  private readonly loadedPolicy: LoadedPolicy;
  private readonly evaluator: AuthorizationEvaluator;
  private readonly proposalStore: ProposalStore;
  private readonly inboxStore: Inbox;
  private readonly deferredCalls: DeferredCallStore;
  private eventInbox: EventInboxStore | null = null;
  private readonly verifierRegistry: VerifierRegistry;

  constructor(private readonly deps: TaskServiceDeps) {
    this.db = deps.db;
    this.coordinator = new TaskCoordinator({ ...deps, service: this });
    this.store = deps.store;
    this.artifacts = deps.artifacts;
    this.writer = deps.writer;
    this.now = deps.now ?? (() => new Date());
    this.loadedPolicy = deps.policy ?? { policy: DEFAULT_POLICY, source: "default" };
    this.evaluator = new AuthorizationEvaluator(this.loadedPolicy.policy);
    this.proposalStore = new ProposalStore(this.db);
    this.inboxStore = new Inbox(this.db);
    this.deferredCalls = new DeferredCallStore(this.db);
    this.verifierRegistry = deps.verifiers ?? new VerifierRegistry();
  }

  static open(
    config: ServiceConfig,
    options: {
      now?: () => Date;
      dbPath?: string;
      bus?: TypedEventBus;
      onEventError?: (error: unknown) => void;
      policy?: LoadedPolicy;
    } = {},
  ): { service: TaskService; db: Database; bus: TypedEventBus; writer: TransitionWriter } {
    ensureHome(config.home);
    const dbPath = options.dbPath ?? config.databasePath;
    const db = new DatabaseClass(dbPath);
    migrate(db);
    const store = new TaskStore(db);
    const artifacts = ArtifactStore.create(config.home);
    const bus = options.bus ?? new TypedEventBus();
    const writer = new TransitionWriter(db, bus, options.onEventError);
    const service = new TaskService({ db, store, artifacts, config, writer, now: options.now, policy: options.policy });
    service.attachInbox(bus);
    return { service, db, bus, writer };
  }

  /** Attaches the durable EventInboxStore for deferred call resolution audit events. */
  attachEventInbox(inbox: EventInboxStore): void {
    this.eventInbox = inbox;
  }

  /**
   * Builds the attention-firewall projection and subscribes it to the bus. The
   * inbox only ever sees committed events (the bus publishes after commit), and
   * it ignores everything outside the three permitted event classes.
   */
  private attachInbox(bus: TypedEventBus): void {
    bus.on("*", (event) => {
      if (this.coordinator.parentOf(event.taskId)) return;
      // Resolve a stale card before projecting: a completed task clears its
      // "needs decision" card instead of leaving both on screen.
      if (event.type === "task_completed" || event.type === "task_failed" || event.type === "task_stopped") {
        this.inboxStore.resolve(event.taskId, "decision_required");
      }
      if (event.type === "task_completed" || event.type === "task_stopped") {
        this.inboxStore.resolve(event.taskId, "task_blocked_final");
      }
      this.inboxStore.project(event);
    });
  }

  /** Read access to the attention-firewall inbox. */
  get inbox() {
    return this.inboxStore;
  }

  /** Current policy plus where it came from, for the auth-health panel. */
  policySnapshot(): {
    source: string;
    summary: string;
    warning?: string;
    policy: StandingPolicy;
  } {
    return {
      source: this.loadedPolicy.source,
      summary: describePolicy(this.loadedPolicy.policy),
      policy: this.loadedPolicy.policy,
      ...(this.loadedPolicy.warning ? { warning: this.loadedPolicy.warning } : {}),
    };
  }

  /** Read access to the ledger for SSE replay and tests. */
  get ledger() {
    return this.writer.ledger;
  }

  get outbox() {
    return this.writer.outbox;
  }

  get verifiers(): VerifierRegistry {
    return this.verifierRegistry;
  }

  get standingPolicy(): StandingPolicy {
    return this.loadedPolicy.policy;
  }

  /** Read-only view of the task's current grants & execution generation (for Capability MCP Gateway). */
  getTaskView(taskId: string) {
    return this.store.view(taskId);
  }

  close(): void {
    this.db.close();
  }

  /** 外部回执未确认时，任何模型结论或本地测试通过都不能宣告完成。 */
  blockUnresolvedEffects(taskId: string): boolean {
    const unresolved = this.store.listOperations(taskId).filter((op) => op.kind !== "dispatch" && (op.status === "unknown" || op.status === "in_flight"));
    if (!unresolved.length) return false;
    const task = this.store.get(taskId);
    if (!task || isTerminal(task.status) || task.status === "stopping") return true;
    if (task.waitingReason === "effect_unknown" && this.inboxStore.get(taskId, "task_blocked_final")) return true;
    const now = toIso(this.now());
    this.writer.commit({
      taskId, type: "task_waiting", payload: { waitingReason: "effect_unknown", operations: unresolved.map((op) => op.operationId) },
      options: { idempotencyKey: `external-unknown:g${this.store.executionFor(taskId)?.generation ?? 1}:${unresolved[0]!.operationId}`, now },
      project: () => {
        this.store.setStatus(taskId, "waiting", "effect_unknown", now);
        this.inboxStore.upsert({ taskId, decisionKey: "task_blocked_final", title: "外部操作结果待核查",
          summary: "外部操作回执未确认，已暂停自动重发。请先核查平台真实结果，再继续处理。", options: ["核查平台结果", "停止任务"], now });
      },
    });
    return true;
  }

  resumeAfterEffectResolution(taskId: string): void {
    const task = this.store.get(taskId);
    if (!task || task.status !== "waiting" || task.waitingReason !== "effect_unknown" || this.blockUnresolvedEffects(taskId)) return;
    const now = toIso(this.now());
    this.writer.commit({ taskId, type: "run_observed", payload: { retry: { externalReconciled: true } },
      options: { idempotencyKey: `external-resolved:${now}`, now },
      project: () => { this.store.setStatus(taskId, "running", null, now); this.inboxStore.resolve(taskId, "task_blocked_final", now); },
    });
  }

  /**
   * Accepts a task and freezes its input. Supports both legacy zero-repo SSE
   * log diagnosis (`sse_log`) and multi-repo delivery (`repo_delivery`).
   * Dedupes on `requestId`: identical payload returns the original task,
   * different payload conflicts.
   */
  createReview(request: CreateTaskRequest, steps: unknown, check?: (executorId: string) => void) {
    if (steps === undefined) return this.createTask(request);
    if (request.kind !== "review" || !Array.isArray(steps)) throw new InvalidInputError("协作步骤仅适用于只读分析");
    for (const step of steps) {
      if (!step || typeof step !== "object" || (step.executorId !== undefined && typeof step.executorId !== "string")) {
        throw new InvalidInputError("无效的协作步骤");
      }
      check?.(step.executorId?.trim() || request.executorId || "qwen-code");
    }
    return this.coordinator.create(request, steps);
  }

  createTask(request: CreateTaskRequest, internalReviewParent = false): CreateTaskResponse & { reused: boolean } {
    const requestId = request.requestId.trim();
    if (requestId === "" || requestId.length > 200 || /[\r\n]/.test(requestId)) {
      throw new InvalidInputError("--request-id must be a non-empty single-line string of at most 200 characters");
    }

    const kind: TaskKind =
      request.kind === "assistant_chat"
        ? "assistant_chat"
        : request.kind === "review"
          ? "review"
          : request.kind === "repo_delivery" || (request.repos && request.repos.length > 0)
            ? "repo_delivery"
            : "sse_log";
    if (kind === "assistant_chat" || kind === "review") {
      return this.createConversationalOrReviewTask(requestId, request, kind, internalReviewParent);
    }
    if (kind === "repo_delivery") {
      return this.createRepoDeliveryTask(requestId, request);
    }

    const input = request.log;
    if (!input) throw new InvalidInputError("log input is required for sse_log tasks");
    if (input.byteLength > 32 * 1024) throw new InvalidInputError("log input exceeds 32 KiB");
    if (!isValidUtf8(input)) throw new InvalidInputError("log input is not valid UTF-8");

    const inputDigest = sha256Hex(input);
    const requestText = request.requestText?.trim() ?? "";
    const requestDigest = sha256Hex(Buffer.from(stableJson({ requestId, inputDigest, requestText }), "utf8"));

    const existing = this.store.findByRequestId(requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new RequestConflictError(`request id ${requestId} was already used with different content`);
      }
      return { taskId: existing.taskId, status: existing.status, reused: true };
    }

    const analysis = analyzeLog(new TextDecoder("utf-8").decode(input));
    const artifact = this.artifacts.put(input);
    if (artifact.digest !== inputDigest) throw new Error("artifact digest mismatch");

    const now = toIso(this.now());
    const taskId = newId();
    const verificationPlan: VerificationPlan = request.verificationPlan ?? {
      version: SSE_VERIFIER_VERSION,
      steps: [{ type: "log_citation", name: "sse-v1" }],
    };
    const { task } = this.store.createTask({
      taskId,
      kind: "sse_log",
      executorId: request.executorId ?? null,
      requestId,
      requestDigest,
      inputDigest,
      artifactPath: artifact.path,
      requestText,
      brief: {
        goal: "核对冻结 SSE 日志中的断连与恢复证据",
        must: ["提交 inputDigest 与冻结输入一致的候选", "事故逐项列出连接 ID、断连行号和恢复行号", "结论与日志事实相符"],
        mustNot: ["修改外部系统或原始日志", "编造行号或恢复记录"],
        evidence: ["原始日志第 1 行起的逐行事实", `验证器 ${SSE_VERIFIER_VERSION} 的确定性重算`],
      },
      grants: [
        { action: "read_log", resource: `artifact:${inputDigest}`, environment: null, identity: null, expiresAt: null },
        { action: "dispatch_analysis", resource: "t3:thread", environment: null, identity: "task-executor", expiresAt: null },
        ...(request.grants ?? []).map((g) => ({
          action: g.action,
          resource: g.resource,
          environment: g.environment ?? null,
          identity: g.identity ?? null,
          expiresAt: g.expiresAt ?? null,
        })),
      ],
      verificationPlan,
      maxRepairRounds: request.maxRepairRounds ?? 0,
      environment: request.executorId ?? "t3-mcp",
      providerInstanceId: "pending",
      model: request.model ?? "pending",
      now,
    });

    // TASK_CREATED carries the dispatch job, so a crash right here still leaves
    // the intent durable and a new process resumes from the outbox.
    this.writer.commit({
      taskId,
      type: "task_created",
      payload: { inputDigest, requestId, artifactPath: artifact.path, kind: "sse_log" },
      options: {
        idempotencyKey: "created",
        now,
        enqueue: input.byteLength === 0 || analysis.ok === false ? [] : [{ kind: JOB_DISPATCH, dedupeKey: "initial" }],
      },
    });

    if (!analysis.ok) {
      // Incomplete input is never dispatched: only `unknown` is accepted.
      this.writer.commit({
        taskId,
        type: "task_waiting",
        payload: { waitingReason: "input_incomplete", reason: analysis.reason, line: analysis.line },
        options: { idempotencyKey: "waiting:input_incomplete:1", now },
        project: () => {
          this.store.recordCandidate({
            taskId,
            taskRunId: "none",
            briefVersion: 1,
            candidate: { inputDigest, verdict: "unknown", incidents: [] },
            candidateDigest: sha256Hex(Buffer.from(stableJson({ inputDigest, verdict: "unknown", incidents: [] }), "utf8")),
            verification: { result: "incomplete", verifierVersion: SSE_VERIFIER_VERSION, findings: [{ code: "input_incomplete", detail: `${analysis.reason}${analysis.line === null ? "" : ` (line ${analysis.line})`}` }], environment: "local" },
            now,
          });
          this.store.setStatus(taskId, "waiting", "input_incomplete", now);
          this.store.setOperationStatus(`${taskId}:dispatch`, "done", { skipped: "input_incomplete" }, now);
          this.store.enqueueNotification(taskId, "task_waiting", { waitingReason: "input_incomplete" }, now);
        },
      });
    }
    void task;
    return { taskId, status: this.store.get(taskId)!.status, reused: false };
  }

  private createRepoDeliveryTask(requestId: string, request: CreateTaskRequest): CreateTaskResponse & { reused: boolean } {
    const repos = request.repos ?? [];
    if (repos.length === 0) {
      throw new InvalidInputError("repo_delivery tasks require at least one repo");
    }
    const requestText = request.requestText?.trim() ?? "";
    if (requestText === "") {
      throw new InvalidInputError("repo_delivery tasks require a non-empty requestText");
    }
    const normalizedRepos: RepoDeliveryState[] = repos.map((repo) => {
      if (!repo.sourcePath?.trim() || !repo.baseRef?.trim()) {
        throw new InvalidInputError("each repo must specify sourcePath and baseRef");
      }
      return {
        name: repo.name?.trim() || basename(repo.sourcePath),
        sourcePath: repo.sourcePath,
        baseRef: repo.baseRef,
        ...(repo.branch?.trim() ? { branch: repo.branch.trim() } : {}),
        ...(repo.workspaceMode ? { workspaceMode: repo.workspaceMode } : {}),
      };
    });
    const verificationPlan: VerificationPlan = request.verificationPlan ?? {
      version: "pipeline-v1",
      steps: [{ type: "command_check", name: "default-check", command: "npm test" }],
    };
    const defaultExecutor = request.executorId ?? "qwen-code";
    const specBytes = Buffer.from(
      stableJson({
        kind: "repo_delivery",
        requestText,
        executorId: defaultExecutor,
        repos: normalizedRepos,
        verificationPlan,
      }),
      "utf8",
    );
    const inputDigest = sha256Hex(specBytes);
    const requestDigest = sha256Hex(Buffer.from(stableJson({ requestId, inputDigest, requestText }), "utf8"));

    const existing = this.store.findByRequestId(requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new RequestConflictError(`request id ${requestId} was already used with different content`);
      }
      return { taskId: existing.taskId, status: existing.status, reused: true };
    }

    const artifact = this.artifacts.put(new Uint8Array(specBytes));
    const now = toIso(this.now());
    const taskId = newId();
    const maxRepairRounds =
      typeof request.maxRepairRounds === "number" && Number.isInteger(request.maxRepairRounds) && request.maxRepairRounds >= 0
        ? Math.min(request.maxRepairRounds, this.loadedPolicy.policy.budget.maxAttempts)
        : 2;

    this.store.createTask({
      taskId,
      kind: "repo_delivery",
      executorId: defaultExecutor,
      requestId,
      requestDigest,
      inputDigest,
      artifactPath: artifact.path,
      requestText,
      brief: {
        goal: requestText,
        must: ["在独立 worktree 中完成修改并提交候选 commit", "通过声明式独立验收管线且绑定精确候选 SHA"],
        mustNot: [
          "禁止生产发布（deploy_prod）",
          "禁止修改原仓库工作目录",
          "禁止写入、修改或临时改动 worktree 之外的任何本机文件或用户目录（如 ~/.timo、~/.codex、~/.qwen、~/.claude 等），一切测试与验证必须在临时目录（mkdtemp）中进行",
          "禁止在代码、测试或文档中写入内部非公开平台代号、真实凭证或本机绝对路径",
          "禁止绕过独立验收自报通过",
        ],
        evidence: verificationPlan.steps.map((step) => `${step.type}:${step.name ?? ("repo" in step ? step.repo ?? "all" : "check")}`),
      },
      grants: [
        { action: "read_worktree", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null },
        { action: "write_worktree", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null },
        { action: "run_local_tests", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null },
        { action: "read_ci_status", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null },
        ...(request.grants ?? []).map((g) => ({
          action: g.action,
          resource: g.resource,
          environment: g.environment ?? null,
          identity: g.identity ?? null,
          expiresAt: g.expiresAt ?? null,
        })),
      ],
      repos: normalizedRepos,
      verificationPlan,
      maxRepairRounds,
      environment: defaultExecutor,
      providerInstanceId: defaultExecutor,
      model: request.model ?? "default",
      now,
    });

    this.writer.commit({
      taskId,
      type: "task_created",
      payload: {
        kind: "repo_delivery",
        inputDigest,
        requestId,
        executorId: defaultExecutor,
        repos: normalizedRepos.map((r) => ({ name: r.name, baseRef: r.baseRef })),
      },
      options: {
        idempotencyKey: "created",
        now,
        enqueue: [{ kind: JOB_DISPATCH, dedupeKey: "initial" }],
      },
    });

    return { taskId, status: this.store.get(taskId)!.status, reused: false };
  }

  private createConversationalOrReviewTask(
    requestId: string,
    request: CreateTaskRequest,
    kind: "assistant_chat" | "review",
    internalReviewParent: boolean,
  ): CreateTaskResponse & { reused: boolean } {
    const requestText = request.requestText?.trim() ?? "";
    if (requestText === "") {
      throw new InvalidInputError(`${kind} tasks require a non-empty requestText`);
    }
    const defaultExecutor = request.executorId ?? "qwen-code";
    const normalizedRepos: RepoDeliveryState[] = (request.repos ?? [])
      .filter((r) => Boolean(r.sourcePath?.trim()))
      .map((repo) => ({
        name: repo.name?.trim() || basename(repo.sourcePath),
        sourcePath: repo.sourcePath,
        baseRef: repo.baseRef?.trim() || "HEAD",
      }));
    const specBytes = Buffer.from(
      stableJson({ kind, requestText, ...(internalReviewParent ? { coordinated: true } : {}), executorId: defaultExecutor, ...(normalizedRepos.length > 0 ? { repos: normalizedRepos } : {}) }),
      "utf8",
    );
    const inputDigest = sha256Hex(specBytes);
    const requestDigest = sha256Hex(Buffer.from(stableJson({ requestId, inputDigest, requestText }), "utf8"));

    const existing = this.store.findByRequestId(requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new RequestConflictError(`request id ${requestId} was already used with different content`);
      }
      return { taskId: existing.taskId, status: existing.status, reused: true };
    }

    const artifact = this.artifacts.put(new Uint8Array(specBytes));
    const now = toIso(this.now());
    const taskId = newId();

    const brief =
      kind === "review"
        ? {
            goal: requestText,
            must: [
              "围绕任务目标开展只读分析，基于实际可用的资料输出结构化 Markdown 结论",
              "给出结论和可核对的依据，明确未验证事项与资料缺口",
            ],
            mustNot: [
              "禁止修改源资料、原工作目录或通过外部服务写入",
              "禁止写入、修改或临时改动用户主目录文件（如 ~/.timo、~/.codex、~/.qwen、~/.claude 等）",
              "禁止生产发布（deploy_prod）",
            ],
            evidence: [],
          }
        : {
            goal: requestText,
            must: ["直接、简洁地回答用户的问题或说明下一步需要确认的信息"],
            mustNot: ["禁止未经明确指示擅自修改任何代码仓库或执行生产操作"],
            evidence: [],
          };

    this.store.createTask({
      taskId,
      kind,
      executorId: defaultExecutor,
      requestId,
      requestDigest,
      inputDigest,
      artifactPath: artifact.path,
      requestText,
      brief,
      grants: [
        { action: "read_worktree", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null },
        ...(kind === "review"
          ? [{ action: "run_local_tests", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null }]
          : [{ action: "write_worktree", resource: "*", environment: "dev", identity: "task-executor", expiresAt: null }]),
      ],
      repos: normalizedRepos,
      verificationPlan: null,
      maxRepairRounds: 0,
      environment: defaultExecutor,
      providerInstanceId: defaultExecutor,
      model: request.model ?? "default",
      now,
    });

    this.writer.commit({
      taskId,
      type: "task_created",
      payload: {
        kind,
        inputDigest,
        requestId,
        executorId: defaultExecutor,
        repos: normalizedRepos.map((r) => ({ name: r.name, baseRef: r.baseRef })),
      },
      options: {
        idempotencyKey: "created",
        now,
        enqueue: [{ kind: JOB_DISPATCH, dedupeKey: "initial" }],
      },
    });

    return { taskId, status: this.store.get(taskId)!.status, reused: false };
  }

  /** Completes a zero-repo `assistant_chat` task with the executor's reply text. */
  completeAssistantChat(
    taskId: string,
    taskRunId: string,
    assistantText: string,
    expectedGeneration?: number,
  ): { status: string } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (isTerminal(view.task.status) || view.task.status === "stopping") {
      return { status: "ignored_after_stop" };
    }
    const currentGen = view.execution?.generation ?? 1;
    if (expectedGeneration !== undefined && expectedGeneration !== currentGen) {
      return { status: "ignored_stale_generation" };
    }
    if (view.task.runId !== null && view.task.runId !== taskRunId) return { status: "ignored_stale_run" };
    if (view.task.waitingReason === "clarification") return { status: "ignored_pending_clarification" };
    if (this.blockUnresolvedEffects(taskId)) return { status: "blocked_effect_unknown" };
    const now = toIso(this.now());
    const reply = assistantText.trim() || "已完成处理。";
    const seal = {
      verdict: "answered",
      assistantText: reply,
      verifierVersion: "assistant-chat-v1",
      inputDigest: view.task.inputDigest,
    };
    this.writer.commit({
      taskId,
      type: "task_completed",
      payload: { result: seal, runId: taskRunId },
      options: { idempotencyKey: `chat-completed:${taskRunId}`, now },
      project: () => {
        this.store.setResult(taskId, seal as unknown as TaskResult, now);
        this.store.setStatus(taskId, "completed", null, now);
        this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "completed", runId: taskRunId }, now);
        this.store.enqueueNotification(taskId, "task_completed", seal, now);
      },
    });
    return { status: "completed" };
  }

  private assertStandalone(taskId: string): void {
    if (this.coordinator.isMember(taskId)) throw new TaskConflictError("invalid_state", "协作计划已固定，请在总任务中停止或重新交办。");
  }

  private reviewSummary(taskId: string, details = true) {
    const progress = taskProgress(this.store, taskId);
    const steps = this.coordinator.children(taskId);
    if (!steps.length) return { progress };
    const reviewSteps = steps.map(step => ({
      ...step, question: this.pendingQuestion(step.taskId),
      report: details && step.status === "completed" ? this.store.get(step.taskId)?.result?.assistantText : undefined,
    }));
    if (this.store.get(taskId)?.waitingReason === "coordinating") {
      const count = steps.filter(s => s.status === "completed").length;
      progress.completed = `已完成 ${count}/${steps.length} 项分析`;
      progress.needsUser = reviewSteps.some(s => s.question);
      progress.current = progress.needsUser ? "需要你补充信息" : `协作分析中 · ${progress.completed}`;
      progress.next = progress.needsUser ? "在下方回答问题后继续" : "各项分析完成后，将在这里汇总报告";
    }
    return { coordinated: true, progress, ...(details ? { reviewSteps } : {}) };
  }

  private pendingQuestion(taskId: string) {
    if (this.store.get(taskId)?.waitingReason !== "clarification") return undefined;
    return this.store.getEvidence<{ id: string; text: string }>(taskId, "reviewQuestion");
  }

  askCoordinator(taskId: string, question: string, needsDecision: boolean) {
    const parentId = this.coordinator.parentOf(taskId);
    const parent = parentId && this.store.view(parentId);
    const child = this.store.get(taskId);
    if (!parent || parent.task.waitingReason !== "coordinating" || child?.status !== "running") {
      throw new TaskConflictError("invalid_state", "仅限执行中的协作分析");
    }
    const text = question.trim();
    if (!text || text.length > 800) throw new InvalidInputError("问题需为 1–800 字");
    const answers = this.store.getEvidence<Record<string, string>>(taskId, "reviewAnswers") ?? {};
    if (Object.hasOwn(answers, text)) return { answer: answers[text] };
    if (!needsDecision) return {
      goal: parent.brief.goal, constraints: parent.brief.mustNot, answers,
      steps: this.coordinator.children(parent.task.taskId).map(({id, status}) => ({ id, status })),
    };
    const now = toIso(this.now());
    const id = newId();
    this.writer.commit({
      taskId: parent.task.taskId, type: "decision_required",
      payload: { summary: "协作分析需要补充信息，请在任务详情中回答。", options: ["查看问题"] },
      options: { idempotencyKey: `question:${id}`, now },
      project: () => {
        this.store.setEvidence(taskId, "reviewQuestion", { id, text }, now);
        this.store.setStatus(taskId, "waiting", "clarification", now);
      },
    });
    return { waiting: true, instruction: "请结束本轮，用户答复后将重新派发。不要自行推测或更改授权。" };
  }

  answerCoordinator(parentId: string, questionId: string, answer: string) {
    const text = answer.trim();
    if (!text || text.length > 2000) throw new InvalidInputError("答复需为 1–2000 字");
    return this.db.transaction(() => {
      const steps = this.coordinator.children(parentId);
      const step = steps.find(s => this.pendingQuestion(s.taskId)?.id === questionId);
      if (!step || this.store.get(parentId)?.waitingReason !== "coordinating") {
        throw new TaskConflictError("invalid_state", "问题已处理或任务已停止");
      }
      const question = this.pendingQuestion(step.taskId)!;
      const answers = this.store.getEvidence<Record<string, string>>(step.taskId, "reviewAnswers");
      this.store.setEvidence(step.taskId, "reviewAnswers", { ...answers, [question.text]: text }, toIso(this.now()));
      const result = this.restartExecution(step.taskId, {});
      if (!steps.some(s => this.pendingQuestion(s.taskId))) this.inboxStore.resolve(parentId, "decision_required");
      return result;
    });
  }

  getTask(taskId: string): GetTaskResponse {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    const { task } = view;
    const operations = this.store.listOperations(taskId);
    const requestText = this.store.latestRequestText(taskId);
    const title = task.titleOverride?.trim() || summarizeTaskTitle(requestText || view.brief.goal, task.kind, task.taskId);
    return {
      ...this.reviewSummary(taskId),
      executionObservation: this.store.getEvidence(taskId, "executionObservation"),
      taskId: task.taskId,
      title,
      archivedAt: task.archivedAt,
      requestText,
      kind: task.kind,
      executorId: task.executorId,
      status: task.status,
      waitingReason: task.waitingReason,
      inputDigest: task.inputDigest,
      threadId: task.threadId,
      runId: task.runId,
      result: task.result,
      failureReason: task.failureReason,
      verification: view.verification
        ? {
            result: view.verification.result,
            verifierVersion: view.verification.verifierVersion,
            findings: view.verification.findings,
            createdAt: view.verification.createdAt,
            stale: view.verification.stale,
            candidateDigest: view.verification.candidateDigest,
          }
        : null,
      repos: task.repos,
      verificationPlan: task.verificationPlan,
      operations: operations.map((op) => ({
        operationId: op.operationId,
        kind: op.kind,
        status: op.status,
        operationKey: op.operationKey,
        clientRequestId: op.clientRequestId,
        receipt: op.receipt,
        reconciledAt: op.reconciledAt,
      })),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      lastObservedAt: task.updatedAt,
      // Callers need this to send a correct `expectedBriefVersion` to amend.
      briefVersion: view.briefVersion,
    };
  }

  /** Internal: raw row for the runner. */
  row(taskId: string): TaskRow | undefined {
    return this.store.get(taskId);
  }

  /** False once the task's execution generation has been revoked by a stop. */
  taskExecutionReachable(taskId: string): boolean {
    return this.store.executionReachable(taskId);
  }

  /**
   * Verifies a submitted candidate against the frozen input and decides the
   * task. Only the deterministic verifier may move a task to `completed`.
   */
  acceptCandidate(taskId: string, candidate: unknown, taskRunId: string, expectedGeneration?: number): { status: string; findings: Finding[] } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    // A stopped task keeps its terminal state: a late completion from a revoked
    // execution generation must be recorded as evidence but never win.
    if (isTerminal(view.task.status) || view.task.status === "stopping") {
      const now = toIso(this.now());
      this.store.setEvidence(taskId, "lateCandidate", { candidate, runId: taskRunId, status: view.task.status, observedAt: now }, now);
      this.store.enqueueNotification(taskId, "late_candidate_ignored", { status: view.task.status, runId: taskRunId }, now);
      return { status: "ignored_after_stop", findings: [] };
    }
    if (expectedGeneration !== undefined && expectedGeneration !== view.execution?.generation) {
      return { status: "ignored_stale_generation", findings: [] };
    }
    if (view.task.runId !== null && view.task.runId !== taskRunId) return { status: "ignored_stale_run", findings: [] };
    if (this.blockUnresolvedEffects(taskId)) return { status: "blocked_effect_unknown", findings: [] };
    const input = this.artifacts.get(view.task.artifactPath);
    const now = toIso(this.now());
    const outcome = verifyCandidateSync(input, view.task.inputDigest, candidate);
    const candidateDigest = sha256Hex(Buffer.from(stableJson(candidate), "utf8"));

    const verification = {
      result: outcome.status,
      verifierVersion: outcome.verifierVersion,
      findings: outcome.status === "accepted" ? [] : outcome.findings,
      environment: "local",
    };
    const seal: TaskResult | null =
      outcome.status === "accepted"
        ? {
            verdict: outcome.expected.verdict,
            incidents: outcome.expected.incidents,
            inputDigest: outcome.digest,
            verifierVersion: outcome.verifierVersion,
          }
        : null;
    const rejectedFindings: Finding[] = outcome.status === "accepted" ? [] : outcome.findings;

    // Verification evidence and the resulting task event commit together, so a
    // completed task can never exist without the evidence that justified it.
    this.writer.commit({
      taskId,
      type: outcome.status === "accepted" ? "task_completed" : outcome.status === "incomplete" ? "task_waiting" : "task_failed",
      payload:
        outcome.status === "accepted"
          ? { result: seal }
          : outcome.status === "incomplete"
            ? { waitingReason: "input_incomplete", findings: rejectedFindings }
            : { reason: "candidate rejected by sse-v1 verifier", findings: rejectedFindings },
      options: { idempotencyKey: `verification:${outcome.status}:${candidateDigest.slice(0, 16)}`, now },
      project: () => {
        this.store.invalidateStaleVerifications(taskId, candidateDigest);
        this.store.recordCandidate({
          taskId,
          taskRunId,
          briefVersion: view.briefVersion,
          candidate,
          candidateDigest,
          verification,
          now,
        });
        this.store.setEvidence(
          taskId,
          "lastVerification",
          { result: outcome.status, verifierVersion: outcome.verifierVersion, candidateDigest, at: now },
          now,
        );
        if (outcome.status === "accepted" && seal) {
          this.store.setResult(taskId, seal, now);
          this.store.setStatus(taskId, "completed", null, now);
          this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "completed" }, now);
          this.store.enqueueNotification(taskId, "task_completed", seal, now);
        } else if (outcome.status === "incomplete") {
          this.store.setStatus(taskId, "waiting", "input_incomplete", now);
          this.store.enqueueNotification(taskId, "task_waiting", { waitingReason: "input_incomplete", findings: rejectedFindings }, now);
        } else {
          this.store.setStatus(taskId, "failed", null, now);
          this.store.setFailure(taskId, "candidate rejected by sse-v1 verifier", now);
          this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "failed" }, now);
          this.store.enqueueNotification(taskId, "task_failed", { findings: rejectedFindings }, now);
        }
      },
    });
    return { status: outcome.status, findings: rejectedFindings };
  }

  /**
   * Updates per-repo delivery state (baseSha, headSha, MR/CI metadata). When
   * any repo's candidate headSha changes, all prior verifications bound to the
   * older candidate combination are automatically marked `stale = 1` so stale
   * evidence can never satisfy completion.
   */
  updateRepoStates(taskId: string, repos: RepoDeliveryState[]): { candidateDigest: string | null; invalidated: number } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    const now = toIso(this.now());
    this.store.setRepos(taskId, repos, now);
    const withHead = repos.filter((r): r is RepoDeliveryState & { headSha: string } => typeof r.headSha === "string" && r.headSha.trim() !== "");
    if (withHead.length === 0) return { candidateDigest: null, invalidated: 0 };
    const candidateDigest = computeRepoCandidateDigest(withHead);
    const invalidated = this.store.invalidateStaleVerifications(taskId, candidateDigest);
    if (invalidated > 0) {
      this.store.setEvidence(taskId, "lastInvalidatedDigest", { candidateDigest, invalidated, at: now }, now);
    }
    return { candidateDigest, invalidated };
  }

  /**
   * Explicitly checks whether the latest verification for `taskId` is fresh
   * (non-stale, `accepted`) and matches `expectedCandidateDigest`.
   */
  hasFreshAcceptedVerification(taskId: string, expectedCandidateDigest: string): boolean {
    const verifications = this.store.listVerifications(taskId);
    const latest = verifications[0];
    if (!latest) return false;
    return !latest.stale && latest.result === "accepted" && latest.candidateDigest === expectedCandidateDigest;
  }

  /**
   * Commits the outcome of a declarative `VerificationPipeline` run for a
   * `repo_delivery` task. Rejects stale candidates, parks `waiting_external`
   * tasks in `waiting_external_ci` with a 0-Token outbox poller job, and only
   * transitions to `completed` when all verification steps pass on the exact
   * current candidate commits.
   */
  recordPipelineVerification(
    taskId: string,
    taskRunId: string,
    outcome: PipelineOutcome,
    options: { finalFailure?: boolean; ciPollDelayMs?: number; expectedGeneration?: number; expectedBriefVersion?: number; assistantText?: string } = {},
  ): { status: string; findings: VerificationFinding[] } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (isTerminal(view.task.status) || view.task.status === "stopping") {
      const now = toIso(this.now());
      this.store.setEvidence(taskId, "lateCandidate", { outcome, runId: taskRunId, status: view.task.status, observedAt: now }, now);
      return { status: "ignored_after_stop", findings: [] };
    }
    if (options.expectedBriefVersion !== undefined && options.expectedBriefVersion !== view.briefVersion) {
      return { status: "ignored_stale_brief", findings: [] };
    }
    // Generation fencing: a late verification from a revoked older generation
    // (e.g. g1 after g2 took over) must NEVER overwrite the newer generation.
    if (
      options.expectedGeneration !== undefined &&
      view.execution &&
      view.execution.generation !== options.expectedGeneration
    ) {
      const now = toIso(this.now());
      this.store.setEvidence(
        taskId,
        "lateGenerationCandidate",
        {
          expectedGeneration: options.expectedGeneration,
          currentGeneration: view.execution.generation,
          runId: taskRunId,
          candidateDigest: outcome.candidateDigest,
          observedAt: now,
        },
        now,
      );
      return { status: "ignored_stale_generation", findings: [] };
    }

    if (view.task.runId !== null && view.task.runId !== taskRunId) return { status: "ignored_stale_run", findings: [] };
    if (this.blockUnresolvedEffects(taskId)) return { status: "blocked_effect_unknown", findings: [] };
    const now = toIso(this.now());
    const currentRepos = view.task.repos.filter((r): r is RepoDeliveryState & { headSha: string } => typeof r.headSha === "string" && r.headSha !== "");
    const currentDigest = currentRepos.length > 0 ? computeRepoCandidateDigest(currentRepos) : outcome.candidateDigest;
    const isStaleCandidate = outcome.candidateDigest !== currentDigest;
    const effectiveStatus = isStaleCandidate ? "rejected" : outcome.status;
    const effectiveFindings: VerificationFinding[] = isStaleCandidate
      ? [
          ...outcome.findings,
          {
            code: "stale_candidate",
            detail: `verification bound to ${outcome.candidateDigest.slice(0, 12)} but current candidate is ${currentDigest.slice(0, 12)}`,
          },
        ]
      : outcome.findings;

    const seal: TaskResult | null =
      effectiveStatus === "accepted"
        ? ({
            verdict: "verified",
            inputDigest: view.task.inputDigest,
            verifierVersion: outcome.verifierVersion,
            candidateDigest: outcome.candidateDigest,
            boundCommits: outcome.boundCommits,
            steps: outcome.steps.map((s) => ({
              stepName: s.stepName,
              stepType: s.stepType,
              status: s.status,
              exitCode: s.exitCode ?? null,
              boundCommits: s.boundCommits,
            })),
            productionDeployed: false,
            ...(options.assistantText?.trim() ? { assistantText: options.assistantText.trim() } : {}),
          } as TaskResult)
        : null;

    const eventType =
      effectiveStatus === "accepted"
        ? "task_completed"
        : effectiveStatus === "waiting_external"
          ? "task_waiting"
          : effectiveStatus === "needs_human"
            ? "decision_required"
            : options.finalFailure
              ? "task_failed"
              : "verification_recorded";

    const pollRunAfter = toIso(new Date(this.now().getTime() + (options.ciPollDelayMs ?? 2_000)));
    const nonce = newId().slice(0, 8);
    const signoffPrompt =
      effectiveFindings.find((f) => f.code === "human_signoff_required")?.detail ||
      "该仓库未检测到自动化验收命令，请核对改动摘要与 Diff 后确认交付。";

    this.writer.commit({
      taskId,
      type: eventType,
      payload:
        effectiveStatus === "accepted"
          ? { result: seal }
          : effectiveStatus === "waiting_external"
            ? { waitingReason: "waiting_external_ci", boundCommits: outcome.boundCommits, findings: effectiveFindings }
            : effectiveStatus === "needs_human"
              ? {
                  action: "verify.human_signoff",
                  reason: signoffPrompt,
                  options: ["确认交付", "拒绝"],
                  boundCommits: outcome.boundCommits,
                }
              : { status: effectiveStatus, candidateDigest: outcome.candidateDigest, findings: effectiveFindings },
      options: {
        idempotencyKey: `pipeline:${effectiveStatus}:${outcome.candidateDigest.slice(0, 12)}:${nonce}`,
        now,
        enqueue:
          effectiveStatus === "waiting_external"
            ? [{ kind: JOB_POLL_CI, dedupeKey: `ci:${outcome.candidateDigest.slice(0, 12)}:${nonce}`, runAfter: pollRunAfter }]
            : [],
      },
      project: () => {
        this.store.invalidateStaleVerifications(taskId, currentDigest);
        this.store.recordCandidate({
          taskId,
          taskRunId,
          briefVersion: view.briefVersion,
          candidate: { boundCommits: outcome.boundCommits, steps: outcome.steps },
          candidateDigest: outcome.candidateDigest,
          verification: {
            result: effectiveStatus,
            verifierVersion: outcome.verifierVersion,
            findings: effectiveFindings,
            environment: "isolated-worktree",
          },
          now,
        });
        if (isStaleCandidate) {
          this.store.invalidateStaleVerifications(taskId, currentDigest);
        }
        this.store.setEvidence(
          taskId,
          "lastVerification",
          { result: effectiveStatus, verifierVersion: outcome.verifierVersion, candidateDigest: outcome.candidateDigest, boundCommits: outcome.boundCommits, at: now },
          now,
        );
        if (effectiveStatus === "accepted" && seal) {
          this.store.setResult(taskId, seal, now);
          this.store.setStatus(taskId, "completed", null, now);
          this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "completed", candidateDigest: outcome.candidateDigest }, now);
          this.store.enqueueNotification(taskId, "task_completed", seal, now);
        } else if (effectiveStatus === "waiting_external") {
          this.store.setStatus(taskId, "waiting", "waiting_external_ci", now);
          this.store.enqueueNotification(taskId, "waiting_external_ci", { boundCommits: outcome.boundCommits }, now);
        } else if (effectiveStatus === "needs_human") {
          this.store.setEvidence(
            taskId,
            "pendingSignoffResult",
            {
              verifierVersion: outcome.verifierVersion,
              candidateDigest: outcome.candidateDigest,
              boundCommits: outcome.boundCommits,
              steps: outcome.steps.map((s) => ({
                stepName: s.stepName,
                stepType: s.stepType,
                status: s.status === "needs_human" ? "accepted" : s.status,
                exitCode: s.exitCode ?? null,
                boundCommits: s.boundCommits,
              })),
              ...(options.assistantText?.trim() ? { assistantText: options.assistantText.trim() } : {}),
            },
            now,
          );
          this.store.setStatus(taskId, "waiting", "needs_human_decision", now);
          this.store.enqueueNotification(taskId, "needs_human_decision", { action: "verify.human_signoff", reason: signoffPrompt }, now);
        } else if (options.finalFailure) {
          const reason = effectiveFindings.map((f) => `${f.code}: ${f.detail}`).join("; ") || "verification failed";
          this.store.setStatus(taskId, "failed", null, now);
          this.store.setFailure(taskId, reason, now);
          this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "failed", reason }, now);
          this.store.enqueueNotification(taskId, "task_failed", { findings: effectiveFindings }, now);
        }
      },
    });
    return { status: effectiveStatus, findings: effectiveFindings };
  }

  markWaiting(taskId: string, reason: WaitingReason, now = toIso(this.now())): void {
    this.writer.commit({
      taskId,
      type: "task_waiting",
      payload: { waitingReason: reason },
      options: { idempotencyKey: `waiting:${reason}:${now}`, now },
      project: () => {
        this.store.setStatus(taskId, "waiting", reason, now);
      },
    });
  }

  /**
   * Appends a new brief revision. `expectedBriefVersion` guards against a stale
   * writer overwriting a newer revision: a mismatch is a version conflict, and
   * the existing revision is left untouched.
   */
  amendTask(taskId: string, input: AmendTaskInput): { briefVersion: number } {
    this.assertStandalone(taskId);
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (view.task.status === "completed") throw new TaskConflictError("task_terminated", `task ${taskId} is ${view.task.status} and cannot be amended`);
    const current = view.briefVersion;
    if (input.expectedBriefVersion !== current) {
      throw new TaskConflictError(
        "version_conflict",
        `expected brief version ${input.expectedBriefVersion} but the task is at ${current}`,
        { expected: input.expectedBriefVersion, actual: current },
      );
    }
    const goal = input.goal?.trim() || view.brief.goal;
    const brief: BriefRequirements = {
      goal,
      must: input.must ? [...input.must] : view.brief.must,
      mustNot: input.mustNot ? [...input.mustNot] : view.brief.mustNot,
      evidence: input.evidence ? [...input.evidence] : view.brief.evidence,
    };
    if (stableJson(brief) === stableJson(view.brief)) {
      // A no-op amendment does not create a revision; the caller still gets the
      // current version so it can proceed from a known base.
      return { briefVersion: current };
    }
    const now = toIso(this.now());
    const requestText = input.requestText?.trim() || this.store.latestRequestText(taskId);
    let version = current;
    this.writer.commit({
      taskId,
      type: "task_amended",
      payload: { fromVersion: current, brief },
      options: { idempotencyKey: `amended:${current + 1}`, now },
      project: () => {
        version = this.store.appendBriefRevision(taskId, requestText, brief, now);
      },
    });
    return { briefVersion: version };
  }

  /**
   * Requests a stop. The task moves to `stopping` at once so no new dispatch is
   * accepted, and the current execution generation is revoked so a late run
   * result cannot be written back. Marking `stopped` happens after the in-flight
   * work is interrupted, and only for tasks that were stopped.
   */
  stopTask(taskId: string, input: StopTaskInput = {}): { status: TaskStatus } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    const status = view.task.status;
    if (status === "stopped" || status === "stopping") return { status };
    if (isTerminal(status)) throw new TaskConflictError("task_terminated", `task ${taskId} is already ${status}`);
    if (!canStop(status)) throw new TaskConflictError("invalid_state", `task ${taskId} cannot be stopped from ${status}`);

    const now = toIso(this.now());
    const gen = view.execution?.generation ?? 1;
    this.writer.commit({
      taskId,
      type: "task_stopping",
      payload: { reason: input.reason ?? "user_requested", previousStatus: status, threadId: view.task.threadId, runId: view.task.runId },
      options: { idempotencyKey: `stopping:g${gen}`, now },
      project: () => {
        this.store.setStatus(taskId, "stopping", null, now);
        this.coordinator.stop(taskId);
        this.store.revokeExecutions(taskId, now);
        this.inboxStore.resolve(taskId, "decision_required", now);
        this.inboxStore.resolve(taskId, "task_blocked_final", now);
        // Leaving this job queued would resurrect a stopped task after restart.
        this.writer.outbox.byTask(taskId).forEach((job) => {
          if (job.status === "pending" || job.status === "leased") this.writer.outbox.complete(job.jobId, now);
        });
        this.store.enqueueNotification(taskId, "task_stopping", { reason: input.reason ?? "user_requested" }, now);
      },
    });
    return { status: "stopping" };
  }

  /** Finalises a stop once the executor reported the interruption (or timed out). */
  markStopped(taskId: string, detail: { interrupted: boolean; message?: string }): { status: TaskStatus } {
    const task = this.store.get(taskId);
    if (!task) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (task.status === "stopped") return { status: "stopped" };
    if (task.status !== "stopping") throw new TaskConflictError("invalid_state", `task ${taskId} is ${task.status}, not stopping`);
    const now = toIso(this.now());
    const gen = this.store.executionFor(taskId)?.generation ?? 1;
    this.writer.commit({
      taskId,
      type: "task_stopped",
      payload: detail,
      options: { idempotencyKey: `stopped:g${gen}`, now },
      project: () => {
        this.store.setStatus(taskId, "stopped", null, now);
        this.store.setEvidence(taskId, "stopReceipt", detail, now);
        this.store.setOperationStatus(`${taskId}:dispatch`, "failed", { reason: "stopped" }, now);
        this.store.enqueueNotification(taskId, "task_stopped", detail, now);
      },
    });
    return { status: "stopped" };
  }

  /** Lists tasks for the Web console and `timo list`. */
  listTasks(
    limit = 200,
    status?: string,
    options?: { archived?: "exclude" | "only" | "all" },
  ): Array<{
    taskId: string;
    title: string;
    archivedAt: string | null;
    kind: TaskKind;
    executorId: string | null;
    repoNames: string[];
    status: TaskStatus;
    waitingReason: string | null;
    inputDigest: string;
    resultSummary: string | null;
    progress: TaskProgressSummary;
    coordinated?: boolean;
    failureReason: string | null;
    createdAt: string;
    updatedAt: string;
  }> {
    const rows = this.store.listTasks(limit, status, options);
    return rows.map((task) => {
      const rawText = this.store.latestRequestText(task.taskId);
      const assistantText =
        task.result && typeof task.result === "object" && typeof task.result.assistantText === "string"
          ? task.result.assistantText.trim()
          : "";
      return {
        taskId: task.taskId,
        title: task.titleOverride?.trim() || summarizeTaskTitle(rawText, task.kind, task.taskId),
        archivedAt: task.archivedAt,
        kind: task.kind,
        executorId: task.executorId,
        repoNames: task.repos.map((r) => r.name),
        status: task.status,
        waitingReason: task.waitingReason,
        inputDigest: task.inputDigest,
        resultSummary: assistantText || null,
        ...this.reviewSummary(task.taskId, false),
        failureReason: task.failureReason,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      };
    });
  }

  unreadResults(): {
    count: number;
    latest: { notificationId: string; taskId: string; title: string; summary: string | null } | null;
  } {
    const { count, latest } = this.store.unreadCompletionSnapshot();
    if (!latest) return { count, latest: null };
    const task = this.store.get(latest.taskId)!;
    const title = task.titleOverride?.trim() || summarizeTaskTitle(this.store.latestRequestText(task.taskId), task.kind, task.taskId);
    const text = task.result && "assistantText" in task.result && typeof task.result.assistantText === "string"
      ? task.result.assistantText.replace(/\s+/g, " ").trim()
      : "";
    const summary = text.length > 140 ? `${text.slice(0, 140)}…` : text || null;
    return { count, latest: { ...latest, title, summary } };
  }

  markResultRead(notificationId: string): void {
    this.store.markCompletionRead(notificationId, toIso(this.now()));
  }

  /** Renames and/or archives/unarchives a task without disturbing its execution ledger. */
  updateTask(taskId: string, input: { title?: string | null; archived?: boolean }): GetTaskResponse {
    const existing = this.store.get(taskId);
    if (!existing) throw new TaskNotFoundError(`task ${taskId} not found`);
    const now = toIso(this.now());
    const patch: { titleOverride?: string | null; archivedAt?: string | null; now: string } = { now };
    if (input.title !== undefined) {
      const cleaned = input.title === null ? "" : input.title.replace(/[\r\n]+/g, " ").trim();
      if (cleaned.length > 120) {
        throw new InvalidInputError("title must be at most 120 characters");
      }
      patch.titleOverride = cleaned === "" ? null : cleaned;
    }
    if (typeof input.archived === "boolean") {
      patch.archivedAt = input.archived ? (existing.archivedAt ?? now) : null;
      if (input.archived) {
        this.inboxStore.resolve(taskId, "task_blocked_final", now);
        this.inboxStore.resolve(taskId, "delivery_verified", now);
        this.inboxStore.resolve(taskId, "decision_required", now);
      }
    }
    this.store.updateTaskMeta(taskId, patch);
    return this.getTask(taskId);
  }

  /**
   * Explicitly retries a failed, stopped, or waiting task under a fresh
   * execution generation (`gN -> gN+1`), clearing its blocked inbox card and
   * enqueuing a fresh dispatch job.
   */
  assertRetryAllowed(taskId: string): void {
    this.assertStandalone(taskId);
    const task = this.store.get(taskId);
    if (!task) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (this.blockUnresolvedEffects(taskId)) throw new TaskConflictError("invalid_state", "请先核查外部操作结果，不能直接重试。");
    if (task.status === "waiting" && task.waitingReason === "needs_human_decision") {
      const decision = this.inboxStore.get(taskId, "decision_required");
      if (decision?.action !== "resolve_watchdog_block") throw new TaskConflictError("invalid_state", "请先处理当前审批或交付确认，不能用重试跳过决定。");
    }
    if (task.status === "completed") throw new TaskConflictError("task_terminated", "已完成的任务不能重试，请新建任务。");
    if (task.status === "running" || task.status === "accepted" || task.status === "verifying" || task.status === "stopping") {
      throw new TaskConflictError("task_active", "任务仍在运行，请先停止或使用换代理继续。");
    }
  }

  retryTask(taskId: string, input: { executorId?: string; model?: string } = {}): { taskId: string; status: TaskStatus; generation: number } {
    this.assertRetryAllowed(taskId);
    return this.restartExecution(taskId, input);
  }

  private restartExecution(taskId: string, input: { executorId?: string; model?: string }) {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    const status = view.task.status;
    if (status === "completed") {
      throw new TaskConflictError("task_terminated", `task ${taskId} is already completed`);
    }
    if (status === "running" || status === "accepted" || status === "verifying" || status === "stopping") {
      throw new TaskConflictError("task_active", `task ${taskId} is currently ${status}`);
    }

    const now = toIso(this.now());
    const nextExecutor = input.executorId?.trim() || view.task.executorId || view.execution?.providerInstanceId || "qwen-code";
    const nextModel = input.model?.trim() || view.execution?.model || "default";
    let nextGen = (view.execution?.generation ?? 1) + 1;

    this.writer.commit({
      taskId,
      type: "run_observed",
      payload: {
        retry: {
          fromStatus: status,
          executorId: nextExecutor,
          toGeneration: nextGen,
        },
      },
      options: {
        idempotencyKey: `retry:g${nextGen}`,
        now,
        enqueue: [{ kind: JOB_DISPATCH, dedupeKey: `retry:g${nextGen}`, runAfter: now }],
      },
      project: () => {
        const advanced = this.store.advanceExecutionGeneration(taskId, {
          environment: nextExecutor,
          providerInstanceId: nextExecutor,
          model: nextModel,
          now,
        });
        nextGen = advanced.toGeneration;
        this.store.setFailure(taskId, null, now);
        this.store.setStatus(taskId, "accepted", null, now);
        this.store.setOperationStatus(`${taskId}:dispatch`, "pending", { retriedGeneration: nextGen }, now);
        this.store.setEvidence(taskId, "runStartedAt", null, now);
        this.store.setEvidence(taskId, "recentFailures", [], now);
        this.store.setEvidence(taskId, "changedFiles", [], now);
        this.store.setEvidence(taskId, "lastActivityAt", now, now);
        this.inboxStore.resolve(taskId, "task_blocked_final", now);
        this.inboxStore.resolve(taskId, "delivery_verified", now);
      },
    });
    return { taskId, status: "accepted" as const, generation: nextGen };
  }

  /**
   * Dismisses an informational/blocked inbox card (`task_blocked_final` or
   * `delivery_verified`). Red-line `decision_required` cards cannot be silently
   * dismissed and must be explicitly approved or declined.
   */
  dismissInboxItem(taskId: string, decisionKey: "decision_required" | "delivery_verified" | "task_blocked_final"): { dismissed: boolean } {
    if (decisionKey === "decision_required") {
      throw new InvalidInputError("decision_required items must be resolved via approve/reject, not dismissed");
    }
    const dismissed = this.inboxStore.resolve(taskId, decisionKey, toIso(this.now()));
    return { dismissed };
  }

  /**
   * Permanently deletes a task and cleans up its managed worktrees and run logs.
   * Refuses active (non-terminal) tasks unless `force: true` is passed, in which
   * case the active run is interrupted and its gateway token revoked first.
   */
  async deleteTask(
    taskId: string,
    options: {
      force?: boolean;
      workspaces?: WorkspaceManager;
      runStreams?: { removeTask(taskId: string): void };
      mcpGateway?: { revoke(taskId: string, generation?: number): void };
      interruptActive?: (taskId: string) => Promise<void>;
    } = {},
  ): Promise<{ deleted: true; taskId: string; removedWorktrees: number }> {
    const existing = this.store.get(taskId);
    if (!existing) throw new TaskNotFoundError(`task ${taskId} not found`);
    const children = this.coordinator.children(taskId);
    if (this.coordinator.parentOf(taskId)) this.assertStandalone(taskId);
    if (children.length && (!isTerminal(existing.status) || children.some(c => !isTerminal(c.status)))) {
      throw new TaskConflictError("task_active", "请先停止协作分析，等待各项结束后再删除。");
    }
    if (!isTerminal(existing.status)) {
      if (!options.force) {
        throw new TaskConflictError("task_active", `task ${taskId} is ${existing.status}; stop it first or pass force=true to delete`);
      }
      options.mcpGateway?.revoke(taskId);
      if (options.interruptActive) {
        try {
          await options.interruptActive(taskId);
        } catch {
          // Best-effort interrupt before deletion.
        }
      }
    }

    const deleted = this.db.transaction(() => {
      for (const child of children) this.store.deleteTask(child.taskId);
      return this.store.deleteTask(taskId);
    });

    if (!deleted) throw new TaskNotFoundError(`task ${taskId} not found`);

    let removedWorktrees = 0;
    if (options.workspaces) {
      const ids = new Set([taskId, ...children.map(child => child.taskId)]);
      for (const id of ids) options.workspaces.releaseLease(id);
      for (const ws of options.workspaces.listWorkspaces()) {
        if (!ids.has(ws.taskId)) continue;
        try {
          const res = options.workspaces.teardown(ws.taskId, ws.generation, { force: true });
          if (res.removed) removedWorktrees += 1;
        } catch {
          // Best-effort worktree cleanup on task deletion.
        }
      }
    }
    try {
      for (const child of children) options.runStreams?.removeTask(child.taskId);
      options.runStreams?.removeTask(taskId);
    } catch {
      // Best-effort run log cleanup.
    }
    return { deleted: true, taskId, removedWorktrees };
  }

  /**
   * Evaluates a worker's permission request against the standing policy.
   *
   * - Tier 0: allowed, nothing recorded beyond the audit trail.
   * - Tier 1: the chief of staff issues a new grant revision silently.
   * - Tier 2: the task parks in `waiting(needs_human_decision)` and one inbox
   *   card is upserted for the user.
   */
  requestAuthorization(
    taskId: string,
    request: { action: string; environment?: string | null; resource?: string | null },
    options?: { forceTier2?: boolean; reason?: string },
  ): {
    decision: "allow" | "auto_grant" | "needs_human" | "deny";
    tier: number;
    grantVersion?: number;
    reason?: string;
  } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    const decision = options?.forceTier2
      ? {
          kind: "needs_human" as const,
          tier: 2 as const,
          reason: options.reason ?? `${request.action} escalated to Tier 2 for human approval`,
        }
      : this.evaluator.classify(request);
    const now = toIso(this.now());

    if (decision.kind === "allow") {
      this.audit(taskId, request, 0, "policy", "tier 0 default allow", now);
      return { decision: "allow", tier: 0 };
    }
    if (decision.kind === "deny") {
      this.audit(taskId, request, -1, "policy", decision.reason, now);
      return { decision: "deny", tier: -1, reason: decision.reason };
    }
    if (decision.kind === "auto_grant") {
      // Tier 1 stays silent: a new grant revision plus an audit row, no inbox card.
      const grant = {
        action: request.action,
        resource: request.resource ?? "*",
        environment: request.environment ?? null,
        identity: "chief_of_staff",
        expiresAt: null,
      };
      let grantVersion = view.authorizationVersion;
      this.writer.commit({
        taskId,
        type: "run_observed",
        payload: { authorization: { action: request.action, tier: 1 } },
        options: { idempotencyKey: `grant:${request.action}:${view.authorizationVersion + 1}`, now },
        project: () => {
          grantVersion = this.store.appendGrantRevision(taskId, [...view.grants, grant], now);
        },
      });
      this.audit(taskId, request, 1, "chief_of_staff", "auto-granted within standing policy", now, grantVersion);
      return { decision: "auto_grant", tier: 1, grantVersion };
    }

    // Tier 2 red line: park the task and raise exactly one decision card.
    // Deliberately do NOT enqueue a dispatch job here; execution must remain
    // paused until the user explicitly resolves the red-line decision.
    const reason = decision.reason;
    this.writer.commit({
      taskId,
      type: "decision_required",
      payload: {
        action: request.action,
        environment: request.environment ?? null,
        resource: request.resource ?? null,
        reason,
        options: ["批准", "拒绝"],
      },
      options: {
        idempotencyKey: `decision:${request.action}:${view.authorizationVersion}`,
        now,
      },
      project: () => {
        this.store.setStatus(taskId, "waiting", "needs_human_decision", now);
        this.store.enqueueNotification(taskId, "needs_human_decision", { action: request.action, reason }, now);
      },
    });
    this.audit(taskId, request, 2, "user", reason, now);
    return { decision: "needs_human", tier: 2, reason };
  }

  /** Records an approval/denial of a red-line request and resumes or closes it. */
  resolveAuthorization(taskId: string, input: { action: string; approved: boolean; reason?: string }): { status: TaskStatus } {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (view.task.status !== "waiting" || view.task.waitingReason !== "needs_human_decision") {
      throw new TaskConflictError("invalid_state", `task ${taskId} is not waiting for a human authorization decision`);
    }
    const pendingCard = this.inboxStore.get(taskId, "decision_required");
    if (pendingCard?.action && pendingCard.action !== input.action) {
      throw new InvalidInputError(`pending decision is for action ${pendingCard.action}, not ${input.action}`);
    }
    const now = toIso(this.now());

    // Human signoff verification gate: approving seals delivery directly without an extra LLM run.
    if (input.action === "verify.human_signoff") {
      const pending = this.store.getEvidence<{
        verifierVersion: string;
        candidateDigest: string;
        boundCommits: Record<string, string>;
        steps: Array<{ stepName: string; stepType: string; status: string; exitCode?: number | null; boundCommits?: Record<string, string> }>;
        assistantText?: string;
      }>(taskId, "pendingSignoffResult");

      if (input.approved && pending) {
        if (this.blockUnresolvedEffects(taskId)) throw new TaskConflictError("invalid_state", "外部操作结果尚未确认，不能确认交付。");
        const seal = {
          verdict: "verified",
          inputDigest: view.task.inputDigest,
          verifierVersion: pending.verifierVersion,
          candidateDigest: pending.candidateDigest,
          boundCommits: pending.boundCommits,
          steps: pending.steps,
          productionDeployed: false,
          ...(pending.assistantText ? { assistantText: pending.assistantText } : {}),
        } as unknown as TaskResult;

        this.writer.commit({
          taskId,
          type: "task_completed",
          payload: { result: seal, humanSignoff: { approved: true } },
          options: { idempotencyKey: `signoff-approved:${pending.candidateDigest.slice(0, 12)}:${now}`, now },
          project: () => {
            this.inboxStore.resolve(taskId, "decision_required", now);
            this.store.setResult(taskId, seal, now);
            this.store.setStatus(taskId, "completed", null, now);
            this.store.setOperationStatus(`${taskId}:dispatch`, "done", { result: "completed", candidateDigest: pending.candidateDigest }, now);
            this.store.enqueueNotification(taskId, "task_completed", seal, now);
          },
        });
        this.audit(taskId, { action: input.action }, 2, "user", "user approved human_signoff delivery", now, view.authorizationVersion);
        return { status: this.store.get(taskId)!.status };
      }

      this.writer.commit({
        taskId,
        type: "task_failed",
        payload: { reason: "user_declined_signoff", action: input.action },
        options: { idempotencyKey: `signoff-declined:${now}`, now },
        project: () => {
          this.inboxStore.resolve(taskId, "decision_required", now);
          this.store.setStatus(taskId, "failed", null, now);
          this.store.setFailure(taskId, "user declined verify.human_signoff", now);
        },
      });
      this.audit(taskId, { action: input.action }, 2, "user", "user declined human_signoff delivery", now, view.authorizationVersion);
      return { status: this.store.get(taskId)!.status };
    }

    const nextGrantVersion = view.authorizationVersion + 1;
    let grantVersion = view.authorizationVersion;
    this.writer.commit({
      taskId,
      type: "run_observed",
      payload: { authorization: { action: input.action, approved: input.approved, grantVersion: input.approved ? nextGrantVersion : view.authorizationVersion } },
      options: {
        idempotencyKey: `decision-resolved:${input.action}:${nextGrantVersion}:${input.approved}`,
        now,
        enqueue: input.approved ? [{ kind: JOB_DISPATCH, dedupeKey: `resume:${nextGrantVersion}`, runAfter: now }] : [],
      },
      project: () => {
        this.inboxStore.resolve(taskId, "decision_required", now);
        if (input.approved) {
          grantVersion = this.store.appendGrantRevision(
            taskId,
            [...view.grants, { action: input.action, resource: "*", environment: null, identity: "user", expiresAt: null }],
            now,
          );
          // Approval resumes in place; the task keeps its worktree and progress.
          this.store.setStatus(taskId, "waiting", "retrying", now);
        } else {
          this.store.setStatus(taskId, "failed", null, now);
          this.store.setFailure(taskId, `user declined ${input.action}`, now);
        }
        this.deferredCalls.resolveForTaskActionInTx(taskId, input.action, input.approved, input.reason, now);
      },
    });
    this.audit(taskId, { action: input.action }, 2, "user", input.approved ? "user approved" : "user declined", now, grantVersion);
    this.eventInbox?.enqueue({
      inboxKey: `task:${taskId}`,
      source: "authorization",
      sourceEventId: `auth-resolve:${taskId}:${input.action}:${nextGrantVersion}`,
      eventType: "deferred_call_resolved",
      taskId,
      payload: { action: input.action, approved: input.approved, reason: input.reason ?? null, grantVersion },
      now,
    });
    return { status: this.store.get(taskId)!.status };
  }

  /** Lists structured deferred tool calls recorded for a task. */
  listDeferredCalls(taskId: string): DeferredCallRecord[] {
    return this.deferredCalls.listByTask(taskId);
  }

  /** Pending proposals for one task so the UI can render Amendment Diff cards. */
  listProposals(taskId: string): Proposal[] {
    const task = this.store.get(taskId);
    if (!task) throw new TaskNotFoundError(`task ${taskId} not found`);
    return this.proposalStore.listPending(taskId);
  }

  /** Current brief requirements for drafting diff proposals. */
  getBrief(taskId: string): BriefRequirements {
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    return view.brief;
  }

  /** Two-phase change: records the diff card without touching the task. */
  proposeChange(taskId: string, input: { change: ProposalChange; reason: string }): Proposal {
    this.assertStandalone(taskId);
    const view = this.store.view(taskId);
    if (!view) throw new TaskNotFoundError(`task ${taskId} not found`);
    if (view.task.status === "completed") {
      throw new TaskConflictError("task_terminated", `task ${taskId} is ${view.task.status} and cannot be changed`);
    }
    return this.proposalStore.create({
      taskId,
      change: input.change,
      expectedBriefVersion: view.briefVersion,
      expectedGrantVersion: view.authorizationVersion,
      reason: input.reason,
    });
  }

  /**
   * Applies a confirmed proposal. The revision guard runs again here: if the task
   * moved since the proposal was drafted, the change is refused rather than
   * clobbering newer work.
   */
  confirmProposal(proposalId: string): { applied: boolean; briefVersion: number } {
    const proposal = this.proposalStore.get(proposalId);
    if (!proposal) throw new TaskNotFoundError(`proposal ${proposalId} not found`);
    const view = this.store.view(proposal.taskId);
    if (!view) throw new TaskNotFoundError(`task ${proposal.taskId} not found`);
    if (view.briefVersion !== proposal.expectedBriefVersion || view.authorizationVersion !== proposal.expectedGrantVersion) {
      throw new ProposalConflictError("stale_revision", `proposal ${proposalId} was drafted on an older revision`);
    }
    this.proposalStore.markConfirmed(proposalId);
    const now = toIso(this.now());
    let briefVersion = view.briefVersion;
    if (proposal.change.kind === "brief" && proposal.change.brief) {
      const brief = proposal.change.brief;
      this.writer.commit({
        taskId: proposal.taskId,
        type: "task_amended",
        payload: { fromVersion: view.briefVersion, brief, proposalId },
        options: { idempotencyKey: `amended:${view.briefVersion + 1}`, now },
        project: () => {
          briefVersion = this.store.appendBriefRevision(proposal.taskId, proposal.reason, brief, now);
        },
      });
    } else if (proposal.change.kind === "grant" && proposal.change.grants) {
      const grants = proposal.change.grants;
      this.writer.commit({
        taskId: proposal.taskId,
        type: "run_observed",
        payload: { authorization: { granted: grants.length, proposalId } },
        options: { idempotencyKey: `grant-proposal:${proposalId}`, now },
        project: () => {
          this.store.appendGrantRevision(proposal.taskId, [...view.grants, ...grants], now);
        },
      });
    }
    this.inboxStore.resolve(proposal.taskId, "decision_required", now);
    return { applied: true, briefVersion };
  }

  cancelProposal(proposalId: string): { status: string } {
    const proposal = this.proposalStore.markCancelled(proposalId);
    return { status: proposal.status };
  }

  /** Inbox projection: only the three attention-worthy classes ever appear here. */
  listInbox(): InboxItem[] {
    return this.inboxStore.list();
  }

  /** Aggregate M4/S07 efficiency metrics computed from the durable SQLite ledger. */
  efficiencyMetrics(limit = 200): AggregateEfficiencyMetrics {
    return computeAggregateMetrics(this.db, this.store, limit);
  }

  /** Per-task M4/S07 efficiency metrics. */
  taskEfficiencyMetrics(taskId: string): TaskEfficiencyMetrics {
    const metrics = computeTaskMetrics(this.db, this.store, taskId);
    if (!metrics) throw new TaskNotFoundError(`task ${taskId} not found`);
    return metrics;
  }

  /**
   * Immutable generation handoff (`g1 -> g2`, Step 5.1 / S02):
   * 1. Interrupts the old run (if active) and immediately revokes `g1`'s
   *    Capability MCP Gateway Fencing Token;
   * 2. Freezes `g1` staged/unstaged diffs + untracked files and materializes
   *    them into a brand-new `g2` worktree;
   * 3. Carries forward the exact remaining budget (never resetting quota),
   *    existing external MR/CI operations, active grants, and latest verification
   *    failure inside a protocol-agnostic `HandoffCapsule`;
   * 4. Advances DB execution generation and enqueues `JOB_DISPATCH` for `g2`.
   */
  async handoffTask(
    taskId: string,
    input: {
      recovery?: boolean;
      toExecutor: string;
      model?: string;
      reason?: string;
      workspaces: WorkspaceManager;
      mcpGateway?: { revoke(taskId: string, generation?: number): void };
      interruptActive?: (taskId: string) => Promise<void>;
    },
  ): Promise<{
    taskId: string;
    fromGeneration: number;
    toGeneration: number;
    fromExecutor: string;
    toExecutor: string;
    capsule: HandoffCapsule;
  }> {
    const parentId = this.coordinator.parentOf(taskId);
    if (!input.recovery || !parentId || this.store.get(parentId)?.waitingReason !== "coordinating"
        || this.store.get(taskId)?.status !== "running") this.assertStandalone(taskId);
    const result = await executeHandoffTask(
      {
        store: this.store,
        writer: this.writer,
        policy: this.loadedPolicy.policy,
        now: this.now,
        errors: {
          notFound: (msg) => new TaskNotFoundError(msg),
          conflict: (code, msg) => new TaskConflictError(code, msg),
          invalidInput: (msg) => new InvalidInputError(msg),
        },
      },
      taskId,
      input,
    );
    this.inboxStore.resolve(taskId, "task_blocked_final");
    this.inboxStore.resolve(taskId, "decision_required");
    return result;
  }

  private audit(
    taskId: string,
    request: { action: string; environment?: string | null; resource?: string | null },
    tier: number,
    approvedBy: string,
    reason: string,
    now: string,
    grantVersion?: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO authorization_audit (audit_id, task_id, action, environment, resource, tier, approved_by, grant_version, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId(),
        taskId,
        request.action,
        request.environment ?? null,
        request.resource ?? null,
        tier,
        approvedBy,
        grantVersion ?? null,
        reason,
        now,
      );
  }
}

export interface AmendTaskInput {
  expectedBriefVersion: number;
  goal?: string;
  must?: string[];
  mustNot?: string[];
  evidence?: string[];
  requestText?: string;
}

export interface StopTaskInput {
  reason?: string;
}

/** Optimistic-concurrency or state conflicts (HTTP 409 / exit code 4). */
export class TaskConflictError extends Error {
  override readonly name = "TaskConflictError";
  constructor(
    readonly code: "version_conflict" | "task_terminated" | "invalid_state" | "task_active",
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const GENERIC_HEADING_RE =
  /^#{1,6}\s*(goal|objective|task|summary|background|context|目标|任务|需求|背景)\s*:?$/i;

function summarizeTaskTitle(raw: string, kind: TaskKind, taskId: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !GENERIC_HEADING_RE.test(line));
  if (!firstLine) {
    return kind === "sse_log" ? `日志诊断 · ${taskId.slice(0, 8)}` : `开发任务 · ${taskId.slice(0, 8)}`;
  }
  const cleaned = firstLine.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "").trim();
  if (!cleaned) {
    return kind === "sse_log" ? `日志诊断 · ${taskId.slice(0, 8)}` : `开发任务 · ${taskId.slice(0, 8)}`;
  }
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

export { RequestConflictError };
