import { useEffect, useMemo, useState } from "react";
import {
  Api,
  readSessionToken,
  type AlwaysOnEvalReport,
  type ConnectionKind,
  type CredentialStatus,
  type EfficiencyMetricsSnapshot,
  type ExecutorDescriptor,
  type ExecutorProviderCatalog,
  type InspectedFolder,
  type BranchWorktree,
  type ManagedWorktree,
  type MemoryEntryMeta,
  type OutboxMessageRecord,
  type PlatformConnectionConfig,
  type PolicyRuleItem,
  type PolicySnapshot,
  type ResyncReport,
  type SettingsPayload,
  type SkillRecord,
  type SkillsPayload,
  type TimerRecord,
  type TimoUserSettings,
  type WorkspaceFolderConfig,
} from "../api.js";
import { CapabilityOverview } from "./CapabilityOverview.js";
import type { CapabilitySnapshot } from "../../../src/capabilities/types.js";
import { AgentLogo, agentLabel } from "./AgentIcons.js";

export type SettingsSection = "capabilities" | "assistant" | "always_on" | "folders" | "skills" | "connections" | "appearance" | "system";
export type ThemePreference = "light" | "dark" | "system";

const CONNECTION_KIND_LABEL: Record<ConnectionKind, string> = {
  enterprise_git: "企业内部 Git 平台",
  github: "GitHub",
  gitlab: "GitLab",
  log_service: "日志查询服务",
  service_registry: "业务服务 / 环境入口",
};

const EMPTY_SETTINGS: TimoUserSettings = {
  version: 1,
  assistant: {
    defaultExecutor: "qwen-code",
    executorModels: {},
    systemPrompt: "",
    defaultMaxRepairRounds: 2,
  },
  defaultProjectId: null,
  defaultFolderId: null,
  folders: [],
  projects: [],
  knowledge: [],
  connections: [],
};

