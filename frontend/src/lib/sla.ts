// SLA badge computation.
// slaBadgeFromServer consumes pre-computed server values (sla_days_remaining, sla_breached).
// computeSlaBadge is kept for backward compat but should not be used in new surfaces.

export interface SlaBadge {
  label: string;
  tone: "neutral" | "ok" | "warn" | "over";
}

/**
 * Build an SLA badge from server-supplied values.
 * Spec:
 *   null / no SLA     → "-"           neutral
 *   remaining > 1     → "X d left"    ok (green)
 *   remaining === 1   → "1 d left"    warn (amber)
 *   remaining ≤ 0     → "X d over"    over (red), where X = abs(remaining)
 */
export function slaBadgeFromServer(
  remaining: number | null | undefined,
  breached?: boolean | null,
): SlaBadge {
  if (remaining == null) return { label: "-", tone: "neutral" };
  // Breach is strictly < 0 working days remaining.
  // remaining === 0 means "due today" - warn amber, not red.
  if (breached || remaining < 0) {
    const over = Math.abs(remaining);
    return { label: `${over} d over`, tone: "over" };
  }
  if (remaining === 0) return { label: "0 d left", tone: "warn" };
  if (remaining === 1) return { label: "1 d left", tone: "warn" };
  return { label: `${remaining} d left`, tone: "ok" };
}

/** @deprecated Use slaBadgeFromServer with API-supplied values. */
export function computeSlaBadge(
  slaDays: number | null | undefined,
  enteredAt: string | null | undefined,
  warningPct = 80,
  now: Date = new Date(),
): SlaBadge {
  if (slaDays == null || slaDays <= 0 || !enteredAt) {
    return { label: "-", tone: "neutral" };
  }
  const entered = new Date(enteredAt);
  if (Number.isNaN(entered.getTime())) return { label: "-", tone: "neutral" };
  const MS_PER_DAY = 86_400_000;
  const elapsed = Math.floor((now.getTime() - entered.getTime()) / MS_PER_DAY);
  const remaining = slaDays - elapsed;
  if (remaining <= 0) return { label: `${Math.abs(remaining)} d over`, tone: "over" };
  if (remaining === 1) return { label: "1 d left", tone: "warn" };
  const warnAt = Math.ceil(slaDays * (1 - warningPct / 100));
  if (remaining <= warnAt) return { label: `${remaining} d left`, tone: "warn" };
  return { label: `${remaining} d left`, tone: "ok" };
}

export const SLA_TONE_CLASSES: Record<SlaBadge["tone"], string> = {
  neutral: "text-muted-foreground border-muted",
  ok: "text-emerald-700 border-emerald-300 bg-emerald-50",
  warn: "text-amber-700 border-amber-300 bg-amber-50",
  over: "text-red-700 border-red-300 bg-red-50",
};
