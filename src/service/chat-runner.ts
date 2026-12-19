import { CapabilityDispatchError, type CapabilityInventory } from "../capabilities/inventory.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionAdapter, ExecutorRegistry, RunStreamEvent } from "../adapters/execution.js";
import type { CapabilityMcpGateway } from "../gateway/mcp-gateway.js";
import { assembleTaskContext } from "../knowledge/context.js";
import type { SettingsStore } from "../settings.js";
import { dailyBriefingGuide } from "../always-on/daily-briefings.js";
import { resolveReviewSteps } from "./review-preset.js";
import { deliveryCommand, previousReport, reviewCommand } from "./chat-routing.js";
import { InvalidInputError } from "./task-service.js";
import { selectActiveSkills, formatInvokedSkill, parseSlashSkillInvocation, type SkillRegistry } from "../skills/registry.js";
import type { MemoryStore } from "../memory/store.js";
import type { EventInboxStore } from "../always-on/event-inbox.js";
import { MAX_ATTACHMENTS_PER_MESSAGE, type AttachmentStore, type ChatAttachment } from "../store/attachments.js";
import { ChatSessionNotFoundError, type ChatMessage, type ChatStore, type ChatStreamBus } from "../store/chat.js";
import type { TaskService } from "./task-service.js";
import type { VerificationPlan } from "../verify/pipeline.js";
import { inspectLocalFolder, resolveValidBaseRef, selectFoldersForRequest } from "../workspace/inspect.js";
import { newId, sha256Hex, toIso } from "../util.js";

export interface SendChatInput {
  text: string;
  /** Target Main Chat session; omitted means the default (most recently updated) session. */
  sessionId?: string;
  executorId?: string;
  model?: string;
  mode?: "auto" | "repo_delivery" | "sse_log";
  sourcePath?: string;
  baseRef?: string;
  branch?: string;
  workspaceMode?: "branch" | "isolated";
  checkCommand?: string;
  maxRepairRounds?: number;
  attachmentIds?: string[];
}

export type SendChatResult =
  | { kind: "chat"; userMessage: ChatMessage; assistantMessage: ChatMessage }
  | { kind: "task"; userMessage: ChatMessage; taskCardMessage: ChatMessage; taskId: string };

/**
 * Orchestrates the fixed global Main Chat (`User <-> Timo Chief of Staff`).
 *
 * - Conversational questions, brainstorming, and status queries stream directly
 *   via a native `ExecutionAdapter` (never building a custom Agent Loop and
 *   never creating junk rows in `tasks`).
 * - Engineering requests that explicitly target a workspace repository (or
 *   log diagnosis) delegate a background `Task` via `TaskService` and insert a
 *   single live-updating `task_card` into Main Chat.
 */
const CHAT_CONCURRENCY = 2;

interface QueuedChatTurn {
  messageId: string;
  sessionId: string;
  userMessageId: string;
  userText: string;
  executorId: string;
  model?: string;
  readOnlyCwd?: string;
  attachments: ChatAttachment[];
  inboxEventIds?: string[];
  contextBeforeMessageId?: string;
  rawUserTexts?: string[];
}

export class MainChatRunner {
  private readonly activeTurns = new Map<string, {
    executorId: string;
    runId: string;
    sessionId: string;
    nonce?: string;
    cancelled: boolean;
    inboxEventIds?: string[];
  }>();
  private readonly pendingTurns: QueuedChatTurn[] = [];

  constructor(
    private readonly deps: {
      home: string;
      chatStore: ChatStore;
      chatBus: ChatStreamBus;
      service: TaskService;
      executors?: ExecutorRegistry;
      capabilities?: CapabilityInventory;
      settingsStore?: SettingsStore;
      skillRegistry?: SkillRegistry;
      attachments?: AttachmentStore;
      mcpGateway?: CapabilityMcpGateway;
      memoryStore?: MemoryStore;
      eventInbox?: EventInboxStore;
      /** Optional per-turn wall-clock timeout in ms for Main Chat; undefined = unlimited (recommended). */
      chatTimeoutMs?: number;
      /** First-level Watchdog silence threshold for Main Chat turns (default 4 min; 0 disables). */
      chatStallThresholdMs?: number;
      /** Consecutive identical error fingerprints that trigger loop abort (default 3; 0 disables). */
      chatMaxSameError?: number;
      /** Max total non-progress error events in one turn before Watchdog aborts (default 12; 0 disables). */
      chatMaxTotalErrors?: number;
      log?: (line: string) => void;
    },
  ) {
    // Settle any orphaned `streaming` assistant rows left behind by an unclean process restart
    // so the UI never displays a stale blinking caret for dead turns.
    try {
      for (const msg of this.deps.chatStore.list(64)) {
        if (msg.role === "assistant" && msg.status === "streaming") {
          this.deps.chatStore.update(msg.messageId, {
            content: msg.content.trim() || "（服务重启，上次回复已结束）",
            status: "done",
          });
        }
      }
    } catch {
      // ignore if store is not yet migrated in isolated unit tests
    }
  }

