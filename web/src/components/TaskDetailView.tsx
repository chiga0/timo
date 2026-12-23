import { Markdown } from "./Markdown.js";
import { useEffect, useRef, useState } from "react";
import type {
  ExecutorDescriptor,
  ExecutorProviderCatalog,
  InboxItem,
  Proposal,
  RunStreamEvent,
  SkillRecord,
  TaskDetail,
  TaskEvent,
  TimoUserSettings,
} from "../api.js";
import { AgentLogo, agentLabel } from "./AgentIcons.js";
import { Composer, EMPTY_COMPOSER_DRAFT, type ComposerDraft } from "./Composer.js";
import { TaskTimeline, formatDuration, type LocalSteerItem } from "./TaskTimeline.js";
import { ScrollToBottomButton, useAutoScroll } from "./ScrollNav.js";
import { formatTaskStatus, formatWaitingReason, describeBlocker } from "../status.js";
import { useImeGuard } from "./ime.js";

/**
 * Full-width task-centric detail page (entered via Task Card "查看详情 →" or
 * clicking a task in the left sidebar). Replaces the cramped 340px right drawer
 * with a clean two-column workspace:
 * - Main column: priority banners, unclipped GFM/Mermaid final conclusion, live
 *   execution stream timeline, and in-flight steering input.
 * - Side rail: original request, modified repos/MR/CI, independent verification
 *   evidence (collapsible stderr/JSON), and advanced controls (handoff/propose).
 */
