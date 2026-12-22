import { Gauge } from "lucide-react";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// AI Feature 5 — the complexity chip.
//
// Shown on the reviewer summary card and on every My Tasks row, so a reviewer
// can triage a queue without opening each document. The number behind it is
// DETERMINISTIC (services/ai/review-summary.ts computeComplexity) — it does not
// come from a model, and it does not change between two loads of an unchanged
// document. That is why it is safe to sort and plan by.
// ---------------------------------------------------------------------------

export type ComplexityRating = "low" | "medium" | "high";

const META: Record<ComplexityRating, { label: string; cls: string }> = {
  low: { label: "Low", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  medium: { label: "Medium", cls: "bg-amber-50 text-amber-800 border-amber-200" },
  high: { label: "High", cls: "bg-red-50 text-red-700 border-red-200" },
};

export function ComplexityBadge({
  rating, minutes, score, className,
}: {
  rating: string | null | undefined;
  minutes?: number | null;
  score?: number | null;
  className?: string;
}) {
  if (!rating || !(rating in META)) return null;
  const meta = META[rating as ComplexityRating];
  const title = [
    `Review complexity: ${meta.label}`,
    score != null ? `${score}/100` : null,
    minutes != null ? `about ${minutes} min` : null,
    "Computed from claims, markets, content type, review round, pre-check errors and product age.",
  ].filter(Boolean).join(" · ");

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium",
        meta.cls, className,
      )}
      title={title}
      data-testid={`complexity-${rating}`}
    >
      <Gauge className="h-3 w-3" />
      {meta.label}
      {minutes != null && <span className="opacity-70">~{minutes}m</span>}
    </span>
  );
}

export default ComplexityBadge;
