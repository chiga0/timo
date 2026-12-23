import { useEffect, useMemo, useRef, useState } from "react";
import {
  readSessionToken,
  type ChatMessage,
  type ChatStepFrame,
  type InboxItem,
  type TaskProgressFrame,
  type TaskSummary,
} from "../api.js";
import { AgentLogo, agentLabel } from "./AgentIcons.js";
import { Markdown } from "./Markdown.js";
import { TimoLogo } from "./TimoLogo.js";
import { describeTaskOutcome, formatTaskStatus } from "../status.js";
import {
  ConversationMinimap,
  ScrollToBottomButton,
  stripMarkdownPreview,
  useAutoScroll,
  type NavTickItem,
} from "./ScrollNav.js";

const CONCLUSION_COLLAPSED_HEIGHT = 240;

/**
 * Fixed global Main Chat (`User <-> Timo Chief of Staff`).
 *
 * - Never bound to a single Task: casual Q&A streams directly as Markdown here.
 * - Delegated tasks appear inline as a single live-updating Task Card:
 *   running shows a clean 1-line progress bar; completed renders the Markdown
 *   final conclusion capped at 240px with an inline expand/collapse toggle,
 *   plus "查看详情 →" to open the dedicated Task Detail page.
 */
export function Thread(props: {
  messages: ChatMessage[];
  tasks: TaskSummary[];
  inbox: InboxItem[];
  liveProgress: Record<string, TaskProgressFrame>;
  chatSteps?: Record<string, ChatStepFrame[]>;
  scrollTrigger?: number;
  /** Whether the active session has older messages reachable via the `before` cursor. */
  hasOlderMessages?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  cleared: boolean;
  loadingSession: boolean;
  onQuickPrompt: (text: string) => void;
  onOpenCapabilities: () => void;
  onOpenTask: (taskId: string) => void;
  onStopChat: (messageId: string) => void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onResolveDecision: (taskId: string, action: string, approved: boolean) => void;
  onDismissInbox: (taskId: string, decisionKey: string) => void;
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const taskById = useMemo(() => new Map(props.tasks.map((t) => [t.taskId, t])), [props.tasks]);
  const inboxByTaskId = useMemo(() => {
    const map = new Map<string, InboxItem[]>();
    for (const item of props.inbox) {
      const arr = map.get(item.taskId) ?? [];
      arr.push(item);
      map.set(item.taskId, arr);
    }
    return map;
  }, [props.inbox]);

  const lastMsg = props.messages.at(-1);
  const isStreaming = props.messages.some((m) => m.role === "assistant" && m.status === "streaming");

  // Auto-snap to bottom on mount/refresh & whenever the user explicitly submits a new message.
  const firstMsgId = props.messages[0]?.messageId ?? "empty";
  const { showScrollButton, scrollToBottom, suspendFollow } = useAutoScroll({
    scrollRef,
    contentRef: innerRef,
    resetKey: firstMsgId === "empty" ? "empty" : "loaded",
    contentVersion: `${props.messages.length}:${lastMsg?.messageId ?? ""}:${lastMsg?.content.length ?? 0}:${lastMsg?.status ?? ""}`,
    forceScrollTrigger: props.scrollTrigger,
  });

  // Paging older history must keep the viewport anchored on the message the user
  // is reading, not jump to the top of the freshly prepended page.
  const loadOlderRef = useRef<(() => void) | null>(null);
  loadOlderRef.current = props.onLoadOlder ?? null;
  const prependAnchorRef = useRef<{ firstId: string; height: number } | null>(null);
  const lastLengthRef = useRef(props.messages.length);
  const lastFirstRef = useRef(firstMsgId);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && lastFirstRef.current !== firstMsgId) {
      const anchor = prependAnchorRef.current;
      const prevLength = lastLengthRef.current;
      if (anchor && anchor.firstId !== firstMsgId && props.messages.length > prevLength) {
        el.scrollTop += el.scrollHeight - anchor.height;
      }
      prependAnchorRef.current = null;
    }
    lastLengthRef.current = props.messages.length;
    lastFirstRef.current = firstMsgId;
  }, [firstMsgId, props.messages.length]);

  const requestOlder = () => {
    const el = scrollRef.current;
    if (!loadOlderRef.current || props.loadingOlder) return;
    if (el) prependAnchorRef.current = { firstId: firstMsgId, height: el.scrollHeight };
    loadOlderRef.current();
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      if (el.scrollTop <= 80 && props.hasOlderMessages) requestOlder();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [props.hasOlderMessages, props.loadingOlder, firstMsgId, props.messages.length]);

  // Build Codex-style left prompt navigation ticks (one tick per user prompt turn).
  const navItems = useMemo<NavTickItem[]>(() => {
    const turns: NavTickItem[] = [];
    for (let i = 0; i < props.messages.length; i += 1) {
      const msg = props.messages[i]!;
      if (msg.role !== "user") continue;
      const attachFallback =
        msg.attachments && msg.attachments.length > 0
          ? `[${msg.attachments.some((a) => a.isImage) ? "图片" : "附件"}] ${msg.attachments.map((a) => a.name).join("、")}`
          : "(空提问)";
      const prompt = msg.content.replace(/\s+/g, " ").trim() || attachFallback;
      let preview = "";
      let badge: string | undefined;
      for (let j = i + 1; j < props.messages.length; j += 1) {
        const next = props.messages[j]!;
        if (next.role === "user") break;
        if (next.role === "task_card" && next.taskId) {
          const task = taskById.get(next.taskId);
          const taskInbox = inboxByTaskId.get(next.taskId) ?? [];
          const decision = taskInbox.find((it) => it.decisionKey === "decision_required");
          badge = task ? formatTaskStatus(task.status, task.waitingReason) : "任务";
          preview =
            task?.status === "completed" && task.resultSummary?.trim()
              ? stripMarkdownPreview(task.resultSummary, 160)
              : buildLiveLine(task, props.liveProgress[next.taskId], decision);
          break;
        }
        if (next.role === "assistant") {
          const activelyStreaming = next.status === "streaming";
          if (activelyStreaming) badge = "回复中";
          preview = next.content.trim()
            ? stripMarkdownPreview(next.content, 160)
            : activelyStreaming
              ? "正在思考中…"
              : "已完成";
          break;
        }
      }
      turns.push({ id: msg.messageId, prompt, preview, badge });
    }
    return turns;
  }, [props.messages, taskById, inboxByTaskId, props.liveProgress]);

  return (
    <div className="thread-stage">
      <ConversationMinimap
        items={navItems}
        scrollRef={scrollRef}
        onJump={() => suspendFollow()}
      />
      <div className={navItems.length >= 2 ? "thread has-minimap" : "thread"} ref={scrollRef}>
        <div className="thread-inner" ref={innerRef}>
        {props.messages.length > 0 && props.hasOlderMessages && (
          <div className="thread-older">
            <button type="button" className="btn-link" disabled={props.loadingOlder} onClick={requestOlder}>
              {props.loadingOlder ? "正在载入更早消息…" : "↑ 加载更早消息"}
            </button>
          </div>
        )}
        {props.loadingSession && !props.messages.length ? (
          <div className="welcome muted" role="status">正在打开主对话…</div>
        ) : props.messages.length === 0 ? (
          <div className="welcome">
            <TimoLogo size={46} className="welcome-logo" />
            <h1 className="welcome-title">今天想完成什么？</h1>
            {props.cleared && <p className="muted">已清屏。对话上下文仍保留，任务照常运行。</p>}
            <div className="starter-row">
              <button type="button" className="starter-chip" onClick={props.onOpenCapabilities}>查看能力</button>
            </div>
          </div>
        ) : (
          props.messages.map((msg, msgIdx) => {
            if (msg.role === "user") {
              const atts = msg.attachments ?? [];
              const token = readSessionToken();
              const authUrl = (u: string) => (token ? `${u}${u.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : u);
              return (
                <div key={msg.messageId} data-nav-id={msg.messageId} className="msg-user-wrap">
                  <div className="msg-user">
                    {atts.length > 0 && (
                      <div className="msg-attach-list">
                        {atts.map((att) =>
                          att.isImage ? (
                            <a
                              key={att.id}
                              href={authUrl(att.url)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="msg-attach-img-link"
                              title={`点击查看原图：${att.name}`}
                            >
                              <img src={authUrl(att.url)} alt={att.name} className="msg-attach-img" />
                            </a>
                          ) : (
                            <a
                              key={att.id}
                              href={authUrl(att.url)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="msg-attach-file"
                              title={`点击下载：${att.name}`}
                            >
                              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                                <polyline points="14 2 14 8 20 8" />
                              </svg>
                              <span className="msg-attach-file-name">{att.name}</span>
                              <span className="muted mono" style={{ fontSize: 10 }}>
                                {formatAttachmentBytes(att.sizeBytes)}
                              </span>
                            </a>
                          ),
                        )}
                      </div>
                    )}
                    {msg.content && <div>{msg.content}</div>}
                  </div>
                </div>
              );
            }

            if (msg.role === "task_card" && msg.taskId) {
              const task = taskById.get(msg.taskId);
              const taskInbox = inboxByTaskId.get(msg.taskId) ?? [];
              const live = props.liveProgress[msg.taskId];
              return (
                <InlineTaskCard
                  key={msg.messageId}
                  message={msg}
                  task={task}
                  inboxItems={taskInbox}
                  live={live}
                  onOpen={() => props.onOpenTask(msg.taskId!)}
                  onStop={() => props.onStopTask(msg.taskId!)}
                  onRetry={() => props.onRetryTask(msg.taskId!)}
                  onResolve={(action, approved) => props.onResolveDecision(msg.taskId!, action, approved)}
                  onDismiss={(key) => props.onDismissInbox(msg.taskId!, key)}
                />
              );
            }

            const hasNewerUserTurn = props.messages.slice(msgIdx + 1).some((m) => m.role === "user");
            const isActivelyStreaming = msg.status === "streaming";
            const steps = props.chatSteps?.[msg.messageId] ?? [];
            const isInterrupted = !isActivelyStreaming && (msg.status === "error" || msg.content.includes("生成中断"));
            const prevUserPrompt = [...props.messages.slice(0, msgIdx)].reverse().find((m) => m.role === "user")?.content.trim() ?? "";

            return (
              <div key={msg.messageId} className="msg-assistant">
                <div className="msg-assistant-head">
                  <TimoLogo size={20} className="msg-avatar-logo" />
                  <span className="msg-assistant-name">Timo</span>
                  {msg.executorId && (
                    <span className="msg-agent-tag">
                      <AgentLogo id={msg.executorId} size={12} />
                      <span>{agentLabel(msg.executorId)}</span>
                    </span>
                  )}
                  {isActivelyStreaming && (
                    <button
                      type="button"
                      className="btn-link"
                      style={{ marginLeft: "auto" }}
                      onClick={() => props.onStopChat(msg.messageId)}
                    >
                      停止生成
                    </button>
                  )}
                </div>
                {steps.length > 0 && (
                  <ChatStepsToggle steps={steps} streaming={isActivelyStreaming} />
                )}
                <div className="msg-assistant-body">
                  {msg.content ? (
                    <Markdown content={msg.content} />
                  ) : isActivelyStreaming ? (
                    <div className="thinking-line">
                      <span className="dot dot-warning dot-pulse" />
                      <span className="muted">
                        {steps.length > 0 ? `正在处理：${steps[steps.length - 1]!.summary.slice(0, 72)}…` : "思考中…"}
                      </span>
                    </div>
                  ) : (
                    <span className="muted">已完成</span>
                  )}
                  {isInterrupted && !hasNewerUserTurn && (
                    <div className="msg-retry-bar">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => props.onQuickPrompt("请接着上一条被中断的进度继续完成，直接给出完整最终结论，不要重复已做过的步骤。")}
                      >
                        接着继续完成
                      </button>
                      {prevUserPrompt && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => props.onQuickPrompt(prevUserPrompt)}
                        >
                          重新执行
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        </div>
      </div>
      <ScrollToBottomButton
        visible={showScrollButton && props.messages.length > 0}
        active={isStreaming}
        onClick={() => scrollToBottom("smooth")}
      />
    </div>
  );
}

function ChatStepsToggle(props: { steps: ChatStepFrame[]; streaming: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const latest = props.steps[props.steps.length - 1]!;
  const latestShort = latest.summary.replace(/\s+/g, " ").trim().slice(0, 64);
  return (
    <div className="chat-steps-wrap">
      <button
        type="button"
        className="tl-group-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="tl-group-icon" aria-hidden="true">
          {props.streaming ? <span className="dot dot-warning dot-pulse" /> : "◎"}
        </span>
        <span className="tl-group-title">
          {props.streaming
            ? `正在执行（已完成 ${props.steps.length} 步）· ${latestShort}`
            : `已执行 ${props.steps.length} 步操作`}
        </span>
        <span className="tl-chevron" aria-hidden="true">
          {open ? "⌄" : "›"}
        </span>
      </button>
      {open && (
        <div className="tl-steps">
          {props.steps.map((s, idx) => (
            <div key={`${s.at}-${idx}`} className="tl-step-row">
              <span className="tl-step-icon mono" aria-hidden="true">
                {s.type === "patch" ? "✎" : s.type === "status" ? "•" : ">_"}
              </span>
              <span className="tl-step-label mono">{s.summary}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function InlineTaskCard(props: {
  message: ChatMessage;
  task?: TaskSummary;
  inboxItems: InboxItem[];
  live?: TaskProgressFrame;
  onOpen: () => void;
  onStop: () => void;
  onRetry: () => void;
  onResolve: (action: string, approved: boolean) => void;
  onDismiss: (decisionKey: string) => void;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const conclusionRef = useRef<HTMLDivElement | null>(null);

  const task = props.task;
  const status = task?.status;
  const isRunning = status === "accepted" || status === "running" || status === "verifying";
  const canStop = isRunning || status === "waiting";
  const canRetry = !task?.coordinated && (status === "failed" || status === "stopped");
  const decision = props.inboxItems.find((i) => i.decisionKey === "decision_required");
  const blocked = props.inboxItems.find((i) => i.decisionKey === "task_blocked_final");
  const title = task?.title || props.message.content.split("\n")[0]?.slice(0, 48) || "后台任务";
  const execId = task?.executorId || props.message.executorId;
  const conclusion = status === "completed" ? (task?.resultSummary?.trim() || "") : "";

  useEffect(() => {
    const el = conclusionRef.current;
    if (!el || !conclusion) {
      setOverflows(false);
      return;
    }
    const measure = () => {
      setOverflows(el.scrollHeight > CONCLUSION_COLLAPSED_HEIGHT + 8);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [conclusion, expanded]);

  if (!task || !status) {
    return (
      <article className="live-task-card">
        <div className="live-task-head">
          <span className="live-task-title">{title}</span>
          <span className="muted" role="status">状态待同步</span>
        </div>
        <div className="live-task-foot">
          <button type="button" className="btn-link" style={{ marginLeft: "auto" }} onClick={props.onOpen}>
            查看详情 →
          </button>
        </div>
      </article>
    );
  }
  const liveLine = buildLiveLine(task, props.live, decision);
  return (
    <article className="live-task-card">
      <div
        className="live-task-head"
        role="button"
        tabIndex={0}
        onClick={props.onOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.onOpen();
          }
        }}
      >
        <span className={statusDot(status, isRunning)} />
        <span className="live-task-title">{title}</span>
        {execId && (
          <span className="live-task-meta">
            <AgentLogo id={execId} size={12} />
            <span>{agentLabel(execId)}</span>
          </span>
        )}
        <span className={`status-pill status-${status}`}>
          {formatTaskStatus(status, task?.waitingReason)}
        </span>
      </div>

      {conclusion ? (
        <div className="task-conclusion-box">
          <div
            ref={conclusionRef}
            className={expanded ? "task-conclusion-content is-expanded" : "task-conclusion-content"}
          >
            <Markdown content={conclusion} />
          </div>
          {!expanded && overflows && <div className="task-conclusion-fade" aria-hidden="true" />}
          {overflows && (
            <button
              type="button"
              className="task-conclusion-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起 ⌃" : "展开 ⌄"}
            </button>
          )}
        </div>
      ) : (
        <div className="live-task-body">
          <span className={status === "failed" ? "live-task-line is-error" : "live-task-line"}>
            {liveLine}
          </span>
          {isRunning && task?.createdAt && <TaskElapsed createdAt={task.createdAt} />}
        </div>
      )}

      <div className="live-task-foot">
        {decision && decision.action && task?.waitingReason === "needs_human_decision" ? (
          <>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => decision.action === "resolve_watchdog_block" ? props.onRetry() : props.onResolve(decision.action!, true)}>
              {decision.action === "resolve_watchdog_block" ? "再试一次" : decision.action === "verify.human_signoff" ? "确认交付" : "批准并恢复"}
            </button>
            <button type="button" className="btn btn-outline-muted btn-sm" onClick={() => decision.action === "resolve_watchdog_block" ? props.onStop() : props.onResolve(decision.action!, false)}>
              {decision.action === "resolve_watchdog_block" ? "停止任务" : "拒绝"}
            </button>
            {decision.action !== "resolve_watchdog_block" && <button type="button" className="btn btn-danger btn-sm" onClick={props.onStop}>
              停止
            </button>}
          </>
        ) : (
          <>
            {canRetry && (
              <button type="button" className="btn btn-primary btn-sm" onClick={props.onRetry}>
                重试任务
              </button>
            )}
            {blocked && (
              <button type="button" className="btn btn-outline-muted btn-sm" onClick={() => props.onDismiss(blocked.decisionKey)}>
                移出待处理
              </button>
            )}
            {canStop && (
              <button type="button" className="btn btn-danger btn-sm" onClick={props.onStop}>
                停止任务
              </button>
            )}
          </>
        )}
        <button type="button" className="btn-link" style={{ marginLeft: "auto" }} onClick={props.onOpen}>
          查看详情 →
        </button>
      </div>
    </article>
  );
}

function TaskElapsed({ createdAt }: { createdAt: string }): React.JSX.Element | null {
  const start = Date.parse(createdAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!Number.isFinite(start)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  const elapsed = Math.floor((now - start) / 1000);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor(elapsed / 60) % 60;
  const clock = [minutes, elapsed % 60].map(value => String(value).padStart(2, "0")).join(":");
  return <span className="live-task-elapsed">已用 {hours ? hours + ":" : ""}{clock}</span>;
}

function buildLiveLine(
  task: TaskSummary | undefined,
  live: TaskProgressFrame | undefined,
  decision: InboxItem | undefined,
): string {
  if (!task) return "状态待同步";
  if (decision && task.waitingReason === "needs_human_decision") {
    return task.progress?.current ?? "需要你的决定，请查看详情后选择。";
  }
  if (task.status === "failed") {
    return task.progress?.current ?? "自动处理未能完成，请查看详情中的阻塞说明。";
  }
  if (task.status === "completed") {
    return describeTaskOutcome(task);
  }
  if (task.status === "stopped") {
    return task.progress?.current ?? "已停止";
  }
  if (task.status === "verifying") {
    return task.progress?.current ?? "正在独立验收…";
  }
  if (task.status !== "running" || task.coordinated || task.progress?.needsUser) {
    return task.progress?.current ?? formatTaskStatus(task.status, task.waitingReason);
  }
  // A cached frame can outlive the run that produced it, for example after retry.
  const fromStream = live && live.at > (task.liveAt ?? 0);
  const at = fromStream ? live.at : task.liveAt;
  if (at && at >= (Date.parse(task.updatedAt) || 0)) {
    switch (fromStream ? live.activity : task.activity) {
      case "reading": return "正在查阅文件或搜索资料";
      case "editing": return "正在编辑文件";
      case "command": return "正在运行命令";
      case "working": return task.progress?.current ?? "正在处理任务";
      case "settling": return "代理已生成结果，正在收尾";
      case "error": return "执行器报告异常，正在跟进";
    }
  }
  if (task.progress?.current) return task.progress.current;
  const repos = task.repoNames && task.repoNames.length > 0 ? `（工作区：${task.repoNames.join("、")}）` : "";
  return `正在准备执行环境${repos}…`;
}

function statusDot(status: string, pulse = false): string {
  const base =
    status === "completed"
      ? "dot dot-success"
      : status === "failed"
        ? "dot dot-error"
        : status === "waiting" || status === "running" || status === "verifying" || status === "accepted"
          ? "dot dot-warning"
          : "dot";
  return pulse ? `${base} dot-pulse` : base;
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
