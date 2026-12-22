/**
 * A drag handle that resizes a side panel of the email builder. The width is remembered per browser
 * (a convenience only: it falls back to the default when storage is unavailable).
 */
import { useCallback, useEffect, useRef, useState } from "react";

export function usePanelWidth(key: string, initial: number, min: number, max: () => number) {
  const storageKey = `email-builder:${key}`;
  const [width, setWidth] = useState<number>(() => {
    try {
      const v = Number(window.localStorage.getItem(storageKey));
      return Number.isFinite(v) && v >= min ? v : initial;
    } catch {
      return initial;
    }
  });
  const clamp = useCallback((w: number) => Math.round(Math.min(Math.max(w, min), Math.max(min, max()))), [min, max]);
  const set = useCallback((w: number) => {
    const next = clamp(w);
    setWidth(next);
    try { window.localStorage.setItem(storageKey, String(next)); } catch { /* storage unavailable */ }
  }, [clamp, storageKey]);
  // Keep it inside the window when the window shrinks.
  useEffect(() => {
    const onResize = () => setWidth((w) => clamp(w));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clamp]);
  return { width, setWidth: set, reset: () => set(initial) };
}

/**
 * `side` says which panel the handle belongs to: "left" grows to the right when dragged right,
 * "right" grows when dragged left.
 */
export function ResizeHandle({
  side, width, onResize, onReset, label,
}: {
  side: "left" | "right";
  width: number;
  onResize: (w: number) => void;
  onReset: () => void;
  label: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [active, setActive] = useState(false);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    start.current = { x: e.clientX, w: width };
    setActive(true);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const dx = e.clientX - start.current.x;
    onResize(side === "left" ? start.current.w + dx : start.current.w - dx);
  };
  const end = () => {
    start.current = null;
    setActive(false);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={`${label} — drag to resize, double-click to reset`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onResize(width + (side === "left" ? -24 : 24));
        if (e.key === "ArrowRight") onResize(width + (side === "left" ? 24 : -24));
      }}
      className={`group relative z-10 w-1.5 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none ${active ? "bg-primary/60" : ""}`}
      data-testid={`resize-${side}-panel`}
    >
      <span className="pointer-events-none absolute left-1/2 top-1/2 h-8 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded bg-muted-foreground/50 group-hover:bg-primary" />
    </div>
  );
}