export function SettingsView(props: {
  initialSection?: SettingsSection;
  payload: SettingsPayload | null;
  skillsPayload: SkillsPayload | null;
  capabilities?: CapabilitySnapshot;
  loadingCapabilities: boolean;
  onRefreshCapabilities: () => Promise<void>;
  executors: ExecutorDescriptor[];
  executorProviders: Record<string, ExecutorProviderCatalog>;
  policy: PolicySnapshot | null;
  metrics: EfficiencyMetricsSnapshot | null;
  defaultRepoPath: string;
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  resultReminders: boolean;
  onResultRemindersChange: (enabled: boolean) => void;
  onRefreshProviders: () => Promise<void>;
  onRefreshSkills: () => Promise<void>;
  onSaveSkill: (input: { id?: string; name: string; description: string; content: string; scope?: string }) => Promise<void>;
  onUpdateSkill: (id: string, patch: { enabled?: boolean; scope?: string }) => Promise<void>;
  onDeleteSkill: (id: string) => Promise<void>;
  onImportSkills: (input: { sourceDir: string; skillIds?: string[]; overwrite?: boolean }) => Promise<{ imported: string[]; skipped: string[] }>;
  onResyncSkills: (input?: { sourceDirs?: string[]; skillIds?: string[]; dryRun?: boolean }) => Promise<ResyncReport>;
  onPickFolder: () => Promise<{ cancelled: boolean; folder?: InspectedFolder; error?: string }>;
  onInspectFolder: (path: string) => Promise<{ folder: InspectedFolder }>;
  onScanRoot: (path?: string) => Promise<{ cancelled: boolean; rootPath?: string; folders: InspectedFolder[]; error?: string }>;
  onListWorkspaces: () => Promise<{ branchWorktrees?: BranchWorktree[]; worktrees: ManagedWorktree[] }>;
  onCleanupWorkspaces: (input?: { taskId?: string; generation?: number; branchKey?: string; force?: boolean }) => Promise<{ removed: number; skipped: number }>;
  onSaveSettings: (next: TimoUserSettings) => Promise<void>;
  onSaveCredential: (key: string, value: string) => Promise<void>;
  onTestConnection: (connectionId: string) => Promise<{ ok: boolean; message: string }>;
}): React.JSX.Element {
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "assistant");
  const [draft, setDraft] = useState<TimoUserSettings>(props.payload?.settings ?? EMPTY_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [showManualFolder, setShowManualFolder] = useState(false);
  const [manualFolderPath, setManualFolderPath] = useState("");
  const [branchWorktrees, setBranchWorktrees] = useState<BranchWorktree[]>([]);
  const [worktrees, setWorktrees] = useState<ManagedWorktree[]>([]);
  const [loadingWorktrees, setLoadingWorktrees] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [activeProviderByExec, setActiveProviderByExec] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const api = useMemo(() => new Api(readSessionToken()), []);
  const [memoryEntries, setMemoryEntries] = useState<MemoryEntryMeta[]>([]);
  const [instructionsText, setInstructionsText] = useState("");
  const [timers, setTimers] = useState<TimerRecord[]>([]);
  const [outboxMsgs, setOutboxMsgs] = useState<OutboxMessageRecord[]>([]);
  const [evalReport, setEvalReport] = useState<AlwaysOnEvalReport | null>(null);
  const [newTimerKind, setNewTimerKind] = useState<"followup" | "schedule">("schedule");
  const [missedStrategy, setMissedStrategy] = useState<TimerRecord["missedRunPolicy"]["strategy"]>("always");
  const [graceMinutes, setGraceMinutes] = useState("180");
  const [newTimerName, setNewTimerName] = useState("");
  const [newTimerPrompt, setNewTimerPrompt] = useState("");
  const [newTimerSpec, setNewTimerSpec] = useState("0 9 * * 1-5");
  const [schedulePreset, setSchedulePreset] = useState("weekdays");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [scheduleDay, setScheduleDay] = useState("1");
  const [alwaysOnBusy, setAlwaysOnBusy] = useState(false);

  const DEFAULT_NOTIFICATIONS = {
    proactiveEnabled: true,
    quietHoursEnabled: false,
    quietHoursStart: "22:00",
    quietHoursEnd: "08:00",
    digestIntervalMinutes: 60,
  };

  const patchNotifications = (patch: Partial<NonNullable<TimoUserSettings["notifications"]>>) => {
    setDraft((d) => ({
      ...d,
      notifications: {
        ...DEFAULT_NOTIFICATIONS,
        ...d.notifications,
        ...patch,
      },
    }));
  };

  const refreshAlwaysOn = async () => {
    try {
      const [memRes, tmrRes, outRes] = await Promise.all([
        api.listMemory(),
        api.listTimers(true),
        api.listOutbox(),
      ]);
      setMemoryEntries(memRes.entries);
      setTimers(tmrRes.timers);
      setOutboxMsgs(outRes.messages);
      if (memRes.entries.some((e) => e.memoryKey === "instructions")) {
        const inst = await api.readMemory("instructions");
        setInstructionsText(inst.content);
      }
    } catch (err) {
      setErrorMsg(formatError(err));
    }
  };

  const runAlwaysOnAction = async (fn: () => Promise<void>) => {
    setAlwaysOnBusy(true);
    setErrorMsg(null);
    try {
      await fn();
    } catch (err) {
      setErrorMsg(formatError(err));
    } finally {
      setAlwaysOnBusy(false);
    }
  };

  useEffect(() => {
    if (section === "always_on") {
      void refreshAlwaysOn();
    }
  }, [section]);

  // Unified Skills form state
  const [showSkillEditor, setShowSkillEditor] = useState(false);
  const [editingSkillId, setEditingSkillId] = useState<string | undefined>(undefined);
  const [skillName, setSkillName] = useState("");
  const [skillDesc, setSkillDesc] = useState("");
  const [skillScope, setSkillScope] = useState("global");
  const [skillBody, setSkillBody] = useState("");
  const [customSkillDir, setCustomSkillDir] = useState("");
  const [importingSkillSource, setImportingSkillSource] = useState<string | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const [resyncPreview, setResyncPreview] = useState<ResyncReport | null>(null);

  // Add platform / service connection form state
  const [newConnName, setNewConnName] = useState("");
  const [newConnKind, setNewConnKind] = useState<ConnectionKind>("enterprise_git");
  const [newConnUrl, setNewConnUrl] = useState("");
  const [newConnApiPath, setNewConnApiPath] = useState("/api/v4");
  const [newConnAuthHeader, setNewConnAuthHeader] = useState("PRIVATE-TOKEN");
  const [newConnCredKey, setNewConnCredKey] = useState("ENTERPRISE_GIT_TOKEN");
  const [newConnNotes, setNewConnNotes] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});

  // Credential vault inputs (cleared immediately after save; never persisted in React state)
  const [credInputs, setCredInputs] = useState<Record<string, string>>({});
  const [customCredKey, setCustomCredKey] = useState("");
  const [customCredVal, setCustomCredVal] = useState("");

  useEffect(() => {
    if (props.payload?.settings) {
      setDraft(props.payload.settings);
    }
  }, [props.payload?.settings]);

  const loadWorktrees = async () => {
    setLoadingWorktrees(true);
    try {
      const res = await props.onListWorkspaces();
      setBranchWorktrees(res.branchWorktrees ?? []);
      setWorktrees(res.worktrees ?? []);
    } catch {
      // ignore if older server
    } finally {
      setLoadingWorktrees(false);
    }
  };

  useEffect(() => {
    if (section === "folders") {
      void loadWorktrees();
    }
  }, [section]);

  const formatError = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err);
    if (/404|not_found|no route/i.test(raw)) {
      return `操作失败（${raw}）：检测到当前后台运行的是旧版 timo serve 进程，请先在终端 Ctrl+C 重启 timo serve 后刷新页面。`;
    }
    return `操作失败：${raw}`;
  };

  const persist = async (next: TimoUserSettings, msg = "设置已保存到 ~/.timo/settings.json"): Promise<boolean> => {
    setSaving(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      await props.onSaveSettings(next);
      setNotice(msg);
      return true;
    } catch (err) {
      setErrorMsg(formatError(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const addInspectedFolder = async (folder: InspectedFolder) => {
    if (!folder.exists || !folder.isDirectory) {
      setErrorMsg(`目录不存在或不是有效文件夹：${folder.path}`);
      return;
    }
    const existing = draft.folders ?? [];
    if (existing.some((f) => f.path.replace(/\/+$/, "") === folder.path.replace(/\/+$/, ""))) {
      setNotice(`目录 ${folder.name} 已在列表中`);
      return;
    }
    const item: WorkspaceFolderConfig = {
      id: folder.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || `dir-${Date.now()}`,
      name: folder.name,
      path: folder.path,
      kind: folder.kind,
      ...(folder.baseRef ? { baseRef: folder.baseRef } : {}),
      ...(folder.detectedCheckCommand ? { checkCommand: folder.detectedCheckCommand } : {}),
      ...(folder.remoteHost ? { remoteHost: folder.remoteHost } : {}),
      ...(folder.remoteRepo ? { remoteRepo: folder.remoteRepo } : {}),
    };
    const nextFolders = [...existing, item];
    await persist({ ...draft, folders: nextFolders }, `已添加目录 ${folder.name}`);
  };

  const handleScanRoot = async () => {
    setPickingFolder(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await props.onScanRoot();
      if (res.error) {
        setErrorMsg(res.error);
        return;
      }
      if (res.cancelled) return;
      if (res.folders.length === 0) {
        setNotice(`在 ${res.rootPath ?? "该目录"} 下未发现新的 Git 仓库`);
        return;
      }
      const existing = draft.folders ?? [];
      const existingPaths = new Set(existing.map((f) => f.path.replace(/\/+$/, "")));
      const added: WorkspaceFolderConfig[] = [];
      for (const f of res.folders) {
        const cleanPath = f.path.replace(/\/+$/, "");
        if (existingPaths.has(cleanPath)) continue;
        existingPaths.add(cleanPath);
        added.push({
          id: f.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || `dir-${Date.now()}-${added.length}`,
          name: f.name,
          path: cleanPath,
          kind: f.kind,
          ...(f.baseRef ? { baseRef: f.baseRef } : {}),
          ...(f.detectedCheckCommand ? { checkCommand: f.detectedCheckCommand } : {}),
          ...(f.remoteHost ? { remoteHost: f.remoteHost } : {}),
          ...(f.remoteRepo ? { remoteRepo: f.remoteRepo } : {}),
        });
      }
      if (added.length === 0) {
        setNotice(`扫描到 ${res.folders.length} 个目录，均已在工作区中`);
        return;
      }
      await persist({ ...draft, folders: [...existing, ...added] }, `Timo 已自动扫描并加入 ${added.length} 个目录`);
    } catch (err) {
      setErrorMsg(formatError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const handlePickFolder = async () => {
    setPickingFolder(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await props.onPickFolder();
      if (res.error) {
        setErrorMsg(res.error);
        setShowManualFolder(true);
        return;
      }
      if (res.cancelled || !res.folder) return;
      await addInspectedFolder(res.folder);
    } catch (err) {
      setErrorMsg(formatError(err));
      setShowManualFolder(true);
    } finally {
      setPickingFolder(false);
    }
  };

  const handleManualAddFolder = async () => {
    const raw = manualFolderPath.trim();
    if (!raw) return;
    setPickingFolder(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await props.onInspectFolder(raw);
      await addInspectedFolder(res.folder);
      setManualFolderPath("");
      setShowManualFolder(false);
    } catch (err) {
      setErrorMsg(formatError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const saveCredential = async (key: string, value: string, msg: string) => {
    setNotice(null);
    setErrorMsg(null);
    try {
      await props.onSaveCredential(key, value);
      setNotice(msg);
    } catch (err) {
      setErrorMsg(formatError(err));
    }
  };

  const executorIds =
    props.executors.length > 0 ? props.executors.map((e) => e.id) : ["qwen-code", "pi", "codex", "opencode"];
  const folders = draft.folders ?? [];
  const folderMeta = props.payload?.folderMeta ?? {};
  const localAuth = props.payload?.localAuth;
  const credentials: CredentialStatus[] = props.payload?.credentials ?? [];

  const skills: SkillRecord[] = props.skillsPayload?.skills ?? [];
  const externalSkillSources = props.skillsPayload?.externalSources ?? [];

  const navGroups: Array<{ label: string; items: Array<[SettingsSection, string]> }> = [
    {
      label: "常用",
      items: [
        ["assistant", "助理与代理"],
        ["folders", `工作区 (${folders.length})`],
        ["always_on", "偏好与自动跟进"],
        ["appearance", "外观"],
      ],
    },
    {
      label: "扩展",
      items: [
        ["capabilities", "当前能力"],
        ["skills", `技能 Skills (${skills.filter((s) => s.enabled).length}/${skills.length})`],
        ["connections", "平台与凭证"],
      ],
    },
    {
      label: "高级",
      items: [["system", "安全与运行状态"]],
    },
  ];

  return (
    <div className="settings-shell">
      <nav className="settings-nav">
        {navGroups.map((group) => (
          <div key={group.label} style={{ marginBottom: 12 }}>
            <div className="group-label">{group.label}</div>
            <div className="nav-list">
              {group.items.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={section === id ? "nav-item active" : "nav-item"}
                  onClick={() => {
                    setSection(id);
                    setNotice(null);
                    setErrorMsg(null);
                  }}
                >
                  <span className="t">{label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </nav>

      <div className="settings-body">
        <div className="settings-inner stack">
          {errorMsg && <div className="banner banner-error" style={{ margin: 0 }}>{errorMsg}</div>}
          {notice && <div className="banner" style={{ margin: 0 }}>{notice}</div>}

          {section === "capabilities" && (
            <CapabilityOverview
              snapshot={props.capabilities}
              loading={props.loadingCapabilities}
              onRefresh={props.onRefreshCapabilities}
              onOpenSettings={(target) => {
                setSection(target);
                setNotice(null);
                setErrorMsg(null);
              }}
            />
          )}

          {section === "assistant" && (
            <>
              <header className="settings-head">
                <h2>助理设置</h2>
                <p className="muted">选择本机已安装并登录的代理。模型可以沿用代理默认设置；需要时再展开调整。</p>
              </header>

              <section className="card">
                <header className="card-head">默认执行策略</header>
                <div className="card-body stack">
                  <div className="stack" style={{ gap: 8 }}>
                    <span className="field-label">默认代理</span>
                    <div className="agent-grid-4">
                      {executorIds.map((id) => (
                        <button
                          key={id}
                          type="button"
                          className={draft.assistant.defaultExecutor === id ? "agent-option active" : "agent-option"}
                          onClick={() =>
                            setDraft({ ...draft, assistant: { ...draft.assistant, defaultExecutor: id } })
                          }
                        >
                          <AgentLogo id={id} size={16} />
                          <span>{agentLabel(id)}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <details className="card-box"><summary>模型与服务商（可选）</summary>
                  {(() => {
                    const activeId = draft.assistant.defaultExecutor;
                    const catalog = props.executorProviders[activeId];
                    const providers = catalog?.providers ?? [];
                    const selectedProviderId = activeProviderByExec[activeId] ?? providers[0]?.id ?? "";
                    const activeProvider = providers.find((p) => p.id === selectedProviderId) ?? providers[0];
                    const selectedModel = draft.assistant.executorModels[activeId] ?? "";
                    return (
                      <div className="card-box stack" style={{ gap: 8 }}>
                        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                          <AgentLogo id={activeId} size={14} />
                          <strong>{agentLabel(activeId)} 已配置的 Provider</strong>
                          {catalog?.defaultModel && (
                            <span className="badge-pill mono">
                              CLI 默认：{catalog.defaultProvider ? `${catalog.defaultProvider}/` : ""}{catalog.defaultModel}
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn-link"
                            style={{ marginLeft: "auto" }}
                            disabled={refreshingProviders}
                            onClick={() => {
                              setRefreshingProviders(true);
                              void props.onRefreshProviders().finally(() => setRefreshingProviders(false));
                            }}
                          >
                            {refreshingProviders ? "探测中…" : "刷新探测"}
                          </button>
                        </div>
                        {providers.length === 0 ? (
                          <div className="muted small">
                            未探测到 {agentLabel(activeId)} 的本地 Provider 列表（请确认该 CLI 已登录配置，或已重启新版 timo serve）。
                          </div>
                        ) : (
                          <>
                            <div className="provider-pills">
                              {providers.map((prov) => (
                                <button
                                  key={prov.id}
                                  type="button"
                                  className={activeProvider?.id === prov.id ? "provider-pill active" : "provider-pill"}
                                  onClick={() => setActiveProviderByExec((prev) => ({ ...prev, [activeId]: prov.id }))}
                                >
                                  <span className="mono">{prov.name}</span>
                                  <span className="muted mono" style={{ fontSize: 10 }}>{prov.models.length}</span>
                                </button>
                              ))}
                            </div>
                            {activeProvider && activeProvider.models.length > 0 && (
                              <div className="model-pills">
                                {activeProvider.models.slice(0, 24).map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className={selectedModel === m.id ? "model-pill active mono" : "model-pill mono"}
                                    title={m.id}
                                    onClick={() => {
                                      const nextModels = { ...draft.assistant.executorModels };
                                      if (selectedModel === m.id) delete nextModels[activeId];
                                      else nextModels[activeId] = m.id;
                                      setDraft({ ...draft, assistant: { ...draft.assistant, executorModels: nextModels } });
                                    }}
                                  >
                                    {m.label}
                                  </button>
                                ))}
                                {activeProvider.models.length > 24 && (
                                  <span className="muted small" style={{ alignSelf: "center" }}>
                                    +{activeProvider.models.length - 24} 个模型可在下方下拉选择
                                  </span>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })()}

                  <div className="stack" style={{ gap: 8 }}>
                    <span className="field-label">各代理默认模型（点击上方模型或从已探测列表选择，留空则用 CLI 自身默认）</span>
                    <div className="form-grid2">
                      {executorIds.map((id) => {
                        const catalog = props.executorProviders[id];
                        const allModels = (catalog?.providers ?? []).flatMap((p) => p.models);
                        const listId = `models-list-${id}`;
                        const placeholder = catalog?.defaultModel
                          ? `CLI 默认：${catalog.defaultModel}`
                          : "留空使用 CLI 默认模型";
                        return (
                          <label key={id} className="field">
                            <span className="field-label row" style={{ gap: 6 }}>
                              <AgentLogo id={id} size={13} />
                              <span>{agentLabel(id)}</span>
                              {catalog && catalog.providers.length > 0 && (
                                <span className="muted" style={{ marginLeft: "auto", fontSize: 10.5 }}>
                                  {catalog.providers.length} Provider · {allModels.length} 模型
                                </span>
                              )}
                            </span>
                            <input
                              list={allModels.length > 0 ? listId : undefined}
                              className="input mono"
                              placeholder={placeholder}
                              value={draft.assistant.executorModels[id] ?? ""}
                              onChange={(e) => {
                                const nextModels = { ...draft.assistant.executorModels };
                                if (e.target.value.trim()) nextModels[id] = e.target.value;
                                else delete nextModels[id];
                                setDraft({ ...draft, assistant: { ...draft.assistant, executorModels: nextModels } });
                              }}
                            />
                            {allModels.length > 0 && (
                              <datalist id={listId}>
                                {allModels.map((m) => (
                                  <option key={m.id} value={m.id}>{m.label}</option>
                                ))}
                              </datalist>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  </details>
                  <label className="field" style={{ maxWidth: 220 }}>
                    <span className="field-label">验收失败自动修复轮次</span>
                    <input
                      type="number"
                      min={0}
                      max={6}
                      className="input mono"
                      value={draft.assistant.defaultMaxRepairRounds}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          assistant: { ...draft.assistant, defaultMaxRepairRounds: Math.max(0, Math.min(6, Number(e.target.value) || 0)) },
                        })
                      }
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">对话与工作要求</span>
                    <textarea
                      className="textarea"
                      rows={5}
                      placeholder="例如：用中文汇报；先给结论和依据；遇到需要我决定的事情时列出选项。"
                      value={draft.assistant.systemPrompt}
                      onChange={(e) =>
                        setDraft({ ...draft, assistant: { ...draft.assistant, systemPrompt: e.target.value } })
                      }
                    />
                  </label>

                  <div className="row">
                    <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void persist(draft)}>
                      {saving ? "保存中…" : "保存主助手配置"}
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}

          {section === "folders" && (
            <>
              <header className="settings-head">
                <h2>工作区</h2>
                <p className="muted">
                  添加希望 Timo 查阅或处理的目录。仓库交付会使用独立工作目录，资料分析按只读要求执行；本机代理的实际权限由它自身和操作系统控制。
                </p>
              </header>

              <div className="folder-list">
                {folders.map((folder) => {
                  const meta = folderMeta[folder.id];
                  const missing = meta && !meta.exists;
                  return (
                    <div key={folder.id} className="folder-row" title={folder.path}>
                      <div className="folder-row-info">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ flexShrink: 0, color: "var(--muted)" }} aria-hidden="true">
                          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                        </svg>
                        <span className="folder-name">{folder.name}</span>
                        {missing && <span className="badge-pill" style={{ color: "var(--warning)" }}>路径不存在</span>}
                      </div>

                      <button
                        type="button"
                        className="folder-rm-btn"
                        title={`移除 ${folder.name}`}
                        onClick={() => {
                          const remaining = folders.filter((f) => f.id !== folder.id);
                          void persist({ ...draft, folders: remaining }, `已移除目录 ${folder.name}`);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}

                <div className="row" style={{ borderTop: folders.length > 0 ? "1px solid var(--border)" : "0", gap: 0 }}>
                  <button
                    type="button"
                    className="folder-add-row"
                    style={{ flex: 1 }}
                    disabled={pickingFolder || saving}
                    onClick={() => void handlePickFolder()}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: "var(--muted)" }} aria-hidden="true">
                      <path d="M12 10v6M9 13h6" />
                      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                    </svg>
                    <span>{pickingFolder ? "正在打开目录选择器…" : "添加文件夹"}</span>
                  </button>
                  <button
                    type="button"
                    className="folder-add-row"
                    style={{ width: "auto", borderLeft: "1px solid var(--border)", color: "var(--muted)", fontSize: 12 }}
                    disabled={pickingFolder || saving}
                    onClick={() => void handleScanRoot()}
                    title="选择一个父目录（如 codebase），由 Timo 自动扫描发现其中的仓库"
                  >
                    <span>✦ 扫描父目录自动纳入</span>
                  </button>
                </div>
              </div>

              <div className="row" style={{ gap: 8 }}>
                {!showManualFolder ? (
                  <button type="button" className="btn-link" onClick={() => setShowManualFolder(true)}>
                    或手动输入目录路径
                  </button>
                ) : (
                  <div className="row" style={{ width: "100%", gap: 8 }}>
                    <input
                      className="input mono"
                      style={{ flex: 1 }}
                      placeholder="/Users/you/codebase/my-folder"
                      value={manualFolderPath}
                      onChange={(e) => setManualFolderPath(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && manualFolderPath.trim()) {
                          e.preventDefault();
                          void handleManualAddFolder();
                        }
                      }}
                    />
                    <button type="button" className="btn btn-primary btn-sm" disabled={!manualFolderPath.trim() || pickingFolder} onClick={() => void handleManualAddFolder()}>
                      添加
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setShowManualFolder(false)}>
                      取消
                    </button>
                  </div>
                )}
              </div>

              <section className="card">
                <header className="card-head">交给 Timo 的目录与操作规则</header>
                <div className="card-body stack">
                  <textarea
                    className="textarea"
                    rows={4}
                    placeholder="例如：我的代码都在 ~/Documents/codebase 下，遇到跨服务需求时自动把关联仓库纳入工作区；runbook 目录只读不改；改完代码自动跑单测并等待我确认后再推送。"
                    value={draft.workspaceRules ?? ""}
                    onChange={(e) => setDraft({ ...draft, workspaceRules: e.target.value })}
                  />
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={saving}
                      onClick={() => void persist(draft, "目录规则已保存，Timo 派发任务时会自动遵循")}
                    >
                      保存目录规则
                    </button>
                  </div>
                </div>
              </section>

              {(() => {
                const isolatedWorktrees = worktrees.filter((ws) => ws.repos.some((r) => r.workspaceMode !== "branch"));
                const totalCachedDirs = branchWorktrees.length + isolatedWorktrees.length;
                return (
                  <details className="card" style={{ padding: 0 }}>
                    <summary className="card-head" style={{ cursor: "pointer", listStyle: "none" }}>
                      <span>工作目录缓存（高级 · {totalCachedDirs}）</span>
                      <span className="muted small">⌄</span>
                    </summary>
                    <div className="card-body stack" style={{ gap: 12 }}>
                      <section className="card">
                        <header className="card-head">
                          <span>可复用分支目录（{branchWorktrees.length}）</span>
                          <div className="row" style={{ gap: 8 }}>
                            <button type="button" className="btn-link" disabled={loadingWorktrees} onClick={() => void loadWorktrees()}>
                              {loadingWorktrees ? "刷新中…" : "刷新"}
                            </button>
                          </div>
                        </header>
                        <div className="card-body stack small">
                          <div className="muted">
                            同一分支的顺序任务默认复用固定目录（保留构建缓存与 IDE 路径），并通过单任务租约锁防止互相踩踏；并发冲突时自动派生临时隔离目录。
                          </div>
                          {branchWorktrees.length === 0 ? (
                            <div className="empty-box">当前没有已缓存的分支目录</div>
                          ) : (
                            branchWorktrees.map((bw) => (
                              <div key={bw.branchKey} className="card-box stack" style={{ gap: 4 }}>
                                <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                                  <strong>{bw.name}</strong>
                                  <span className="badge-pill mono">{bw.branch}</span>
                                  {bw.lease ? (
                                    <span className="badge-pill">占用中 · {bw.leaseTaskTitle ?? bw.lease.taskId.slice(0, 8)}</span>
                                  ) : (
                                    <span className="badge-pill">空闲可复用</span>
                                  )}
                                  {bw.dirty && <span className="badge-pill">有未提交改动</span>}
                                  <button
                                    type="button"
                                    className="btn-link"
                                    disabled={Boolean(bw.lease)}
                                    style={{ marginLeft: "auto", color: bw.lease ? "var(--muted)" : "var(--error)" }}
                                    onClick={() => {
                                      if (bw.dirty && !window.confirm(`分支工作区 ${bw.name} (${bw.branch}) 有未提交改动，确认丢弃改动并回收吗？`)) {
                                        return;
                                      }
                                      void props.onCleanupWorkspaces({ branchKey: bw.branchKey, force: bw.dirty }).then(
                                        (res) => {
                                          if (res.removed > 0) {
                                            setNotice(`已回收分支缓存 ${bw.name} (${bw.branch})`);
                                          } else {
                                            setNotice(`分支缓存 ${bw.name} (${bw.branch}) 未被移除（可能已不存在或正被占用）`);
                                          }
                                          void loadWorktrees();
                                        },
                                        (err) => setErrorMsg(formatError(err)),
                                      );
                                    }}
                                  >
                                    {bw.lease ? "运行中" : "回收"}
                                  </button>
                                </div>
                                <div className="mono muted" style={{ fontSize: 11 }}>
                                  {bw.worktreePath} · {bw.headSha ? bw.headSha.slice(0, 8) : "—"}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </section>

                      <section className="card">
                        <header className="card-head">
                          <span>临时隔离目录（并发兜底 / 接力交接 · {isolatedWorktrees.length}）</span>
                          <div className="row" style={{ gap: 8 }}>
                            {isolatedWorktrees.length > 0 && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  void props.onCleanupWorkspaces().then(
                                    (res) => {
                                      setNotice(`已清理 ${res.removed} 个已结束目录${res.skipped > 0 ? `（保留 ${res.skipped} 个进行中或未提交目录）` : ""}`);
                                      void loadWorktrees();
                                    },
                                    (err) => setErrorMsg(formatError(err)),
                                  );
                                }}
                              >
                                回收已结束目录
                              </button>
                            )}
                          </div>
                        </header>
                        <div className="card-body stack small">
                          <div className="muted">
                            当分支正被占用、源仓库已检出该分支或代理换代接力时，Timo 会自动开出独立隔离目录，绝不污染原目录。
                          </div>
                          {isolatedWorktrees.length === 0 ? (
                            <div className="empty-box">当前没有临时隔离目录</div>
                          ) : (
                            isolatedWorktrees.map((ws) => (
                              <div key={`${ws.taskId}:g${ws.generation}`} className="card-box stack" style={{ gap: 4 }}>
                                <div className="row" style={{ flexWrap: "wrap" }}>
                                  <strong>{ws.taskTitle}</strong>
                                  <span className="badge-pill mono">第 {ws.generation} 轮</span>
                                  <span className="badge-pill">{ws.taskStatus}</span>
                                  <button
                                    type="button"
                                    className="btn-link"
                                    style={{ marginLeft: "auto", color: "var(--error)" }}
                                    onClick={() => {
                                      void props.onCleanupWorkspaces({ taskId: ws.taskId, generation: ws.generation, force: true }).then(
                                        () => {
                                          setNotice(`已回收 ${ws.taskTitle} 的隔离目录`);
                                          void loadWorktrees();
                                        },
                                        (err) => setErrorMsg(formatError(err)),
                                      );
                                    }}
                                  >
                                    回收
                                  </button>
                                </div>
                                {ws.repos.map((r) => (
                                  <div key={r.name} className="mono muted" style={{ fontSize: 11 }}>
                                    {r.name} · {r.branch} · {r.headSha ? r.headSha.slice(0, 8) : r.baseSha.slice(0, 8)}
                                    {r.dirty ? " · 有未提交改动" : ""}
                                  </div>
                                ))}
                              </div>
                            ))
                          )}
                        </div>
                      </section>
                    </div>
                  </details>
                );
              })()}
            </>
          )}

          {section === "connections" && (
            <>
              <header className="settings-head">
                <h2>平台与凭证</h2>
                <p className="muted">
                  日常代码开发与 Git 操作会直接复用本机已认证的 Git / SSH / 钥匙串，无需重复配置。仅在需要 Timo 自动调平台 API 提 MR、查 CI 或外部日志时按需补充。
                </p>
              </header>

              <section className="card">
                <header className="card-head">
                  <span>本机已就绪的认证（自动复用）</span>
                </header>
                <div className="card-body stack small">
                  <div className="row">
                    <span className={localAuth?.gitAvailable ? "dot dot-success" : "dot dot-warning"} />
                    <span>本机 Git</span>
                    <span className="muted" style={{ marginLeft: "auto" }}>
                      {localAuth?.gitAvailable
                        ? [
                            localAuth.sshKeysCount > 0 ? `${localAuth.sshKeysCount} 把 SSH 密钥` : "",
                            localAuth.gitCredentialHelper ? `凭据助手：${localAuth.gitCredentialHelper}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ") || "已就绪"
                        : "未检测到 git"}
                    </span>
                  </div>
                  <div className="row">
                    <span className={localAuth?.ghLoggedIn ? "dot dot-success" : "dot"} />
                    <span>GitHub CLI (gh)</span>
                    <span className="muted" style={{ marginLeft: "auto" }}>
                      {localAuth?.ghLoggedIn ? `已登录 · ${localAuth.ghSummary ?? "github.com"}` : "未登录（非必需）"}
                    </span>
                  </div>
                  {localAuth && localAuth.detectedRemoteHosts.length > 0 && (
                    <div className="row" style={{ flexWrap: "wrap", paddingTop: 6, borderTop: "1px solid var(--border)" }}>
                      <span className="muted">已从工作区识别到的代码主机：</span>
                      {localAuth.detectedRemoteHosts.map((host) => (
                        <span key={host} className="badge-pill mono">{host}</span>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              {draft.connections.length > 0 && (
                <section className="card">
                  <header className="card-head">已手动配置的平台 API 与服务</header>
                  <div className="card-body stack">
                    {draft.connections.map((conn) => {
                      const cred = credentials.find((c) => c.key === conn.credentialKey);
                      const probe = testResults[conn.id];
                      return (
                        <div key={conn.id} className="card-box stack" style={{ gap: 6 }}>
                          <div className="row" style={{ flexWrap: "wrap" }}>
                            <span className={cred?.configured ? "dot dot-success" : "dot dot-warning"} />
                            <strong>{conn.name}</strong>
                            <span className="badge-pill">{CONNECTION_KIND_LABEL[conn.kind] ?? conn.kind}</span>
                            <span className="muted small" style={{ marginLeft: "auto" }}>
                              凭证 {conn.credentialKey}：{cred?.configured ? `已配置 (${cred.source})` : "未配置"}
                            </span>
                          </div>
                          <div className="mono small">{conn.baseUrl}{conn.apiPath ? ` · API ${conn.apiPath}` : ""}{conn.authHeader ? ` · Header ${conn.authHeader}` : ""}</div>
                          {conn.notes && <div className="small muted">{conn.notes}</div>}
                          {probe && (
                            <div className="small" style={{ color: probe.ok ? "var(--success)" : "var(--warning)" }}>
                              {probe.message}
                            </div>
                          )}
                          <div className="row" style={{ gap: 8 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setTestResults((prev) => ({ ...prev, [conn.id]: { ok: true, message: "正在检测…" } }));
                                void props.onTestConnection(conn.id).then(
                                  (res) => setTestResults((prev) => ({ ...prev, [conn.id]: res })),
                                  (err) => setTestResults((prev) => ({ ...prev, [conn.id]: { ok: false, message: formatError(err) } })),
                                );
                              }}
                            >
                              测试连通性
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => {
                                const next = { ...draft, connections: draft.connections.filter((c) => c.id !== conn.id) };
                                void persist(next, `已移除平台 ${conn.name}`);
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <details className="ins-more">
                <summary className="ins-more-summary">高级：手动添加平台 REST API / 外部日志服务（可选）</summary>
                <div className="stack" style={{ marginTop: 10 }}>
                  <section className="card">
                    <header className="card-head">添加代码平台 API 或外部服务</header>
                    <div className="card-body stack">
                      <div className="form-grid2">
                        <label className="field">
                          <span className="field-label">平台名称</span>
                          <input className="input" placeholder="例如：企业代码平台" value={newConnName} onChange={(e) => setNewConnName(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">类型</span>
                          <select
                            className="input"
                            value={newConnKind}
                            onChange={(e) => {
                              const nextKind = e.target.value as ConnectionKind;
                              setNewConnKind(nextKind);
                              if (nextKind === "github") {
                                setNewConnCredKey("GH_TOKEN");
                                setNewConnAuthHeader("Authorization");
                                setNewConnApiPath("");
                              } else if (nextKind === "enterprise_git" || nextKind === "gitlab") {
                                setNewConnCredKey("ENTERPRISE_GIT_TOKEN");
                                setNewConnAuthHeader("PRIVATE-TOKEN");
                                setNewConnApiPath("/api/v4");
                              }
                            }}
                          >
                            <option value="enterprise_git">企业内部 Git 平台（REST API）</option>
                            <option value="gitlab">GitLab</option>
                            <option value="github">GitHub</option>
                            <option value="log_service">日志查询服务</option>
                            <option value="service_registry">业务服务 / 环境入口</option>
                          </select>
                        </label>
                        <label className="field" style={{ gridColumn: "1 / -1" }}>
                          <span className="field-label">平台地址（Base URL）</span>
                          <input className="input mono" placeholder="https://code.example.com" value={newConnUrl} onChange={(e) => setNewConnUrl(e.target.value)} />
                        </label>
                        {(newConnKind === "enterprise_git" || newConnKind === "gitlab") && (
                          <>
                            <label className="field">
                              <span className="field-label">REST API 前缀</span>
                              <input className="input mono" placeholder="/api/v4 或 /api/v3" value={newConnApiPath} onChange={(e) => setNewConnApiPath(e.target.value)} />
                            </label>
                            <label className="field">
                              <span className="field-label">认证请求头</span>
                              <input className="input mono" placeholder="PRIVATE-TOKEN 或 Authorization" value={newConnAuthHeader} onChange={(e) => setNewConnAuthHeader(e.target.value)} />
                            </label>
                          </>
                        )}
                        <label className="field">
                          <span className="field-label">凭证键名</span>
                          <input className="input mono" placeholder="ENTERPRISE_GIT_TOKEN" value={newConnCredKey} onChange={(e) => setNewConnCredKey(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">备注（可选）</span>
                          <input className="input" placeholder="例如：仅内网可达" value={newConnNotes} onChange={(e) => setNewConnNotes(e.target.value)} />
                        </label>
                      </div>
                      <div className="row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={saving || !newConnUrl.trim()}
                          onClick={() => {
                            const baseUrl = newConnUrl.trim().replace(/\/+$/, "");
                            const name = newConnName.trim() || baseUrl;
                            const item: PlatformConnectionConfig = {
                              id: name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
                              name,
                              kind: newConnKind,
                              baseUrl,
                              credentialKey: newConnCredKey.trim() || "ENTERPRISE_GIT_TOKEN",
                              ...(newConnApiPath.trim() ? { apiPath: newConnApiPath.trim() } : {}),
                              ...(newConnAuthHeader.trim() ? { authHeader: newConnAuthHeader.trim() } : {}),
                              ...(newConnNotes.trim() ? { notes: newConnNotes.trim() } : {}),
                            };
                            void persist({ ...draft, connections: [...draft.connections, item] }, `已添加平台 ${name}`).then((ok) => {
                              if (!ok) return;
                              setNewConnName("");
                              setNewConnUrl("");
                              setNewConnNotes("");
                            });
                          }}
                        >
                          添加平台
                        </button>
                      </div>
                    </div>
                  </section>

                  <section className="card">
                    <header className="card-head">
                      <span>本地安全凭证（仅本机受控保存，不向代理泄露）</span>
                    </header>
                    <div className="card-body stack">
                      {credentials.map((cred) => (
                        <div key={cred.key} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <span className={cred.configured ? "dot dot-success" : "dot"} />
                          <span className="mono" style={{ minWidth: 180 }}>{cred.key}</span>
                          <span className="muted small" style={{ minWidth: 100 }}>
                            {cred.configured ? (cred.source === "env" ? "环境变量已配置" : "已安全存储") : "未配置"}
                          </span>
                          <input
                            type="password"
                            className="input mono"
                            style={{ flex: "1 1 180px" }}
                            placeholder="输入新 Token 覆盖写入（保存后清空）"
                            value={credInputs[cred.key] ?? ""}
                            onChange={(e) => setCredInputs((prev) => ({ ...prev, [cred.key]: e.target.value }))}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!(credInputs[cred.key] ?? "").trim()}
                            onClick={() => {
                              const val = (credInputs[cred.key] ?? "").trim();
                              setCredInputs((prev) => ({ ...prev, [cred.key]: "" }));
                              void saveCredential(cred.key, val, `凭证 ${cred.key} 已安全保存（0600）`);
                            }}
                          >
                            保存
                          </button>
                          {cred.source === "file" && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => {
                                void saveCredential(cred.key, "", `凭证 ${cred.key} 已清除`);
                              }}
                            >
                              清除
                            </button>
                          )}
                        </div>
                      ))}

                      <div className="row" style={{ gap: 8, paddingTop: 8, borderTop: "1px solid var(--border)", flexWrap: "wrap" }}>
                        <input
                          className="input mono"
                          style={{ width: 230 }}
                          placeholder="新增凭证键名，如 LOG_API_TOKEN"
                          value={customCredKey}
                          onChange={(e) => setCustomCredKey(e.target.value)}
                        />
                        <input
                          type="password"
                          className="input mono"
                          style={{ flex: "1 1 180px" }}
                          placeholder="输入 Token 值"
                          value={customCredVal}
                          onChange={(e) => setCustomCredVal(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!customCredKey.trim() || !customCredVal.trim()}
                          onClick={() => {
                            const k = customCredKey.trim();
                            const v = customCredVal.trim();
                            setCustomCredKey("");
                            setCustomCredVal("");
                            void saveCredential(k, v, `凭证 ${k} 已安全保存（0600）`);
                          }}
                        >
                          新增凭证
                        </button>
                      </div>
                    </div>
                  </section>
                </div>
              </details>
            </>
          )}

          {section === "appearance" && (
            <>
              <header className="settings-head">
                <h2>外观（Appearance）</h2>
                <p className="muted">选择工作台的界面主题，偏好会自动保存在当前浏览器。</p>
              </header>

              <section className="card">
                <header className="card-head">界面主题</header>
                <div className="card-body stack">
                  <div className="agent-grid-4" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
                    {(
                      [
                        ["light", "浅色", "简洁明亮的极简白底"],
                        ["dark", "深色", "低眩光深灰黑底"],
                        ["system", "跟随系统", "自动匹配 macOS 外观"],
                      ] as Array<[ThemePreference, string, string]>
                    ).map(([value, title, desc]) => (
                      <button
                        key={value}
                        type="button"
                        className={props.theme === value ? "agent-option active" : "agent-option"}
                        style={{ flexDirection: "column", alignItems: "flex-start", gap: 4, padding: "10px 12px" }}
                        onClick={() => props.onThemeChange(value)}
                      >
                        <span>{title}</span>
                        <span className="muted small" style={{ fontWeight: 400 }}>{desc}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
              <section className="card">
                <header className="card-head">结果提醒</header>
                <div className="card-body">
                  <label className="row" style={{ gap: 8 }}>
                    <input type="checkbox" checked={props.resultReminders}
                      onChange={(event) => props.onResultRemindersChange(event.target.checked)} />
                    在主对话显示未读结果
                  </label>
                </div>
              </section>
            </>
          )}

          {section === "skills" && (
            <>
              <div className="settings-head">
                <h2>Timo 统一 Skills 管理</h2>
                <p className="muted">
                  跨执行器共享的个人工作方法与流程（存放在{" "}
                  <span className="mono">{props.skillsPayload?.managedDir ?? "~/.timo/skills"}</span>
                  ，兼容标准 <span className="mono">SKILL.md</span> 格式）。启用后自动装配到主对话与后台任务，支持{" "}
                  <span className="mono">/skill-name</span> 显式调用，换任何执行器（Qwen / Pi / Codex / OpenCode）均生效。
                </p>
              </div>

              <section className="card">
                <header className="card-head">
                  <span>已管理 Skill（{skills.length}）</span>
                  <div className="row" style={{ gap: 6 }}>
                    {skills.some((s) => s.source === "managed") && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={resyncing}
                        onClick={async () => {
                          setResyncing(true);
                          setNotice(null);
                          setErrorMsg(null);
                          try {
                            const report = await props.onResyncSkills({ dryRun: true });
                            setResyncPreview(report);
                          } catch (err) {
                            setErrorMsg(formatError(err));
                          } finally {
                            setResyncing(false);
                          }
                        }}
                      >
                        {resyncing ? "检查中…" : "检查同步"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void props.onRefreshSkills()}
                    >
                      刷新
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => {
                        setEditingSkillId(undefined);
                        setSkillName("");
                        setSkillDesc("");
                        setSkillScope("global");
                        setSkillBody("# 触发条件\n\n# 执行步骤\n1. \n");
                        setShowSkillEditor((v) => !v);
                      }}
                    >
                      {showSkillEditor && !editingSkillId ? "收起新建" : "+ 新建 Skill"}
                    </button>
                  </div>
                </header>

                {resyncPreview && (
                  <div className="card-body stack" style={{ borderBottom: "1px solid var(--border)", background: "var(--sidebar)" }}>
                    <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                        <strong className="small">源目录同步差异预览</strong>
                        <span className="badge-pill">有更新 {resyncPreview.updated.length}</span>
                        <span className="badge-pill">无变化 {resyncPreview.unchanged.length}</span>
                        {resyncPreview.missingSource.length > 0 && (
                          <span className="badge-pill" style={{ color: "var(--warning)" }}>
                            源缺失 {resyncPreview.missingSource.length}
                          </span>
                        )}
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        {resyncPreview.updated.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={resyncing}
                            onClick={async () => {
                              setResyncing(true);
                              setNotice(null);
                              setErrorMsg(null);
                              try {
                                const applied = await props.onResyncSkills({ dryRun: false });
                                setResyncPreview(null);
                                setNotice(
                                  `已同步更新 ${applied.updated.length} 个托管 Skill` +
                                    `（无变化 ${applied.unchanged.length} 个` +
                                    (applied.missingSource.length > 0 ? `，源缺失 ${applied.missingSource.length} 个` : "") +
                                    "）",
                                );
                              } catch (err) {
                                setErrorMsg(formatError(err));
                              } finally {
                                setResyncing(false);
                              }
                            }}
                          >
                            {resyncing ? "同步中…" : `确认同步更新（${resyncPreview.updated.length}）`}
                          </button>
                        )}
                        <button type="button" className="btn btn-sm" onClick={() => setResyncPreview(null)}>
                          关闭
                        </button>
                      </div>
                    </div>
                    {resyncPreview.updated.length === 0 ? (
                      <div className="muted small">
                        所有托管 Skill 的正文、元数据与附属文件均已与本机源目录保持一致。
                      </div>
                    ) : (
                      <div className="stack" style={{ gap: 4 }}>
                        {resyncPreview.entries
                          .filter((e) => e.status === "updated")
                          .map((entry) => {
                            const tags: string[] = [];
                            if (entry.bodyChanged) tags.push("正文更新");
                            if (entry.frontmatterChanged) tags.push("元数据更新");
                            if (entry.added.length > 0) tags.push(`+${entry.added.length} 附属文件`);
                            if (entry.modified.length > 0) tags.push(`~${entry.modified.length} 附属修改`);
                            if (entry.removed.length > 0) tags.push(`-${entry.removed.length} 附属移除`);
                            return (
                              <div key={entry.skillId} className="card-box row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                                <span className="mono" style={{ fontWeight: 600 }}>/{entry.skillId}</span>
                                <span className="muted small">{tags.join(" · ") || "内容有变更"}</span>
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                )}

                {showSkillEditor && (
                  <div className="card-body stack" style={{ borderBottom: "1px solid var(--border)", background: "var(--sidebar)" }}>
                    <div className="form-grid2">
                      <label className="field">
                        <span className="field-label">Skill 名称（同时生成 /slash 标识）</span>
                        <input
                          className="input"
                          placeholder="例如：code-review 或 release-check"
                          value={skillName}
                          onChange={(e) => setSkillName(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">生效范围</span>
                        <select className="input" value={skillScope} onChange={(e) => setSkillScope(e.target.value)}>
                          <option value="global">全局（主对话 + 后台任务）</option>
                          <option value="chat">仅主对话</option>
                          <option value="task">仅后台交付任务</option>
                          {folders.map((f) => (
                            <option key={f.id} value={`repo:${f.name}`}>
                              仅仓库：{f.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <label className="field">
                      <span className="field-label">一句话用途说明（用于 Progressive Disclosure 目录索引）</span>
                      <input
                        className="input"
                        placeholder="例如：审查本次代码改动是否存在并发风险、回归或安全隐患"
                        value={skillDesc}
                        onChange={(e) => setSkillDesc(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">SKILL.md 正文指令（Markdown）</span>
                      <textarea
                        className="textarea mono"
                        rows={6}
                        value={skillBody}
                        onChange={(e) => setSkillBody(e.target.value)}
                      />
                    </label>
                    <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                      <button type="button" className="btn btn-sm" onClick={() => setShowSkillEditor(false)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={saving || !skillName.trim() || !skillDesc.trim() || !skillBody.trim()}
                        onClick={async () => {
                          setSaving(true);
                          setNotice(null);
                          setErrorMsg(null);
                          try {
                            await props.onSaveSkill({
                              id: editingSkillId,
                              name: skillName.trim(),
                              description: skillDesc.trim(),
                              content: skillBody.trim(),
                              scope: skillScope,
                            });
                            setShowSkillEditor(false);
                            setNotice(`Skill「${skillName.trim()}」已保存并立即生效`);
                          } catch (err) {
                            setErrorMsg(formatError(err));
                          } finally {
                            setSaving(false);
                          }
                        }}
                      >
                        保存 Skill
                      </button>
                    </div>
                  </div>
                )}

                {skills.length === 0 ? (
                  <div className="card-body">
                    <div className="empty-box">
                      还没有 Timo 统一托管的 Skill。点击右上角「+ 新建 Skill」，或在下方从本机 Agent 目录一键导入。
                    </div>
                  </div>
                ) : (
                  <div>
                    {skills.map((skill) => (
                      <div key={skill.id} className={skill.enabled ? "skill-row" : "skill-row is-disabled"}>
                        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                          <span className={skill.enabled ? "dot dot-success" : "dot"} />
                          <span style={{ fontWeight: 600 }}>{skill.name}</span>
                          <span className="badge-pill mono">/{skill.id}</span>
                          <span className="badge-pill">{skill.sourceLabel}</span>
                          {typeof skill.sizeBytes === "number" && (
                            <span className="muted mono" style={{ fontSize: 11 }}>{formatBytes(skill.sizeBytes)}</span>
                          )}
                          {skill.warnings && skill.warnings.length > 0 && (
                            <span
                              className="badge-pill"
                              style={{ color: "var(--warning)" }}
                              title={skill.warnings.join("；")}
                            >
                              提示 ({skill.warnings.length})
                            </span>
                          )}
                          <div className="row" style={{ marginLeft: "auto", gap: 6 }}>
                            <select
                              aria-label={`${skill.name} 范围`}
                              className="chip-select"
                              value={skill.scope}
                              onChange={(e) => {
                                void props.onUpdateSkill(skill.id, { scope: e.target.value }).catch((err) => setErrorMsg(formatError(err)));
                              }}
                            >
                              <option value="global">全局</option>
                              <option value="chat">仅主对话</option>
                              <option value="task">仅后台任务</option>
                              {folders.map((f) => (
                                <option key={f.id} value={`repo:${f.name}`}>
                                  仓库: {f.name}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className={skill.enabled ? "btn btn-sm" : "btn btn-primary btn-sm"}
                              onClick={() => {
                                void props
                                  .onUpdateSkill(skill.id, { enabled: !skill.enabled })
                                  .then(() => setNotice(`已${skill.enabled ? "停用" : "启用"} Skill「${skill.name}」`))
                                  .catch((err) => setErrorMsg(formatError(err)));
                              }}
                            >
                              {skill.enabled ? "停用" : "启用"}
                            </button>
                            {skill.source === "managed" && (
                              <>
                                <button
                                  type="button"
                                  className="btn-link"
                                  onClick={() => {
                                    setEditingSkillId(skill.id);
                                    setSkillName(skill.name);
                                    setSkillDesc(skill.description);
                                    setSkillScope(skill.scope);
                                    setSkillBody(skill.bodyPreview);
                                    setShowSkillEditor(true);
                                  }}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="btn-link"
                                  style={{ color: "var(--error)" }}
                                  onClick={() => {
                                    void props
                                      .onDeleteSkill(skill.id)
                                      .then(() => setNotice(`已删除 Skill「${skill.name}」`))
                                      .catch((err) => setErrorMsg(formatError(err)));
                                  }}
                                >
                                  删除
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="muted small">{skill.description}</div>
                        {skill.warnings && skill.warnings.length > 0 && (
                          <div className="small" style={{ color: "var(--warning)" }}>
                            {skill.warnings.join("；")}
                          </div>
                        )}
                        <details className="finding-details" style={{ marginTop: 2 }}>
                          <summary>预览 SKILL.md（{skill.filePath}）</summary>
                          <pre className="finding-pre mono">{skill.bodyPreview}</pre>
                        </details>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="card">
                <header className="card-head">
                  <span>从本机 Agent 目录一键导入</span>
                  <span className="muted small">导入后归 Timo 统一托管，跨执行器共享</span>
                </header>
                <div className="card-body stack small">
                  {externalSkillSources.length === 0 ? (
                    <div className="muted">未在 ~/.qwen/skills、~/.codex/skills、~/.claude/skills 等常见位置探测到现有 Skill。</div>
                  ) : (
                    externalSkillSources.map((src) => (
                      <div key={src.id} className="card-box row" style={{ justifyContent: "space-between", gap: 10 }}>
                        <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                          <span style={{ fontWeight: 600 }}>{src.label}</span>
                          <span className="muted mono" style={{ fontSize: 11 }}>
                            {src.path} · 共 {src.skillCount} 个 Skill
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={importingSkillSource === src.id}
                          onClick={async () => {
                            setImportingSkillSource(src.id);
                            setNotice(null);
                            setErrorMsg(null);
                            try {
                              const res = await props.onImportSkills({ sourceDir: src.path });
                              setNotice(
                                `已从 ${src.label} 导入 ${res.imported.length} 个 Skill` +
                                  (res.skipped.length > 0 ? `（跳过 ${res.skipped.length} 个同名项）` : ""),
                              );
                            } catch (err) {
                              setErrorMsg(formatError(err));
                            } finally {
                              setImportingSkillSource(null);
                            }
                          }}
                        >
                          {importingSkillSource === src.id ? "导入中…" : "全部导入"}
                        </button>
                      </div>
                    ))
                  )}

                  <div className="stack" style={{ gap: 6, marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                    <span className="field-label">或挂载只读外部 Skill 目录（例如团队仓库的 skills/ 目录）</span>
                    {(draft.skillDirs ?? []).length > 0 && (
                      <div className="stack" style={{ gap: 4 }}>
                        {(draft.skillDirs ?? []).map((dir) => (
                          <div key={dir} className="row card-box" style={{ justifyContent: "space-between" }}>
                            <span className="mono">{dir}</span>
                            <button
                              type="button"
                              className="btn-link"
                              style={{ color: "var(--error)" }}
                              onClick={async () => {
                                const next = { ...draft, skillDirs: (draft.skillDirs ?? []).filter((d) => d !== dir) };
                                setDraft(next);
                                await persist(next, `已移除外部 Skill 目录：${dir}`);
                                await props.onRefreshSkills();
                              }}
                            >
                              移除
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="row" style={{ gap: 6 }}>
                      <input
                        className="input mono"
                        placeholder="/path/to/team-repo/skills"
                        value={customSkillDir}
                        onChange={(e) => setCustomSkillDir(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!customSkillDir.trim()}
                        onClick={async () => {
                          const clean = customSkillDir.trim().replace(/\/+$/, "");
                          if (!clean) return;
                          const next = { ...draft, skillDirs: [...new Set([...(draft.skillDirs ?? []), clean])] };
                          setDraft(next);
                          setCustomSkillDir("");
                          await persist(next, `已挂载只读 Skill 目录：${clean}`);
                          await props.onRefreshSkills();
                        }}
                      >
                        挂载目录
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            </>
          )}

          {section === "always_on" && (
            <>
              <header className="settings-head">
                <h2>偏好与自动跟进</h2>
                <p className="muted">
                  告诉 Timo 你的偏好，安排稍后或定期跟进。有结果时汇报，遇到需要你决定的事情再提醒。定期跟进需要本机服务保持运行，休眠期间不会执行。
                </p>
              </header>

              <section className="card">
                <header className="card-head row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <span>我的偏好</span>
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          const report = await api.runMemoryDream();
                          setNotice(report.summary);
                          await refreshAlwaysOn();
                        })
                      }
                    >
                      整理已保存的偏好
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          await api.saveMemory("instructions", {
                            category: "instructions",
                            title: "用户行为准则",
                            content: instructionsText,
                          });
                          setNotice("行为准则记忆已保存。");
                          await refreshAlwaysOn();
                        })
                      }
                    >
                      保存准则
                    </button>
                  </div>
                </header>
                <div className="card-body stack">
                  <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                    保存的偏好会用于后续对话和自动跟进。工作任务不能通过受管工具修改这些偏好。
                  </p>
                  <textarea
                    className="textarea"
                    rows={4}
                    placeholder="例如：汇报代码变更时不要贴大段 Diff，直接给结论与检查结果..."
                    value={instructionsText}
                    onChange={(e) => setInstructionsText(e.target.value)}
                  />
                  {memoryEntries.length > 0 && (
                    <div className="stack" style={{ gap: 6 }}>
                      <span className="field-label">已记住的笔记（共 {memoryEntries.length} 项）</span>
                      {memoryEntries.slice(0, 20).map((entry) => (
                        <div key={entry.memoryKey} className="card-box row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                          <div style={{ minWidth: 0 }}>
                            <div>
                              <span>{entry.title}</span>
                            </div>
                            {entry.summary && <div className="muted" style={{ fontSize: 12 }}>{entry.summary}</div>}
                          </div>
                          {entry.memoryKey !== "instructions" && (
                            <button
                              type="button"
                              className="btn"
                              disabled={alwaysOnBusy}
                              onClick={() =>
                                void runAlwaysOnAction(async () => {
                                  await api.deleteMemory(entry.memoryKey);
                                  await refreshAlwaysOn();
                                })
                              }
                            >
                              删除
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              <section className="card">
                <header className="card-head">自动跟进</header>
                <div className="card-body stack">
                  <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                    选择什么时候跟进，以及希望 Timo 检查什么。时间按运行服务的电脑时区计算。
                  </p>
                  <div className="form-grid2">
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">类型</span>
                      <select
                        className="input"
                        value={newTimerKind}
                        onChange={(e) => {
                          const nextKind = e.target.value === "followup" ? "followup" : "schedule";
                          setNewTimerKind(nextKind);
                          setNewTimerSpec(nextKind === "schedule" ? "0 9 * * 1-5" : "60");
                        }}
                      >
                        <option value="schedule">定期跟进</option>
                        <option value="followup">稍后跟进一次</option>
                      </select>
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">跟进事项</span>
                      <input
                        className="input"
                        placeholder="如：每日 CI 晨报"
                        value={newTimerName}
                        onChange={(e) => setNewTimerName(e.target.value)}
                      />
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      {newTimerKind === "schedule" && <>
                        <label className="field-label" htmlFor="followup-frequency">频率</label>
                        <select id="followup-frequency" className="input" value={schedulePreset} onChange={(e) => setSchedulePreset(e.target.value)}>
                          <option value="daily">每天</option><option value="weekdays">周一至周五</option><option value="weekly">每周</option><option value="advanced">自定义（高级）</option>
                        </select>
                        {schedulePreset !== "advanced" && <label>时间<input className="input" aria-label="跟进时间" type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} /></label>}
                        {schedulePreset === "weekly" && <label>星期<select className="input" value={scheduleDay} onChange={(e) => setScheduleDay(e.target.value)}>{["日", "一", "二", "三", "四", "五", "六"].map((day, index) => <option key={day} value={index}>星期{day}</option>)}</select></label>}
                      </>}
                      {(newTimerKind === "followup" || schedulePreset === "advanced") && <><span className="field-label">{newTimerKind === "schedule" ? "Cron 表达式" : "多少分钟后跟进"}</span><input
                        className="input"
                        placeholder={newTimerKind === "schedule" ? "0 9 * * 1-5" : "60"}
                        value={newTimerSpec}
                        onChange={(e) => setNewTimerSpec(e.target.value)}
                      /></>}
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">希望 Timo 做什么</span>
                      <input
                        className="input"
                        placeholder="例如：检查这个仓库的 CI，有失败再告诉我"
                        value={newTimerPrompt}
                        onChange={(e) => setNewTimerPrompt(e.target.value)}
                      />
                    </div>
                    <label className="stack" style={{ gap: 4 }}>
                      <span className="field-label">电脑休眠或服务离线时错过跟进</span>
                      <select className="input" value={missedStrategy} onChange={(e) => setMissedStrategy(e.target.value as typeof missedStrategy)}>
                        <option value="always">恢复后补一次</option>
                        <option value="latest">在指定时间内补一次</option>
                        <option value="skip">延迟超过 1 分钟就跳过</option>
                      </select>
                    </label>
                    {missedStrategy === "latest" && (
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="field-label">距最近一次计划最多延迟（分钟）</span>
                        <input className="input" type="number" min={1} max={525600} value={graceMinutes}
                          onChange={(e) => setGraceMinutes(e.target.value)} />
                      </label>
                    )}
                  </div>
                  <div className="row" style={{ justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          if (!newTimerName.trim() || !newTimerPrompt.trim()) {
                            setErrorMsg("请填写定时器名称与执行指令。");
                            return;
                          }
                          const grace = Number(graceMinutes);
                          if (missedStrategy === "latest" && (!Number.isInteger(grace) || grace < 1 || grace > 525600)) {
                            setErrorMsg("最大延迟应为 1 至 525600 之间的整数分钟。");
                            return;
                          }
                          const missedRunPolicy = { strategy: missedStrategy, graceMinutes: missedStrategy === "latest" ? grace : undefined };
                          if (newTimerKind === "schedule") {
                            const [hour, minute] = scheduleTime.split(":").map(Number);
                            if (schedulePreset !== "advanced" && (!Number.isInteger(hour) || !Number.isInteger(minute) || hour! < 0 || hour! > 23 || minute! < 0 || minute! > 59)) {
                              setErrorMsg("请选择有效的跟进时间。"); return;
                            }
                            await api.createTimer({
                              missedRunPolicy,
                              kind: "schedule",
                              name: newTimerName.trim(),
                              prompt: newTimerPrompt.trim(),
                              cronExpr: schedulePreset === "advanced" ? newTimerSpec.trim() : `${minute} ${hour} * * ${schedulePreset === "daily" ? "*" : schedulePreset === "weekly" ? scheduleDay : "1-5"}`,
                            });
                          } else {
                            const mins = Number(newTimerSpec);
                            if (!Number.isFinite(mins) || mins <= 0) {
                              setErrorMsg("一次跟进延迟分钟数必须大于 0。");
                              return;
                            }
                            await api.createTimer({
                              missedRunPolicy,
                              kind: "followup",
                              name: newTimerName.trim(),
                              prompt: newTimerPrompt.trim(),
                              delayMs: Math.round(mins * 60_000),
                            });
                          }
                          setNewTimerName("");
                          setNewTimerPrompt("");
                          setNotice("自动跟进已安排。");
                          await refreshAlwaysOn();
                        })
                      }
                    >
                      安排跟进
                    </button>
                  </div>

                  {timers.length === 0 ? (
                    <div className="muted" style={{ fontSize: 12 }}>尚未安排自动跟进。</div>
                  ) : (
                    <div className="stack" style={{ gap: 8 }}>
                      {timers.map((t) => (
                        <div key={t.timerId} className="card-box row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                          <div style={{ minWidth: 0 }}>
                            <div>
                              <strong>{t.name}</strong>{" "}
                              <span className="mono muted" style={{ fontSize: 12 }}>
                                {t.status === "active" ? (t.enabled ? "已安排" : "已暂停") : t.status === "cancelled" ? "已取消" : "已结束"}
                              </span>
                            </div>
                            <div className="muted" style={{ fontSize: 12 }}>{t.prompt}</div>
                            {t.status === "active" && t.enabled && <div className="muted small">下次跟进：{new Date(t.nextRunAt).toLocaleString()}</div>}
                            {t.lastSkippedAt && (!t.lastRunAt || t.lastSkippedAt > t.lastRunAt) &&
                              <div className="muted small">已跳过过期跟进（{new Date(t.lastSkippedAt).toLocaleString()}）</div>}
                            <details className="small muted">
                              <summary>计划详情</summary>
                              {t.cronExpr ?? (t.intervalMs ? `每 ${t.intervalMs / 60_000} 分钟` : "仅跟进一次")} · {" "}
                              {t.missedRunPolicy.strategy === "skip" ? "延迟超过 1 分钟就跳过" :
                                t.missedRunPolicy.strategy === "latest" ? `延迟 ${t.missedRunPolicy.graceMinutes} 分钟内补一次` : "恢复后补一次"}
                            </details>
                          </div>
                          <div className="row" style={{ gap: 6 }}>
                            {t.status === "active" && (
                              <>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={alwaysOnBusy}
                                  onClick={() =>
                                    void runAlwaysOnAction(async () => {
                                      await api.updateTimer(t.timerId, { enabled: !t.enabled });
                                      await refreshAlwaysOn();
                                    })
                                  }
                                >
                                  {t.enabled ? "暂停" : "启用"}
                                </button>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={alwaysOnBusy}
                                  onClick={() =>
                                    void runAlwaysOnAction(async () => {
                                      await api.triggerTimer(t.timerId);
                                      setNotice(`已手动触发 ${t.name}`);
                                      await refreshAlwaysOn();
                                    })
                                  }
                                >
                                  立即触发
                                </button>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={alwaysOnBusy}
                                  onClick={() =>
                                    void runAlwaysOnAction(async () => {
                                      await api.cancelTimer(t.timerId);
                                      await refreshAlwaysOn();
                                    })
                                  }
                                >
                                  取消
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className="btn"
                              disabled={alwaysOnBusy}
                              onClick={() =>
                                void runAlwaysOnAction(async () => {
                                  await api.deleteTimer(t.timerId);
                                  await refreshAlwaysOn();
                                })
                              }
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              <section className="card">
                <header className="card-head row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <span>通知与免打扰</span>
                  <details><summary className="small muted">高级诊断</summary><div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="btn"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          const rep = await api.runAlwaysOnEvals();
                          setEvalReport(rep);
                        })
                      }
                    >
                      运行 Always-On 评测
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={alwaysOnBusy}
                      onClick={() =>
                        void runAlwaysOnAction(async () => {
                          const res = await api.flushOutbox();
                          setNotice(`已投递 ${res.delivered} 条 Outbox 消息（合并摘要 ${res.coalescedDigests} 组）。`);
                          await refreshAlwaysOn();
                        })
                      }
                    >
                      立即投递 ({outboxMsgs.filter((m) => m.status === "pending" || m.status === "deferred_quiet").length})
                    </button>
                  </div></details>
                </header>
                <div className="card-body stack">
                  <div className="row" style={{ gap: 18, flexWrap: "wrap" }}>
                    <label className="row" style={{ gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={draft.notifications?.proactiveEnabled !== false}
                        onChange={(e) => patchNotifications({ proactiveEnabled: e.target.checked })}
                      />
                      <span>启用后台主动唤醒</span>
                    </label>
                    <label className="row" style={{ gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={draft.notifications?.quietHoursEnabled === true}
                        onChange={(e) => patchNotifications({ quietHoursEnabled: e.target.checked })}
                      />
                      <span>启用免打扰时段（仅紧急告警穿透）</span>
                    </label>
                  </div>
                  <div className="form-grid2">
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">免打扰开始（HH:MM）</span>
                      <input
                        className="input"
                        placeholder="22:00"
                        value={draft.notifications?.quietHoursStart ?? "22:00"}
                        onChange={(e) => patchNotifications({ quietHoursStart: e.target.value })}
                      />
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">免打扰结束（HH:MM）</span>
                      <input
                        className="input"
                        placeholder="08:00"
                        value={draft.notifications?.quietHoursEnd ?? "08:00"}
                        onChange={(e) => patchNotifications({ quietHoursEnd: e.target.value })}
                      />
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">低优摘要合并间隔（分钟，0 为即时）</span>
                      <input
                        className="input"
                        type="number"
                        min={0}
                        max={1440}
                        value={draft.notifications?.digestIntervalMinutes ?? 60}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          patchNotifications({ digestIntervalMinutes: Number.isFinite(val) ? Math.max(0, Math.min(1440, Math.floor(val))) : 60 });
                        }}
                      />
                    </div>
                    <div className="stack" style={{ gap: 4 }}>
                      <span className="field-label">外部事件签名密钥（可选）</span>
                      <input
                        className="input mono"
                        placeholder="例如 WEBHOOK_SECRET"
                        value={draft.notifications?.webhookSecretKey ?? ""}
                        onChange={(e) => patchNotifications({ webhookSecretKey: e.target.value.trim() || undefined })}
                      />
                    </div>
                  </div>
                  <div className="row" style={{ justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={saving || alwaysOnBusy}
                      onClick={() => void persist(draft, "免打扰与外发策略已保存。")}
                    >
                      保存策略
                    </button>
                  </div>
                  {evalReport && (
                    <div className="card-box" style={{ fontSize: 12 }}>
                      <strong>评测结果：{evalReport.passed}/{evalReport.total} 通过</strong>{" "}
                      <span className="muted">（{evalReport.durationMs}ms）</span>
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {section === "system" && (
            <>
              <header className="settings-head">
                <h2>安全与运行状态</h2>
                <p className="muted">操作权限护栏、本机可用代理及省心统计。</p>
              </header>

              <section className="card">
                <header className="card-head">
                  <span>操作权限护栏</span>
                  <span className="muted small">
                    {props.policy?.source === "file" ? "来自 ~/.timo/policy.json" : "内置安全默认规则"}
                  </span>
                </header>
                <div className="card-body stack small">
                  {props.policy?.policy ? (
                    <>
                      <div className="card-box stack" style={{ gap: 6 }}>
                        <div className="row">
                          <span className="dot dot-success" />
                          <strong>自动允许（{props.policy.policy.tier0.length} 项）</strong>
                          <span className="muted">本地隔离修改与测试，不打扰你</span>
                        </div>
                        <div className="muted">{formatPolicyRules(props.policy.policy.tier0)}</div>
                      </div>
                      <div className="card-box stack" style={{ gap: 6 }}>
                        <div className="row">
                          <span className="dot dot-success" />
                          <strong>助理自动放行（{props.policy.policy.tier1.length} 项）</strong>
                          <span className="muted">常规开发权限由主助手自动签发并记审计</span>
                        </div>
                        <div className="muted">{formatPolicyRules(props.policy.policy.tier1)}</div>
                      </div>
                      <div className="card-box stack" style={{ gap: 6 }}>
                        <div className="row">
                          <span className="dot dot-warning" />
                          <strong>高风险红线（需你确认，{props.policy.policy.tier2.length} 项）</strong>
                          <span className="muted">触及后立即暂停，等你点头才继续</span>
                        </div>
                        <div className="muted">{formatPolicyRules(props.policy.policy.tier2)}</div>
                      </div>
                      <div className="muted">
                        未列出的未知操作：{props.policy.policy.denyUnknownAsTier2 ? "默认按红线拦截，询问你后再执行" : "直接拒绝"} ·
                        单任务预算上限：{props.policy.policy.budget.maxRunMinutes} 分钟 / {props.policy.policy.budget.maxAttempts} 次尝试
                      </div>
                    </>
                  ) : (
                    <div className="card-box mono">{props.policy?.summary ?? "未加载（重启 timo serve 可查看完整规则明细）"}</div>
                  )}
                  {props.policy?.warning && <div style={{ color: "var(--warning)" }}>{props.policy.warning}</div>}
                </div>
              </section>

              <section className="card">
                <header className="card-head">已就绪本机代理</header>
                <div className="card-body stack small">
                  {props.executors.length === 0 ? (
                    <div className="muted">暂无代理信息</div>
                  ) : (
                    props.executors.map((exec) => (
                      <div key={exec.id} className="row">
                        <span className={exec.available ? "dot dot-success" : "dot dot-warning"} />
                        <AgentLogo id={exec.id} size={14} />
                        <span>{agentLabel(exec.id)}</span>
                        <span className="muted small mono">{exec.id}</span>
                        <span className="muted small" style={{ marginLeft: "auto" }}>
                          {exec.available ? "就绪" : exec.reason ?? "不可用"}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </section>

              {props.metrics && (
                <section className="card">
                  <header className="card-head">省心统计</header>
                  <div className="card-body">
                    <dl className="kv">
                      <dt>总任务数</dt>
                      <dd className="mono">{props.metrics.totalTasks}</dd>
                      <dt>验收通过率</dt>
                      <dd className="mono">
                        {props.metrics.verifiedDeliveryRate === null
                          ? "—"
                          : `${Math.round(props.metrics.verifiedDeliveryRate * 100)}% (${props.metrics.verifiedCompletedTasks}/${props.metrics.terminalTasks})`}
                      </dd>
                      <dt>静默放行 / 人工打断</dt>
                      <dd className="mono">{props.metrics.totalSilentAutoGrants} / {props.metrics.totalHumanInterruptions}</dd>
                      <dt>跨执行器交接</dt>
                      <dd className="mono">{props.metrics.totalHandoffs}</dd>
                      <dt>成本计量</dt>
                      <dd className="mono">
                        {props.metrics.costStatus === "measured" && props.metrics.costUsd !== null
                          ? `$${props.metrics.costUsd.toFixed(4)}`
                          : "未知（未计量）"}
                      </dd>
                    </dl>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const ACTION_LABEL: Record<string, string> = {
  read_worktree: "读取隔离工作树",
  write_worktree: "修改隔离工作树",
  run_local_tests: "运行本地单测",
  run_build: "运行本地构建",
  read_ci_status: "查看 CI 状态",
  read_logs: "查看日志",
  open_pull_request: "创建/更新 MR",
  read_repo: "读取代码仓库",
  deploy_prod: "生产发布",
  merge_main: "合并主干分支",
  write_prod: "写入生产数据",
  read_prod_sensitive_data: "读取生产敏感数据",
  read_prod_logs: "读取生产日志",
  delete_cloud_resource: "删除云资源",
  read_cross_repo: "跨仓越权读取",
  exceed_budget: "超出预算上限",
};

function formatPolicyRules(rules: PolicyRuleItem[]): string {
  if (rules.length === 0) return "无";
  return rules
    .map((rule) => {
      const label = ACTION_LABEL[rule.action] ?? rule.action;
      return rule.environment ? `${label}（${rule.environment}）` : label;
    })
    .join(" · ");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}
