import { useEffect, useRef, useState } from "react";
import type { ChatSessionSummary, InboxItem, TaskSummary } from "../api.js";
import { formatTaskStatus, isTerminalStatus, statusDot } from "../status.js";
import { useImeGuard } from "./ime.js";

function sessionLabel(session: ChatSessionSummary): string {
  const title = session.title.trim();
  return title || "新会话";
}

function formatSessionTime(raw: string | null): string {
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function Sidebar(props: {
  tasks: TaskSummary[];
  inbox: InboxItem[];
  selectedTaskId: string | null;
  chatActive: boolean;
  hasChatMessages: boolean;
  chatSessions: ChatSessionSummary[];
  activeSessionId: string | null;
  onFocusMainChat: () => void;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onRenameSession: (sessionId: string, title: string) => void;
  /** Removes the whole session (and its messages) after an explicit confirm. */
  onDeleteSession: (sessionId: string) => void;
  onSelectTask: (taskId: string) => void;
  onRenameTask: (taskId: string, title: string) => void;
  onArchiveTask: (taskId: string, archived: boolean) => void;
  onDeleteTask: (taskId: string, force: boolean) => void;
  onOpenSettings: () => void;
}): React.JSX.Element {
  const [showTasks, setShowTasks] = useState(false);
  const [filter, setFilter] = useState<"active" | "archived">("active");
  const [menuTaskId, setMenuTaskId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [sessionDraft, setSessionDraft] = useState("");
  const [confirmSessionDeleteId, setConfirmSessionDeleteId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const sessionRenameInputRef = useRef<HTMLInputElement | null>(null);
  const ime = useImeGuard();

  useEffect(() => {
    if (renamingSessionId) {
      sessionRenameInputRef.current?.focus();
      sessionRenameInputRef.current?.select();
    }
  }, [renamingSessionId]);

  const commitSessionRename = (sessionId: string) => {
    const next = sessionDraft.trim();
    setRenamingSessionId(null);
    props.onRenameSession(sessionId, next);
  };

  // Filter out legacy conversational tasks (`assistant_chat`) from the background
  // task list so casual greetings never clutter background delivery tasks.
  const backgroundTasks = props.tasks.filter((t) => t.kind !== "assistant_chat");
  const activeTasks = backgroundTasks.filter((t) => !t.archivedAt);
  const archivedTasks = backgroundTasks.filter((t) => Boolean(t.archivedAt));
  const visibleTasks = filter === "archived" ? archivedTasks : activeTasks;
  const runningCount = activeTasks.filter(t => !isTerminalStatus(t.status)).length;
  const taskById = new Map(props.tasks.map((t) => [t.taskId, t]));

  useEffect(() => {
    if (!menuTaskId) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuTaskId(null);
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [menuTaskId]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const startRename = (task: TaskSummary) => {
    setMenuTaskId(null);
    setConfirmDeleteId(null);
    setRenamingId(task.taskId);
    setRenameDraft(task.title || "");
  };

  const commitRename = (taskId: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    props.onRenameTask(taskId, next);
  };

  return (
    <div className="sidebar-shell">
      <div className="sidebar-top">
        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className={props.chatActive ? "nav-primary-btn active" : "nav-primary-btn"}
            onClick={() => { setShowTasks(false); props.onFocusMainChat(); }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            <span>主对话</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title="新建会话"
            aria-label="新建会话"
            onClick={() => { setShowTasks(false); props.onNewSession(); }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
          </button>
        </div>
      </div>

      <section className="sidebar-inbox" aria-label="待我处理">
        <div className="group-label" style={{ marginTop: 4 }}>
          <span>待我处理</span>
          {props.inbox.length > 0 ? (
            <span className="badge-count mono">{props.inbox.length}</span>
          ) : (
            <span className="muted mono" style={{ marginLeft: "auto", fontSize: 11 }}>0</span>
          )}
        </div>
        {props.inbox.length > 0 && (
          <div className="nav-list sidebar-inbox-list">
            {props.inbox.map((item) => {
              const linked = taskById.get(item.taskId);
              const badge = item.decisionKey === "decision_required" ? "需决定" : "已阻塞";
              const dotClass = item.decisionKey === "task_blocked_final" ? "dot dot-error" : "dot dot-warning";
              return (
                <button
                  key={`${item.taskId}:${item.decisionKey}`}
                  type="button"
                  className={props.selectedTaskId === item.taskId ? "nav-item active" : "nav-item"}
                  onClick={() => props.onSelectTask(item.taskId)}
                >
                  <span className="row" style={{ gap: 6, minWidth: 0 }}>
                    <span className={dotClass} style={{ flexShrink: 0 }} />
                    <span className="t">{linked?.title || item.title}</span>
                    <span className="inbox-tag" style={{ marginLeft: "auto", flexShrink: 0 }}>{badge}</span>
                  </span>
                  <span className="s inbox-summary">{linked?.progress?.next ?? "请查看详情后决定下一步"}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <div className="sidebar-switch" role="group" aria-label="侧栏内容">
        <button type="button" aria-pressed={!showTasks} onClick={() => setShowTasks(false)}>会话</button>
        <button type="button" aria-pressed={showTasks} onClick={() => setShowTasks(true)}>
          任务{runningCount > 0 && <span className="sidebar-count" aria-label={runningCount + " 项进行中"}>{runningCount}</span>}
        </button>
      </div>
      <div className="sidebar-scroll" key={showTasks ? "tasks" : "sessions"}>
        {!showTasks ? <>
        {props.chatSessions.length === 0 ? (
          <div className="empty-box">暂无会话</div>
        ) : (
          <div className="nav-list">
            {props.chatSessions.map((session) => {
              const isActive = props.activeSessionId === session.sessionId;
              const isRenaming = renamingSessionId === session.sessionId;
              const isMenuOpen = menuSessionId === session.sessionId;
              const isConfirmingDelete = confirmSessionDeleteId === session.sessionId;
              return (
                <div
                  key={session.sessionId}
                  className={["nav-item-wrap", isActive ? "active" : "", isMenuOpen ? "menu-open" : ""].filter(Boolean).join(" ")}
                >
                  {isRenaming ? (
                    <div className="nav-rename-box">
                      <input
                        ref={sessionRenameInputRef}
                        className="input"
                        value={sessionDraft}
                        placeholder="会话标题（留空则用首条消息）"
                        maxLength={120}
                        onChange={(event) => setSessionDraft(event.target.value)}
                        {...ime.compositionProps}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !ime.isImeEvent(event)) {
                            event.preventDefault();
                            commitSessionRename(session.sessionId);
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            setRenamingSessionId(null);
                          }
                        }}
                        onBlur={() => commitSessionRename(session.sessionId)}
                      />
                    </div>
                  ) : (
                    <>
                      <button type="button" className="nav-item-main" onClick={() => props.onSelectSession(session.sessionId)}>
                        <span className="row" style={{ gap: 6, minWidth: 0 }}>
                          <span className="t">{sessionLabel(session)}</span>
                        </span>
                        <span className="s">
                          {session.messageCount > 0 ? `${session.messageCount} 条` : "空会话"}
                          {formatSessionTime(session.lastMessageAt ?? session.updatedAt)
                            ? ` · ${formatSessionTime(session.lastMessageAt ?? session.updatedAt)}`
                            : ""}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="nav-item-more"
                        aria-label="管理会话"
                        title="管理会话"
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmSessionDeleteId(null);
                          setMenuSessionId((cur) => (cur === session.sessionId ? null : session.sessionId));
                        }}
                      >
                        ⋯
                      </button>
                      {isMenuOpen && (
                        <div className="task-menu" onClick={(event) => event.stopPropagation()}>
                          {isConfirmingDelete ? (
                            <div className="task-menu-confirm">
                              <div className="small muted">
                                删除会话将同时删除其 {session.messageCount} 条消息，不可恢复。其他会话不受影响。
                              </div>
                              <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 6 }}>
                                <button type="button" className="btn btn-sm" onClick={() => setConfirmSessionDeleteId(null)}>
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger-solid btn-sm"
                                  onClick={() => {
                                    setMenuSessionId(null);
                                    setConfirmSessionDeleteId(null);
                                    props.onDeleteSession(session.sessionId);
                                  }}
                                >
                                  删除会话
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="task-menu-item"
                                onClick={() => {
                                  setMenuSessionId(null);
                                  setRenamingSessionId(session.sessionId);
                                  setSessionDraft(session.title);
                                }}
                              >
                                重命名
                              </button>
                              <div className="task-menu-sep" />
                              <button
                                type="button"
                                className="task-menu-item danger"
                                onClick={() => setConfirmSessionDeleteId(session.sessionId)}
                              >
                                删除会话
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        </> : <>
        <div className="group-label">
          <span>{filter === "archived" ? "已归档任务" : "任务"}</span>
          {visibleTasks.length > 0 && <span className="muted mono" style={{ fontSize: 11 }}>{visibleTasks.length}</span>}
          <button
            type="button"
            className={filter === "archived" ? "sidebar-filter-btn active" : "sidebar-filter-btn"}
            style={{ marginLeft: "auto" }}
            onClick={() => {
              setMenuTaskId(null);
              setConfirmDeleteId(null);
              setFilter((cur) => (cur === "active" ? "archived" : "active"));
            }}
            title={filter === "archived" ? "返回活跃任务" : "查看已归档任务"}
          >
            {filter === "archived" ? `返回活跃 (${activeTasks.length})` : archivedTasks.length > 0 ? `已归档 (${archivedTasks.length})` : "已归档"}
          </button>
        </div>

        {visibleTasks.length === 0 ? (
          <div className="empty-box">{filter === "archived" ? "暂无已归档任务" : "暂无后台任务"}</div>
        ) : (
          <div className="nav-list">
            {visibleTasks.map((task) => {
              const isSelected = props.selectedTaskId === task.taskId;
              const isRenaming = renamingId === task.taskId;
              const isMenuOpen = menuTaskId === task.taskId;
              const isConfirmingDelete = confirmDeleteId === task.taskId;
              const activeRun = !isTerminalStatus(task.status);
              return (
                <div
                  key={task.taskId}
                  className={[
                    "nav-item-wrap",
                    isSelected ? "active" : "",
                    isMenuOpen ? "menu-open" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  {isRenaming ? (
                    <div className="nav-rename-box">
                      <input
                        ref={renameInputRef}
                        className="input"
                        value={renameDraft}
                        placeholder="输入任务标题（留空恢复默认）"
                        maxLength={120}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        {...ime.compositionProps}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !ime.isImeEvent(event)) {
                            event.preventDefault();
                            commitRename(task.taskId);
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            setRenamingId(null);
                          }
                        }}
                        onBlur={() => commitRename(task.taskId)}
                      />
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="nav-item-main"
                        onClick={() => props.onSelectTask(task.taskId)}
                      >
                        <span className="row" style={{ gap: 6, minWidth: 0 }}>
                          <span className={statusDot(task.status)} />
                          <span className="t">{task.title || task.taskId.slice(0, 8)}</span>
                        </span>
                        <span className="s">
                          {formatTaskStatus(task.status, task.waitingReason)}
                          {task.repoNames && task.repoNames.length === 1
                            ? ` · ${task.repoNames[0]}`
                            : task.repoNames && task.repoNames.length > 1
                              ? ` · ${task.repoNames[0]} +${task.repoNames.length - 1}`
                              : ""}
                        </span>
                      </button>

                      <button
                        type="button"
                        className="nav-item-more"
                        aria-label="管理任务"
                        title="管理任务"
                        onClick={(event) => {
                          event.stopPropagation();
                          setConfirmDeleteId(null);
                          setMenuTaskId((cur) => (cur === task.taskId ? null : task.taskId));
                        }}
                      >
                        ⋯
                      </button>

                      {isMenuOpen && (
                        <div className="task-menu" ref={menuRef} onClick={(event) => event.stopPropagation()}>
                          {isConfirmingDelete ? (
                            <div className="task-menu-confirm">
                              <div className="small muted">
                                {activeRun ? "任务仍在运行，确认强停并删除？" : "删除后不可恢复，确认删除？"}
                              </div>
                              <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 6 }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger-solid btn-sm"
                                  onClick={() => {
                                    setMenuTaskId(null);
                                    setConfirmDeleteId(null);
                                    props.onDeleteTask(task.taskId, activeRun);
                                  }}
                                >
                                  {activeRun ? "强停并删除" : "确认删除"}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <button type="button" className="task-menu-item" onClick={() => startRename(task)}>
                                重命名
                              </button>
                              <button
                                type="button"
                                className="task-menu-item"
                                onClick={() => {
                                  setMenuTaskId(null);
                                  props.onArchiveTask(task.taskId, !task.archivedAt);
                                }}
                              >
                                {task.archivedAt ? "取消归档" : "归档"}
                              </button>
                              <div className="task-menu-sep" />
                              <button
                                type="button"
                                className="task-menu-item danger"
                                onClick={() => setConfirmDeleteId(task.taskId)}
                              >
                                删除任务
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
        </>}
      </div>

      <button type="button" className="sidebar-foot" onClick={props.onOpenSettings} title="设置">
        <span className="row" style={{ gap: 8 }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          <span>设置</span>
        </span>
      </button>
    </div>
  );
}
