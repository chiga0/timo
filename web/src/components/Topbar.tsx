import { TimoLogo } from "./TimoLogo.js";

export function Topbar(props: {
  leftOpen: boolean;
  view: "chat" | "task" | "settings";
  /** Title of the active Main Chat session (null/empty shows "新会话"). */
  chatTitle?: string | null;
  onToggleLeft: () => void;
  onGoHome: () => void;
  onBackFromSettings: () => void;
  onPalette: () => void;
}): React.JSX.Element {
  return (
    <>
      <div className="top-left">
        <button
          type="button"
          className="brand brand-btn"
          onClick={props.onGoHome}
          title="返回主对话"
        >
          <TimoLogo size={22} className="brand-logo" />
          <span>Timo</span>
        </button>
        {props.view !== "settings" && (
          <button
            type="button"
            className={props.leftOpen ? "icon-btn active" : "icon-btn"}
            title="展开/收起左侧栏 ([)"
            aria-label="切换会话与任务侧栏"
            aria-expanded={props.leftOpen}
            aria-controls="workbench-sidebar"
            onClick={props.onToggleLeft}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect width="18" height="18" x="3" y="3" rx="2" />
              <path d="M9 3v18" />
            </svg>
          </button>
        )}
        {props.view === "settings" && (
          <>
            <span className="vsep" />
            <button type="button" className="btn btn-sm" onClick={props.onBackFromSettings}>
              ← 返回工作台
            </button>
          </>
        )}
      </div>

      <div className="top-center">
        {props.view !== "settings" && (
          <>
            {props.view === "chat" && (
              <span className="chat-title" title={props.chatTitle || "当前会话"}>
                {props.chatTitle?.trim() || "新会话"}
              </span>
            )}
            <button type="button" className="cmd-trigger" onClick={props.onPalette}>
              <span>搜索任务…</span>
              <span className="kbd mono">⌘K</span>
            </button>
          </>
        )}
      </div>

      <div className="top-right" />
    </>
  );
}
