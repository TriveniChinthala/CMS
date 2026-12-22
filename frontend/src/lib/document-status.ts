// Compute the human-readable Status label from stage + transitions + approval
// code. Per locked decision #1 in services/document.ts, status is *derived*,
// never stored.

export interface MiniStage {
  id: number;
  order_index: number;
  issues_approval_code?: number | boolean;
}

export interface StatusInput {
  currentStage: MiniStage | null;
  allStages: MiniStage[];
  transitionCount: number;
  approvalCode: { code: string } | null;
  supersededAt?: string | null;
  documentStateSlug?: string | null;
}

export interface StatusBadge {
  label: "Draft" | "In Review" | "Approved" | "Superseded" | "In Workflow" | "Withdrawn";
  tone: "draft" | "review" | "approved" | "superseded" | "neutral" | "withdrawn";
}

export function computeStatus(input: StatusInput): StatusBadge {
  // CMS-115: withdrawn overrides every other derivation — a withdrawn
  // document is locked regardless of stage position or approval history.
  if (input.documentStateSlug === "withdrawn") return { label: "Withdrawn", tone: "withdrawn" };
  if (input.supersededAt) return { label: "Superseded", tone: "superseded" };
  if (input.approvalCode?.code) return { label: "Approved", tone: "approved" };
  const initial = [...input.allStages].sort((a, b) => a.order_index - b.order_index)[0];
  if (input.currentStage && initial && input.currentStage.id === initial.id && input.transitionCount === 0) {
    return { label: "Draft", tone: "draft" };
  }
  if (input.currentStage) return { label: "In Review", tone: "review" };
  return { label: "In Workflow", tone: "neutral" };
}

export const STATUS_TONE_CLASSES: Record<StatusBadge["tone"], string> = {
  draft: "bg-slate-100 text-slate-700 border-slate-300",
  review: "bg-indigo-50 text-indigo-700 border-indigo-300",
  approved: "bg-emerald-50 text-emerald-700 border-emerald-300",
  superseded: "bg-slate-100 text-slate-500 border-slate-300",
  neutral: "bg-muted text-muted-foreground border-muted",
  withdrawn: "bg-red-50 text-red-700 border-red-300",
};
