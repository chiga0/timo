import { useEffect, useMemo, useRef, useState } from "react";
import {
  Api,
  ApiError,
  readSessionToken,
  subscribeChatStream,
  subscribeEvents,
  subscribeRunStream,
  type ChatContextSummary,
  type ChatMessage,
  type ChatSessionSummary,
  type ChatStepFrame,
  type EfficiencyMetricsSnapshot,
  type ExecutorDescriptor,
  type ExecutorProviderCatalog,
  type InboxItem,
  type PolicySnapshot,
  type Proposal,
  type RunStreamEvent,
  type SettingsPayload,
  type SkillsPayload,
  type TaskDetail,
  type TaskEvent,
  type TaskProgressFrame,
  type TaskSummary,
  type UnreadResults,
} from "./api.js";
import { mergeMessages } from "./chatMerge.js";
import { Composer, EMPTY_COMPOSER_DRAFT, skillInvocation, type ComposerDraft, type ComposerSubmission } from "./components/Composer.js";
import { Palette } from "./components/Palette.js";
import { SettingsView, type SettingsSection, type ThemePreference } from "./components/SettingsView.js";
import { Sidebar } from "./components/Sidebar.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { Thread } from "./components/Thread.js";
import { Topbar } from "./components/Topbar.js";

function readSavedComposerSelection(): { executorId: string | null; model: string } {
  try {
    const exec = window.localStorage.getItem("timo_selected_executor")?.trim() || null;
    const model = window.localStorage.getItem("timo_selected_model")?.trim() || "";
    return { executorId: exec, model };
  } catch {
    return { executorId: null, model: "" };
  }
}

function isNarrowWorkbench(): boolean {
  return window.matchMedia("(max-width: 1080px)").matches;
}

