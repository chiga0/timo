import { useEffect, useRef, type ClipboardEventHandler, type CompositionEventHandler, type KeyboardEventHandler } from "react";

/**
 * Plain-text `contentEditable="plaintext-only"` editor (same pattern used by
 * ChatGPT / Claude / Linear). Because it is NOT a native `<input>` or `<textarea>`,
 * macOS Chrome / Apple iCloud Passwords ("Enable Password AutoFill") and password
 * manager extensions never attach credential autofill popups to it.
 */
export function PlainTextInput(props: {
  id?: string;
  className?: string;
  value: string;
  placeholder?: string;
  ariaLabel?: string;
  onChange: (value: string) => void;
  onPaste?: ClipboardEventHandler<HTMLDivElement>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onCompositionStart?: CompositionEventHandler<HTMLDivElement>;
  onCompositionEnd?: CompositionEventHandler<HTMLDivElement>;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);

  // Sync DOM only when `value` diverges from current DOM text (e.g. submit clear,
  // slash-chip insertion, or switching conversation drafts) — never mid-IME.
  useEffect(() => {
    const el = ref.current;
    if (!el || composingRef.current) return;
    const current = normalizeEditableText(el.textContent ?? "");
    if (current !== props.value) {
      el.textContent = props.value;
      if (props.value !== "" && document.activeElement === el) {
        placeCaretAtEnd(el);
      }
    }
  }, [props.value]);

  return (
    <div
      ref={ref}
      id={props.id}
      role="textbox"
      aria-multiline="true"
      aria-label={props.ariaLabel ?? props.placeholder}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck={false}
      data-placeholder={props.placeholder ?? ""}
      className={props.className ? `plain-text-input ${props.className}` : "plain-text-input"}
      onInput={(event) => {
        const el = event.currentTarget;
        const next = normalizeEditableText(el.textContent ?? "");
        // Strip stray browser-inserted empty `<br>` so `:empty::before` placeholder renders cleanly.
        if (next === "" && el.innerHTML !== "") {
          el.innerHTML = "";
        }
        props.onChange(next);
      }}
      onPaste={props.onPaste}
      onKeyDown={props.onKeyDown}
      onCompositionStart={(event) => {
        composingRef.current = true;
        props.onCompositionStart?.(event);
      }}
      onCompositionEnd={(event) => {
        composingRef.current = false;
        const next = normalizeEditableText(event.currentTarget.textContent ?? "");
        props.onChange(next);
        props.onCompositionEnd?.(event);
      }}
    />
  );
}

function normalizeEditableText(raw: string): string {
  // Browsers sometimes leave a single trailing `\n` when clearing a contentEditable box.
  return raw === "\n" ? "" : raw;
}

function placeCaretAtEnd(el: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}
