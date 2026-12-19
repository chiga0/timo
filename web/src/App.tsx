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
  type ChatView,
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
  activeSessionId: string | null;
  hiddenThrough: number;
  viewVersion: number;
  /** Cursor for the next (older) history page of the active session; null = reached the start. */
  olderCursor: string | null;
  loadedHistorySessionId: string | null;
  loadingOlder: boolean;
  contextSummary: ChatContextSummary | null;
  skillsPayload: SkillsPayload | null;
  tasks: TaskSummary[];
  taskLoad: "loading" | "ready" | "error";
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
  const [currentDraft, setCurrentDraft] = useState<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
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
    hiddenThrough: 0,
    activeSessionId: null,
    viewVersion: 0,
    olderCursor: null,
    loadedHistorySessionId: null,
    loadingOlder: false,
    contextSummary: null,
    skillsPayload: null,
    tasks: [],
    taskLoad: "loading",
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
  const activeSessionRef = useRef<string | null>(null);
  const sessionViewVersion = useRef(0);
  const resultsVersion = useRef(0);
  // A slow response must not overwrite newer data. Still accept progress while a newer request is pending.
  const refreshVersion = useRef({ next: 0, tasks: 0, workbench: 0 });
  const pendingHistory = useRef<{ sessionId: string; version: number } | null>(null);
  const prevConnRef = useRef<WorkbenchState["connection"]>("connecting");

  // Load chat independently. Slow provider probes must not delay applying the visibility boundary.
  const refreshChat = async () => {
    const page = await api.getChat(200);
    if (!page.sessionId || page.viewVersion < sessionViewVersion.current) return;
    activeSessionRef.current = page.sessionId;
    sessionViewVersion.current = page.viewVersion;
    setState(previous => {
      const sameView = previous.viewVersion === page.viewVersion && previous.activeSessionId === page.sessionId;
      return {
        ...previous,
        messages: sameView ? mergeMessages(previous.messages, page.messages) : page.messages,
        activeSessionId: page.sessionId,
        hiddenThrough: page.hiddenThrough,
        viewVersion: page.viewVersion,
        ...(!sameView ? { chatSteps: {}, loadingOlder: false } : {}),
        olderCursor: sameView && previous.loadedHistorySessionId ? previous.olderCursor : page.nextBefore,
        loadedHistorySessionId: page.sessionId,
        contextSummary: page.contextSummary ?? previous.contextSummary,
      };
    });
  };

  // Task cards and the inbox share a snapshot, independent of settings and provider probes.
  const refreshTasks = async (version: number) => {
    try {
      const [tasks, inbox] = await Promise.all([api.listTasks("all"), api.inbox()]);
      if (version > refreshVersion.current.tasks) {
        refreshVersion.current.tasks = version;
        setState(previous => ({ ...previous, tasks: tasks.tasks, inbox: inbox.items, taskLoad: "ready" }));
      }
      return tasks.tasks;
    } catch (error) {
      if (version > refreshVersion.current.tasks) {
        refreshVersion.current.tasks = version;
        setState(previous => ({ ...previous, taskLoad: "error" }));
      }
      throw error;
    }
  };

  const refresh = async (selectId?: string | null) => {
    const version = ++refreshVersion.current.next;
    const requestedResultsVersion = resultsVersion.current;
    try {
      const [, tasks, policy, health, metrics, settingsPayload, skillsPayload, results] = await Promise.all([
        refreshChat(),
        refreshTasks(version),
        api.policy(),
        api.health(),
        api.metrics(),
        api.getSettings().catch(() => null),
        api.getSkills().catch(() => null),
        api.unreadResults().catch(() => null),
      ]);
      if (version < refreshVersion.current.workbench) return;
      const requestedId = selectId === null ? null : (selectId ?? selectedRef.current);
      const nextId = requestedId && tasks.some((t) => t.taskId === requestedId) ? requestedId : null;
      const [detail, events, proposalsRes, runsRes] = nextId
        ? await Promise.all([api.getTask(nextId), api.taskEvents(nextId, 0), api.listProposals(nextId), api.taskRuns(nextId)])
        : [null, [], { proposals: [] }, { runs: [] as string[] }];
      if (version < refreshVersion.current.workbench) return;
      refreshVersion.current.workbench = version;
      const nextRunId = runsRes.runs[0] ?? null;
      setState((previous) => ({
        ...previous,
        skillsPayload: skillsPayload ?? previous.skillsPayload,
        results: requestedResultsVersion === resultsVersion.current && results ? results : previous.results,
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
      if (version !== refreshVersion.current.next) return;
      if (isNetworkError(error)) {
        setState((previous) => ({ ...previous, connection: "reconnecting" }));
      } else {
        setState((previous) => ({ ...previous, error: describe(error) }));
      }
    }
  };

  // Advance synchronously so stale HTTP pages and delayed SSE frames cannot undo a clear.
  const applyChatView = (mark: ChatView) => {
    if (mark.viewVersion <= sessionViewVersion.current) return;
    if (activeSessionRef.current && mark.sessionId !== activeSessionRef.current) return;
    activeSessionRef.current = mark.sessionId;
    sessionViewVersion.current = mark.viewVersion;
    pendingHistory.current = null;
    setState(previous => ({
      ...previous, activeSessionId: mark.sessionId, viewVersion: mark.viewVersion, hiddenThrough: mark.hiddenThrough,
      messages: previous.messages.filter(m => (m.sequence ?? 0) > mark.hiddenThrough),
      chatSteps: {}, olderCursor: null, loadedHistorySessionId: null, loadingOlder: false,
    }));
    void refreshChat().catch(error => setState(previous => ({ ...previous, error: describe(error) })));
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
    const syncChat = () => void refreshChat().catch(error => setState(previous => ({ ...previous, error: describe(error) })));
    const receive = (msg: ChatMessage) => {
      if (!activeSessionRef.current) {
        // A terminal frame can arrive before the first history response.
        syncChat();
        return;
      }
      setState(previous => previous.activeSessionId === msg.sessionId &&
        (!previous.hiddenThrough || (msg.sequence ?? 0) > previous.hiddenThrough)
        ? { ...previous, messages: mergeMessages(previous.messages, [msg]) }
        : previous);
    };
    const unsubscribe = subscribeChatStream(readSessionToken(), {
      onOpen: syncChat,
      onView: applyChatView,
      onMessage: receive,
      onDone: receive,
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
    const attachments = submission.attachments;
    const activeSessionId = activeSessionRef.current ?? undefined;
    const sentVersion = sessionViewVersion.current;
    const optimisticUser: ChatMessage = {
      messageId: tempUserId,
      sessionId: activeSessionId ?? "",
      role: "user",
      content: submission.text,
      taskId: null,
      executorId: submission.executorId,
      model: submission.model ?? null,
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
      const res = await api.sendChat({
        text: submission.text,
        mode: "auto",
        sessionId: activeSessionId,
        executorId: submission.executorId,
        model: submission.model,
        ...(attachments?.length ? { attachmentIds: attachments.map(a => a.id) } : {}),
      });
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
      if (res.kind === "task" || sessionViewVersion.current !== sentVersion) void refresh();
    } catch (error) {
      setCurrentDraft(draft => {
        const text = [submission.text, draft.text].filter(Boolean).join("\n");
        return { ...draft, text, attachments: [...(attachments ?? []), ...draft.attachments] };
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

  const handleChangeView = async (action: "clear" | "restore") => {
    if (!state.activeSessionId) return;
    try {
      applyChatView(await api.setChatView(action, state.activeSessionId, state.viewVersion));
    } catch (error) {
      await refresh();
      setState(previous => ({ ...previous, error: describe(error) }));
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
      if (page.viewVersion !== version) {
        applyChatView({ ...page, sessionId });
        return;
      }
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

  const handleRetryConnect = async () => {
    setRetrying(true);
    try {
      await refresh();
      await refreshProviders(false);
    } finally {
      setRetrying(false);
    }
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
          canClear={state.messages.length > 0 && !!state.loadedHistorySessionId && !isOffline}
          canRestore={state.hiddenThrough > 0 && !isOffline}
          onClear={() => void handleChangeView("clear")}
          onRestore={() => void handleChangeView("restore")}
          onBackFromSettings={() => setView(state.selectedId && state.detail ? "chat" : "chat")}
          onPalette={() => setPaletteOpen(true)}
        />
      </div>

      {view === "settings" ? (
        <SettingsView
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
            if (!state.activeSessionId) return "请等待主对话加载完成。";
            if (currentDraft.text.trimStart().startsWith("/")) return "草稿已有技能，请先处理原草稿。";
            if (skill.scope.startsWith("repo:") && !state.settingsPayload?.settings.folders?.some(f => f.name === skill.scope.slice(5))) {
              return "对应工作区已移除，请先调整技能范围。";
            }
            setCurrentDraft(draft => ({ ...draft, text: skillInvocation(skill) + draft.text }));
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
                taskLoad={state.taskLoad}
                onRetryTasks={() => void refresh()}
                inbox={state.inbox}
                selectedTaskId={view === "task" ? state.selectedId : null}
                chatActive={view === "chat"}
                onFocusMainChat={focusMainChat}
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
                  key={state.viewVersion}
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
                  cleared={state.hiddenThrough > 0}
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
                  draft={currentDraft}
                  onDraftChange={setCurrentDraft}
                  disabled={isOffline || !state.activeSessionId}
                  isStreaming={Boolean(streamingMsg)}
                  onStopStreaming={() => {
                    if (streamingMsg) void api.stopChat(streamingMsg.messageId);
                  }}
                  defaultRepoPath={state.defaultRepoPath}
                  executors={state.executors}
                  executorProviders={state.executorProviders}
                  settings={state.settingsPayload?.settings ?? null}
                  selectedExecutorId={selectedExecutorId}
                  selectedModel={selectedModel}
                  onSelectExecutor={handleSelectExecutor}
                  onSelectModel={handleSelectModel}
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