function readInitialTheme(): ThemePreference {
  try {
    const saved = window.localStorage.getItem("timo_theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    // ignore storage restriction
  }
  return "light";
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof ApiError) return false;
  if (error instanceof TypeError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /failed to fetch|load failed|networkerror|network request failed|fetch/i.test(msg);
}

export interface WorkbenchState {
  messages: ChatMessage[];
  /** Main Chat sessions shown in the left rail; every session is a separate message stream. */
  chatSessions: ChatSessionSummary[];
  activeSessionId: string | null;
  activeSessionTitle: string;
  /** Cursor for the next (older) history page of the active session; null = reached the start. */
  olderCursor: string | null;
  loadedHistorySessionId: string | null;
  loadingOlder: boolean;
  contextSummary: ChatContextSummary | null;
  skillsPayload: SkillsPayload | null;
  tasks: TaskSummary[];
  results: UnreadResults;
  inbox: InboxItem[];
  liveProgress: Record<string, TaskProgressFrame>;
  chatSteps: Record<string, ChatStepFrame[]>;
  policy: PolicySnapshot | null;
  executors: ExecutorDescriptor[];
  executorProviders: Record<string, ExecutorProviderCatalog>;
  metrics: EfficiencyMetricsSnapshot | null;
  settingsPayload: SettingsPayload | null;
  defaultRepoPath: string;
  selectedId: string | null;
  detail: TaskDetail | null;
  events: TaskEvent[];
  proposals: Proposal[];
  runIds: string[];
  activeRunId: string | null;
  runEvents: RunStreamEvent[];
  connection: "connecting" | "open" | "reconnecting" | "closed";
  error: string | null;
}

export function App(): React.JSX.Element {
  const api = useMemo(() => new Api(readSessionToken()), []);
  const [theme, setTheme] = useState<ThemePreference>(readInitialTheme);
  const [view, setView] = useState<"chat" | "task" | "settings">("chat");
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("assistant");
  const [leftOpen, setLeftOpen] = useState(() => !isNarrowWorkbench());
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1080px)");
    const resize = () => setLeftOpen(!media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const [resultReminders, setResultReminders] = useState(() => {
    try {
      return window.localStorage.getItem("timo_result_reminders") !== "off";
    } catch {
      return true;
    }
  });
  const [composerDrafts, setComposerDrafts] = useState<Record<string, ComposerDraft>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [sendScrollTrigger, setSendScrollTrigger] = useState(0);
  const initialSelection = useMemo(readSavedComposerSelection, []);
  const [selectedExecutorId, setSelectedExecutorId] = useState<string>(initialSelection.executorId || "qwen-code");
  const [selectedModel, setSelectedModel] = useState<string>(initialSelection.model);
  const hasManualExecRef = useRef<boolean>(Boolean(initialSelection.executorId));
  const lastSettingsDefaultRef = useRef<string | null>(null);
  const [state, setState] = useState<WorkbenchState>({
    messages: [],
    chatSessions: [],
    activeSessionId: null,
    activeSessionTitle: "",
    olderCursor: null,
    loadedHistorySessionId: null,
    loadingOlder: false,
    contextSummary: null,
    skillsPayload: null,
    tasks: [],
    results: { count: 0, latest: null },
    inbox: [],
    liveProgress: {},
    chatSteps: {},
    policy: null,
    executors: [],
    executorProviders: {},
    metrics: null,
    settingsPayload: null,
    defaultRepoPath: "",
    selectedId: null,
    detail: null,
    events: [],
    proposals: [],
    runIds: [],
    activeRunId: null,
    runEvents: [],
    connection: "connecting",
    error: null,
  });
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = state.selectedId;
  // The session is pinned once resolved so a background refresh never swaps the
  // user's view when another session (e.g. the Chief-of-Staff delegating) becomes newest.
  const activeSessionRef = useRef<string | null>(null);
  const sessionViewVersion = useRef(0);
  const resultsVersion = useRef(0);
  const pendingHistory = useRef<{ sessionId: string; version: number } | null>(null);
  const prevConnRef = useRef<WorkbenchState["connection"]>("connecting");

  const refresh = async (selectId?: string | null) => {
    const requestedSession = activeSessionRef.current;
    const requestedVersion = sessionViewVersion.current;
    const requestedResultsVersion = resultsVersion.current;
    try {
      const [chatRes, tasks, inbox, policy, health, metrics, settingsPayload, skillsPayload, sessionsRes, results] = await Promise.all([
        api
          .getChat(200, { sessionId: requestedSession })
          .catch(() => null),
        api.listTasks("all"),
        api.inbox(),
        api.policy(),
        api.health(),
        api.metrics(),
        api.getSettings().catch(() => null),
        api.getSkills().catch(() => null),
        api.listChatSessions().catch(() => ({ sessions: [] as ChatSessionSummary[], defaultSessionId: null })),
        api.unreadResults().catch(() => null),
      ]);
      const requestedId = selectId === null ? null : (selectId ?? selectedRef.current);
      const nextId = requestedId && tasks.tasks.some((t) => t.taskId === requestedId) ? requestedId : null;
      const [detail, events, proposalsRes, runsRes] = nextId
        ? await Promise.all([api.getTask(nextId), api.taskEvents(nextId, 0), api.listProposals(nextId), api.taskRuns(nextId)])
        : [null, [], { proposals: [] }, { runs: [] as string[] }];
      const nextRunId = runsRes.runs[0] ?? null;
      const currentPage = requestedVersion === sessionViewVersion.current &&
        requestedSession === activeSessionRef.current && chatRes?.sessionId ? chatRes : null;
      if (currentPage) activeSessionRef.current = currentPage.sessionId;
      setState((previous) => ({
        ...previous,
        ...(currentPage ? {
          messages: mergeMessages(previous.messages.filter((message) => message.sessionId === currentPage.sessionId), currentPage.messages),
          activeSessionId: currentPage.sessionId,
          activeSessionTitle: currentPage.sessionTitle ?? "",
          olderCursor: previous.loadedHistorySessionId === currentPage.sessionId ? previous.olderCursor : currentPage.nextBefore,
          loadedHistorySessionId: currentPage.sessionId,
        } : {}),
        chatSessions: sessionsRes.sessions,
        contextSummary: chatRes?.contextSummary ?? previous.contextSummary,
        skillsPayload: skillsPayload ?? previous.skillsPayload,
        tasks: tasks.tasks,
        results: requestedResultsVersion === resultsVersion.current && results ? results : previous.results,
        inbox: inbox.items,
        policy,
        executors: health.executors ?? previous.executors,
        metrics,
        settingsPayload: settingsPayload ?? previous.settingsPayload,
        defaultRepoPath: health.defaultRepoPath ?? previous.defaultRepoPath,
        selectedId: nextId,
        detail,
        events,
        proposals: proposalsRes.proposals,
        runIds: runsRes.runs,
        activeRunId:
          previous.selectedId === nextId && previous.activeRunId && runsRes.runs.includes(previous.activeRunId)
            ? previous.activeRunId
            : nextRunId,
        connection: previous.connection === "reconnecting" || previous.connection === "connecting" ? "open" : previous.connection,
        error: null,
      }));
    } catch (error) {
      if (isNetworkError(error)) {
        setState((previous) => ({ ...previous, connection: "reconnecting" }));
      } else {
        setState((previous) => ({ ...previous, error: describe(error) }));
      }
    }
  };

  const refreshCapabilities = async () => {
    const { contextSummary } = await api.getChat(1);
    if (!contextSummary?.capabilities) throw new Error("能力清单暂不可用");
    setState((previous) => ({ ...previous, contextSummary }));
  };

  const refreshProviders = async (force = false) => {
    try {
      const res = await api.executorProviders(force);
      setState((previous) => ({ ...previous, executorProviders: res.providers ?? {} }));
    } catch {
      // Optional discovery endpoint
    }
  };

  useEffect(() => {
    void refresh();
    void refreshProviders(false);
    fetch("/api/health", { headers: readSessionToken() ? { authorization: `Bearer ${readSessionToken()}` } : {} }).catch(() => undefined);
  }, []);

  // Global task event stream (state transitions & inbox updates).
  useEffect(() => {
    let reloadTimer: number | null = null;
    const unsubscribe = subscribeEvents(
      readSessionToken(),
      0,
      (event) => {
        setState((previous) => {
          const touchesSelected = event.taskId === previous.selectedId;
          return {
            ...previous,
            events: touchesSelected ? [...previous.events, event].slice(-200) : previous.events,
          };
        });
        if (reloadTimer !== null) window.clearTimeout(reloadTimer);
        reloadTimer = window.setTimeout(() => void refresh(), 120);
      },
      (connection) => {
        const wasOffline = prevConnRef.current === "reconnecting" || prevConnRef.current === "closed";
        prevConnRef.current = connection;
        setState((previous) => ({
          ...previous,
          connection,
          ...(connection === "open" ? { error: null } : {}),
        }));
        if (connection === "open" && wasOffline) {
          void refresh();
          void refreshProviders(false);
        }
      },
    );
    return () => {
      if (reloadTimer !== null) window.clearTimeout(reloadTimer);
      unsubscribe();
    };
  }, []);

  // Global Main Chat SSE stream (real-time token deltas + compact live task progress).
  useEffect(() => {
    const unsubscribe = subscribeChatStream(readSessionToken(), {
      onReconnect: () => void refresh(),
      onMessage: (msg) => {
        if (msg.role === "assistant" && msg.status === "done") void refreshSessionMeta(msg.sessionId);
        setState((previous) => previous.activeSessionId === msg.sessionId
          ? { ...previous, messages: mergeMessages(previous.messages, [msg]) }
          : previous);
      },
      onDelta: ({ messageId, content }) => {
        setState((previous) => ({
          ...previous,
          messages: previous.messages.map((m) =>
            m.messageId === messageId && m.status === "streaming" ? { ...m, content } : m,
          ),
        }));
      },
      onStep: (step) => {
        setState((previous) => {
          if (!previous.messages.some((message) => message.messageId === step.messageId)) return previous;
          const prev = previous.chatSteps[step.messageId] ?? [];
          return {
            ...previous,
            chatSteps: {
              ...previous.chatSteps,
              [step.messageId]: [...prev, step].slice(-80),
            },
          };
        });
      },
      onDone: (msg) => {
        setState((previous) => previous.activeSessionId === msg.sessionId
          ? { ...previous, messages: mergeMessages(previous.messages, [msg]) }
          : previous);
      },
      onTaskProgress: (frame) => {
        setState((previous) => ({
          ...previous,
          liveProgress: { ...previous.liveProgress, [frame.taskId]: frame },
        }));
      },
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem("timo_theme", theme);
    } catch {
      // ignore
    }
    const apply = (resolved: "light" | "dark") => {
      document.documentElement.className = `theme-${resolved}`;
    };
    if (theme !== "system") {
      apply(theme);
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    apply(media.matches ? "dark" : "light");
    const onChange = (event: MediaQueryListEvent) => apply(event.matches ? "dark" : "light");
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) {
        return;
      }
      if (event.key === "[") setLeftOpen((open) => !open);
      if (event.key === "Escape") {
        setPaletteOpen(false);
        if (isNarrowWorkbench()) setLeftOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Automatically subscribe to the active task's detailed run stream when on the Task Detail page.
  useEffect(() => {
    const taskId = state.selectedId;
    const runId = state.activeRunId;
    if (view !== "task" || !taskId || !runId) {
      return;
    }
    setState((previous) => ({ ...previous, runEvents: [] }));
    const unsub = subscribeRunStream(readSessionToken(), taskId, runId, 0, (event) => {
      if (event.type === "text_delta") return;
      setState((previous) => {
        if (previous.selectedId !== taskId || previous.activeRunId !== runId) return previous;
        if (previous.runEvents.some((existing) => existing.seq === event.seq)) return previous;
        return { ...previous, runEvents: [...previous.runEvents, event].slice(-400) };
      });
    });
    return unsub;
  }, [view, state.selectedId, state.activeRunId]);

  const openTask = async (taskId: string) => {
    if (isNarrowWorkbench()) setLeftOpen(false);
    setView("task");
    setState((previous) => ({
      ...previous,
      selectedId: taskId,
      detail: previous.detail?.taskId === taskId ? previous.detail : null,
      activeRunId: null,
      runEvents: [],
    }));
    try {
      const [detail, events, proposalsRes, runsRes] = await Promise.all([
        api.getTask(taskId),
        api.taskEvents(taskId, 0),
        api.listProposals(taskId),
        api.taskRuns(taskId),
      ]);
      setState((previous) => ({
        ...previous,
        detail,
        events,
        proposals: proposalsRes.proposals,
        runIds: runsRes.runs,
        activeRunId: runsRes.runs[0] ?? null,
        error: null,
      }));
      return true;
    } catch (error) {
      if (isNetworkError(error)) {
        setState((previous) => ({ ...previous, connection: "reconnecting" }));
      } else {
        setState((previous) => ({ ...previous, error: describe(error) }));
      }
      return false;
    }
  };

  const markResultRead = async (notificationId: string) => {
    ++resultsVersion.current;
    try {
      const results = await api.markResultRead(notificationId);
      ++resultsVersion.current;
      setState((previous) => ({ ...previous, results }));
    } catch (error) {
      setState((previous) => ({ ...previous, error: describe(error) }));
    }
  };

  const focusMainChat = () => {
    setView("chat");
    window.setTimeout(() => document.getElementById("composer-input")?.focus(), 20);
  };

  const run = async (action: () => Promise<string | null | void>) => {
    try {
      const nextSelected = await action();
      await refresh(nextSelected === undefined ? undefined : nextSelected);
    } catch (error) {
      if (isNetworkError(error)) {
        setState((previous) => ({ ...previous, connection: "reconnecting" }));
      } else {
        setState((previous) => ({ ...previous, error: describe(error) }));
      }
    }
  };

  const handleSendChat = async (submission: ComposerSubmission) => {
    const tempUserId = `optimistic-user-${Date.now()}`;
    const nowIso = new Date().toISOString();
    const attachments = submission.kind === "repo_delivery" ? submission.attachments : undefined;
    const activeSessionId = activeSessionRef.current ?? undefined;
    const sentVersion = sessionViewVersion.current;
    const optimisticUser: ChatMessage = {
      messageId: tempUserId,
      sessionId: activeSessionId ?? "",
      role: "user",
      content: submission.text,
      taskId: null,
      executorId: submission.kind === "repo_delivery" ? submission.executorId : null,
      model: submission.kind === "repo_delivery" ? (submission.model ?? null) : null,
      status: "done",
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    setSendScrollTrigger((n) => n + 1);
    setState((previous) => ({
      ...previous,
      messages: [...previous.messages, optimisticUser],
      error: null,
    }));

    try {
      const res = await api.sendChat(
        submission.kind === "sse_log"
          ? { text: submission.text, mode: "sse_log", sessionId: activeSessionId, executorId: submission.executorId }
          : {
              text: submission.text,
              mode: "auto",
              sessionId: activeSessionId,
              executorId: submission.executorId,
              model: submission.model,
              sourcePath: submission.sourcePath,
              baseRef: submission.baseRef,
              checkCommand: submission.checkCommand,
              maxRepairRounds: state.settingsPayload?.settings.assistant.defaultMaxRepairRounds,
              ...(attachments && attachments.length > 0 ? { attachmentIds: attachments.map((a) => a.id) } : {}),
            },
      );
      if (sessionViewVersion.current === sentVersion && !activeSessionRef.current) {
        activeSessionRef.current = res.userMessage.sessionId;
      }
      setState((previous) => {
        const withoutTemp = previous.messages.filter((m) => m.messageId !== tempUserId);
        if (sessionViewVersion.current !== sentVersion || activeSessionRef.current !== res.userMessage.sessionId) {
          return { ...previous, messages: withoutTemp };
        }
        const reply = res.kind === "chat" ? res.assistantMessage : res.taskCardMessage;
        return {
          ...previous,
          activeSessionId: res.userMessage.sessionId,
          messages: mergeMessages(withoutTemp, [res.userMessage, reply]),
        };
      });
      const sentSessionId = res.userMessage.sessionId;
      if (res.kind === "task") {
        void refresh();
      } else if (sentSessionId) {
        void refreshSessionMeta(sentSessionId);
      }
    } catch (error) {
      setComposerDrafts(previous => {
        const key = activeSessionId ?? "new";
        const draft = previous[key] ?? EMPTY_COMPOSER_DRAFT;
        const text = [submission.text, draft.text].filter(Boolean).join("\n");
        return { ...previous, [key]: { ...draft, text, attachments: [...(attachments ?? []), ...draft.attachments] } };
      });
      setState((previous) => ({
        ...previous,
        messages: previous.messages.filter((m) => m.messageId !== tempUserId),
        ...(isNetworkError(error) ? { connection: "reconnecting" as const } : { error: describe(error) }),
      }));
    }
  };

  const handleSelectExecutor = (executorId: string) => {
    hasManualExecRef.current = true;
    setSelectedExecutorId(executorId);
    try {
      window.localStorage.setItem("timo_selected_executor", executorId);
    } catch {
      // ignore storage restriction
    }
  };

  const handleSelectModel = (model: string) => {
    setSelectedModel(model);
    try {
      if (model) window.localStorage.setItem("timo_selected_model", model);
      else window.localStorage.removeItem("timo_selected_model");
    } catch {
      // ignore storage restriction
    }
  };

  // Sync default executor from settings ONLY when user hasn't picked one yet
  // OR when the user explicitly changes `defaultExecutor` in Settings.
  useEffect(() => {
    const def = state.settingsPayload?.settings.assistant.defaultExecutor;
    if (!def) return;
    if (lastSettingsDefaultRef.current === null) {
      lastSettingsDefaultRef.current = def;
      if (!hasManualExecRef.current) {
        setSelectedExecutorId(def);
      }
      return;
    }
    if (def !== lastSettingsDefaultRef.current) {
      lastSettingsDefaultRef.current = def;
      handleSelectExecutor(def);
      handleSelectModel("");
    }
  }, [state.settingsPayload?.settings.assistant.defaultExecutor]);

  // Fall back gracefully only if the currently selected executor is unavailable.
  useEffect(() => {
    const ready = state.executors.filter((e) => e.available);
    if (ready.length > 0 && !ready.some((e) => e.id === selectedExecutorId)) {
      const preferred =
        ready.find((e) => e.id === state.settingsPayload?.settings.assistant.defaultExecutor) ??
        ready.find((e) => e.id === "qwen-code") ??
        ready[0]!;
      setSelectedExecutorId(preferred.id);
    }
  }, [state.executors, selectedExecutorId]);

  const handleQuickPrompt = (text: string) => {
    const activeExec =
      selectedExecutorId ||
      state.settingsPayload?.settings.assistant.defaultExecutor ||
      state.executors.find((e) => e.available)?.id ||
      "qwen-code";
    void handleSendChat({
      kind: "repo_delivery",
      text,
      executorId: activeExec,
      ...(selectedModel ? { model: selectedModel } : {}),
    });
  };

  const handleRenameTask = async (taskId: string, title: string) => {
    await run(async () => {
      await api.updateTask(taskId, { title });
    });
  };

  const handleArchiveTask = async (taskId: string, archived: boolean) => {
    await run(async () => {
      await api.updateTask(taskId, { archived });
    });
  };

  const handleDeleteTask = async (taskId: string, force: boolean) => {
    const wasViewing = view === "task" && state.selectedId === taskId;
    await run(async () => {
      await api.deleteTask(taskId, force);
      if (wasViewing) {
        setView("chat");
        return null;
      }
      return undefined;
    });
  };

  const refreshSessionMeta = async (sessionId: string) => {
    try {
      const { sessions } = await api.listChatSessions();
      setState((previous) => ({
        ...previous,
        chatSessions: sessions,
        ...(previous.activeSessionId === sessionId
          ? { activeSessionTitle: sessions.find((s) => s.sessionId === sessionId)?.title ?? previous.activeSessionTitle }
          : {}),
      }));
    } catch {
      // Session metadata is best-effort; the next full refresh reconciles it.
    }
  };

  const loadSession = async (sessionId: string) => {
    if (isNarrowWorkbench()) setLeftOpen(false);
    const version = ++sessionViewVersion.current;
    activeSessionRef.current = sessionId;
    setView("chat");
    setState((previous) => ({
      ...previous,
      activeSessionId: sessionId,
      activeSessionTitle: previous.chatSessions.find((session) => session.sessionId === sessionId)?.title ?? "",
      messages: [],
      chatSteps: {},
      olderCursor: null,
      loadedHistorySessionId: null,
      loadingOlder: false,
      error: null,
    }));
    try {
      const page = await api.getChat(200, { sessionId });
      if (sessionViewVersion.current !== version) return;
      setState((previous) => ({
        ...previous,
        messages: mergeMessages(previous.messages, page.messages),
        loadedHistorySessionId: sessionId,
        activeSessionId: sessionId,
        activeSessionTitle: page.sessionTitle ?? previous.chatSessions.find((s) => s.sessionId === sessionId)?.title ?? "",
        olderCursor: page.nextBefore,
        loadingOlder: false,
        contextSummary: page.contextSummary ?? previous.contextSummary,
      }));
    } catch (error) {
      if (sessionViewVersion.current === version) setState((previous) => ({ ...previous, error: describe(error) }));
    }
  };

  const loadOlderMessages = async () => {
    const sessionId = state.activeSessionId;
    const before = state.olderCursor;
    const version = sessionViewVersion.current;
    if (!sessionId || !before || pendingHistory.current?.version === version) return;
    const request = { sessionId, version };
    pendingHistory.current = request;
    setState((previous) => ({ ...previous, loadingOlder: true }));
    try {
      const page = await api.getChat(200, { sessionId, before });
      if (sessionViewVersion.current !== version) return;
      setState((previous) => ({
        ...previous,
        messages: mergeMessages(previous.messages, page.messages),
        olderCursor: page.nextBefore,
        loadingOlder: false,
      }));
    } catch (error) {
      if (sessionViewVersion.current === version) {
        setState((previous) => ({ ...previous, loadingOlder: false, error: describe(error) }));
      }
    } finally {
      if (pendingHistory.current === request) pendingHistory.current = null;
    }
  };

  const handleNewSession = async () => {
    await run(async () => {
      const { session } = await api.createChatSession();
      await loadSession(session.sessionId);
    });
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      const { session } = await api.renameChatSession(sessionId, title);
      setState((previous) => ({
        ...previous,
        chatSessions: previous.chatSessions.map((s) => (s.sessionId === sessionId ? { ...s, title: session.title } : s)),
        ...(previous.activeSessionId === sessionId ? { activeSessionTitle: session.title } : {}),
      }));
    } catch (error) {
      setState((previous) => ({ ...previous, error: describe(error) }));
    }
  };

  // "清空当前会话" is now "删除会话": the whole session and its messages are removed.
  const handleDeleteSession = async (sessionId: string) => {
    try {
      const res = await api.deleteChatSession(sessionId);
      setComposerDrafts((previous) => {
        const next = { ...previous };
        delete next[sessionId];
        return next;
      });
      const { sessions } = await api.listChatSessions();
      const fallbackId = sessions[0]?.sessionId ?? res.defaultSessionId ?? null;
      setState((previous) => ({
        ...previous,
        chatSessions: sessions,
        ...(previous.activeSessionId === sessionId ? { messages: [], olderCursor: null } : {}),
      }));
      if (activeSessionRef.current === sessionId) {
        if (fallbackId) await loadSession(fallbackId);
        else await handleNewSession();
      }
    } catch (error) {
      setState((previous) => ({ ...previous, error: describe(error) }));
    }
  };

  const handleRetryConnect = async () => {
    setRetrying(true);
    try {
      await refresh();
      await refreshProviders(false);
    } finally {
      setRetrying(false);
    }
  };

  const composerKey = state.activeSessionId ?? "new";
  const currentDraft = composerDrafts[composerKey] ?? EMPTY_COMPOSER_DRAFT;
  const template = "每天 10:30 告诉我今天的工作安排";
  const untouched = currentDraft.text === template || /^\/(后台|会审|续办 [a-f0-9-]+) $/.test(currentDraft.text);
  const continued = currentDraft.continuation;
  const adjustContinuation = (change: { executorId?: string; model: string }) => {
    setComposerDrafts(previous => {
      const draft = previous[composerKey];
      if (!draft?.continuation) return previous;
      return { ...previous, [composerKey]: { ...draft, continuation: { ...draft.continuation, ...change } } };
    });
  };
  const latestResult = state.results.latest;
  const shellClass = leftOpen ? "shell" : "shell no-left";
  const isOffline = state.connection === "reconnecting" || state.connection === "closed";
  const streamingMsg = state.messages.find((m) => m.role === "assistant" && m.status === "streaming");

  return (
    <>
      <div className="topbar">
        <Topbar
          leftOpen={leftOpen}
          view={view}
          onToggleLeft={() => setLeftOpen((open) => !open)}
          onGoHome={focusMainChat}
          chatTitle={view === "chat" ? state.activeSessionTitle : null}
          onBackFromSettings={() => setView(state.selectedId && state.detail ? "chat" : "chat")}
          onPalette={() => setPaletteOpen(true)}
        />
      </div>

      {view === "settings" ? (
        <SettingsView
          chats={{ activeId: state.activeSessionId, sessions: state.chatSessions }}
          key={settingsSection}
          initialSection={settingsSection}
          payload={state.settingsPayload}
          skillsPayload={state.skillsPayload}
          capabilities={state.contextSummary?.capabilities}
          loadingCapabilities={state.connection === "connecting"}
          onRefreshCapabilities={refreshCapabilities}
          executors={state.executors}
          executorProviders={state.executorProviders}
          policy={state.policy}
          metrics={state.metrics}
          defaultRepoPath={state.defaultRepoPath}
          theme={theme}
          onThemeChange={setTheme}
          resultReminders={resultReminders}
          onResultRemindersChange={(enabled) => {
            setResultReminders(enabled);
            try {
              window.localStorage.setItem("timo_result_reminders", enabled ? "on" : "off");
            } catch {
              // Preference still applies to the current page when storage is unavailable.
            }
          }}
          onRefreshProviders={() => refreshProviders(true)}
          onUseSkill={(skill) => {
            if (!state.activeSessionId) return "请先打开一个会话。";
            if (/^(后台|交付|续办|会审)$/.test(skill.id) && skill.scope !== "task") return "技能标识与工作指令同名，请更换标识。";
            const text = currentDraft.text;
            const prefix = /^\/(后台|会审)\s+/.exec(text)?.[0] ?? "";
            const rest = text.slice(prefix.length);
            if (rest.trimStart().startsWith("/")) return "当前草稿已有指令或技能，请先处理原草稿。";
            if (prefix && skill.scope === "chat") return "当前草稿是后台工作，这项技能仅供主对话使用。";
            if (skill.scope.startsWith("repo:") && !state.settingsPayload?.settings.folders?.some(f => f.name === skill.scope.slice(5))) {
              return "对应工作区已移除，请先调整技能范围。";
            }
            const next = skillInvocation(skill, prefix) + rest;
            setComposerDrafts(prev => ({ ...prev, [composerKey]: { ...currentDraft, text: next } }));
            focusMainChat();
          }}
          onRefreshSkills={async () => {
            const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
            setState((previous) => ({
              ...previous,
              skillsPayload: sp,
              contextSummary: chatRes.contextSummary ?? previous.contextSummary,
            }));
          }}
          onSaveSkill={async (input) => {
            await api.saveSkill(input);
            const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
            setState((previous) => ({
              ...previous,
              skillsPayload: sp,
              contextSummary: chatRes.contextSummary ?? previous.contextSummary,
            }));
          }}
          onUpdateSkill={async (id, patch) => {
            await api.updateSkill(id, patch);
            const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
            setState((previous) => ({
              ...previous,
              skillsPayload: sp,
              contextSummary: chatRes.contextSummary ?? previous.contextSummary,
            }));
          }}
          onDeleteSkill={async (id) => {
            await api.deleteSkill(id);
            const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
            setState((previous) => ({
              ...previous,
              skillsPayload: sp,
              contextSummary: chatRes.contextSummary ?? previous.contextSummary,
            }));
          }}
          onImportSkills={async (input) => {
            const res = await api.importSkills(input);
            const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
            setState((previous) => ({
              ...previous,
              skillsPayload: sp,
              contextSummary: chatRes.contextSummary ?? previous.contextSummary,
            }));
            return { imported: res.imported, skipped: res.skipped };
          }}
          onResyncSkills={async (input) => {
            const res = await api.resyncSkills(input);
            if (!input?.dryRun) {
              const [sp, chatRes] = await Promise.all([api.getSkills(), api.getChat(200)]);
              setState((previous) => ({
                ...previous,
                skillsPayload: sp,
                contextSummary: chatRes.contextSummary ?? previous.contextSummary,
              }));
            }
            return res;
          }}
          onPickFolder={() => api.pickFolder()}
          onInspectFolder={(path) => api.inspectFolder(path)}
          onScanRoot={(path) => api.scanWorkspaceRoot(path)}
          onListWorkspaces={() => api.listWorkspaces()}
          onCleanupWorkspaces={(input) => api.cleanupWorkspaces(input)}
          onSaveSettings={async (next) => {
            const saved = await api.saveSettings(next);
            setState((previous) => ({ ...previous, settingsPayload: saved, error: null }));
            await refreshCapabilities().catch(() => undefined);
          }}
          onSaveCredential={async (key, value) => {
            const res = await api.setCredential(key, value);
            setState((previous) => ({
              ...previous,
              settingsPayload: previous.settingsPayload
                ? { ...previous.settingsPayload, credentials: res.credentials }
                : previous.settingsPayload,
              error: null,
            }));
            await refreshCapabilities().catch(() => undefined);
          }}
          onTestConnection={async (connectionId) => {
            const res = await api.testConnection(connectionId);
            return { ok: res.ok, message: res.message };
          }}
        />
      ) : (
        <div className={shellClass}>
          {leftOpen && <button className="sidebar-backdrop" type="button" aria-label="关闭侧栏" onClick={() => setLeftOpen(false)} />}
          {leftOpen && (
            <aside id="workbench-sidebar" className="sidebar">
              <Sidebar
                tasks={state.tasks}
                inbox={state.inbox}
                selectedTaskId={view === "task" ? state.selectedId : null}
                chatActive={view === "chat"}
                hasChatMessages={state.messages.length > 0}
                chatSessions={state.chatSessions}
                activeSessionId={state.activeSessionId}
                onFocusMainChat={focusMainChat}
                onSelectSession={(sessionId) => void loadSession(sessionId)}
                onNewSession={() => void handleNewSession()}
                onRenameSession={(sessionId, title) => void handleRenameSession(sessionId, title)}
                onDeleteSession={(sessionId) => void handleDeleteSession(sessionId)}
                onSelectTask={(taskId) => void openTask(taskId)}
                onRenameTask={(taskId, title) => void handleRenameTask(taskId, title)}
                onArchiveTask={(taskId, archived) => void handleArchiveTask(taskId, archived)}
                onDeleteTask={(taskId, force) => void handleDeleteTask(taskId, force)}
                onOpenSettings={() => setView("settings")}
              />
            </aside>
          )}
          <main className={view === "chat" && state.messages.length === 0 ? "center is-empty" : "center"}>
            {isOffline && (
              <div className="conn-bar" role="status">
                <span className="dot dot-warning dot-pulse" />
                <span>本地 Timo 服务已断开，正在自动重连…</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ marginLeft: "auto" }}
                  disabled={retrying}
                  onClick={() => void handleRetryConnect()}
                >
                  {retrying ? "连接中…" : "立即重试"}
                </button>
              </div>
            )}
            {state.error && (
              <div className="error-bar" role="alert">
                <span className="dot dot-error" />
                <span className="error-bar-text">{state.error}</span>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ marginLeft: "auto", width: 22, height: 22 }}
                  title="关闭提示"
                  onClick={() => setState((previous) => ({ ...previous, error: null }))}
                >
                  ×
                </button>
              </div>
            )}
            {view === "task" ? (
              <TaskDetailView
                onAnswer={(taskId, questionId, answer) => run(async () => { await api.answer(taskId, questionId, answer); })}
                onRetryCoordinatedSteps={(taskId, stepId) => run(async () => { await api.retryCoordinatedSteps(taskId, stepId); })}
                detail={state.detail}
                events={state.events}
                executors={state.executors}
                executorProviders={state.executorProviders}
                skills={state.skillsPayload?.skills ?? []}
                settings={state.settingsPayload?.settings ?? null}
                runIds={state.runIds}
                activeRunId={state.activeRunId}
                runEvents={state.runEvents}
                proposals={state.proposals}
                inbox={state.inbox}
                onBack={focusMainChat}
                onSelectRun={(runId) => setState((previous) => ({ ...previous, activeRunId: runId }))}
                onSteer={async (taskId, message) => {
                  const res = await api.steer(taskId, message);
                  return { accepted: res.accepted, reason: res.reason };
                }}
                onHandoff={(taskId, executorId, reason, model) =>
                  run(async () => {
                    await api.handoff(taskId, executorId, reason, model);
                  })
                }
                onReconcileOperation={(operationId) => run(async () => { await api.reconcileOperation(operationId); })}
                onResolveOperation={(operationId, resolution) => run(async () => { await api.resolveOperation(operationId, resolution); })}
                onStop={(taskId) => run(async () => { await api.stop(taskId); })}
                onRetry={(taskId, options) =>
                  run(async () => {
                    await api.retry(taskId, options);
                  })
                }
                onAmendAndRetry={(taskId, expectedBriefVersion, nextGoal, options) =>
                  run(async () => {
                    await api.amend(taskId, expectedBriefVersion, nextGoal);
                    await api.retry(taskId, options);
                  })
                }
                onRenameTask={(taskId, title) => void handleRenameTask(taskId, title)}
                onArchiveTask={(taskId, archived) => void handleArchiveTask(taskId, archived)}
                onDeleteTask={(taskId, force) => void handleDeleteTask(taskId, force)}
                onProposeGoal={(taskId, goal) => run(async () => { await api.proposeGoal(taskId, goal); })}
                onConfirmProposal={(proposalId) => run(async () => { await api.confirmProposal(proposalId); })}
                onCancelProposal={(proposalId) => run(async () => { await api.cancelProposal(proposalId); })}
                onResolve={(taskId, action, approved) => run(async () => { await api.resolve(taskId, action, approved); })}
                onDismissInbox={(taskId, decisionKey) => run(async () => { await api.dismissInbox(taskId, decisionKey); })}
              />
            ) : (
              <>
                {resultReminders && latestResult && (
                  <section key="result-strip" className="result-strip" aria-label="未读结果">
                    <div className="result-strip-text">
                      <strong>{state.results.count} 项结果待读</strong>
                      <span>{latestResult.title}</span>
                    </div>
                    <button type="button" className="btn btn-sm" onClick={async () => {
                      if (await openTask(latestResult.taskId)) await markResultRead(latestResult.notificationId);
                    }}>查看结果</button>
                    <button type="button" className="btn-link" onClick={() => void markResultRead(latestResult.notificationId)}>
                      标为已读
                    </button>
                  </section>
                )}
                <Thread
                  key={`thread:${state.activeSessionId ?? "new"}`}
                  messages={state.messages}
                  tasks={state.tasks}
                  inbox={state.inbox}
                  liveProgress={state.liveProgress}
                  chatSteps={state.chatSteps}
                  scrollTrigger={sendScrollTrigger}
                  hasOlderMessages={Boolean(state.olderCursor)}
                  loadingOlder={state.loadingOlder}
                  onLoadOlder={() => void loadOlderMessages()}
                  loadingSession={!state.error && !state.loadedHistorySessionId}
                  hasDraft={Boolean(currentDraft.text.trim()) && !untouched}
                  onDraft={(prefix, priorExecutor) => {
                    const canResume = priorExecutor && state.executors.some(e => e.id === priorExecutor && e.available);
                    const continuation = canResume ? { executorId: priorExecutor, model: "" } : undefined;
                    setComposerDrafts(previous => {
                      const draft = previous[composerKey] ?? EMPTY_COMPOSER_DRAFT;
                      const rest = untouched ? "" : draft.text.replace(/^\/(会审|后台|续办\s+[a-f0-9-]+)\s+/i, "");
                      const text = prefix.startsWith("/") ? prefix + rest : [rest, prefix].filter(Boolean).join("\n");
                      return { ...previous, [composerKey]: { ...draft, text, continuation } };
                    });
                    requestAnimationFrame(() => {
                      const editor = document.getElementById("composer-input");
                      editor?.focus();
                      if (editor) window.getSelection()?.collapse(editor, editor.childNodes.length);
                    });
                  }}
                  onQuickPrompt={handleQuickPrompt}
                  onOpenCapabilities={() => {
                    setSettingsSection("capabilities");
                    setView("settings");
                  }}
                  onOpenTask={(taskId) => void openTask(taskId)}
                  onStopChat={(messageId) => void api.stopChat(messageId)}
                  onStopTask={(taskId) => run(async () => { await api.stop(taskId); })}
                  onRetryTask={(taskId) => run(async () => { await api.retry(taskId); })}
                  onResolveDecision={(taskId, action, approved) => run(async () => { await api.resolve(taskId, action, approved); })}
                  onDismissInbox={(taskId, decisionKey) => run(async () => { await api.dismissInbox(taskId, decisionKey); })}
                />
                <Composer
                  key={`composer:${composerKey}`}
                  draft={currentDraft}
                  onDraftChange={(update) => setComposerDrafts((previous) => ({
                    ...previous, [composerKey]: update(previous[composerKey] ?? EMPTY_COMPOSER_DRAFT),
                  }))}
                  disabled={isOffline || !state.activeSessionId}
                  isStreaming={Boolean(streamingMsg)}
                  onStopStreaming={() => {
                    if (streamingMsg) void api.stopChat(streamingMsg.messageId);
                  }}
                  defaultRepoPath={state.defaultRepoPath}
                  executors={state.executors}
                  executorProviders={state.executorProviders}
                  settings={state.settingsPayload?.settings ?? null}
                  selectedExecutorId={continued?.executorId ?? selectedExecutorId}
                  selectedModel={continued?.model ?? selectedModel}
                  onSelectExecutor={continued ? executorId => adjustContinuation({ executorId, model: "" }) : handleSelectExecutor}
                  onSelectModel={continued ? model => adjustContinuation({ model }) : handleSelectModel}
                  contextSummary={state.contextSummary}
                  skills={state.skillsPayload?.skills ?? []}
                  onUploadAttachment={async (input) => {
                    const res = await api.uploadAttachment(input);
                    return res.attachment;
                  }}
                  onDeleteAttachment={async (id) => {
                    await api.deleteAttachment(id).catch(() => undefined);
                  }}
                  onOpenSettings={(sec) => {
                    setSettingsSection(sec ?? "assistant");
                    setView("settings");
                  }}
                  onSubmit={(submission) => void handleSendChat(submission)}
                />
              </>
            )}
          </main>
        </div>
      )}
      {paletteOpen && <Palette tasks={state.tasks} onSelect={(taskId) => void openTask(taskId)} onClose={() => setPaletteOpen(false)} />}
    </>
  );
}

function describe(error: unknown): string {
  if (error instanceof ApiError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
