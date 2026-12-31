import { useState } from "react";
import type {
  ConnectionKind,
  CredentialStatus,
  PlatformConnectionConfig,
  SettingsPayload,
  TimoUserSettings,
} from "../../api.js";

const CONNECTION_KIND_LABEL: Record<ConnectionKind, string> = {
  enterprise_git: "企业内部 Git 平台",
  github: "GitHub",
  gitlab: "GitLab",
  log_service: "日志查询服务",
  service_registry: "业务服务 / 环境入口",
  diagnostic_cli: "受控只读诊断 CLI",
};

export function ConnectionsTab(props: {
  draft: TimoUserSettings;
  localAuth: SettingsPayload["localAuth"];
  credentials: CredentialStatus[];
  saving: boolean;
  onPersist: (next: TimoUserSettings, msg?: string) => Promise<boolean>;
  onSaveCredential: (key: string, value: string, msg: string) => Promise<void>;
  onTestConnection: (connectionId: string) => Promise<{ ok: boolean; message: string }>;
  formatError: (err: unknown) => string;
}): React.JSX.Element {
  const { draft, localAuth, credentials, saving } = props;
  const [newConnName, setNewConnName] = useState("");
  const [newConnKind, setNewConnKind] = useState<ConnectionKind>("enterprise_git");
  const [newConnUrl, setNewConnUrl] = useState("");
  const [newConnApiPath, setNewConnApiPath] = useState("/api/v4");
  const [newConnAuthHeader, setNewConnAuthHeader] = useState("PRIVATE-TOKEN");
  const [newConnCredKey, setNewConnCredKey] = useState("ENTERPRISE_GIT_TOKEN");
  const [newConnNotes, setNewConnNotes] = useState("");
  const [newDiagCommand, setNewDiagCommand] = useState("");
  const [newDiagSubcommands, setNewDiagSubcommands] = useState("");
  const [newDiagEnv, setNewDiagEnv] = useState<"dev" | "staging" | "prod">("staging");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [credInputs, setCredInputs] = useState<Record<string, string>>({});
  const [customCredKey, setCustomCredKey] = useState("");
  const [customCredVal, setCustomCredVal] = useState("");

  return (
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
                <span key={host} className="badge-pill mono">
                  {host}
                </span>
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
              const isDiag = conn.kind === "diagnostic_cli";
              return (
                <div key={conn.id} className="card-box stack" style={{ gap: 6 }}>
                  <div className="row" style={{ flexWrap: "wrap" }}>
                    <span className={isDiag ? "dot dot-success" : cred?.configured ? "dot dot-success" : "dot dot-warning"} />
                    <strong>{conn.name}</strong>
                    <span className="badge-pill">{CONNECTION_KIND_LABEL[conn.kind] ?? conn.kind}</span>
                    {isDiag ? (
                      <span className="muted small" style={{ marginLeft: "auto" }}>
                        环境 {conn.environment ?? "staging"} · 复用本机认证
                      </span>
                    ) : (
                      <span className="muted small" style={{ marginLeft: "auto" }}>
                        凭证 {conn.credentialKey}：{cred?.configured ? `已配置 (${cred.source})` : "未配置"}
                      </span>
                    )}
                  </div>
                  <div className="mono small">
                    {isDiag
                      ? `${conn.command ?? ""} · 允许子命令：${(conn.allowedSubcommands ?? []).join(", ")}`
                      : `${conn.baseUrl}${conn.apiPath ? ` · API ${conn.apiPath}` : ""}${conn.authHeader ? ` · Header ${conn.authHeader}` : ""}`}
                  </div>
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
                          (err) => setTestResults((prev) => ({ ...prev, [conn.id]: { ok: false, message: props.formatError(err) } })),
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
                        void props.onPersist(next, `已移除平台 ${conn.name}`);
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
                    <option value="diagnostic_cli">受控只读诊断 CLI（如 aliyun）</option>
                    <option value="log_service">日志查询服务</option>
                    <option value="service_registry">业务服务 / 环境入口</option>
                  </select>
                </label>
                {newConnKind === "diagnostic_cli" ? (
                  <>
                    <label className="field">
                      <span className="field-label">CLI 命令</span>
                      <input className="input mono" placeholder="例如：aliyun" value={newDiagCommand} onChange={(e) => setNewDiagCommand(e.target.value)} />
                    </label>
                    <label className="field">
                      <span className="field-label">默认环境级别</span>
                      <select className="input" value={newDiagEnv} onChange={(e) => setNewDiagEnv(e.target.value as "dev" | "staging" | "prod")}>
                        <option value="staging">staging（预发，默认放行）</option>
                        <option value="prod">prod（生产，每次任务需在待我处理批准）</option>
                        <option value="dev">dev（开发）</option>
                      </select>
                    </label>
                    <label className="field" style={{ gridColumn: "1 / -1" }}>
                      <span className="field-label">允许的只读子命令白名单（逗号或换行分隔）</span>
                      <textarea
                        className="input mono"
                        rows={2}
                        placeholder="configure list, sts GetCallerIdentity, sls GetLogs"
                        value={newDiagSubcommands}
                        onChange={(e) => setNewDiagSubcommands(e.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  <>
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
                  </>
                )}
                <label className="field" style={newConnKind === "diagnostic_cli" ? { gridColumn: "1 / -1" } : undefined}>
                  <span className="field-label">备注（可选）</span>
                  <input className="input" placeholder="例如：仅只读排查线上日志" value={newConnNotes} onChange={(e) => setNewConnNotes(e.target.value)} />
                </label>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    saving ||
                    (newConnKind === "diagnostic_cli"
                      ? !newDiagCommand.trim() || !newDiagSubcommands.trim()
                      : !newConnUrl.trim())
                  }
                  onClick={() => {
                    if (newConnKind === "diagnostic_cli") {
                      const command = newDiagCommand.trim();
                      const allowedSubcommands = newDiagSubcommands
                        .split(/[,\n]+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const name = newConnName.trim() || `${command} 只读诊断`;
                      const item: PlatformConnectionConfig = {
                        id: name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") || `diag-${Date.now()}`,
                        name,
                        kind: "diagnostic_cli",
                        baseUrl: `cli://${command}`,
                        credentialKey: "",
                        command,
                        allowedSubcommands,
                        environment: newDiagEnv,
                        ...(newConnNotes.trim() ? { notes: newConnNotes.trim() } : {}),
                      };
                      void props.onPersist({ ...draft, connections: [...draft.connections, item] }, `已添加诊断连接器 ${name}`).then((ok) => {
                        if (!ok) return;
                        setNewConnName("");
                        setNewDiagCommand("");
                        setNewDiagSubcommands("");
                        setNewConnNotes("");
                      });
                      return;
                    }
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
                    void props.onPersist({ ...draft, connections: [...draft.connections, item] }, `已添加平台 ${name}`).then((ok) => {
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
                  <span className="mono" style={{ minWidth: 180 }}>
                    {cred.key}
                  </span>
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
                      void props.onSaveCredential(cred.key, val, `凭证 ${cred.key} 已安全保存（0600）`);
                    }}
                  >
                    保存
                  </button>
                  {cred.source === "file" && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => {
                        void props.onSaveCredential(cred.key, "", `凭证 ${cred.key} 已清除`);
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
                    void props.onSaveCredential(k, v, `凭证 ${k} 已安全保存（0600）`);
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
  );
}
