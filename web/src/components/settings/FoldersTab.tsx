import { useEffect, useState } from "react";
import type {
  BranchWorktree,
  InspectedFolder,
  ManagedWorktree,
  TimoUserSettings,
  WorkspaceFolderConfig,
} from "../../api.js";

export function FoldersTab(props: {
  draft: TimoUserSettings;
  setDraft: React.Dispatch<React.SetStateAction<TimoUserSettings>>;
  folderMeta: Record<string, InspectedFolder>;
  saving: boolean;
  onPersist: (next: TimoUserSettings, msg?: string) => Promise<boolean>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  formatError: (err: unknown) => string;
  onPickFolder: () => Promise<{ cancelled: boolean; folder?: InspectedFolder; error?: string }>;
  onInspectFolder: (path: string) => Promise<{ folder: InspectedFolder }>;
  onScanRoot: (path?: string) => Promise<{ cancelled: boolean; rootPath?: string; folders: InspectedFolder[]; error?: string }>;
  onListWorkspaces: () => Promise<{ branchWorktrees?: BranchWorktree[]; worktrees: ManagedWorktree[] }>;
  onCleanupWorkspaces: (input?: { taskId?: string; generation?: number; branchKey?: string; force?: boolean }) => Promise<{ removed: number; skipped: number }>;
}): React.JSX.Element {
  const { draft, setDraft, folderMeta, saving } = props;
  const folders = draft.folders ?? [];
  const [pickingFolder, setPickingFolder] = useState(false);
  const [showManualFolder, setShowManualFolder] = useState(false);
  const [manualFolderPath, setManualFolderPath] = useState("");
  const [branchWorktrees, setBranchWorktrees] = useState<BranchWorktree[]>([]);
  const [worktrees, setWorktrees] = useState<ManagedWorktree[]>([]);
  const [loadingWorktrees, setLoadingWorktrees] = useState(false);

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
    void loadWorktrees();
  }, []);

  const addInspectedFolder = async (folder: InspectedFolder) => {
    if (!folder.exists || !folder.isDirectory) {
      props.onError(`目录不存在或不是有效文件夹：${folder.path}`);
      return;
    }
    const existing = draft.folders ?? [];
    if (existing.some((f) => f.path.replace(/\/+$/, "") === folder.path.replace(/\/+$/, ""))) {
      props.onNotice(`目录 ${folder.name} 已在列表中`);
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
    await props.onPersist({ ...draft, folders: [...existing, item] }, `已添加目录 ${folder.name}`);
  };

  const handleScanRoot = async () => {
    setPickingFolder(true);
    props.onNotice(null);
    props.onError(null);
    try {
      const res = await props.onScanRoot();
      if (res.error) {
        props.onError(res.error);
        return;
      }
      if (res.cancelled) return;
      if (res.folders.length === 0) {
        props.onNotice(`在 ${res.rootPath ?? "该目录"} 下未发现新的 Git 仓库`);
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
        props.onNotice(`扫描到 ${res.folders.length} 个目录，均已在工作区中`);
        return;
      }
      await props.onPersist({ ...draft, folders: [...existing, ...added] }, `Timo 已自动扫描并加入 ${added.length} 个目录`);
    } catch (err) {
      props.onError(props.formatError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const handlePickFolder = async () => {
    setPickingFolder(true);
    props.onNotice(null);
    props.onError(null);
    try {
      const res = await props.onPickFolder();
      if (res.error) {
        props.onError(res.error);
        setShowManualFolder(true);
        return;
      }
      if (res.cancelled || !res.folder) return;
      await addInspectedFolder(res.folder);
    } catch (err) {
      props.onError(props.formatError(err));
      setShowManualFolder(true);
    } finally {
      setPickingFolder(false);
    }
  };

  const handleManualAddFolder = async () => {
    const raw = manualFolderPath.trim();
    if (!raw) return;
    setPickingFolder(true);
    props.onNotice(null);
    props.onError(null);
    try {
      const res = await props.onInspectFolder(raw);
      await addInspectedFolder(res.folder);
      setManualFolderPath("");
      setShowManualFolder(false);
    } catch (err) {
      props.onError(props.formatError(err));
    } finally {
      setPickingFolder(false);
    }
  };

  const isolatedWorktrees = worktrees.filter((ws) => ws.repos.some((r) => r.workspaceMode !== "branch"));
  const totalCachedDirs = branchWorktrees.length + isolatedWorktrees.length;

  return (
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
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  style={{ flexShrink: 0, color: "var(--muted)" }}
                  aria-hidden="true"
                >
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                </svg>
                <span className="folder-name">{folder.name}</span>
                {missing && (
                  <span className="badge-pill" style={{ color: "var(--warning)" }}>
                    路径不存在
                  </span>
                )}
              </div>

              <button
                type="button"
                className="folder-rm-btn"
                title={`移除 ${folder.name}`}
                onClick={() => {
                  const remaining = folders.filter((f) => f.id !== folder.id);
                  void props.onPersist({ ...draft, folders: remaining }, `已移除目录 ${folder.name}`);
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
              onClick={() => void props.onPersist(draft, "目录规则已保存，Timo 派发任务时会自动遵循")}
            >
              保存目录规则
            </button>
          </div>
        </div>
      </section>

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
                                props.onNotice(`已回收分支缓存 ${bw.name} (${bw.branch})`);
                              } else {
                                props.onNotice(`分支缓存 ${bw.name} (${bw.branch}) 未被移除（可能已不存在或正被占用）`);
                              }
                              void loadWorktrees();
                            },
                            (err) => props.onError(props.formatError(err)),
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
                          props.onNotice(`已清理 ${res.removed} 个已结束目录${res.skipped > 0 ? `（保留 ${res.skipped} 个进行中或未提交目录）` : ""}`);
                          void loadWorktrees();
                        },
                        (err) => props.onError(props.formatError(err)),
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
                              props.onNotice(`已回收 ${ws.taskTitle} 的隔离目录`);
                              void loadWorktrees();
                            },
                            (err) => props.onError(props.formatError(err)),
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
    </>
  );
}
