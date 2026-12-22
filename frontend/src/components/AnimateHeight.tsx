import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Smoothly animates to the child's current height so parent cards don't jump. */
export function AnimateHeight({
  children,
  activeKey,
  className,
  durationMs = 240,
}: {
  children: ReactNode;
  /** Change this when the inner panel switches (e.g. selected MFA method). */
  activeKey?: string | number | null;
  className?: string;
  durationMs?: number;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [canAnimate, setCanAnimate] = useState(false);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;

    const update = () => setHeight(el.offsetHeight);
    update();

    const ro = new ResizeObserver(update);
    ro.observe(el);
    const id = requestAnimationFrame(() => setCanAnimate(true));
    return () => {
      cancelAnimationFrame(id);
      ro.disconnect();
    };
  }, [activeKey]);

  return (
    <div
      className={cn("overflow-hidden", className)}
      style={{
        height: height ?? "auto",
        transition: canAnimate ? `height ${durationMs}ms ease` : undefined,
      }}
    >
      <div ref={innerRef}>{children}</div>
    </div>
  );
}
