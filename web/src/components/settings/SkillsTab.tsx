import { useState } from "react";
import type { ResyncReport, SkillRecord, SkillsPayload, TimoUserSettings } from "../../api.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

export function SkillsTab(props: {
  draft: TimoUserSettings;
  setDraft: React.Dispatch<React.SetStateAction<TimoUserSettings>>;
  skillsPayload: SkillsPayload | null;
  saving: boolean;
  setSaving: (v: boolean) => void;
  onPersist: (next: TimoUserSettings, msg?: string) => Promise<boolean>;
  onUseSkill: (skill: SkillRecord) => string | undefined;
  onRefreshSkills: () => Promise<void>;
  onSaveSkill: (input: { id?: string; name: string; description: string; content: string; scope?: string }) => Promise<void>;
  onUpdateSkill: (id: string, patch: { enabled?: boolean; scope?: string }) => Promise<void>;
  onDeleteSkill: (id: string) => Promise<void>;
  onImportSkills: (input: { sourceDir: string; skillIds?: string[]; overwrite?: boolean }) => Promise<{ imported: string[]; skipped: string[] }>;
  onResyncSkills: (input?: { sourceDirs?: string[]; skillIds?: string[]; dryRun?: boolean }) => Promise<ResyncReport>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  formatError: (err: unknown) => string;
}): React.JSX.Element {
  const { draft, setDraft, saving } = props;
  const folders = draft.folders ?? [];
  const skills: SkillRecord[] = props.skillsPayload?.skills ?? [];
  const externalSkillSources = props.skillsPayload?.externalSources ?? [];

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
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase().replace(/^\//, "");
  const matches = (skill: Pick<SkillRecord, "id" | "name" | "description">) =>
    [skill.id, skill.name, skill.description].some((field) => field.toLowerCase().includes(term));
  const visibleSkills = skills.filter(matches);
  const sources = externalSkillSources.map((src) => ({ ...src, skills: src.skills.filter(matches) }))
    .filter((src) => src.skills.length > 0);
  const managedIds = new Set(skills.filter((skill) => skill.source === "managed").map((skill) => skill.id));

  async function importSkills(sourceDir: string, skillId?: string) {
    setImportingSkillSource(sourceDir);
    props.onNotice(null);
    props.onError(null);
    try {
      const result = await props.onImportSkills({ sourceDir, skillIds: skillId ? [skillId] : undefined });
      setResyncPreview(null);
      props.onNotice(result.imported.length || result.skipped.length
        ? `已导入 ${result.imported.length} 个 Skill，跳过 ${result.skipped.length} 个同名项`
        : "没有找到可导入的 Skill，请检查目录中是否有 SKILL.md");
    } catch (err) {
      props.onError(props.formatError(err));
    } finally {
      setImportingSkillSource(null);
    }
  }

  return (
    <>
      <div className="settings-head">
        <h2>技能库</h2>
        <p className="muted">搜索、导入或编写自己的工作方法。点「试用」会填入当前会话，补充目标后再发送。技能不会授予工具、账号或文件权限。</p>
        <input className="input" type="search" aria-label="搜索 Skill" placeholder="搜索已管理和可导入的 Skill 名称、标识或用途"
          value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>

      <section className="card">
        <header className="card-head">
          <span title={props.skillsPayload?.managedDir ?? undefined}>已管理 Skill（{skills.filter((s) => s.enabled).length} / {skills.length} 已启用）</span>
          <div className="row" style={{ gap: 6 }}>
            {skills.some((s) => s.source === "managed") && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={resyncing}
                onClick={async () => {
                  setResyncing(true);
                  props.onNotice(null);
                  props.onError(null);
                  try {
                    const report = await props.onResyncSkills({ dryRun: true });
                    setResyncPreview(report);
                  } catch (err) {
                    props.onError(props.formatError(err));
                  } finally {
                    setResyncing(false);
                  }
                }}
              >
                {resyncing ? "检查中…" : "检查同步"}
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => void props.onRefreshSkills()}>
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
                      props.onNotice(null);
                      props.onError(null);
                      try {
                        const applied = await props.onResyncSkills({ dryRun: false });
                        setResyncPreview(null);
                        props.onNotice(
                          `已同步更新 ${applied.updated.length} 个托管 Skill` +
                            `（无变化 ${applied.unchanged.length} 个` +
                            (applied.missingSource.length > 0 ? `，源缺失 ${applied.missingSource.length} 个` : "") +
                            "）",
                        );
                      } catch (err) {
                        props.onError(props.formatError(err));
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
              <div className="muted small">所有托管 Skill 的正文、元数据与附属文件均已与本机源目录保持一致。</div>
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
                        <span className="mono" style={{ fontWeight: 600 }}>
                          /{entry.skillId}
                        </span>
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
                  <option value="task">仅后台任务</option>
                  {folders.map((f) => (
                    <option key={f.id} value={`repo:${f.name}`}>
                      仅仓库：{f.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span className="field-label">一句话说明什么时候使用这个技能</span>
              <input
                className="input"
                placeholder="例如：审查本次代码改动是否存在并发风险、回归或安全隐患"
                value={skillDesc}
                onChange={(e) => setSkillDesc(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">SKILL.md 正文指令（Markdown）</span>
              <textarea className="textarea mono" rows={6} value={skillBody} onChange={(e) => setSkillBody(e.target.value)} />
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
                  props.setSaving(true);
                  props.onNotice(null);
                  props.onError(null);
                  try {
                    await props.onSaveSkill({
                      id: editingSkillId,
                      name: skillName.trim(),
                      description: skillDesc.trim(),
                      content: skillBody.trim(),
                      scope: skillScope,
                    });
                    setShowSkillEditor(false);
                    props.onNotice(`Skill「${skillName.trim()}」已保存并立即生效`);
                  } catch (err) {
                    props.onError(props.formatError(err));
                  } finally {
                    props.setSaving(false);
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
              还没有 Timo 统一托管的 Skill。点击右上角「+ 新建 Skill」，或在下方从本机 Agent 目录导入。
            </div>
          </div>
        ) : (
          <div>
            {visibleSkills.length === 0 && <div className="card-body muted">没有匹配的已管理 Skill。</div>}
            {visibleSkills.map((skill) => (
              <div key={skill.id} className={skill.enabled ? "skill-row" : "skill-row is-disabled"}>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <span className={skill.enabled ? "dot dot-success" : "dot"} />
                  <span style={{ fontWeight: 600 }}>{skill.name}</span>
                  <span className="badge-pill mono">/{skill.id}</span>
                  <span className="badge-pill">{skill.sourceLabel}</span>
                  {typeof skill.sizeBytes === "number" && (
                    <span className="muted mono" style={{ fontSize: 11 }}>
                      {formatBytes(skill.sizeBytes)}
                    </span>
                  )}
                  {skill.warnings && skill.warnings.length > 0 && (
                    <span className="badge-pill" style={{ color: "var(--warning)" }} title={skill.warnings.join("；")}>
                      提示 ({skill.warnings.length})
                    </span>
                  )}
                  <div className="row" style={{ marginLeft: "auto", gap: 6, flexWrap: "wrap" }}>
                    {skill.enabled && (
                      <button type="button" className="btn btn-sm" disabled={saving || showSkillEditor}
                        title="带入当前会话，确认后再发送"
                        onClick={() => props.onError(props.onUseSkill(skill) ?? null)}>试用</button>
                    )}
                    <select
                      aria-label={`${skill.name} 范围`}
                      className="chip-select"
                      value={skill.scope}
                      onChange={(e) => {
                        void props.onUpdateSkill(skill.id, { scope: e.target.value }).catch((err) => props.onError(props.formatError(err)));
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
                          .then(() => props.onNotice(`已${skill.enabled ? "停用" : "启用"} Skill「${skill.name}」`))
                          .catch((err) => props.onError(props.formatError(err)));
                      }}
                    >
                      {skill.enabled ? "停用" : "启用"}
                    </button>
                    {skill.source === "managed" && (
                      <>
                        <button
                          type="button"
                          className="btn-link"
                          disabled={skill.previewTruncated}
                          title={skill.previewTruncated ? "正文较长，请直接编辑下方路径中的完整文件，避免预览覆盖全文" : undefined}
                          onClick={() => {
                            setEditingSkillId(skill.id);
                            setSkillName(skill.name);
                            setSkillDesc(skill.description);
                            setSkillScope(skill.scope);
                            setSkillBody(skill.bodyPreview);
                            setShowSkillEditor(true);
                          }}
                        >
                          {skill.previewTruncated ? "请编辑完整文件" : "编辑"}
                        </button>
                        <button
                          type="button"
                          className="btn-link"
                          style={{ color: "var(--error)" }}
                          onClick={() => {
                            void props
                              .onDeleteSkill(skill.id)
                              .then(() => props.onNotice(`已删除 Skill「${skill.name}」`))
                              .catch((err) => props.onError(props.formatError(err)));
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
          <span>从本机 Agent 目录导入</span>
          <span className="muted small">只导入可信来源，已有同名项会跳过</span>
        </header>
        <div className="card-body stack small">
          {externalSkillSources.length === 0 ? (
            <div className="muted">未在 ~/.qwen/skills、~/.codex/skills、~/.claude/skills、~/.config/opencode/skills 等常见位置探测到现有 Skill。</div>
          ) : sources.length === 0 ? (
            <div className="muted">没有匹配的本机 Skill。</div>
          ) : (
            sources.map((src) => (
              <details key={src.id} className="card-box" open={term ? true : undefined}>
                <summary style={{ cursor: "pointer" }}>{src.label} · {src.skills.length} 个 Skill</summary>
                <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                  <span className="muted mono" style={{ overflowWrap: "anywhere" }}>{src.path}</span>
                  {!term && (
                    <button type="button" className="btn btn-sm"
                      disabled={!!importingSkillSource || resyncing || src.skills.every((s) => managedIds.has(s.id))}
                      onClick={() => void importSkills(src.path)}>
                      {importingSkillSource === src.path ? "导入中…" : "全部导入"}
                    </button>
                  )}
                </div>
                {src.skills.map((skill) => (
                  <div className="row" key={skill.filePath} style={{ gap: 8, marginTop: 8 }}>
                    <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                      <strong>{skill.name}</strong> <span className="mono">/{skill.id}</span>
                      <div className="muted">{skill.description}</div>
                    </div>
                    <button type="button" className="btn btn-sm" aria-label={`导入 /${skill.id}`}
                      disabled={!!importingSkillSource || resyncing || managedIds.has(skill.id)}
                      onClick={() => void importSkills(src.path, skill.id)}>
                      {managedIds.has(skill.id) ? "已托管" : "导入"}
                    </button>
                  </div>
                ))}
              </details>
            ))
          )}

          <div className="stack" style={{ gap: 6, marginTop: 6, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <span className="field-label">指定可信的本机目录（单个 Skill 或合集）。导入会复制，挂载则只读引用。</span>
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
                        await props.onPersist(next, `已移除外部 Skill 目录：${dir}`);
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
              <button type="button" className="btn btn-sm" disabled={!customSkillDir.trim() || !!importingSkillSource || resyncing}
                onClick={() => void importSkills(customSkillDir.trim())}>导入目录</button>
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
                  await props.onPersist(next, `已挂载只读 Skill 目录：${clean}`);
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
  );
}
