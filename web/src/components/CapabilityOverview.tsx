import { useState } from "react";
import type { CapabilitySnapshot, CapabilityStatus, CapabilitySettingsSection } from "../../../src/capabilities/types.js";
import { agentLabel } from "./AgentIcons.js";

const ACTION_STATUS: Record<CapabilityStatus, string> = {
  ready: "可交办",
  needs_setup: "待配置",
  conditional: "需核实权限",
  unavailable: "未接入",
};

const CONNECTION_STATE: Record<CapabilitySnapshot["connections"][number]["state"], string> = {
  native_auth: "使用本机 gh 身份，执行时核实",
  credentials_present: "已有凭据，权限待核实",
  credentials_missing: "缺少凭据",
  context_only: "仅作为参考信息",
  unsupported: "尚未接入执行器",
};

const PR_POLICY: Record<CapabilitySnapshot["gitWorkspaces"][number]["pullRequestPolicy"], string> = {
  allow: "常设策略允许",
  auto_grant: "助理可按策略申请",
  needs_human: "需要你批准",
  deny: "未委派",
};

export function CapabilityOverview({ snapshot, loading, onRefresh, onOpenSettings }: {
  snapshot?: CapabilitySnapshot;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenSettings: (section: CapabilitySettingsSection) => void;
}): React.JSX.Element {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const refresh = async () => {
    setRefreshing(true);
    setRefreshError("");
    try {
      await onRefresh();
    } catch {
      setRefreshError("暂时无法读取能力清单，请稍后重试。");
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <>
      <header className="settings-head">
        <h2>当前能力</h2>
        <p className="muted">根据已保存的配置和本机执行器探测显示。外部操作仍需核对目标、连接与任务授权。</p>
        <button type="button" className="btn btn-sm" disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? "正在读取…" : "刷新清单"}
        </button>
        {refreshError && <p role="alert" className="muted">{refreshError}</p>}
      </header>
      {snapshot ? (
        <>
          <section className="card">
            <header className="card-head">工作能力</header>
            <div className="card-body stack">
              <p className="muted">
                默认执行器：{agentLabel(snapshot.executorId)} · 已探测可用：{snapshot.readyExecutorIds.map(agentLabel).join("、") || "暂无"}
              </p>
              <ul className="capability-list" aria-label="工作能力">
                {snapshot.actions.map((action) => {
                  const target = action.settingsSection;
                  return (
                    <li key={action.id}>
                      <div className="stack" style={{ gap: 4 }}>
                        <strong>{action.label}</strong>
                        <span className="muted">{action.detail}</span>
                      </div>
                      <div className="capability-status">
                        <span>{ACTION_STATUS[action.status]}</span>
                        {target && (
                          <button type="button" className="btn-link" onClick={() => onOpenSettings(target)}>
                            {target === "folders" ? "管理工作区" : target === "connections" ? "查看连接" : "设置执行器"}
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          </section>
          <section className="card">
            <header className="card-head">配置资源</header>
            <div className="card-body stack">
              {snapshot.gitWorkspaces.length > 0 ? (
                <ul className="capability-list" aria-label="开发环境 PR / MR 常设策略">
                  {snapshot.gitWorkspaces.map((workspace) => (
                    <li key={workspace.id}>
                      <strong>{workspace.name}</strong>
                      <span className="muted">开发 PR / MR · {PR_POLICY[workspace.pullRequestPolicy]}</span>
                    </li>
                  ))}
                </ul>
              ) : <p>未配置 Git 工作区</p>}
              <p>知识源 {snapshot.knowledgeCount} 个 · 已启用 Skills {snapshot.enabledSkillCount} 个</p>
              {snapshot.connections.length > 0 ? (
                <ul className="capability-list" aria-label="平台连接">
                  {snapshot.connections.map((connection) => (
                    <li key={connection.id}>
                      <strong>{connection.name}</strong>
                      <span className="muted">{CONNECTION_STATE[connection.state]}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">未配置平台连接</p>}
            </div>
          </section>
        </>
      ) : <p className="muted" role="status">{loading ? "正在读取能力清单…" : "能力清单暂不可用。"}</p>}
    </>
  );
}
