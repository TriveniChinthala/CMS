// Runtime UI constants for stage flags and transition action colors.
// Source of truth lives in the admin lifecycle designer (FLAG_DEFS in
// pages/admin/lifecycles/detail.tsx, EDGE_STYLE in lifecycles/Designer.tsx).
// Re-stated here so the documents UI doesn't import from /admin pages.

import {
  FileCheck, Scale, ShieldCheck, Stamp, CheckCircle2, Droplets, RotateCw,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface StageFlagDef {
  key: string;
  label: string;
  Icon: LucideIcon;
}

export const STAGE_FLAG_DEFS: StageFlagDef[] = [
  { key: "is_medical_review", label: "Medical Review", Icon: FileCheck },
  { key: "is_legal_review", label: "Legal Review", Icon: Scale },
  { key: "is_regulatory_review", label: "Regulatory Review", Icon: ShieldCheck },
  { key: "issues_approval_code", label: "Issues Approval Code", Icon: Stamp },
  { key: "requires_esignature", label: "Requires E-signature", Icon: CheckCircle2 },
  { key: "applies_watermark", label: "Applies Watermark", Icon: Droplets },
  { key: "triggers_re_review", label: "Triggers Re-review", Icon: RotateCw },
];

export type ActionType = "forward" | "send_back" | "withdraw" | "re_open" | "escalate" | "reject";

export const EDGE_STYLE: Record<ActionType, { color: string; label: string }> = {
  forward:   { color: "#030460", label: "Forward" },
  send_back: { color: "#E08E2A", label: "Send back" },
  withdraw:  { color: "#C0392B", label: "Withdraw" },
  re_open:   { color: "#8B5CF6", label: "Re-open" },
  escalate:  { color: "#F97316", label: "Escalate" },
  // A CRM email workflow decision: ends the review (documents have no reject transition).
  reject:    { color: "#B91C1C", label: "Reject" },
};
