import { useCallback, useRef, type Dispatch, type SetStateAction, type SyntheticEvent } from "react";
import type { Content } from "./types";

type Target = "subject" | "body";

/**
 * Inserts text at the caret of the subject or body, however the caret got there.
 *
 * Clicking an element button blurs the field, and the browser's selection can
 * be stale or reset by React's re-render, which is how tokens ended up inside
 * other words. So the caret is remembered on every select / key / click, the
 * insert uses that, and focus and caret are put back right after the new text.
 */
export function useCaretInsert(setContent: Dispatch<SetStateAction<Content | null>>, onEdit: () => void) {
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const lastField = useRef<Target>("body");
  // -1 = never placed: append at the end.
  const caret = useRef<Record<Target, { start: number; end: number }>>({
    subject: { start: -1, end: -1 },
    body: { start: -1, end: -1 },
  });

  const remember = useCallback(
    (field: Target) => (e: SyntheticEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const el = e.currentTarget;
      caret.current[field] = { start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 };
      lastField.current = field;
    },
    [],
  );
  const handlers = useCallback(
    (field: Target) => {
      const r = remember(field);
      return { onSelect: r, onKeyUp: r, onClick: r, onFocus: r, onBlur: r };
    },
    [remember],
  );

  const insert = useCallback(
    (text: string, target?: Target) => {
      const field = target ?? lastField.current;
      const at = caret.current[field];
      setContent((prev) => {
        if (!prev) return prev;
        const value = field === "subject" ? prev.subject : prev.bodyHtml;
        const start = at.start < 0 ? value.length : Math.min(at.start, value.length);
        const end = at.end < 0 ? start : Math.min(Math.max(at.end, start), value.length);
        // Block-level HTML starts on its own line.
        const sep = field === "body" && text.startsWith("<") && start > 0 && value[start - 1] !== "\n" ? "\n" : "";
        const next = value.slice(0, start) + sep + text + value.slice(end);
        const pos = start + sep.length + text.length;
        caret.current[field] = { start: pos, end: pos };
        return field === "subject" ? { ...prev, subject: next } : { ...prev, bodyHtml: next };
      });
      onEdit();
      requestAnimationFrame(() => {
        const el = field === "subject" ? subjectRef.current : bodyRef.current;
        if (!el) return;
        const p = caret.current[field].start;
        el.focus();
        el.setSelectionRange(p, p);
      });
    },
    [setContent, onEdit],
  );

  return { subjectRef, bodyRef, handlers, insert, lastField };
}
