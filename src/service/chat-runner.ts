import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExecutorRegistry, RunStreamEvent } from "../adapters/execution.js";
import type { CapabilityMcpGateway } from "../gateway/mcp-gateway.js";
import { assembleTaskContext } from "../knowledge/context.js";
import type { SettingsStore } from "../settings.js";
import { parseSlashSkillInvocation, type SkillRegistry } from "../skills/registry.js";
import { MAX_ATTACHMENTS_PER_MESSAGE, type AttachmentStore, type ChatAttachment } from "../store/attachments.js";
import type { ChatMessage, ChatStore, ChatStreamBus } from "../store/chat.js";
import type { TaskService } from "./task-service.js";
import type { VerificationPlan } from "../verify/pipeline.js";
import { inspectLocalFolder, resolveValidBaseRef, selectFoldersForRequest } from "../workspace/inspect.js";
import { newId, toIso } from "../util.js";

export interface SendChatInput {
  text: string;
  /** Target Main Chat session; omitted means the default (most recently updated) session. */
  sessionId?: string;
  executorId?: string;
  model?: string;
  mode?: "auto" | "repo_delivery" | "sse_log";
  sourcePath?: string;
  baseRef?: string;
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
interface QueuedChatTurn {
  messageId: string;
  sessionId: string;
  /** `createdAt` of the user message that opened this turn; scopes cross-session history. */
  userCreatedAt: string;
  userText: string;
  executorId: string;
  model?: string;
  readOnlyCwd?: string;
  attachments: ChatAttachment[];
}

export class MainChatRunner {
  private readonly activeTurns = new Map<string, { executorId: string; runId: string }>();
  private readonly pendingTurns: QueuedChatTurn[] = [];

