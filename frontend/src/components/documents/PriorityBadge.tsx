import { cn } from "@/lib/utils";

// Migration 051 — task priority. One definition of the label, colour and sort
// order, shared by My Tasks, the documents list, the detail page and the team
// queue so they can never drift apart.

export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const PRIORITY_RANK: Record<Priority, number> = {
  urgent: 0, high: 1, medium: 2, low: 3,
};

export const PRIORITY_META: Record<Priority, { label: string; cls: string; dot: string }> = {
  urgent: { label: "Urgent", cls: "bg-red-500/10 text-red-700 border-red-500/30",       dot: "bg-red-600" },
  high:   { label: "High",   cls: "bg-orange-500/10 text-orange-700 border-orange-500/30", dot: "bg-orange-500" },
  medium: { label: "Medium", cls: "bg-amber-500/10 text-amber-700 border-amber-500/30",  dot: "bg-amber-500" },
  low:    { label: "Low",    cls: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30", dot: "bg-emerald-500" },
};

export function isPriority(v: unknown): v is Priority {
  return typeof v === "string" && (PRIORITIES as readonly string[]).includes(v);
}

export function PriorityBadge({
  priority, className,
}: {
  priority: string | null | undefined;
  className?: string;
}) {
  const p: Priority = isPriority(priority) ? priority : "medium";
  const meta = PRIORITY_META[p];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide font-medium",
        meta.cls,
        className,
      )}
      data-testid={`badge-priority-${p}`}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}
