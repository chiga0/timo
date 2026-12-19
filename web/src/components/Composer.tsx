import { useEffect, useMemo, useRef, useState } from "react";
import {
  readSessionToken,
  type ChatAttachment,
  type ChatContextSummary,
  type ExecutorDescriptor,
  type ExecutorProviderCatalog,
  type SkillRecord,
  type TimoUserSettings,
} from "../api.js";
import { AgentLogo, agentLabel } from "./AgentIcons.js";
import { PlainTextInput } from "./PlainTextInput.js";
import { useImeGuard } from "./ime.js";

const MAX_ATTACHMENTS = 8;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

/** The same invocation is used in the slash menu and the skill library. */
export function skillInvocation(skill: Pick<SkillRecord, "id" | "scope">, prefix = "") {
  const mode = prefix || (skill.scope === "task" ? "/后台 " : "");
  const workspace = skill.scope.startsWith("repo:") ? skill.scope.slice(5) + " " : "";
  return mode + "/" + skill.id + " " + workspace;
}

export interface ComposerDraft {
  text: string;
  mode: "repo_delivery" | "sse_log";
  continuation?: { executorId: string; model: string };
  selectedFolderId: string;
  repoPath: string;
  baseRef: string;
  checkCommand: string;
  attachments: ChatAttachment[];
  uploadingCount: number;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  mode: "repo_delivery",
  selectedFolderId: "__auto__",
  repoPath: "",
  baseRef: "main",
  checkCommand: "",
  attachments: [],
  uploadingCount: 0,
};

export type ComposerSubmission =
  | { kind: "sse_log"; text: string; executorId: string }
  | {
      kind: "repo_delivery";
      text: string;
      executorId: string;
      model?: string;
      sourcePath?: string;
      baseRef?: string;
      checkCommand?: string;
      attachments?: ChatAttachment[];
    };

/**
 * Unified minimal composer shared by Main Chat and Task Detail:
 * - Clean bordered card + multi-line `<PlainTextInput />` (immune to OS AutoFill)
 * - `/xxx` slash popover to invoke installed Skills without toolbar clutter
 * - Single compact Agent + Model picker pill + primary action button
 */