export function TaskDetailView(props: {
  detail: TaskDetail | null;
  onAnswer: (taskId: string, questionId: string, answer: string) => void;
  onRetryCoordinatedSteps?: (taskId: string, stepId?: string) => void;
  events: TaskEvent[];
  executors: ExecutorDescriptor[];
  executorProviders?: Record<string, ExecutorProviderCatalog>;
  skills?: SkillRecord[];
  settings?: TimoUserSettings | null;
  runIds: string[];
  activeRunId: string | null;
  runEvents: RunStreamEvent[];
  inbox: InboxItem[];
  proposals: Proposal[];
  onBack: () => void;
  onSelectRun: (runId: string) => void;
  onSteer: (taskId: string, message: string) => Promise<{ accepted: boolean; reason?: string }>;
  onHandoff: (taskId: string, executorId: string, reason?: string, model?: string) => void;
  onReconcileOperation: (operationId: string) => void;
  onResolveOperation: (operationId: string, resolution: "confirmed_absent") => void;
  onStop: (taskId: string) => void;
  onRetry: (taskId: string, options?: { executorId?: string; model?: string }) => void;
  onAmendAndRetry?: (
    taskId: string,
    expectedBriefVersion: number,
    nextGoal: string,
    options?: { executorId?: string; model?: string },
  ) => void;
  onRenameTask: (taskId: string, title: string) => void;
  onArchiveTask: (taskId: string, archived: boolean) => void;
  onDeleteTask: (taskId: string, force: boolean) => void;
  onProposeGoal: (taskId: string, goal: string) => void;
  onConfirmProposal: (proposalId: string) => void;
  onCancelProposal: (proposalId: string) => void;
  onResolve: (taskId: string, action: string, approved: boolean) => void;
  onDismissInbox: (taskId: string, decisionKey: string) => void;
}): React.JSX.Element {
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [showProof, setShowProof] = useState(false);
  const [copiedConclusion, setCopiedConclusion] = useState(false);
  const [goal, setGoal] = useState("");
  const [composerDraft, setComposerDraft] = useState<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
  const [selectedExecutor, setSelectedExecutor] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [localSteers, setLocalSteers] = useState<LocalSteerItem[]>([]);
  const pageScrollRef = useRef<HTMLDivElement | null>(null);
  const pageInnerRef = useRef<HTMLDivElement | null>(null);
  const ime = useImeGuard();

  const detail = props.detail;
  const decision = props.inbox.find((item) => item.taskId === detail?.taskId && item.decisionKey === "decision_required");
  const blocked = props.inbox.find((item) => item.taskId === detail?.taskId && item.decisionKey === "task_blocked_final");
  const unknownOps = (detail?.operations ?? []).filter((op) => op.status === "unknown");
  const readyExecutors = props.executors.filter((e) => e.available);

  useEffect(() => {
    setConfirmStop(false);
    setConfirmDelete(false);
    setEditingTitle(false);
    setShowProof(false);
    setLocalSteers([]);
    setComposerDraft(EMPTY_COMPOSER_DRAFT);
  }, [detail?.taskId]);

  useEffect(() => {
    const nextExec = detail?.executorId || readyExecutors[0]?.id || "";
    setSelectedExecutor(nextExec);
    const saved = nextExec ? props.settings?.assistant.executorModels[nextExec] ?? "" : "";
    setSelectedModel(saved);
  }, [detail?.taskId, detail?.executorId]);

  // Auto-scroll task detail timeline to bottom when opening/switching task or run, and while live events stream.
  const assistantLen =
    detail?.result && typeof detail.result === "object" && typeof (detail.result as { assistantText?: unknown }).assistantText === "string"
      ? (detail.result as { assistantText: string }).assistantText.length
      : 0;
  const pageScroll = useAutoScroll({
    scrollRef: pageScrollRef,
    contentRef: pageInnerRef,
    resetKey: `${detail?.taskId ?? "loading"}:${props.activeRunId ?? "none"}`,
    contentVersion: `${props.runEvents.length}:${props.events.length}:${localSteers.length}:${assistantLen}:${detail?.status ?? ""}`,
  });

  if (!detail) {
    return (
      <div className="task-page">
        <div className="task-page-bar">
          <button type="button" className="btn btn-sm" onClick={props.onBack}>
            ← 返回
          </button>
          <span className="muted small">加载任务详情…</span>
        </div>
        <div className="task-page-scroll">
          <div className="task-page-inner">
            <div className="empty-box">正在同步任务状态…</div>
          </div>
        </div>
      </div>
    );
  }

  const isTerminal = detail.status === "completed" || detail.status === "failed" || detail.status === "stopped";
  const isRunning = detail.status === "accepted" || detail.status === "running" || detail.status === "verifying";
  const decisionAction = decision?.action ?? null;
  const watchdog = props.events.filter((event) => event.type === "watchdog_signal").at(-1);

  const assistantText =
    detail.result && typeof detail.result === "object" && typeof (detail.result as { assistantText?: unknown }).assistantText === "string"
      ? (detail.result as { assistantText: string }).assistantText.trim()
      : "";

  const modifiedRepos = (detail.repos ?? []).filter(
    (repo) => (repo.headSha && repo.baseSha && repo.headSha !== repo.baseSha) || Boolean(repo.mrId),
  );

  const copyConclusion = () => {
    if (!assistantText) return;
    void navigator.clipboard?.writeText(assistantText).then(() => {
      setCopiedConclusion(true);
      window.setTimeout(() => setCopiedConclusion(false), 1500);
    });
  };

  const activeExecutorId = selectedExecutor || detail.executorId || readyExecutors[0]?.id || "";
  const savedDefaultModel = activeExecutorId ? props.settings?.assistant.executorModels[activeExecutorId] ?? "" : "";
  const effectiveModel = selectedModel.trim();
  const providerSwitched = Boolean(activeExecutorId && detail.executorId && activeExecutorId !== detail.executorId);
  const modelSwitched = Boolean(effectiveModel && effectiveModel !== savedDefaultModel);
  const wantsSwitch = providerSwitched || modelSwitched;
  const canInteract = !detail.coordinated && detail.status !== "completed" && detail.status !== "stopping";

  const submitTaskComposer = (msg: string) => {
    const trimmed = msg.trim();
    if (isRunning) {
      if (wantsSwitch) {
        const reason = trimmed || `切换至 ${agentLabel(activeExecutorId)}${effectiveModel ? ` (${effectiveModel})` : ""}`;
        props.onHandoff(detail.taskId, activeExecutorId, reason, effectiveModel || undefined);
        return;
      }
      if (!trimmed) return;
      const id = `steer-${Date.now()}`;
      pageScroll.scrollToBottom("smooth");
      void props.onSteer(detail.taskId, trimmed).then((res) => {
        setLocalSteers((prev) => [...prev, { id, text: trimmed, at: Date.now(), accepted: res.accepted, reason: res.reason }]);
        pageScroll.scrollToBottom("smooth");
      });
      return;
    }

    const opts = {
      ...(activeExecutorId ? { executorId: activeExecutorId } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
    };
    if (trimmed && props.onAmendAndRetry) {
      const nextGoal = detail.requestText ? `${detail.requestText}\n\n[补充变更要求]\n${trimmed}` : trimmed;
      props.onAmendAndRetry(detail.taskId, detail.briefVersion, nextGoal, opts);
    } else {
      props.onRetry(detail.taskId, opts);
    }
  };

  return (
    <div className="task-page">
      {/* Sticky Task Header */}
      <header className="task-page-bar">
        <div className="task-page-bar-left">
          <button type="button" className="btn btn-sm" onClick={props.onBack}>
            ← 返回
          </button>
          <span className="vsep" />
          <span className={statusDot(detail.status, isRunning)} />
          {editingTitle ? (
            <div className="row" style={{ gap: 6, flex: 1, minWidth: 0 }}>
              <input
                className="input"
                style={{ maxWidth: 360 }}
                value={titleDraft}
                maxLength={120}
                autoFocus
                placeholder="输入任务标题（留空恢复默认）"
                onChange={(event) => setTitleDraft(event.target.value)}
                {...ime.compositionProps}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !ime.isImeEvent(event)) {
                    event.preventDefault();
                    setEditingTitle(false);
                    props.onRenameTask(detail.taskId, titleDraft.trim());
                  } else if (event.key === "Escape") {
                    setEditingTitle(false);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setEditingTitle(false);
                  props.onRenameTask(detail.taskId, titleDraft.trim());
                }}
              >
                保存
              </button>
              <button type="button" className="btn-link" onClick={() => setEditingTitle(false)}>
                取消
              </button>
            </div>
          ) : (
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <h1
                className="task-page-title"
                title="双击重命名"
                onDoubleClick={() => {
                  setTitleDraft(detail.title ?? "");
                  setEditingTitle(true);
                }}
              >
                {detail.title || detail.taskId.slice(0, 8)}
              </h1>
              <button
                type="button"
                className="btn-link"
                style={{ flexShrink: 0 }}
                onClick={() => {
                  setTitleDraft(detail.title ?? "");
                  setEditingTitle(true);
                }}
              >
                重命名
              </button>
            </div>
          )}
          <span className={`status-pill status-${detail.status}`} style={{ marginLeft: 4 }}>
            {formatTaskStatus(detail.status, detail.waitingReason)}
            {detail.archivedAt ? " · 已归档" : ""}
          </span>
          {detail.executorId && (
            <span className="msg-agent-tag">
              <AgentLogo id={detail.executorId} size={12} />
              <span>{agentLabel(detail.executorId)}</span>
            </span>
          )}
        </div>

        <div className="task-page-bar-actions">
          {confirmStop ? (
            <>
              <span className="muted small">确认停止并作废当前执行？</span>
              <button
                type="button"
                className="btn btn-danger-solid btn-sm"
                onClick={() => {
                  setConfirmStop(false);
                  props.onStop(detail.taskId);
                }}
              >
                确认停止
              </button>
              <button type="button" className="btn-link" onClick={() => setConfirmStop(false)}>
                取消
              </button>
            </>
          ) : confirmDelete ? (
            <>
              <span className="muted small">{!isTerminal ? "任务仍在运行，强停并删除？" : "删除后不可恢复，确认？"}</span>
              <button
                type="button"
                className="btn btn-danger-solid btn-sm"
                onClick={() => {
                  setConfirmDelete(false);
                  props.onDeleteTask(detail.taskId, !isTerminal);
                }}
              >
                {!isTerminal ? "强停并删除" : "确认删除"}
              </button>
              <button type="button" className="btn-link" onClick={() => setConfirmDelete(false)}>
                取消
              </button>
            </>
          ) : (
            <>
              {!isTerminal && (
                <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmStop(true)}>
                  停止
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => props.onArchiveTask(detail.taskId, !detail.archivedAt)}
              >
                {detail.archivedAt ? "取消归档" : "归档"}
              </button>
              <button type="button" disabled={detail.coordinated && !isTerminal} className="btn btn-danger btn-sm" onClick={() => setConfirmDelete(true)}>
                删除
              </button>
            </>
          )}
        </div>
      </header>

      {/* Scrollable Spacious Task Body */}
      <div className="task-page-scroll" ref={pageScrollRef}>
        <div className="task-page-inner" ref={pageInnerRef}>
          {/* Priority Human Action Banners */}
          {decision && decisionAction && (
            <section className="card task-banner-card is-warning">
              <header className="card-head">
                <span className="row" style={{ gap: 6 }}>
                  <span className="dot dot-warning dot-pulse" />
                  <span>需要你拍板</span>
                </span>
              </header>
              <div className="card-body row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
                <div className="small">
                  {decisionAction === "resolve_watchdog_block" ? <>{describeBlocker(decision.summary)}<details><summary>诊断详情</summary><div>{decision.summary}</div></details></> : decision.summary}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => decisionAction === "resolve_watchdog_block" ? props.onRetry(detail.taskId) : props.onResolve(detail.taskId, decisionAction, true)}
                  >
                    {decisionAction === "resolve_watchdog_block" ? "再试一次" : decisionAction === "verify.human_signoff" ? "确认交付" : "批准并恢复"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline-muted btn-sm"
                    onClick={() => decisionAction === "resolve_watchdog_block" ? props.onStop(detail.taskId) : props.onResolve(detail.taskId, decisionAction, false)}
                  >
                    {decisionAction === "resolve_watchdog_block" ? "停止任务" : "拒绝"}
                  </button>
                </div>
              </div>
            </section>
          )}

          {blocked && detail.status === "failed" && (
            <section className="card task-banner-card is-error">
              <header className="card-head">
                <span className="row" style={{ gap: 6 }}>
                  <span className="dot dot-error" />
                  <span>任务已阻塞</span>
                </span>
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => props.onDismissInbox(detail.taskId, blocked.decisionKey)}
                >
                  移出待处理
                </button>
              </header>
              <div className="card-body row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
                <div className="small" style={{ color: "var(--error)" }}>{describeBlocker(blocked.summary)}<details><summary>技术详情</summary><pre style={{ whiteSpace: "pre-wrap" }}>{blocked.summary}</pre></details></div>
                <button type="button" hidden={detail.coordinated} className="btn btn-primary btn-sm" onClick={() => props.onRetry(detail.taskId)}>
                  重新执行
                </button>
              </div>
            </section>
          )}

          {props.proposals.map((proposal) => (
            <section key={proposal.proposalId} className="card">
              <header className="card-head">
                <span>待确认变更 · Diff</span>
                <span className="mono muted small">v{proposal.expectedBriefVersion}</span>
              </header>
              <div className="card-body stack small">
                <div className="card-box mono stack">
                  {proposal.change.diff.map((line, index) => (
                    <div key={index}>
                      <div className="muted">- {line.field}: {line.before}</div>
                      <div>+ {line.field}: {line.after}</div>
                    </div>
                  ))}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => props.onConfirmProposal(proposal.proposalId)}>
                    确认生效
                  </button>
                  <button type="button" className="btn btn-outline-muted btn-sm" onClick={() => props.onCancelProposal(proposal.proposalId)}>
                    取消
                  </button>
                </div>
              </div>
            </section>
          ))}

          {unknownOps.map((op) => (
            <section key={op.operationId} className="card task-banner-card is-warning">
              <header className="card-head">
                <span>外部效果未知 · 对账核查</span>
                <span className="mono muted small">{op.kind}</span>
              </header>
              <div className="card-body stack small">
                <div className="muted">回执丢失，系统已阻止盲目重发。请先向平台核查真实状态：</div>
                <details className="card-box mono">
                  <summary>技术详情</summary>
                  <div>op: {op.operationId}</div>
                  <div>key: {op.operationKey ?? op.clientRequestId}</div>
                  {op.reconciledAt && <div className="muted">上次核查: {new Date(op.reconciledAt).toLocaleTimeString()}</div>}
                </details>
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-outline-muted btn-sm"
                    onClick={() => props.onReconcileOperation(op.operationId)}
                  >
                    重新向平台核查
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline-muted btn-sm"
                    onClick={() => props.onResolveOperation(op.operationId, "confirmed_absent")}
                  >
                    人工确认不存在（允许重试）
                  </button>
                </div>
              </div>
            </section>
          ))}

          {/* Main 2-Column Task Detail Grid */}
          <div className="task-page-grid">
            {/* Primary Left Column: Codex-style Chat Timeline (auto-collapsed tools + Markdown conclusion + Steer) */}
            <div className="task-page-main stack" style={{ gap: 14 }}>
              {detail.reviewSteps && (
                <section className="card" aria-label="协作分工">
                  <header className="card-head">
                    <span>协作分工</span>
                    {detail.coordinated && (detail.status === "failed" || detail.status === "stopped") && props.onRetryCoordinatedSteps && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => props.onRetryCoordinatedSteps?.(detail.taskId)}
                      >
                        重试未完成步骤
                      </button>
                    )}
                  </header>
                  <div className="card-body stack small">
                    {detail.reviewSteps.map(step => (
                      <div key={step.taskId} className="stack" style={{ overflowWrap: "anywhere" }}>
                        <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                          <strong>{stepLabel(detail, step.id)} · {agentLabel(step.executorId)} · {step.waitingReason === "coordinating" ? "等待前置步骤或空位" : formatTaskStatus(step.status, step.waitingReason)}</strong>
                          {detail.coordinated && (detail.status === "failed" || detail.status === "stopped") && (step.status === "failed" || step.status === "stopped") && props.onRetryCoordinatedSteps && (
                            <button
                              type="button"
                              className="btn btn-outline-muted btn-sm"
                              onClick={() => props.onRetryCoordinatedSteps?.(detail.taskId, step.id)}
                            >
                              重试此步骤
                            </button>
                          )}
                        </div>
                        {step.lastActivityAt && step.waitingReason !== "coordinating" && (
                          <span className="muted">
                            {step.durationMs !== undefined && <span title="从最近一次开始执行到完成，含本轮修正时间">用时 {step.durationMs < 1000 ? "不足 1 秒" : formatDuration(Math.floor(step.durationMs / 1000))} · </span>}
                            最近活动 <time dateTime={step.lastActivityAt}>{formatDateTime(step.lastActivityAt)}</time>
                          </span>
                        )}
                        {!detail.deliberation && <div>{step.requestText}</div>}
                        {step.dependsOn.length > 0 && <span className="muted">依据前序报告 · {step.dependsOn.map(id => stepLabel(detail, id)).join("、")}</span>}
                        {(detail.deliberation || step.report) && (
                          <details>
                            <summary>{detail.deliberation ? (step.report ? "查看报告与分工" : "查看分工要求") : "查看分析报告"}</summary>
                            {step.report && <Markdown content={step.report} />}
                            {detail.deliberation && <div className="muted">分工要求 · {step.requestText}</div>}
                          </details>
                        )}
                        {step.question && <form key={step.question.id} className="stack" onSubmit={event => {
                          event.preventDefault();
                          const answer = String(new FormData(event.currentTarget).get("answer") ?? "").trim();
                          if (answer && step.question) props.onAnswer(detail.taskId, step.question.id, answer);
                        }}>
                          <label>{step.question.text}<textarea className="input" name="answer" maxLength={2000} required /></label>
                          <button type="submit" className="btn btn-primary btn-sm">答复并继续分析</button>
                        </form>}
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {detail.progress && (
                <section className="card" aria-label="任务进展">
                  <header className="card-head">{detail.progress.current}</header>
                  <div className="card-body stack small">
                    <div>已有进展：{detail.progress.completed}</div>
                    <div>接下来：{detail.progress.next}</div>
                    <div className="muted">{detail.progress.needsUser ? "需要你处理" : isTerminal ? "无需操作" : "Timo 正在跟进"} · 最近活动 {formatDateTime(detail.progress.lastActivityAt)}</div>
                  </div>
                </section>
              )}
              <section className="card">
                <header className="card-head">
                  <span className="row" style={{ gap: 7 }}>
                    <span>处理过程</span>
                    {isRunning && <span className="dot dot-warning dot-pulse" />}
                  </span>
                  <div className="row" style={{ gap: 8 }}>
                    {props.runIds.length > 1 ? (
                      <select
                        aria-label="选择运行记录"
                        className="chip-select mono"
                        value={props.activeRunId ?? ""}
                        onChange={(event) => props.onSelectRun(event.target.value)}
                      >
                        {props.runIds.map((id, index) => (
                          <option key={id} value={id}>
                            第 {index + 1} 次执行
                          </option>
                        ))}
                      </select>
                    ) : props.activeRunId ? (
                      <span className="muted small">当前执行</span>
                    ) : null}
                  </div>
                </header>
                <div className="card-body stack" style={{ gap: 12 }}>
                  <div className="task-timeline-flow">
                    <TaskTimeline
                      requestText={detail.requestText}
                      status={detail.status}
                      isRunning={isRunning}
                      assistantText={assistantText}
                      failureReason={!blocked ? detail.failureReason : null}
                      runEvents={props.runEvents}
                      taskEvents={props.events}
                      localSteers={localSteers}
                      hasActiveRun={Boolean(props.activeRunId)}
                      onCopyConclusion={assistantText ? copyConclusion : undefined}
                      copiedConclusion={copiedConclusion}
                    />
                  </div>

                  {canInteract && (
                    <Composer
                      inline
                      disabled={false}
                      draft={composerDraft}
                      onDraftChange={setComposerDraft}
                      placeholder={
                        isRunning
                          ? wantsSwitch
                            ? "交接说明（可选）…"
                            : "输入纠偏指令…"
                          : "补充要求，或直接继续…"
                      }
                      submitLabel={isRunning ? (wantsSwitch ? "切换交接" : "发送") : "继续"}
                      allowEmptySubmit={!isRunning || wantsSwitch}
                      executors={props.executors}
                      executorProviders={props.executorProviders}
                      skills={props.skills}
                      settings={props.settings ?? null}
                      selectedExecutorId={activeExecutorId}
                      selectedModel={selectedModel}
                      onSelectExecutor={(id) => {
                        setSelectedExecutor(id);
                        setSelectedModel(props.settings?.assistant.executorModels[id] ?? "");
                      }}
                      onSelectModel={setSelectedModel}
                      onSubmit={(submission) => submitTaskComposer(submission.text)}
                    />
                  )}
                </div>
              </section>
            </div>

            {/* Right Evidence & Control Rail */}
            <aside className="task-page-rail stack" style={{ gap: 12 }}>
              <section className="card">
                <header className="card-head">
                  <span>概览</span>
                </header>
                <div className="card-body">
                  <dl className="kv">
                    <dt>状态</dt>
                    <dd>{formatTaskStatus(detail.status, detail.waitingReason)}</dd>
                    <dt>当前代理</dt>
                    <dd className="mono">{detail.executorId ?? "—"}</dd>
                    {detail.waitingReason && (
                      <>
                        <dt>等待原因</dt>
                        <dd>{formatWaitingReason(detail.waitingReason)}</dd>
                      </>
                    )}
                    <dt>创建</dt>
                    <dd className="mono">{formatDateTime(detail.createdAt)}</dd>
                    <dt>更新</dt>
                    <dd className="mono">{formatDateTime(detail.updatedAt)}</dd>
                  </dl>
                </div>
              </section>

              {modifiedRepos.length > 0 && (
                <section className="card">
                  <header className="card-head">
                    <span>代码改动与交付物</span>
                    <span className="mono muted small">
                      {(detail.result as { productionDeployed?: boolean } | null)?.productionDeployed === false
                        ? "生产未发布"
                        : `${modifiedRepos.length} 仓`}
                    </span>
                  </header>
                  <div className="card-body stack small">
                    {modifiedRepos.map((repo) => (
                      <div key={repo.name} className="card-box stack" style={{ gap: 4 }}>
                        <div className="row">
                          <span className={ciDot(repo.ciStatus)} />
                          <span className="mono" style={{ fontWeight: 600 }}>{repo.name}</span>
                          {repo.reused && <span className="badge-pill">复用分支</span>}
                          {repo.fallbackReason === "branch_leased" && <span className="badge-pill">并发已隔离</span>}
                        </div>
                        <details className="small muted"><summary>分支、版本与本地路径</summary>
                        <div className="mono" style={{ overflowWrap: "anywhere" }}>{repo.branch || repo.baseRef}</div>
                        <div className="muted mono" style={{ fontSize: 11 }}>
                          {shortSha(repo.baseSha)} → {shortSha(repo.headSha)}
                        </div>
                        {repo.worktreePath && (
                          <div className="muted mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                            {repo.worktreePath}
                          </div>
                        )}
                        </details>
                        {(repo.mrId || repo.ciStatus) && (
                          <div className="row mono" style={{ fontSize: 11 }}>
                            <span>
                              MR:{" "}
                              {repo.mrUrl ? (
                                <a href={repo.mrUrl} target="_blank" rel="noopener noreferrer" className="md-link">
                                  {repo.mrId ?? "查看"}
                                </a>
                              ) : (
                                repo.mrId ?? "—"
                              )}
                            </span>
                            <span style={{ marginLeft: "auto" }}>检查：{repo.ciStatus === "passed" ? "已通过" : repo.ciStatus === "failed" ? "未通过" : repo.ciStatus === "pending" ? "等待中" : repo.ciStatus === "stale" ? "需重新检查" : "待核实"}</span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {detail.kind !== "assistant_chat" && detail.kind !== "review" && (
                <section className="card">
                  <header className="card-head">
                    <span>结果检查</span>
                    {detail.result !== null && (
                      <button type="button" className="btn-link" onClick={() => setShowProof((open) => !open)}>
                        {showProof ? "收起原始结果" : "原始结果"}
                      </button>
                    )}
                  </header>
                  <div className="card-body stack small">
                    {detail.verification ? (
                      <>
                        <div className="row">
                          <span
                            className={
                              detail.verification.stale
                                ? "dot dot-warning"
                                : detail.verification.result === "accepted"
                                  ? "dot dot-success"
                                  : detail.verification.result === "rejected"
                                    ? "dot dot-error"
                                    : "dot dot-warning"
                            }
                          />
                          <span>
                            {verificationLabel(detail.verification.result)}
                            {detail.verification.stale ? "（已过期）" : ""}
                          </span>
                        </div>
                        {Array.isArray(detail.verification.findings) && detail.verification.findings.length > 0 && (
                          <div className="stack" style={{ gap: 6 }}>
                            {(detail.verification.findings as Array<{ code?: string; detail?: string }>).map((f, idx) => {
                              const raw = (f.detail || f.code || "验收未通过").trim();
                              const firstLine = raw.split(/\r?\n/)[0] ?? raw;
                              const shortSummary = firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine;
                              const hasMore = raw.length > shortSummary.length;
                              return (
                                <div key={idx} className="finding-item">
                                  <div className="finding-summary">{shortSummary}</div>
                                  {hasMore && (
                                    <details className="finding-details">
                                      <summary>展开完整错误输出</summary>
                                      <pre className="finding-pre mono">{raw}</pre>
                                    </details>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                        <div className="muted" style={{ fontSize: 11 }}>
                          {new Date(detail.verification.createdAt).toLocaleString()}
                        </div>
                      </>
                    ) : (
                      <div className="muted">暂无验收记录</div>
                    )}
                    {detail.result !== null && showProof && (
                      <pre className="card-box mono" style={{ margin: 0, whiteSpace: "pre-wrap", maxHeight: 280, overflow: "auto" }}>
                        {JSON.stringify(detail.result, null, 2)}
                      </pre>
                    )}
                  </div>
                </section>
              )}

              <details className="card" style={{ padding: 0 }}>
                <summary className="card-head" style={{ cursor: "pointer", listStyle: "none" }}>
                  <span>更多信息</span>
                  <span className="muted small">⌄</span>
                </summary>
                <div className="card-body stack" style={{ gap: 10 }}>
                  <div className="stack small">
                    <dl className="kv">
                      <dt>任务编号</dt><dd className="mono">{detail.taskId}</dd>
                      <dt>约定版本</dt><dd>{detail.briefVersion}</dd>
                      <dt>等待代码</dt><dd className="mono">{detail.waitingReason ?? "—"}</dd>
                    </dl>
                    <div className="row">
                      <span className={watchdog ? "dot dot-warning" : "dot dot-success"} />
                      <span>{watchdog ? `看门狗告警：${String((watchdog.payload as Record<string, unknown>).kind ?? "")}` : "看门狗健康"}</span>
                    </div>
                    {watchdog && <div className="muted mono">{String((watchdog.payload as Record<string, unknown>).detail ?? "")}</div>}
                    <dl className="kv">
                      {detail.executionObservation && <><dt>执行观测</dt><dd>{detail.executionObservation.state} · {formatDateTime(detail.executionObservation.observedAt)}</dd></>}
                      <dt>输入摘要</dt>
                      <dd className="mono">{detail.inputDigest.slice(0, 16)}…</dd>
                      <dt>thread</dt>
                      <dd className="mono">{detail.threadId ?? "—"}</dd>
                      <dt>run</dt>
                      <dd className="mono">{detail.runId ?? "—"}</dd>
                    </dl>
                    <details className="small">
                      <summary className="muted" style={{ cursor: "pointer" }}>
                        原始实时流（调试 · {props.runEvents.length}）
                      </summary>
                      <div className="task-event-log" style={{ marginTop: 6 }}>
                        {props.runEvents.length === 0 ? (
                          <div className="empty-box">{isRunning ? "等待代理输出实时步骤…" : "暂无原始事件"}</div>
                        ) : (
                          props.runEvents.map((ev) => (
                            <div key={`${ev.runId}:${ev.seq}`} className="event-line" style={{ alignItems: "flex-start" }}>
                              <span className="seq mono">{String(ev.seq).padStart(2, "0")}</span>
                              <span className={`event-type-tag mono event-type-${ev.type}`}>{ev.type}</span>
                              <span style={{ wordBreak: "break-word", flex: 1 }}>{ev.summary}</span>
                              <span className="muted mono" style={{ fontSize: 10, flexShrink: 0 }}>
                                {new Date(ev.at).toLocaleTimeString()}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    </details>
                  </div>

                  {!isTerminal && !detail.coordinated && (
                    <div className="stack small" style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                      <div style={{ fontWeight: 600 }}>目标变更 Diff</div>
                      <input
                        className="input"
                        placeholder="输入新目标…"
                        value={goal}
                        onChange={(event) => setGoal(event.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-outline-muted btn-sm"
                        disabled={goal.trim() === ""}
                        onClick={() => {
                          props.onProposeGoal(detail.taskId, goal.trim());
                          setGoal("");
                        }}
                      >
                        生成 Diff（v{detail.briefVersion + 1}）
                      </button>
                    </div>
                  )}
                </div>
              </details>
            </aside>
          </div>
        </div>
      </div>
      <ScrollToBottomButton
        visible={pageScroll.showScrollButton}
        active={isRunning}
        onClick={() => {
          pageScroll.scrollToBottom("smooth");
        }}
      />
    </div>
  );
}

function stepLabel(task: TaskDetail, id: string): string {
  if (!task.deliberation) return id;
  const labels: Record<string, string> = {
    "proposal-A": "提案 A · 快速交付",
    "proposal-B": "提案 B · 长期可靠性",
    "A-reviews-B": "A 审查方案 B",
    "B-reviews-A": "B 审查方案 A",
    revision: "综合修订",
    decision: "最终裁决",
  };
  return labels[id] ?? id;
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : "—";
}

function formatDateTime(raw: string | null | undefined): string {
  if (!raw) return "—";
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function verificationLabel(result: string): string {
  if (result === "accepted") return "已通过独立验收";
  if (result === "rejected") return "未通过独立验收";
  if (result === "incomplete") return "输入信息不完整";
  if (result === "waiting_external") return "等待外部 CI";
  return result;
}

function ciDot(status: string | null | undefined): string {
  if (status === "passed") return "dot dot-success";
  if (status === "failed" || status === "stale") return "dot dot-warning";
  return "dot";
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