  constructor(
    private readonly deps: {
      home: string;
      chatStore: ChatStore;
      chatBus: ChatStreamBus;
      service: TaskService;
      executors?: ExecutorRegistry;
      settingsStore?: SettingsStore;
      skillRegistry?: SkillRegistry;
      attachments?: AttachmentStore;
      mcpGateway?: CapabilityMcpGateway;
      /** Optional per-turn wall-clock timeout in ms for Main Chat; undefined = unlimited (recommended). */
      chatTimeoutMs?: number;
      /** First-level Watchdog silence threshold for Main Chat turns (default 4 min; 0 disables). */
      chatStallThresholdMs?: number;
      /** Consecutive identical error fingerprints that trigger loop abort (default 3; 0 disables). */
      chatMaxSameError?: number;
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
    const text = rawText || (resolvedAttachments.some((a) => a.isImage) ? "请查看并分析这些图片/附件。" : "请查看并分析这些附件。");

    const settings = this.deps.settingsStore?.load();
    const chosenExecutor = input.executorId?.trim() || settings?.assistant.defaultExecutor || "qwen-code";
    const chosenModel = input.model?.trim() || settings?.assistant.executorModels[chosenExecutor] || undefined;
    // Route A: every session shares the same Chief-of-Staff runtime context; the
    // session only scopes which message stream the turn is persisted into.
    const sessionId = this.deps.chatStore.ensureSession(input.sessionId?.trim() || this.deps.chatStore.defaultSessionId()).sessionId;

    const userMessage = this.deps.chatStore.append({
      sessionId,
      role: "user",
      content: rawText,
      executorId: chosenExecutor,
      model: chosenModel ?? null,
      status: "done",
      attachments: resolvedAttachments,
    });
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

    const explicitSource = input.sourcePath?.trim() ?? "";
    if (explicitSource !== "") {
      const repos = [
        {
          sourcePath: explicitSource,
          baseRef: input.baseRef?.trim() || resolveValidBaseRef(explicitSource),
          name: explicitSource.replace(/\/+$/, "").split("/").at(-1) || "repo",
        },
      ];

      const checkCmd = input.checkCommand?.trim() ?? "";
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
    // and semantically delegates engineering edits (`mode: "repo_delivery"`) or heavy MR/PR
    // code reviews (`mode: "review"`) via the `timo_delegate_task` control-plane tool.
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
      userCreatedAt: userMessage.createdAt,
      userText: text,
      executorId: chosenExecutor,
      model: chosenModel,
      readOnlyCwd: readOnlyFolder?.path,
      attachments: resolvedAttachments,
    };
    if (this.activeTurns.size > 0) {
      // Queue follow-up messages instead of abruptly aborting an in-flight reply.
      this.pendingTurns.push(turn);
      this.deps.chatBus.publish({
        event: "chat_step",
        data: {
          messageId: assistantMessage.messageId,
          type: "status",
          summary: "上一条回复仍在生成中，已排队等待紧接着处理…",
          at: Date.now(),
        },
      });
    } else {
      void this.runStreamingTurn(turn);
    }
    return { kind: "chat", userMessage, assistantMessage };
  }

  /**
   * Stops in-flight turns. A bare call (or `{ messageId }` / `{ sessionId }`) scopes
   * the stop; with neither, every active and queued turn is cancelled.
   */
  async stop(
    input: string | { messageId?: string; sessionId?: string } = {},
    extra: { sessionId?: string } = {},
  ): Promise<{ stopped: number }> {
    const messageId = typeof input === "string" ? input : input.messageId;
    const sessionId = typeof input === "string" ? extra.sessionId : input.sessionId;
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
      stopped += 1;
    }

    const activeBelongsToSession = (id: string) => {
      if (!sessionId) return true;
      const stored = this.deps.chatStore.get(id);
      return Boolean(stored && stored.sessionId === sessionId);
    };
    const targets = [...this.activeTurns.entries()].filter(
      ([id]) => (!messageId || id === messageId) && activeBelongsToSession(id),
    );
    for (const [id, turn] of targets) {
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
    return { stopped };
  }

  private drainQueue(): void {
    if (this.activeTurns.size > 0) return;
    const next = this.pendingTurns.shift();
    if (next) {
      void this.runStreamingTurn(next);
    }
  }

  private async runStreamingTurn(turn: QueuedChatTurn): Promise<void> {
    const { messageId, sessionId, userCreatedAt, userText, executorId, model, readOnlyCwd, attachments } = turn;
    if (!this.deps.executors || !this.deps.executors.has(executorId)) {
      const updated = this.deps.chatStore.update(messageId, {
        content: `执行器 \`${executorId}\` 不可用，请在设置中检查代理状态或切换其他代理。`,
        status: "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      return;
    }

    let adapter;
    try {
      adapter = this.deps.executors.require(executorId);
    } catch (error) {
      const updated = this.deps.chatStore.update(messageId, {
        content: `执行器 \`${executorId}\` 未就绪：${error instanceof Error ? error.message : String(error)}`,
        status: "error",
      });
      if (updated) this.deps.chatBus.publish({ event: "chat_done", data: updated });
      return;
    }

    const runId = `chat-${messageId.slice(0, 8)}-${newId().slice(0, 6)}`;
    const chatCwd = readOnlyCwd || join(this.deps.home, "chat-cwd");
    mkdirSync(chatCwd, { recursive: true, mode: 0o700 });
    const chiefToken = this.deps.mcpGateway?.issueChiefToken(sessionId);
    const adapterDesc = this.deps.executors.snapshot().find((d) => d.id === adapter.id);
    const hasNativeMcp = Boolean(chiefToken && adapterDesc?.capabilities?.mcpGateway);
    const hasHttpBridge = Boolean(chiefToken && !hasNativeMcp);
    const prompt = this.buildChatPrompt(userText, messageId, sessionId, userCreatedAt, readOnlyCwd, { hasNativeMcp, hasHttpBridge }, attachments);

    this.activeTurns.set(messageId, { executorId: adapter.id, runId });
    let activeRunId = runId;
    let accumulated = "";
    let firstStructuredError = "";
    let lastError = "";
    let lastPersistAt = 0;
    let lastActivityAt = Date.now();
    const recentErrors: string[] = [];
    let watchdogAbortReason: string | null = null;

    const stallThresholdMs = this.deps.chatStallThresholdMs ?? 4 * 60 * 1000;
    const maxSameError = this.deps.chatMaxSameError ?? 3;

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
      if (!this.activeTurns.has(messageId)) return;
      if (event.type === "error" && event.summary.trim() !== "") {
        const msg = event.summary
          .replace(/Warning:\s*running headless with --yolo[\s\S]*?silence this notice\.?/gi, "")
          .trim();
        if (!msg) return;
        lastError = msg;
        if (!firstStructuredError && !/^Reading additional input from stdin/i.test(msg)) {
          firstStructuredError = msg;
        }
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
        return;
      }
      lastActivityAt = Date.now();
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

    const envTimeout = Number(process.env.TIMO_CHAT_TIMEOUT_MS);
    const chatTimeoutMs =
      this.deps.chatTimeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : undefined);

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
      if (!this.activeTurns.has(messageId)) return;

      // Chief-of-Staff self-healing: if a long deep-analysis/review turn hit its wall-clock
      // budget right before finishing and the runtime supports native session resume,
      // automatically resume ONCE instead of leaving the user stranded mid-sentence.
      let autoResumed = false;
      const hitTimeout =
        result.status === "timed_out" || /wall-clock budget .* exceeded|--max-wall-time/i.test(firstStructuredError || lastError);
      if (hitTimeout && adapterDesc?.capabilities?.resume && result.externalId) {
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
        const resumeRunId = `${runId}-resume`;
        activeRunId = resumeRunId;
        lastActivityAt = Date.now();
        this.activeTurns.set(messageId, { executorId: adapter.id, runId: resumeRunId });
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
        }
        if (!this.activeTurns.has(messageId)) return;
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
      this.activeTurns.delete(messageId);
      this.drainQueue();
    }
  }

  private buildChatPrompt(
    userText: string,
    currentAssistantMsgId: string,
    sessionId: string,
    turnStartedAt: string,
    readOnlyCwd?: string,
    chiefAccess: { hasNativeMcp: boolean; hasHttpBridge: boolean } = { hasNativeMcp: false, hasHttpBridge: false },
    attachments: ChatAttachment[] = [],
  ): string {
    const settings = this.deps.settingsStore?.load();
    const allSkills = this.deps.skillRegistry ? this.deps.skillRegistry.list(settings) : undefined;
    const slashMatch = allSkills ? parseSlashSkillInvocation(userText, allSkills) : null;
    const invokedSkillBody =
      slashMatch && this.deps.skillRegistry ? this.deps.skillRegistry.readFull(slashMatch.skill.id, settings)?.body : undefined;

    const managedSkillsDir = this.deps.skillRegistry?.managedDir;
    const externalSkillSources = this.deps.skillRegistry?.discoverExternalSources() ?? [];

    const sections: string[] = [
      "你是 Timo，用户的本地个人研发总助理（Chief of Staff）。",
      "核心行事原则（默认自主推进、少打扰人）：",
      "- **语义分流原则（由你唯一决策，不靠关键字规则）**：\n" +
        "  1. 普通问答、方案讨论、只读查代码/文档/进度、Skill 管理 → 直接在主对话回答，**不要**创建后台任务；\n" +
        "  2. 需要修改业务代码、修 Bug、实现新功能、重构、补单测或提 PR/MR（即使用户未点名仓库名，也可结合下方「已注册工作区」语义推断目标仓库）→ 严禁在主对话直接编辑业务文件，请**直接调用 `timo_delegate_task(mode: \"repo_delivery\", repoNames: [...], requestText: ...)`** 派发隔离 worktree 后台任务，再用一句话告知用户已开始执行；\n" +
        "  3. MR/PR 链接深度代码评审或长耗时跨文件调研 → **直接调用 `timo_delegate_task(mode: \"review\", requestText: ..., repoNames?: [...])`** 托管给后台只读 `review` 执行器，保持主对话畅通。",
      ...(managedSkillsDir
        ? [
            `- **Skill 资产管理可直接就地完成**：当用户要求导入、新建或修正 Timo 统一 Skill 时，优先调用 \`timo_discover_external_skills\` / \`timo_import_skills\` / \`timo_save_skill\`，或直接脱敏维护 \`${managedSkillsDir}/<skill-id>/SKILL.md\`。`,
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
              "当前执行器未启用原生 MCP，请直接通过 bash 执行 HTTP POST 调用控制面工具（10ms 即时生效，严禁声称控制面未运行）：",
              "```bash",
              'curl -sS -X POST "$TIMO_MCP_GATEWAY_URL/call" -H "content-type: application/json" -d \'{"tool":"timo_delegate_task","args":{"requestText":"完整清晰的修复需求与验收标准","repoNames":["timo"]}}\'',
              "```",
            ].join("\n");
        sections.push(
          [
            "## Timo 控制面工具（Chief-of-Staff，已就绪）",
            transportNote,
            "- 派发后台代码修改/修复任务（`mode: \"repo_delivery\"`，自动建隔离 worktree + 独立验收）或长耗时只读 MR 评审/深度调研任务（`mode: \"review\"`，无硬超时且不阻塞主对话）→ `timo_delegate_task`（参数：`requestText`, 可选 `mode`, `repoNames`, `executorId`, `checkCommand`）；",
            "- 查询任意任务详情/验收日志/实时进展 → `timo_get_task_detail` / `timo_list_tasks` / `timo_list_inbox`；",
            "- 发现、查看、导入或保存 Timo 统一 Skill → `timo_discover_external_skills` / `timo_import_skills` / `timo_list_skills` / `timo_read_skill` / `timo_save_skill`；",
            "- 修改进行中任务的目标（两阶段 Diff 确认）→ `timo_propose_task_change`；",
            "- 重试失败任务或切换执行器交接（`g1 → g2`）→ `timo_retry_or_handoff_task`。",
          ].join("\n"),
        );
      }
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
      if (assembled.skillsCatalog) {
        sections.push(assembled.skillsCatalog);
      }
    }

    if (slashMatch && invokedSkillBody) {
      sections.push(
        `## 用户显式调用的 Timo Skill：\`/${slashMatch.skill.id}\` (${slashMatch.skill.name})\n请严格遵循以下 Skill 指令完成本次请求：\n\n${invokedSkillBody}`,
      );
    }

    const activeTasks = this.deps.service.listTasks(15, undefined, { archived: "exclude" });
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
    // Route A keeps ONE shared Chief-of-Staff context, but the prompt must stay
    // deterministic per turn: a turn inherits its own session's earlier messages plus
    // turns from other sessions that predate this turn's user message. Later
    // concurrent turns of other sessions are excluded so the result never depends on
    // which turn happens to run first.
    const history = this.deps.chatStore
      .recentContext(32)
      .filter((m) => {
        if (m.messageId === currentAssistantMsgId || m.content.trim() === "") return false;
        return m.createdAt < turnStartedAt;
      })
      .slice(-15);
    if (history.length > 0) {
      const total = history.length;
      sections.push(
        "## 最近主对话上下文\n" +
          history
            .map((m, idx) => {
              if (m.role === "task_card") {
                const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 140);
                return `Timo [已派发后台任务 ${m.taskId?.slice(0, 8) ?? ""}]: ${snippet}`;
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