export function Composer(props: {
  disabled: boolean;
  draft: ComposerDraft;
  onDraftChange: (update: (draft: ComposerDraft) => ComposerDraft) => void;
  inline?: boolean;
  placeholder?: string;
  submitLabel?: string;
  allowEmptySubmit?: boolean;
  isStreaming?: boolean;
  onStopStreaming?: () => void;
  defaultRepoPath?: string;
  executors: ExecutorDescriptor[];
  executorProviders?: Record<string, ExecutorProviderCatalog>;
  settings: TimoUserSettings | null;
  selectedExecutorId: string;
  selectedModel: string;
  onSelectExecutor: (executorId: string) => void;
  onSelectModel: (model: string) => void;
  contextSummary?: ChatContextSummary | null;
  skills?: SkillRecord[];
  onUploadAttachment?: (input: { name: string; mimeType: string; dataBase64: string }) => Promise<ChatAttachment>;
  onDeleteAttachment?: (id: string) => Promise<void>;
  onOpenSettings?: (section?: "assistant" | "folders" | "skills" | "connections" | "appearance" | "system") => void;
  onSubmit: (submission: ComposerSubmission) => void;
}): React.JSX.Element {
  const { text, attachments, uploadingCount } = props.draft;
  const patchDraft = (patch: Partial<ComposerDraft>) =>
    props.onDraftChange((draft) => ({ ...draft, ...patch }));
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const ime = useImeGuard();

  const executorId = props.selectedExecutorId;
  const modelOverride = props.selectedModel;

  useEffect(() => {
    if (!agentMenuOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setAgentMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [agentMenuOpen]);

  const savedModelForExecutor = props.settings?.assistant.executorModels[executorId] ?? "";
  const effectiveModel = modelOverride.trim() || savedModelForExecutor;

  // Detect `/query` at the end of input to surface installed Skills cleanly.
  const slashMatch = useMemo(() => {
    if (slashDismissed) return null;
    const match = text.match(/^(?:\/(?:后台|会审|交付 [^\s/]+) )?\/([\p{L}\p{N}._-]*)$/u);
    if (!match) return null;
    return { full: match[0], query: (match[1] ?? "").toLowerCase(), index: match.index ?? 0 };
  }, [text, slashDismissed]);

  const slashItems = useMemo(() => {
    if (!slashMatch) return [];
    const background = /^\/(后台|会审|交付) /.test(slashMatch.full);
    const enabled = (props.skills ?? []).filter(s => s.enabled && (!background || s.scope !== "chat"));
    const q = slashMatch.query;
    const actions = !props.inline && !slashMatch.full.includes(" ") ? [
      { id: "后台", name: "后台分析", description: "交给一位代理，只读分析并汇报" },
      { id: "会审", name: "小队会审", description: "两份提案交叉审查、修订并裁决，共六步" },
      ...(props.settings?.folders ?? []).filter(f => f.kind !== "docs").map(f => ({
        id: "交付 " + f.id, name: f.name, description: "在 " + f.name + " 的隔离工作区开发并验收",
      })),
    ] : [];
    // Keep skills discoverable even when a user has many workspaces.
    const ordered = [...actions.slice(0, 3), ...enabled.filter(s => !actions.some(a => a.id === s.id)), ...actions.slice(3)];
    const filtered = ordered.filter((s) => {
      if (!q) return true;
      return (
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q)
      );
    });
    return filtered.slice(0, 8);
  }, [slashMatch, props.skills, props.inline, props.settings?.folders]);

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch?.query, slashItems.length]);

  const applySlashSkill = (skill: { id: string }) => {
    if (!slashMatch) return;
    const prefix = text.slice(0, text.lastIndexOf("/"));
    const item = props.skills?.find(s => s.id === skill.id);
    const action = !prefix && (skill.id === "会审" || skill.id === "后台" || skill.id.startsWith("交付 "));
    patchDraft({ text: item && !action && !props.inline ? skillInvocation(item, prefix) : prefix + "/" + skill.id + " " });
    setSlashDismissed(false);
  };

  const uploadFiles = async (incoming: FileList | File[]) => {
    if (!props.onUploadAttachment) return;
    const files = Array.from(incoming);
    if (files.length === 0) return;
    setAttachError(null);
    const remainingSlots = MAX_ATTACHMENTS - attachments.length;
    if (remainingSlots <= 0) {
      setAttachError(`单条消息最多附加 ${MAX_ATTACHMENTS} 个文件`);
      return;
    }
    const batch = files.slice(0, remainingSlots);
    if (files.length > remainingSlots) {
      setAttachError(`已截取前 ${remainingSlots} 个文件（单条消息上限 ${MAX_ATTACHMENTS} 个）`);
    }
    for (const file of batch) {
      if (file.size === 0) {
        setAttachError(`文件「${file.name || "未命名"}」为空，已跳过`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        setAttachError(`文件「${file.name}」超过 15 MB 上限`);
        continue;
      }
      props.onDraftChange((d) => ({ ...d, uploadingCount: d.uploadingCount + 1 }));
      try {
        const dataBase64 = await readFileAsBase64(file);
        const uploaded = await props.onUploadAttachment({
          name: file.name || guessClipboardFileName(file.type),
          mimeType: file.type || "application/octet-stream",
          dataBase64,
        });
        props.onDraftChange((d) => ({
          ...d,
          attachments: [...d.attachments, uploaded],
          uploadingCount: Math.max(0, d.uploadingCount - 1),
        }));
      } catch (error) {
        props.onDraftChange((d) => ({ ...d, uploadingCount: Math.max(0, d.uploadingCount - 1) }));
        setAttachError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const removeAttachment = (id: string) => {
    props.onDraftChange((d) => ({ ...d, attachments: d.attachments.filter((a) => a.id !== id) }));
    void props.onDeleteAttachment?.(id).catch(() => {});
  };

  const hasText = text.trim() !== "";
  const canSubmit =
    !props.disabled &&
    !/^\/(?:会审|后台|交付(?:\s+\S+)?|续办(?:\s+[\da-f-]+)?)\s*$/i.test(text.trim()) &&
    uploadingCount === 0 &&
    (Boolean(props.allowEmptySubmit) || hasText || attachments.length > 0);

  const submit = () => {
    if (!canSubmit) return;
    const trimmed = text.trim();
    const submittedAttachments = attachments.slice();
    props.onSubmit({
      kind: "repo_delivery",
      text: trimmed,
      executorId,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(submittedAttachments.length > 0 ? { attachments: submittedAttachments } : {}),
    });
    patchDraft({ text: "", attachments: [], continuation: undefined });
    setAttachError(null);
    setSlashDismissed(false);
  };

  const executorOptions = props.executors.length > 0 ? props.executors : [];
  const placeholder = props.placeholder ?? "告诉我你想做什么，输入 / 选择工作方式或技能";

  const card = (
    <div
      className={`compose-box${props.inline ? " is-inline" : ""}${dragging ? " is-dragging" : ""}`}
      data-testid={props.inline ? "task-composer" : "chat-composer"}
      onDragOver={(event) => {
        if (!props.onUploadAttachment) return;
        if (Array.from(event.dataTransfer.types).includes("Files")) {
          event.preventDefault();
          if (!dragging) setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={(event) => {
        if (!props.onUploadAttachment) return;
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
          void uploadFiles(event.dataTransfer.files);
        }
      }}
    >
      {dragging && <div className="compose-drop-hint">松开添加附件</div>}

      {slashItems.length > 0 && (
        <div className="slash-popover" role="listbox" aria-label="工作方式与技能">
          {slashItems.map((skill, idx) => (
            <button
              key={skill.id}
              type="button"
              role="option"
              aria-selected={idx === slashIndex}
              className={`slash-item${idx === slashIndex ? " active" : ""}`}
              onMouseDown={(event) => {
                event.preventDefault();
                applySlashSkill(skill);
              }}
            >
              <span className="mono slash-item-id">/{skill.id}</span>
              {skill.description && <span className="muted slash-item-desc">{"scope" in skill && typeof skill.scope === "string" && skill.scope.startsWith("repo:") && "限 " + skill.scope.slice(5) + " · "}{skill.description}</span>}
            </button>
          ))}
        </div>
      )}

      {(attachments.length > 0 || uploadingCount > 0 || attachError) && (
        <div className="compose-attachments">
          {attachments.map((att) => (
            <div key={att.id} className={`attach-chip${att.isImage ? " is-image" : ""}`}>
              {att.isImage ? (
                <img className="attach-thumb" src={withAuthToken(att.url)} alt={att.name} />
              ) : (
                <span className="attach-file-icon" aria-hidden="true">📄</span>
              )}
              <span className="attach-meta">
                <span className="attach-name" title={att.name}>{att.name}</span>
                <span className="attach-size mono">{formatFileSize(att.sizeBytes)}</span>
              </span>
              <button
                type="button"
                className="attach-remove"
                aria-label={`移除 ${att.name}`}
                onClick={() => removeAttachment(att.id)}
              >
                ×
              </button>
            </div>
          ))}
          {uploadingCount > 0 && (
            <div className="attach-chip is-uploading">
              <span className="dot dot-warning dot-pulse" />
              <span className="attach-name">上传中…</span>
            </div>
          )}
          {attachError && <div className="compose-attach-err">{attachError}</div>}
        </div>
      )}

      {!props.inline && /^\/(?:后台|会审|续办|交付)(?:\s|$)/.test(text) && (
        <div className="compose-hint" role="status">
          {text.startsWith("/会审") ? "只读会审 · 提案、互审、修订、裁决，共 6 步"
            : text.startsWith("/交付") ? "仓库交付 · 在隔离工作区开发，提交后独立验收"
            : text.startsWith("/续办") ? "接着分析 · 引用原结论，重新核实，不沿用授权"
            : "后台分析 · 只读，完成后在这里汇报"}
        </div>
      )}
      <div className="compose-row">
        <PlainTextInput
          id={props.inline ? undefined : "composer-input"}
          className="compose-editor"
          value={text}
          placeholder={placeholder}
          onChange={(next) => {
            setSlashDismissed(false);
            patchDraft({ text: next, ...(/^\/续办\s+/.test(next) ? {} : { continuation: undefined }) });
          }}
          onPaste={(event) => {
            if (!props.onUploadAttachment) return;
            const pasted: File[] = [];
            const seen = new Set<string>();
            for (const item of Array.from(event.clipboardData?.items ?? [])) {
              if (item.kind === "file") {
                const f = item.getAsFile();
                if (f) {
                  const key = `${f.name}:${f.size}:${f.type}`;
                  if (!seen.has(key)) {
                    seen.add(key);
                    pasted.push(f);
                  }
                }
              }
            }
            for (const f of Array.from(event.clipboardData?.files ?? [])) {
              const key = `${f.name}:${f.size}:${f.type}`;
              if (!seen.has(key)) {
                seen.add(key);
                pasted.push(f);
              }
            }
            if (pasted.length > 0) {
              event.preventDefault();
              void uploadFiles(pasted);
            }
          }}
          {...ime.compositionProps}
          onKeyDown={(event) => {
            if (ime.isImeEvent(event)) return;
            if (slashItems.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSlashIndex((i) => (i + 1) % slashItems.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
                return;
              }
              if (event.key === "Tab" || event.key === "Enter") {
                event.preventDefault();
                applySlashSkill(slashItems[slashIndex] ?? slashItems[0]!);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setSlashDismissed(true);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
      </div>

      <div className="compose-foot">
        {props.onUploadAttachment && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              accept="image/*,.txt,.md,.json,.log,.csv,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.yml,.yaml,.xml,.html,.css,.sh,.sql,.pdf"
              onChange={(event) => {
                if (event.target.files && event.target.files.length > 0) {
                  void uploadFiles(event.target.files);
                }
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="icon-btn"
              disabled={props.disabled || uploadingCount > 0}
              title="添加附件"
              aria-label="添加附件"
              onClick={() => fileInputRef.current?.click()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </>
        )}

        <div className="agent-picker" ref={menuRef}>
          <button
            type="button"
            className={agentMenuOpen ? "ghost-pill active" : "ghost-pill"}
            aria-label="切换代理与模型"
            title={`${agentLabel(executorId)}${effectiveModel ? ` · ${effectiveModel}` : ""}`}
            onClick={() => setAgentMenuOpen((open) => !open)}
          >
            <AgentLogo id={executorId} size={15} />
            <span className="pill-agent-name">{agentLabel(executorId)}</span>
            {effectiveModel && <span className="mono pill-model">· {effectiveModel}</span>}
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.6">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          {agentMenuOpen && (
            <div className="agent-popover" role="dialog" aria-label="选择代理与模型">
              <div className="popover-label">代理</div>
              <div className="agent-grid">
                {executorOptions.map((exec) => {
                  const selected = exec.id === executorId;
                  const isDefault = exec.id === props.settings?.assistant.defaultExecutor;
                  return (
                    <button
                      key={exec.id}
                      type="button"
                      disabled={!exec.available}
                      className={selected ? "agent-option active" : "agent-option"}
                      onClick={() => {
                        props.onSelectExecutor(exec.id);
                        props.onSelectModel("");
                      }}
                    >
                      <AgentLogo id={exec.id} size={16} />
                      <span>{agentLabel(exec.id)}</span>
                      {!exec.available ? (
                        <span className="muted small" style={{ marginLeft: "auto" }}>未就绪</span>
                      ) : isDefault ? (
                        <span className="muted small" style={{ marginLeft: "auto" }}>默认</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <div className="popover-divider" />
              {(() => {
                const catalog = props.executorProviders?.[executorId];
                const providers = catalog?.providers ?? [];
                const hasDiscovered = providers.some((p) => p.models.length > 0);
                return (
                  <div className="stack" style={{ gap: 6 }}>
                    <span className="field-label">模型</span>
                    {hasDiscovered && (
                      <select
                        aria-label="选择模型"
                        className="input mono"
                        value={effectiveModel}
                        onChange={(event) => props.onSelectModel(event.target.value)}
                      >
                        <option value="">默认{catalog?.defaultModel ? ` (${catalog.defaultModel})` : ""}</option>
                        {providers.map((prov) =>
                          prov.models.length > 0 ? (
                            <optgroup key={prov.id} label={prov.name}>
                              {prov.models.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label}
                                </option>
                              ))}
                            </optgroup>
                          ) : null,
                        )}
                      </select>
                    )}
                    <input
                      id={props.inline ? "task-composer-model" : undefined}
                      className="input mono"
                      placeholder={savedModelForExecutor || catalog?.defaultModel || "默认"}
                      value={modelOverride}
                      onChange={(event) => props.onSelectModel(event.target.value)}
                    />
                  </div>
                );
              })()}
              {props.onOpenSettings && (
                <div className="row" style={{ marginTop: 6, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => {
                      setAgentMenuOpen(false);
                      props.onOpenSettings?.();
                    }}
                  >
                    设置 →
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="row" style={{ marginLeft: "auto", gap: 6 }}>
          {props.isStreaming && props.onStopStreaming && !hasText && attachments.length === 0 ? (
            <button
              type="button"
              className="compose-send-btn is-stop"
              aria-label="停止"
              title="停止"
              onClick={props.onStopStreaming}
            >
              <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <rect x="1.5" y="1.5" width="9" height="9" rx="2" />
              </svg>
            </button>
          ) : props.submitLabel && props.submitLabel !== "发送" ? (
            <button
              type="button"
              id={props.inline ? undefined : "composer-submit"}
              className="compose-send-pill"
              disabled={!canSubmit}
              onClick={submit}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m6 11 6-6 6 6" />
              </svg>
              <span>{props.submitLabel}</span>
            </button>
          ) : (
            <button
              type="button"
              id={props.inline ? undefined : "composer-submit"}
              className="compose-send-btn"
              aria-label="发送"
              title="发送"
              disabled={!canSubmit}
              onClick={submit}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m6 11 6-6 6 6" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  if (props.inline) return card;

  return (
    <div className="composer-wrap">
      <div className="composer-inner">{card}</div>
    </div>
  );
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取文件内容"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function guessClipboardFileName(mimeType: string): string {
  const ext =
    mimeType === "image/png"
      ? ".png"
      : mimeType === "image/jpeg"
        ? ".jpg"
        : mimeType === "image/webp"
          ? ".webp"
          : mimeType === "image/gif"
            ? ".gif"
            : mimeType === "application/pdf"
              ? ".pdf"
              : ".bin";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `pasted-${stamp}${ext}`;
}

function withAuthToken(url: string): string {
  const token = readSessionToken();
  if (!token) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
