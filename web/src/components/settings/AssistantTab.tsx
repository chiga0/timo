import { useState } from "react";
import type { ExecutorProviderCatalog, TimoUserSettings } from "../../api.js";
import { AgentLogo, agentLabel } from "../AgentIcons.js";

export function AssistantTab(props: {
  draft: TimoUserSettings;
  setDraft: React.Dispatch<React.SetStateAction<TimoUserSettings>>;
  executorIds: string[];
  availableExecutors: string[];
  executorProviders: Record<string, ExecutorProviderCatalog>;
  saving: boolean;
  onRefreshProviders: () => Promise<void>;
  onPersist: (next: TimoUserSettings, msg?: string) => Promise<boolean>;
}): React.JSX.Element {
  const { draft, setDraft, executorIds } = props;
  const team = draft.assistant.teamExecutors;
  const ready = props.availableExecutors.filter((id) => ["codex", "opencode", "pi", "qwen-code"].includes(id));
  const setTeam = (teamExecutors?: string[]) => setDraft({ ...draft, assistant: { ...draft.assistant, teamExecutors } });
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [activeProviderByExec, setActiveProviderByExec] = useState<Record<string, string>>({});

  return (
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
                  onClick={() => setDraft({ ...draft, assistant: { ...draft.assistant, defaultExecutor: id } })}
                >
                  <AgentLogo id={id} size={16} />
                  <span>{agentLabel(id)}</span>
                </button>
              ))}
            </div>
          </div>

          <details className="card-box">
            <summary>模型与服务商（可选）</summary>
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
                        CLI 默认：{catalog.defaultProvider ? `${catalog.defaultProvider}/` : ""}
                        {catalog.defaultModel}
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
                            <span className="muted mono" style={{ fontSize: 10 }}>
                              {prov.models.length}
                            </span>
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
                  const placeholder = catalog?.defaultModel ? `CLI 默认：${catalog.defaultModel}` : "留空使用 CLI 默认模型";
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
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </datalist>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          </details>

          <details className="card-box">
            <summary>会审小队（可选）</summary>
            <div className="stack" style={{ gap: 8 }}>
              <p className="muted small">
                在主对话输入「/会审 目标」启动六次只读分析。两名代理独立提案并互审，甲修订两案，再由裁决代理给出建议。默认沿用本次会话代理，每一步独立运行。
              </p>
              <label className="row">
                <input
                  type="checkbox"
                  checked={!!team}
                  disabled={!team && !ready.length}
                  onChange={(event) => setTeam(event.target.checked ? [ready[0], ready[1] ?? ready[0]] : undefined)}
                />
                指定会审代理
              </label>
              {team && ["提案甲", "提案乙", "最终裁决"].map((label, index) => (
                <label className="field" key={label}>
                  <span className="field-label">{label}</span>
                  <select className="input" value={team[index] ?? ""} onChange={(event) => {
                    const updated = [...team];
                    if (event.target.value) updated[index] = event.target.value;
                    else updated.pop();
                    setTeam(updated);
                  }}>
                    {index === 2 && <option value="">沿用会话代理</option>}
                    {team[index] && !ready.includes(team[index]) && (
                      <option disabled value={team[index]}>{agentLabel(team[index])}（未就绪）</option>
                    )}
                    {ready.map((id) => <option key={id} value={id}>{agentLabel(id)}</option>)}
                  </select>
                </label>
              ))}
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
              onChange={(e) => setDraft({ ...draft, assistant: { ...draft.assistant, systemPrompt: e.target.value } })}
            />
          </label>

          <div className="row">
            <button type="button" className="btn btn-primary" disabled={props.saving} onClick={() => void props.onPersist(draft)}>
              {props.saving ? "保存中…" : "保存主助手配置"}
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
