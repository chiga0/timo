import { useMemo, useState } from "react";
import {
  Api,
  readSessionToken,
  type BranchWorktree,
  type ChatSessionSummary,
  type CredentialStatus,
  type EfficiencyMetricsSnapshot,
  type ExecutorDescriptor,
  type ExecutorProviderCatalog,
  type InspectedFolder,
  type ManagedWorktree,
  type PolicySnapshot,
  type ResyncReport,
  type SettingsPayload,
  type SkillRecord,
  type SkillsPayload,
  type TimoUserSettings,
} from "../api.js";
import type { CapabilitySnapshot } from "../../../src/capabilities/types.js";
import { CapabilityOverview } from "./CapabilityOverview.js";
import { AlwaysOnTab } from "./settings/AlwaysOnTab.js";
import { AppearanceTab, SystemTab } from "./settings/AppearanceAndSystemTabs.js";
import { AssistantTab } from "./settings/AssistantTab.js";
import { ConnectionsTab } from "./settings/ConnectionsTab.js";
import { FoldersTab } from "./settings/FoldersTab.js";
import { SkillsTab } from "./settings/SkillsTab.js";

export type SettingsSection = "capabilities" | "assistant" | "always_on" | "folders" | "skills" | "connections" | "appearance" | "system";
export type ThemePreference = "light" | "dark" | "system";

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
  chats: { activeId: string | null; sessions: ChatSessionSummary[] };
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
  onUseSkill: (skill: SkillRecord) => string | undefined;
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
  // A background task refresh can replace props.payload on every progress event.
  // Follow the server until the first local edit, then keep the draft until saved.
  const [edits, setEdits] = useState<TimoUserSettings | null>(null);
  const saved = props.payload?.settings ?? EMPTY_SETTINGS;
  const draft = edits ?? saved;
  const setDraft: React.Dispatch<React.SetStateAction<TimoUserSettings>> = (update) =>
    setEdits(current => typeof update === "function" ? update(current ?? saved) : update);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const api = useMemo(() => new Api(readSessionToken()), []);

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
      setEdits(current => current === edits ? null : current);
      setNotice(msg);
      return true;
    } catch (err) {
      setErrorMsg(formatError(err));
      return false;
    } finally {
      setSaving(false);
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

  const executorIds = props.executors.length > 0 ? props.executors.map((e) => e.id) : ["qwen-code", "pi", "codex", "opencode"];
  const folders = draft.folders ?? [];
  const folderMeta = props.payload?.folderMeta ?? {};
  const localAuth = props.payload?.localAuth;
  const credentials: CredentialStatus[] = props.payload?.credentials ?? [];
  const skills: SkillRecord[] = props.skillsPayload?.skills ?? [];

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
          {errorMsg && (
            <div className="banner banner-error" style={{ margin: 0 }}>
              {errorMsg}
            </div>
          )}
          {notice && (
            <div className="banner" style={{ margin: 0 }}>
              {notice}
            </div>
          )}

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
            <AssistantTab
              draft={draft}
              setDraft={setDraft}
              executorIds={executorIds}
              availableExecutors={props.executors.filter((e) => e.available).map((e) => e.id)}
              executorProviders={props.executorProviders}
              saving={saving}
              onRefreshProviders={props.onRefreshProviders}
              onPersist={persist}
            />
          )}

          {section === "folders" && (
            <FoldersTab
              draft={draft}
              setDraft={setDraft}
              folderMeta={folderMeta}
              saving={saving}
              onPersist={persist}
              onNotice={setNotice}
              onError={setErrorMsg}
              formatError={formatError}
              onPickFolder={props.onPickFolder}
              onInspectFolder={props.onInspectFolder}
              onScanRoot={props.onScanRoot}
              onListWorkspaces={props.onListWorkspaces}
              onCleanupWorkspaces={props.onCleanupWorkspaces}
            />
          )}

          {section === "connections" && (
            <ConnectionsTab
              draft={draft}
              localAuth={localAuth}
              credentials={credentials}
              saving={saving}
              onPersist={persist}
              onSaveCredential={saveCredential}
              onTestConnection={props.onTestConnection}
              formatError={formatError}
            />
          )}

          {section === "appearance" && (
            <AppearanceTab
              theme={props.theme}
              onThemeChange={props.onThemeChange}
              resultReminders={props.resultReminders}
              onResultRemindersChange={props.onResultRemindersChange}
            />
          )}

          {section === "skills" && (
            <SkillsTab
              draft={draft}
              setDraft={setDraft}
              skillsPayload={props.skillsPayload}
              saving={saving}
              setSaving={setSaving}
              onPersist={persist}
              onUseSkill={skill => edits ? "你有尚未保存的设置，请先保存。" : props.onUseSkill(skill)}
              onRefreshSkills={props.onRefreshSkills}
              onSaveSkill={props.onSaveSkill}
              onUpdateSkill={props.onUpdateSkill}
              onDeleteSkill={props.onDeleteSkill}
              onImportSkills={props.onImportSkills}
              onResyncSkills={props.onResyncSkills}
              onNotice={setNotice}
              onError={setErrorMsg}
              formatError={formatError}
            />
          )}

          {section === "always_on" && (
            <AlwaysOnTab
              chats={props.chats}
              api={api}
              draft={draft}
              setDraft={setDraft}
              saving={saving}
              onPersist={persist}
              onNotice={setNotice}
              onError={setErrorMsg}
              formatError={formatError}
            />
          )}

          {section === "system" && <SystemTab policy={props.policy} executors={props.executors} metrics={props.metrics} />}
        </div>
      </div>
    </div>
  );
}