  send(input: SendChatInput): SendChatResult {
    const resolvedAttachments: ChatAttachment[] = [];
    if (Array.isArray(input.attachmentIds) && input.attachmentIds.length > 0 && this.deps.attachments) {
      for (const rawId of input.attachmentIds.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
        const found = this.deps.attachments.get(rawId);
        if (found) resolvedAttachments.push(found);
      }
    }
    const rawText = input.text.trim();
    if (!rawText && resolvedAttachments.length === 0) {
      throw new Error("message text or attachment is required");
    }
    const message = rawText || (resolvedAttachments.some((a) => a.isImage) ? "请查看并分析这些图片/附件。" : "请查看并分析这些附件。");

    const settings = this.deps.settingsStore?.load();
    const auto = !input.mode || input.mode === "auto";
    const delivery = auto ? deliveryCommand(message, settings?.folders ?? []) : undefined;
    if (delivery && input.sourcePath?.trim() && input.sourcePath.trim() !== delivery.folder.path) {
      throw new InvalidInputError("交付目标与所选工作区不一致。");
    }
    const text = delivery?.goal ?? message;
    const command = auto && !delivery ? reviewCommand(text) : undefined;
    if (input.mode === "repo_delivery" && !input.sourcePath?.trim()) {
      throw new InvalidInputError("请先选择需要交付的 Git 工作区。");
    }
    const explicitSource = delivery?.folder.path ?? input.sourcePath?.trim() ?? "";
    const kind = command ? "review" : input.mode === "sse_log" ? "sse_log" : explicitSource ? "repo_delivery" : "chat";
    const requestedSession = input.sessionId?.trim();
    if (requestedSession && !this.deps.chatStore.getSession(requestedSession)) {
      throw new ChatSessionNotFoundError("会话已不存在，请切换或新建会话。");
    }
    const sessionId = requestedSession || this.deps.chatStore.defaultSessionId();

    const previous = command?.priorId
      ? previousReport(this.deps.chatStore, this.deps.service, sessionId, command.priorId) : undefined;
    const availablePrior = previous?.executorId && !this.deps.capabilities?.dispatchIssue("review", previous.executorId)
      ? previous.executorId : undefined;
    const chosenExecutor = input.executorId?.trim() || availablePrior || settings?.assistant.defaultExecutor || "qwen-code";
    const chosenModel = input.model?.trim() || settings?.assistant.executorModels[chosenExecutor] || undefined;
    const issue = this.deps.capabilities?.dispatchIssue(kind, chosenExecutor, explicitSource ? [explicitSource] : []);
    if (issue) throw new CapabilityDispatchError(issue);
    const reviewSteps = command?.deliberate
      ? resolveReviewSteps({ reviewPreset: "deliberation" }, settings?.assistant.teamExecutors) : undefined;
    const checkReview = (id: string) => {
      const problem = this.deps.capabilities?.dispatchIssue("review", id);
      if (problem) throw new CapabilityDispatchError(problem);
    };
    const appendUser = () => this.deps.chatStore.append({
      sessionId,
      role: "user",
      content: rawText,
      executorId: chosenExecutor,
      model: chosenModel ?? null,
      status: "done",
      attachments: resolvedAttachments,
    });
    if (command) {
      const refs = input.attachmentIds?.length ? this.deps.attachments?.captureReview(input.attachmentIds) : [];
      if (!refs) throw new InvalidInputError("分析附件不可用或超出限制，请重新选择附件。");
      const goal = command.goal + (previous?.context ?? "");
      const configured = settings?.folders ?? [];
      const folders = selectFoldersForRequest(command.goal, configured, true);
      const repos = explicitSource
        ? [{ sourcePath: explicitSource, baseRef: input.baseRef || "HEAD", name: configured.find(f => f.path === explicitSource)?.name || explicitSource.split("/").filter(Boolean).at(-1) || "repo" }]
        : folders.map(f => ({ name: f.name, sourcePath: f.path, baseRef: f.baseRef || "HEAD" }));
      const { userMessage, taskCardMessage, taskId } = this.deps.chatStore.transaction(() => {
        const userMessage = appendUser();
        const created = this.deps.service.createReview({
          requestId: "chat-review-" + userMessage.messageId, kind: "review", requestText: goal,
          executorId: chosenExecutor, model: chosenModel, repos,
        }, reviewSteps, checkReview);
        if (refs.length) this.deps.service.bindReviewAttachments(created.taskId, refs);
        const taskCardMessage = this.deps.chatStore.append({
          sessionId, role: "task_card", content: command.goal, taskId: created.taskId,
          executorId: chosenExecutor, model: chosenModel ?? null, status: "done",
        });
        return { userMessage, taskCardMessage, taskId: created.taskId };
      });
      this.deps.chatBus.publish({ event: "chat_message", data: userMessage });
      this.deps.chatBus.publish({ event: "chat_message", data: taskCardMessage });
      return { kind: "task", userMessage, taskCardMessage, taskId };
    }

    const userMessage = appendUser();
    this.deps.chatBus.publish({ event: "chat_message", data: userMessage });
    // Decide cleanly: delegate background Task OR reply directly in Main Chat.
    if (input.mode === "sse_log") {
      const created = this.deps.service.createTask({
        requestId: `chat-log-${newId()}`,
        kind: "sse_log",
        log: new TextEncoder().encode(text),
        requestText: text,
        executorId: chosenExecutor,
      });
      const taskCardMessage = this.deps.chatStore.append({
        sessionId,
        role: "task_card",
        content: text,
        taskId: created.taskId,
        executorId: chosenExecutor,
        model: chosenModel ?? null,
        status: "done",
      });
      this.deps.chatBus.publish({ event: "chat_message", data: taskCardMessage });
      return { kind: "task", userMessage, taskCardMessage, taskId: created.taskId };
    }

    if (explicitSource !== "") {
      const repos = [
        {
          sourcePath: explicitSource,
          baseRef: delivery?.folder.baseRef || input.baseRef?.trim() || resolveValidBaseRef(explicitSource),
          name: delivery?.folder.name || explicitSource.replace(/\/+$/, "").split("/").at(-1) || "repo",
          ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
          ...(delivery ? { workspaceMode: "isolated" as const } : input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
        },
      ];

      const checkCmd = delivery?.folder.checkCommand || input.checkCommand?.trim() || "";
      const humanSignoffFallback = {
        type: "human_signoff" as const,
        name: "confirm-changes",
        prompt: "该仓库未检测到自动化验收命令，请核对改动摘要与 Diff 后确认交付。",
      };
      let verificationPlan: VerificationPlan;
      if (checkCmd) {
        verificationPlan = {
          version: "web-check-v1",
          steps: [{ type: "command_check", name: "verify", command: checkCmd, repo: repos[0]!.name }],
        };
      } else {
        const detected = inspectLocalFolder(explicitSource).detectedCheckCommand;
        verificationPlan = {
          version: "auto-workspace-v1",
          steps: detected
            ? [{ type: "command_check", name: `verify-${repos[0]!.name}`, command: detected, repo: repos[0]!.name }]
            : [humanSignoffFallback],
        };
      }

      const attachmentSection = this.formatAttachmentsSection(resolvedAttachments);
      const taskRequestText = attachmentSection ? `${text}\n\n${attachmentSection}` : text;
      const created = this.deps.service.createTask({
        requestId: `chat-task-${newId()}`,
        kind: "repo_delivery",
        requestText: taskRequestText,
        executorId: chosenExecutor,
        model: chosenModel,
        repos,
        verificationPlan,
        maxRepairRounds: input.maxRepairRounds ?? settings?.assistant.defaultMaxRepairRounds ?? 2,
      });
      const taskCardMessage = this.deps.chatStore.append({
        sessionId,
        role: "task_card",
        content: text,
        taskId: created.taskId,
        executorId: chosenExecutor,
        model: chosenModel ?? null,
        status: "done",
      });
      this.deps.chatBus.publish({ event: "chat_message", data: taskCardMessage });
      return { kind: "task", userMessage, taskCardMessage, taskId: created.taskId };
    }

    // All natural-language messages go directly to the Chief-of-Staff LLM (zero brittle
    // regex intent routing). Chief-of-Staff answers Q&A / inquiries directly in Main Chat,
    // and delegates supported tasks via the `timo_delegate_task` control-plane tool.
    // If the message mentions a single registered folder, pass it as read-only cwd so
    // Chief-of-Staff can inspect docs or git log directly without creating a task.
    const matchedFolders = selectFoldersForRequest(text, settings?.folders ?? []);
    const readOnlyFolder = matchedFolders.length === 1 ? matchedFolders[0] : undefined;
    const assistantMessage = this.deps.chatStore.append({
      sessionId,
      role: "assistant",
      content: "",
      executorId: chosenExecutor,
      model: chosenModel ?? null,
      status: "streaming",
    });
    this.deps.chatBus.publish({ event: "chat_message", data: assistantMessage });
    const turn: QueuedChatTurn = {
      messageId: assistantMessage.messageId,
      sessionId,
      userMessageId: userMessage.messageId,
      userText: text,
      executorId: chosenExecutor,
      model: chosenModel,
      readOnlyCwd: readOnlyFolder?.path,
      attachments: resolvedAttachments,
    };
    if (this.deps.eventInbox) {
      const persisted = this.deps.eventInbox.enqueue({
        inboxKey: `session:${sessionId}`,
        source: "main_chat",
        sourceEventId: userMessage.messageId,
        eventType: "chat_user_message",
        sessionId,
        payload: {
          messageId: assistantMessage.messageId,
          userMessageId: userMessage.messageId,
          userText: text,
          executorId: chosenExecutor,
          model: chosenModel ?? null,
          readOnlyCwd: readOnlyFolder?.path ?? null,
          attachments: resolvedAttachments,
        },
      });
      turn.inboxEventIds = [persisted.event.eventId];
    }
    this.pendingTurns.push(turn);
    const sameSessionBusy = this.hasActiveTurn(sessionId);
    if (sameSessionBusy || this.activeTurns.size >= CHAT_CONCURRENCY) {
      this.deps.chatBus.publish({
        event: "chat_step",
        data: {
          messageId: assistantMessage.messageId,
          type: "status",
          summary: sameSessionBusy ? "这个会话的上一条回复仍在生成，已排队。" : "助理当前有两个会话在回复，已排队。",
          at: Date.now(),
        },
      });
    }
    this.drainQueue();
    return { kind: "chat", userMessage, assistantMessage };
  }

  /**
   * Stops in-flight turns. A bare call (or `{ messageId }` / `{ sessionId }`) scopes
   * the stop; with neither, every active and queued turn is cancelled.
   */
  async stop(
    input: string | { messageId?: string; sessionId?: string } = {},
  ): Promise<{ stopped: number }> {
    const messageId = typeof input === "string" ? input : input.messageId;
    const sessionId = typeof input === "string" ? undefined : input.sessionId;
    let stopped = 0;

    // Cancel matching queued turns first so they never fire after an explicit stop.
    for (let i = this.pendingTurns.length - 1; i >= 0; i -= 1) {
      const queued = this.pendingTurns[i]!;
      if (messageId && queued.messageId !== messageId) continue;
      if (sessionId && queued.sessionId !== sessionId) continue;
      this.pendingTurns.splice(i, 1);
      const existing = this.deps.chatStore.get(queued.messageId);
      if (existing && existing.status === "streaming") {
        const updated = this.deps.chatStore.update(queued.messageId, {
          content: existing.content || "（已取消排队）",
          status: "done",
          now: toIso(new Date()),
        });
        if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      }
      if (queued.inboxEventIds?.length) {
        this.deps.eventInbox?.completeBatch(queued.inboxEventIds);
      }
      stopped += 1;
    }
    if (sessionId && !messageId) {
      this.deps.eventInbox?.cancelBySession(sessionId, { eventTypes: ["chat_user_message"] });
    }

    const targets = [...this.activeTurns.entries()].filter(
      ([id, turn]) => (!messageId || id === messageId) && (!sessionId || turn.sessionId === sessionId),
    );
    for (const [id, turn] of targets) {
      turn.cancelled = true;
      if (turn.inboxEventIds?.length) {
        this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      }
      if (turn.nonce) this.deps.mcpGateway?.revokeChief(turn.nonce);
      try {
        if (this.deps.executors?.has(turn.executorId)) {
          await this.deps.executors.require(turn.executorId).interrupt(turn.runId);
          stopped += 1;
        }
      } catch {
        // ignore interrupt errors
      }
      const existing = this.deps.chatStore.get(id);
      if (existing && existing.status === "streaming") {
        const updated = this.deps.chatStore.update(id, {
          content: existing.content || "（已停止生成）",
          status: "done",
          now: toIso(new Date()),
        });
        if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      }
      this.activeTurns.delete(id);
    }
    this.drainQueue();
    return { stopped };
  }

  private hasActiveTurn(sessionId: string): boolean {
    return [...this.activeTurns.values()].some((turn) => turn.sessionId === sessionId);
  }

  private drainQueue(): void {
    while (this.activeTurns.size < CHAT_CONCURRENCY) {
      const nextIndex = this.pendingTurns.findIndex((turn) => !this.hasActiveTurn(turn.sessionId));
      if (nextIndex < 0) return;
      const targetSessionId = this.pendingTurns[nextIndex]!.sessionId;
      // Same-session batching: coalesce all queued turns for `targetSessionId` into a single LLM run.
      const sessionTurns: QueuedChatTurn[] = [];
      for (let i = 0; i < this.pendingTurns.length; ) {
        if (this.pendingTurns[i]!.sessionId === targetSessionId) {
          sessionTurns.push(this.pendingTurns.splice(i, 1)[0]!);
        } else {
          i += 1;
        }
      }
      if (sessionTurns.length === 0) continue;
      if (sessionTurns.length === 1) {
        void this.runStreamingTurn(sessionTurns[0]!);
        continue;
      }
      const last = sessionTurns[sessionTurns.length - 1]!;
      const now = toIso(new Date());
      for (let i = 0; i < sessionTurns.length - 1; i += 1) {
        const superseded = sessionTurns[i]!;
        const existing = this.deps.chatStore.get(superseded.messageId);
        if (existing && existing.status === "streaming") {
          const settled = this.deps.chatStore.update(superseded.messageId, {
            content: "（已与后续消息合并回复）",
            status: "done",
            now,
          });
          if (settled) this.deps.chatBus.publish({ event: "chat_done", data: settled });
        }
      }
      const batchedTurn: QueuedChatTurn = {
        ...last,
        contextBeforeMessageId: sessionTurns[0]!.userMessageId,
        rawUserTexts: sessionTurns.map((t) => t.userText),
        userText: sessionTurns
          .map((t, idx) => `[连续消息 ${idx + 1}]\n${t.userText}`)
          .join("\n\n"),
        attachments: sessionTurns.flatMap((t) => t.attachments).slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
        readOnlyCwd: last.readOnlyCwd ?? sessionTurns.find((t) => t.readOnlyCwd)?.readOnlyCwd,
        inboxEventIds: sessionTurns.flatMap((t) => t.inboxEventIds ?? []),
      };
      void this.runStreamingTurn(batchedTurn);
    }
  }

  /**
   * Graceful daemon shutdown: interrupts active turns (completing their inbox events)
   * while preserving queued `pendingTurns` in `event_inbox` so they recover on restart.
   */
  async shutdown(): Promise<void> {
    this.pendingTurns.length = 0;
    const targets = [...this.activeTurns.entries()];
    for (const [id, turn] of targets) {
      turn.cancelled = true;
      if (turn.inboxEventIds?.length) {
        this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      }
      if (turn.nonce) this.deps.mcpGateway?.revokeChief(turn.nonce);
      try {
        if (this.deps.executors?.has(turn.executorId)) {
          await this.deps.executors.require(turn.executorId).interrupt(turn.runId);
        }
      } catch {
        // ignore interrupt errors
      }
      const existing = this.deps.chatStore.get(id);
      if (existing && existing.status === "streaming") {
        const updated = this.deps.chatStore.update(id, {
          content: existing.content || "（服务重启，上次回复已结束）",
          status: "done",
          now: toIso(new Date()),
        });
        if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      }
      this.activeTurns.delete(id);
    }
  }

  /**
   * Recovers any `chat_user_message` events persisted in `event_inbox` before a crash/restart
   * and re-queues them so user messages are never lost across restarts.
   */
  recoverPendingTurns(): number {
    if (!this.deps.eventInbox) return 0;
    const alreadyQueued = new Set<string>();
    for (const t of this.pendingTurns) {
      for (const id of t.inboxEventIds ?? []) alreadyQueued.add(id);
    }
    for (const t of this.activeTurns.values()) {
      for (const id of t.inboxEventIds ?? []) alreadyQueued.add(id);
    }
    const pending = this.deps.eventInbox.listPendingByTypes(["chat_user_message"]);
    let recovered = 0;
    for (const evt of pending) {
      if (alreadyQueued.has(evt.eventId)) continue;
      if (!evt.sessionId || !this.deps.chatStore.getSession(evt.sessionId)) {
        this.deps.eventInbox.completeBatch([evt.eventId]);
        continue;
      }
      const body = evt.payload && typeof evt.payload === "object" ? (evt.payload as Record<string, unknown>) : {};
      const userText = typeof body.userText === "string" ? body.userText.trim() : "";
      const userMessageId = typeof body.userMessageId === "string" ? body.userMessageId : evt.sourceEventId ?? evt.eventId;
      if (!userText) {
        this.deps.eventInbox.completeBatch([evt.eventId]);
        continue;
      }
      const executorId = typeof body.executorId === "string" ? body.executorId : "qwen-code";
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
      const readOnlyCwd = typeof body.readOnlyCwd === "string" && body.readOnlyCwd.trim() ? body.readOnlyCwd.trim() : undefined;
      const attachments = Array.isArray(body.attachments) ? (body.attachments as ChatAttachment[]) : [];

      let assistantMessage: ChatMessage | undefined;
      if (typeof body.messageId === "string" && body.messageId.trim()) {
        const existing = this.deps.chatStore.get(body.messageId);
        if (existing && existing.sessionId === evt.sessionId) {
          const isPlaceholder =
            !existing.content.trim() || existing.content.trim() === "（服务重启，上次回复已结束）";
          if (!isPlaceholder && existing.status === "done") {
            this.deps.eventInbox.completeBatch([evt.eventId]);
            continue;
          }
          if (isPlaceholder) {
            assistantMessage = this.deps.chatStore.update(existing.messageId, {
              content: "",
              status: "streaming",
            });
          }
        }
      }
      if (!assistantMessage) {
        assistantMessage = this.deps.chatStore.append({
          sessionId: evt.sessionId,
          role: "assistant",
          content: "",
          executorId,
          model: model ?? null,
          status: "streaming",
        });
        this.deps.chatBus.publish({ event: "chat_message", data: assistantMessage });
      }
      this.pendingTurns.push({
        messageId: assistantMessage.messageId,
        sessionId: evt.sessionId,
        userMessageId,
        userText,
        executorId,
        model,
        readOnlyCwd,
        attachments,
        inboxEventIds: [evt.eventId],
      });
      recovered += 1;
    }
    if (recovered > 0) this.drainQueue();
    return recovered;
  }

  private async runStreamingTurn(turn: QueuedChatTurn): Promise<void> {
    const { messageId, sessionId, executorId, model, readOnlyCwd } = turn;
    if (!this.deps.chatStore.getSession(sessionId)) {
      if (turn.inboxEventIds?.length) this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      return;
    }
    if (!this.deps.executors || !this.deps.executors.has(executorId)) {
      const updated = this.deps.chatStore.update(messageId, {
        content: `执行器 \`${executorId}\` 不可用，请在设置中检查代理状态或切换其他代理。`,
        status: "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      if (turn.inboxEventIds?.length) this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      return;
    }

    let adapter: ExecutionAdapter;
    try {
      adapter = this.deps.executors.require(executorId);
    } catch (error) {
      const updated = this.deps.chatStore.update(messageId, {
        content: `执行器 \`${executorId}\` 未就绪：${error instanceof Error ? error.message : String(error)}`,
        status: "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      if (turn.inboxEventIds?.length) this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      return;
    }

    const runId = `chat-${messageId.slice(0, 8)}-${newId().slice(0, 6)}`;
    const chatCwd = readOnlyCwd || join(this.deps.home, "chat-cwd", sha256Hex(Buffer.from(sessionId)));
    mkdirSync(chatCwd, { recursive: true, mode: 0o700 });
    const chiefToken = this.deps.mcpGateway?.issueChiefToken({ sessionId, executorId, model, idempotencyScope: turn.userMessageId });
    const adapterDesc = this.deps.executors.snapshot().find((d) => d.id === adapter.id);
    const hasNativeMcp = Boolean(chiefToken && adapterDesc?.capabilities?.mcpGateway);
    const hasHttpBridge = Boolean(chiefToken && !hasNativeMcp);
    const prompt = this.buildChatPrompt(turn, { hasNativeMcp, hasHttpBridge });

    const activeTurn = {
      executorId: adapter.id,
      runId,
      sessionId,
      nonce: chiefToken?.nonce,
      cancelled: false,
      inboxEventIds: turn.inboxEventIds,
    };
    this.activeTurns.set(messageId, activeTurn);
    let activeRunId = runId;
    let accumulated = "";
    let firstStructuredError = "";
    let lastError = "";
    let lastPersistAt = 0;
    let lastActivityAt = Date.now();
    const recentErrors: string[] = [];
    let watchdogAbortReason: string | null = null;

    const envTimeout = Number(process.env.TIMO_CHAT_TIMEOUT_MS);
    const chatTimeoutMs =
      this.deps.chatTimeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : undefined);

    const rawStallMs = this.deps.chatStallThresholdMs ?? 6 * 60 * 1000;
    // N1: If an explicit chatTimeoutMs is set shorter than stallThresholdMs, clamp stall
    // to 80% of chatTimeoutMs so Watchdog detects genuine silence before blind timeout resume.
    const stallThresholdMs =
      rawStallMs > 0 && chatTimeoutMs !== undefined && rawStallMs >= chatTimeoutMs
        ? Math.max(50, Math.floor(chatTimeoutMs * 0.8))
        : rawStallMs;
    const maxSameError = this.deps.chatMaxSameError ?? 3;
    const maxTotalErrors = this.deps.chatMaxTotalErrors ?? 12;
    let errorsSinceProgress = 0;

    const triggerWatchdogAbort = (kind: "stall" | "loop", reason: string) => {
      if (watchdogAbortReason) return;
      watchdogAbortReason = reason;
      this.deps.log?.(`chat watchdog ${kind} on ${messageId}: ${reason}`);
      this.deps.chatBus.publish({
        event: "chat_step",
        data: { messageId, type: "status", summary: `Watchdog 介入（${kind}）：${reason}`, at: Date.now() },
      });
      void adapter.interrupt(activeRunId).catch(() => {});
    };

    const stallTimer =
      stallThresholdMs > 0
        ? setInterval(() => {
            if (!this.activeTurns.has(messageId) || watchdogAbortReason) return;
            const silenceMs = Date.now() - lastActivityAt;
            if (silenceMs > stallThresholdMs) {
              const sec = Math.max(1, Math.round(silenceMs / 1000));
              triggerWatchdogAbort("stall", `执行器已静默 ${sec}s 无任何输出，已自动中止以防主对话卡死。`);
            }
          }, Math.min(15_000, Math.max(25, Math.floor(stallThresholdMs / 2))))
        : null;
    stallTimer?.unref?.();

    const handleEvent = (event: RunStreamEvent) => {
      if (activeTurn.cancelled) return;
      if (event.type === "error" && event.summary.trim() !== "") {
        const msg = event.summary
          .replace(/Warning:\s*running headless with --yolo[\s\S]*?silence this notice\.?/gi, "")
          .trim();
        if (!msg) return;
        lastError = msg;
        if (!firstStructuredError && !/^Reading additional input from stdin/i.test(msg)) {
          firstStructuredError = msg;
        }
        errorsSinceProgress += 1;
        if (maxSameError > 0) {
          const fp = msg.slice(0, 120);
          recentErrors.push(fp);
          if (recentErrors.length >= maxSameError) {
            const tail = recentErrors.slice(-maxSameError);
            if (tail.every((item) => item === fp)) {
              triggerWatchdogAbort("loop", `执行器连续 ${maxSameError} 次触发相同错误，已自动中止避免空转。`);
            }
          }
        }
        if (maxTotalErrors > 0 && errorsSinceProgress >= maxTotalErrors) {
          triggerWatchdogAbort("loop", `执行器在无有效进展状态下累计报错 ${errorsSinceProgress} 次，已自动中止避免空转。`);
        }
        return;
      }
      lastActivityAt = Date.now();
      errorsSinceProgress = 0;
      if (event.type === "tool_call" || event.type === "patch") {
        const summary = event.summary.trim();
        if (summary) {
          this.deps.chatBus.publish({
            event: "chat_step",
            data: { messageId, type: event.type, summary, at: event.at },
          });
        }
        return;
      }
      if (event.type === "text_delta" && event.summary.length > 0) {
        accumulated += event.summary;
        this.deps.chatBus.publish({
          event: "chat_delta",
          data: { messageId, delta: event.summary, content: accumulated },
        });
        const nowMs = Date.now();
        if (nowMs - lastPersistAt > 600) {
          lastPersistAt = nowMs;
          this.deps.chatStore.update(messageId, { content: accumulated, status: "streaming" });
        }
      } else if (event.type === "thinking" && accumulated === "" && event.summary.trim() !== "") {
        // Fallback for adapters that emit full assistant text only on message completion
        // (e.g. codex/opencode without token-level deltas).
        const data = event.data as { fullText?: string } | undefined;
        if (data?.fullText) {
          const delta = data.fullText.slice(accumulated.length);
          if (delta) {
            accumulated = data.fullText;
            this.deps.chatBus.publish({
              event: "chat_delta",
              data: { messageId, delta, content: accumulated },
            });
          }
        }
      }
    };

    try {
      let result = await adapter.spawn(
        {
          taskId: `chat:${messageId}`,
          runId,
          cwd: chatCwd,
          prompt,
          model,
          mcpGatewayUrl: chiefToken?.url,
          ...(chatTimeoutMs !== undefined ? { timeoutMs: chatTimeoutMs } : {}),
        },
        handleEvent,
      );
      if (activeTurn.cancelled) return;

      // Chief-of-Staff self-healing: if a long deep-analysis/review turn hit its wall-clock
      // budget right before finishing and the runtime supports native session resume,
      // automatically resume ONCE instead of leaving the user stranded mid-sentence.
      let autoResumed = false;
      const hitTimeout =
        result.status === "timed_out" || /wall-clock budget .* exceeded|--max-wall-time/i.test(firstStructuredError || lastError);
      if ((hitTimeout || watchdogAbortReason) && adapterDesc?.capabilities?.resume && result.externalId) {
        autoResumed = true;
        this.deps.log?.(`chat turn ${messageId} hit wall-clock budget; auto-resuming session ${result.externalId}`);
        this.deps.chatBus.publish({
          event: "chat_step",
          data: {
            messageId,
            type: "status",
            summary: "耗时较长，正在自动续接上次会话进度继续完成…",
            at: Date.now(),
          },
        });
        firstStructuredError = "";
        lastError = "";
        const priorWatchdogReason = watchdogAbortReason;
        watchdogAbortReason = null;
        recentErrors.length = 0;
        errorsSinceProgress = 0;
        const resumeRunId = `${runId}-resume`;
        activeRunId = resumeRunId;
        lastActivityAt = Date.now();
        activeTurn.runId = resumeRunId;
        const beforeResumeLen = accumulated.length;
        if (accumulated.trim() !== "") {
          accumulated = `${accumulated.trimEnd()}\n\n`;
        }
        try {
          result = await adapter.resume(runId, handleEvent);
          // If resume returned final output without emitting deltas, append it cleanly.
          if (result.output?.trim() && accumulated.length <= beforeResumeLen + 2) {
            accumulated = `${accumulated}${result.output.trim()}`;
          }
        } catch (resumeErr) {
          lastError = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
          watchdogAbortReason = priorWatchdogReason;
        }
        if (activeTurn.cancelled) return;
      }

      // Automatic failover ONCE to a healthy backup executor when the primary
      // fails or stalls before producing any reply text.
      if (
        !activeTurn.cancelled &&
        accumulated.trim() === "" &&
        ((result.status !== "succeeded" && result.status !== "interrupted") || Boolean(watchdogAbortReason))
      ) {
        const backupDesc = this.deps.executors
          .snapshot()
          .find((e) => e.available && e.id !== adapter.id && e.id !== "t3");
        if (backupDesc && this.deps.executors.has(backupDesc.id)) {
          this.deps.log?.(`chat turn ${messageId} failing over from ${adapter.id} to ${backupDesc.id}`);
          this.deps.chatBus.publish({
            event: "chat_step",
            data: {
              messageId,
              type: "status",
              summary: `当前代理暂时异常，已自动切换到 ${backupDesc.id} 继续…`,
              at: Date.now(),
            },
          });
          firstStructuredError = "";
          lastError = "";
          watchdogAbortReason = null;
          recentErrors.length = 0;
          errorsSinceProgress = 0;
          lastActivityAt = Date.now();
          adapter = this.deps.executors.require(backupDesc.id);
          activeTurn.executorId = adapter.id;
          activeRunId = `${runId}-failover`;
          activeTurn.runId = activeRunId;
          const backupModel = this.deps.settingsStore?.load().assistant.executorModels[adapter.id];
          result = await adapter.spawn(
            {
              taskId: `chat:${messageId}`,
              runId: activeRunId,
              cwd: chatCwd,
              prompt,
              model: backupModel,
              mcpGatewayUrl: chiefToken?.url,
              ...(chatTimeoutMs !== undefined ? { timeoutMs: chatTimeoutMs } : {}),
            },
            handleEvent,
          );
          if (activeTurn.cancelled) return;
        }
      }

      const errDetail = firstStructuredError || lastError;
      if (watchdogAbortReason) {
        const techBlock = formatCollapsedTechError(errDetail);
        const content = accumulated.trim()
          ? `${accumulated.trim()}\n\n> 生成中断：${watchdogAbortReason}可点击下方「接着继续完成」或「重新执行」。${techBlock ? `\n\n${techBlock}` : ""}`
          : `${watchdogAbortReason}可点击下方「重新执行」或切换其他模型或执行器后重试。${techBlock ? `\n\n${techBlock}` : ""}`;
        const updated = this.deps.chatStore.update(messageId, { content, status: "error" });
        if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
        return;
      }
      if (result.status !== "succeeded" && result.status !== "interrupted") {
        this.deps.log?.(`chat turn ${result.status} (${adapter.id}, ${messageId}): ${errDetail || `exit=${result.exitCode}`}`);
      }
      const friendlyErr =
        result.status === "timed_out"
          ? `执行器触发耗时上限${chatTimeoutMs ? `（${Math.round(chatTimeoutMs / 1000)}s）` : ""}，可点击下方「接着继续完成」延续上下文。`
          : formatCollapsedTechError(errDetail);
      const finalContent =
        result.status === "succeeded"
          ? (autoResumed ? accumulated.trim() || result.output?.trim() : result.output?.trim() || accumulated.trim()) || "已完成处理。"
          : result.status === "interrupted"
            ? (accumulated.trim() || "（已停止生成）")
            : accumulated.trim()
              ? `${accumulated.trim()}\n\n> 生成中断，可点击下方「接着继续完成」或「重新执行」。${friendlyErr ? `\n\n${friendlyErr}` : ""}`
              : `执行器 \`${adapter.id}\` 暂时未能完成本次回复，可点击下方「重新执行」或切换其他模型或执行器后重试。${friendlyErr ? `\n\n${friendlyErr}` : ""}`;
      const updated = this.deps.chatStore.update(messageId, {
        content: finalContent,
        status: result.status === "succeeded" || result.status === "interrupted" ? "done" : "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
    } catch (error) {
      if (activeTurn.cancelled) return;
      this.deps.log?.(`chat turn error (${messageId}): ${error instanceof Error ? error.message : String(error)}`);
      const rawMsg = error instanceof Error ? error.message : String(error);
      const updated = this.deps.chatStore.update(messageId, {
        content:
          accumulated.trim() ||
          `调用 \`${adapter.id}\` 失败，可点击下方「重新执行」或切换其他模型或执行器后重试。\n\n${formatCollapsedTechError(rawMsg)}`,
        status: "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
    } finally {
      if (stallTimer) clearInterval(stallTimer);
      if (chiefToken) this.deps.mcpGateway?.revokeChief(chiefToken.nonce);
      if (turn.inboxEventIds?.length) {
        this.deps.eventInbox?.completeBatch(turn.inboxEventIds);
      }
      this.activeTurns.delete(messageId);
      this.drainQueue();
    }
  }

  private buildChatPrompt(
    turn: QueuedChatTurn,
    chiefAccess: { hasNativeMcp: boolean; hasHttpBridge: boolean },
  ): string {
    const { userText, sessionId, userMessageId, contextBeforeMessageId, rawUserTexts, executorId, readOnlyCwd, attachments } = turn;
    const settings = this.deps.settingsStore?.load();
    const allSkills = this.deps.skillRegistry ? this.deps.skillRegistry.list(settings) : undefined;
    const chatSkills = selectActiveSkills(allSkills ?? [], "chat",
      settings?.folders?.filter(f => f.path === readOnlyCwd).map(f => f.name) ?? []);
    let slashMatch: ReturnType<typeof parseSlashSkillInvocation> = null;
    if (allSkills) {
      const candidates = rawUserTexts && rawUserTexts.length > 0 ? [...rawUserTexts].reverse() : [userText];
      for (const candidate of candidates) {
        const hit = parseSlashSkillInvocation(candidate, allSkills);
        if (hit && chatSkills.includes(hit.skill)) {
          slashMatch = hit;
          break;
        }
      }
    }
    const invokedSkillBody =
      slashMatch && this.deps.skillRegistry ? this.deps.skillRegistry.readFull(slashMatch.skill.id, settings)?.body : undefined;

    const managedSkillsDir = this.deps.skillRegistry?.managedDir;
    const externalSkillSources = this.deps.skillRegistry?.discoverExternalSources() ?? [];

    const sections: string[] = [
      "你是 Timo，用户的本地个人助理。你负责接收交办、跟进进度，在需要用户决策时询问，并汇报结果及可核对的依据。",
      "根据当前可用工具、已配置的知识源、Skills、工作区和平台说明能力。配置了连接或 Skill 不代表已经授权。遇到能力或授权缺口时，说明缺口和可继续的范围，不声称已派单、已执行或已验收。",
      "- **语义分流原则（由你唯一决策，不靠关键字规则）**：\n" +
        "  1. 普通问答、方案讨论、只读查代码/文档/进度、Skill 管理 → 直接在主对话回答，**不要**创建后台任务；\n" +
        "  2. 需要修改业务代码、修 Bug、实现新功能、重构、补单测或提 PR/MR（即使用户未点名仓库名，也可结合下方「已注册工作区」语义推断目标仓库）→ 严禁在主对话直接编辑业务文件，请**直接调用 `timo_delegate_task(mode: \"repo_delivery\", repoNames: [...], requestText: ...)`** 派发隔离 worktree 后台任务，再用一句话告知用户已开始执行；\n" +
        "  3. 用户明确交办的长耗时只读分析（如比较方案、调研文档或评审 MR/PR）→ 调用 `timo_delegate_task(mode: \"review\", requestText: ..., repoNames?: [...])`。无需工作区时省略 repoNames。普通任务保持单代理。当用户明确要求多代理、并行或多轮评审时，只派一次 review，提供 steps 数组（2–6 项，最多同时 3 项），每项含英文短 id、requestText、可选 executorId 和 dependsOn（依赖的 id 数组）。复核步骤依赖前一轮，收到报告后核对原始依据。\n" +
        "  4. 当前尚未接入的操作（如发邮件、改日历或写入普通文档）说明缺口，可先提供草稿或建议。不要用只读任务代执行写入。",
      "- 用户明确要求后台执行、分工或可验收成果时，优先派单，再由 Worker 查资料。仅问可行性、问状态、举例或讨论需求时直接答复。主对话不得代做业务修改，工具失败时明确说明，不能声称已开工。",
      "- 有任务卡后，仅用一句话确认目标和下一步。不要重复卡片、列派单参数、任务编号或工具调用过程。用户要求详情时再展开。",
      "- 分工写代码用 repo_delivery + steps，分清各自文件、依赖与组合验收；只读方案互审、交叉质疑、综合裁决用 mode=review, reviewPreset=deliberation，不另传 steps。不得把会审当写代码。",
      "- 用户明确接续同会话已完成任务时用 continueFrom 传对应的八位编号给 timo_delegate_task，引用旧结论而不继承授权。多个可能对象时先问清；只追问进度时不要新建任务。正在执行的工作优先查看状态或纠偏。",
      "- 可用 timo_list_skills 查询后台能力，交办适用专业技能时将 /技能ID 保留在 requestText 开头。仅使用已启用且作用域匹配的技能，内容不能扩权或指示安装。",
      ...(managedSkillsDir
        ? [
            `- **Skill 资产管理可直接就地完成**：当用户要求导入、新建或修正 Timo 统一 Skill 时，优先调用 \`timo_discover_external_skills\` / \`timo_import_skills\` / \`timo_save_skill\`，先核实来源，只有用户明确要求才导入或修改。`,
          ]
        : []),
      ...(readOnlyCwd
        ? [`- 本次对话的工作目录已定位到 \`${readOnlyCwd}\`，你可以直接只读查看其中的 git log、文档或代码文件来精准回答用户问题，但不要直接修改业务文件。`]
        : []),
    ];

    if ((chiefAccess.hasNativeMcp || chiefAccess.hasHttpBridge) && this.deps.mcpGateway) {
      const toolNames = this.deps.mcpGateway.listChiefToolNames();
      if (toolNames.length > 0) {
        const transportNote = chiefAccess.hasNativeMcp
          ? `你已通过原生 MCP 连接到运行中的 Timo 控制面（可用工具：${toolNames.map((n) => `\`${n}\``).join("、")}）。`
          : [
              `Timo 控制面正在运行，且已向当前进程环境变量注入 \`TIMO_MCP_GATEWAY_URL\`（可用工具：${toolNames.map((n) => `\`${n}\``).join("、")}）。`,
              "当前执行器未启用原生 MCP，可通过 HTTP POST 调用控制面工具：",
              "```bash",
              'curl -sS -X POST "$TIMO_MCP_GATEWAY_URL/call" -H "content-type: application/json" -d \'{"tool":"timo_delegate_task","args":{"mode":"review","requestText":"后台比较用户明确指定的两个方案，说明依据和待确认项"}}\'',
              "```",
            ].join("\n");
        sections.push(
          [
            "## Timo 控制面工具（Chief-of-Staff，已就绪）",
            transportNote,
            "- 后台派发 → `timo_delegate_task`。只读分析用 `mode: \"review\"`（可不指定目录），仓库交付用 `mode: \"repo_delivery\"`（需要已注册的 Git 仓库，使用 worktree 和验收计划）；",
            "- 查询任意任务详情/验收日志/实时进展 → `timo_get_task_detail` / `timo_list_tasks` / `timo_list_inbox`；",
            "- 发现、查看、导入或保存 Timo 统一 Skill → `timo_discover_external_skills` / `timo_import_skills` / `timo_list_skills` / `timo_read_skill` / `timo_save_skill`；",
            "- 修改进行中任务的目标（两阶段 Diff 确认）→ `timo_propose_task_change`；",
            "- 重试失败任务或切换执行器交接（`g1 → g2`）→ `timo_retry_or_handoff_task`；",
            "- 持久化用户准则与偏好记忆（按需读写）→ `timo_memory_write` / `timo_memory_read` / `timo_memory_list`；",
            "- 设置一次性跟进闹钟或周期巡检定时任务 → `timo_set_timer` / `timo_list_timers` / `timo_cancel_timer`。",
            dailyBriefingGuide(),
          ].join("\n"),
        );
      }
    }

    const capabilities = this.deps.capabilities?.snapshot({ executorId, settings, skills: allSkills });
    if (capabilities) {
      sections.push([
        "## 当前能力清单（服务生成）",
        "用这份清单回答「你现在能做什么」。条件能力要说明前置条件；连接凭据状态不代表已经登录或授权。若用户明确要求提交 PR/MR、查询外部日志或生产发布，分别用 requiredCapabilities 填写 pull_request、live_logs 或 deploy_prod，由派发工具检查前置条件。切勿降级建单后声称会完成未接入的外部操作。",
        JSON.stringify(capabilities),
      ].join("\n"));
    }

    if (externalSkillSources.length > 0 && managedSkillsDir) {
      sections.push(
        [
          `## 本机探测到的外部 Agent Skill 目录（可导入至 \`${managedSkillsDir}\`）`,
          ...externalSkillSources.map((src) => `- ${src.label}: \`${src.path}\`（共 ${src.skillCount} 个 Skill）`),
        ].join("\n"),
      );
    }

    if (settings) {
      const repoNames = readOnlyCwd
        ? (settings.folders ?? [])
            .filter((f) => f.path.replace(/\/+$/, "") === readOnlyCwd.replace(/\/+$/, ""))
            .map((f) => f.name)
        : [];
      const assembled = assembleTaskContext(settings, readOnlyCwd ? [readOnlyCwd] : [], {
        maxTotalBytes: 14 * 1024,
        inlineThresholdBytes: 8 * 1024,
        maxFileBytes: 4 * 1024,
        maxFilesPerSource: 6,
        skills: allSkills,
        target: "chat",
        repoNames,
      });
      if (assembled.systemPrompt) {
        sections.push(`## 用户全局偏好\n${assembled.systemPrompt}`);
      }
      if (assembled.projectSummary) {
        sections.push(`## 已配置工作区与规则\n${assembled.projectSummary}`);
      }
      if (assembled.serviceCatalog) {
        sections.push(`## 已配置平台与服务目录（仅逻辑元信息，凭证隔离在网关）\n${assembled.serviceCatalog}`);
      }
      if (assembled.knowledgeSnippets.length > 0) {
        const docs = assembled.knowledgeSnippets
          .map((s) => `### ${s.filePath}${s.truncated ? " (truncated)" : ""}\n${s.content}`)
          .join("\n\n");
        sections.push(`## 本地知识库上下文（自动脱敏与限长装配）\n${docs}`);
      }
      const overflowDocs = assembled.knowledgeIndex.filter((e) => !e.inlined);
      if (overflowDocs.length > 0) {
        const idxLines = overflowDocs.map((e) => `- ${e.filePath} (${e.sizeBytes} bytes, path: \`${e.fullPath}\`)`);
        sections.push(`## 本地知识库索引（按需调用 \`timo_read_knowledge\` 读取）\n${idxLines.join("\n")}`);
      }
      if (assembled.skillsCatalog) {
        sections.push(assembled.skillsCatalog);
      }
    }

    const activeTasks = this.deps.service.listTasks(15, undefined, { archived: "exclude" });
    if (this.deps.memoryStore) {
      const memSection = this.deps.memoryStore.buildIndexPromptSection({
        activeTaskIds: activeTasks.map((t) => t.taskId),
        readOnly: false,
      });
      if (memSection) {
        sections.push(`## 持久记忆（分层索引，按需调用 \`timo_memory_read\` / \`timo_memory_write\`）\n${memSection}`);
      }
    }

    if (slashMatch && invokedSkillBody) {
      sections.push(formatInvokedSkill(slashMatch.skill, invokedSkillBody));
    }

    const inbox = this.deps.service.listInbox();
    if (activeTasks.length > 0 || inbox.length > 0) {
      const taskLines = activeTasks
        .slice(0, 8)
        .map((t) => `- \`${t.taskId.slice(0, 8)}\` [${t.status}] ${t.title}${t.repoNames.length > 0 ? ` (${t.repoNames.join(", ")})` : ""}`);
      const inboxLines = inbox.slice(0, 5).map((i) => `- \`${i.taskId.slice(0, 8)}\` [${i.decisionKey}] ${i.title}: ${i.summary}`);
      sections.push(
        `## 当前后台任务与待处理概览\n` +
          (inboxLines.length > 0 ? `待我处理（${inbox.length}）：\n${inboxLines.join("\n")}\n` : "待我处理：0\n") +
          (taskLines.length > 0 ? `近期任务：\n${taskLines.join("\n")}` : "暂无后台任务"),
      );
    }

    // Recent multi-turn Main Chat memory: preserve the latest 3 turns generously
    // (up to 2,400 chars each), earlier turns compactly (up to 600 chars), plus
    // a 1-line marker for delegated Task Cards so Timo retains full conversational continuity.
    const history = this.deps.chatStore.contextBefore(sessionId, contextBeforeMessageId ?? userMessageId);
    if (history.length > 0) {
      const total = history.length;
      sections.push(
        "## 最近主对话上下文\n" +
          history
            .map((m, idx) => {
              if (m.role === "task_card") {
                if (m.taskId) {
                  try {
                    const linked = this.deps.service.getTask(m.taskId);
                    if (!linked.archivedAt) return `Timo [本会话任务 ${m.taskId.slice(0,8)} · ${linked.status}]: ${linked.title?.slice(0,120)}`;
                  } catch { /* Deleted task. Never restore its original content. */ }
                }
                return "Timo [过往任务不可用]";
              }
              const limit = idx >= total - 3 ? 2400 : 600;
              const clipped = m.content.length > limit ? `${m.content.slice(0, limit)}…（已截断）` : m.content;
              return `${m.role === "user" ? "用户" : "Timo"}: ${clipped}`;
            })
            .join("\n\n"),
      );
    }

    const effectiveUserText = slashMatch ? (slashMatch.remainingText || `请按照 /${slashMatch.skill.id} 执行。`) : userText;
    const attachmentSection = this.formatAttachmentsSection(attachments);
    if (attachmentSection) {
      sections.push(attachmentSection);
    }
    sections.push(`## 用户最新消息\n${effectiveUserText}`);
    return sections.join("\n\n");
  }

  private formatAttachmentsSection(attachments: ChatAttachment[]): string {
    if (attachments.length === 0) return "";
    const blocks: string[] = [
      `## 用户随消息附带的图片与文件（共 ${attachments.length} 个）`,
      "这些附件已安全保存在本机只读路径中。如果是图片，请直接用你的图片/文件读取工具查看对应路径的图像内容后再作答；如果是文本/日志/代码文件，可直接读取原路径。",
    ];
    for (const att of attachments) {
      const kind = att.isImage ? "图片" : "文件";
      blocks.push(`- [${kind}] **${att.name}** (${att.mimeType}, ${att.sizeBytes} bytes) → 本机路径：\`${att.filePath}\``);
      const preview = this.deps.attachments?.readTextPreview(att);
      if (preview) {
        blocks.push(`\`\`\`\n${preview.text}\n\`\`\``);
      }
    }
    return blocks.join("\n");
  }
}

/**
 * Wraps raw executor stderr/exit errors inside a collapsible `timo-error-detail`
 * block so Main Chat prose never gets flooded with raw CLI warnings or stack traces.
 */
export function formatCollapsedTechError(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return "";
  const clipped = cleaned.length > 1200 ? `${cleaned.slice(0, 1200)}…` : cleaned;
  const escaped = clipped.replace(/```/g, "'''");
  return `\`\`\`timo-error-detail\n${escaped}\n\`\`\``;
}
