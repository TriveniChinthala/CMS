import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/context/AuthContext";
import { useSalesforceConnection, isSalesforceConnected } from "@/hooks/use-salesforce-connection";
import { AlertTriangle, Archive, ArrowLeft, Award, Ban, Check, Copy, Lock, ChevronDown, ChevronRight, Download, Eye, FileSignature, Gavel, GitBranch, Globe2, GraduationCap, History as HistoryIcon, KeyRound, Mail, MessageSquare, Network, Paperclip, Pencil, Pill, RefreshCw, RotateCcw, Send, Shield, Sparkles, Tag, Trash2, Upload, User as UserIcon, XCircle } from "lucide-react";
import { AssetsTab } from "@/components/documents/AssetsTab";
import { StageStepperWithRejection } from "@/components/documents/StageStepper";
import { ClaimsTab } from "@/components/documents/ClaimsTab";
import { EmailBuilderTab } from "@/components/documents/EmailBuilderTab";
import { EmailSendPanel } from "@/components/documents/EmailSendPanel";
import { CommentsTab } from "@/components/documents/CommentsTab";
import { WhereUsedTab } from "@/components/documents/WhereUsedTab";
import { TranslationsTab } from "@/components/documents/TranslationsTab";
import MLRChecklistPanel from "@/components/mlr/MLRChecklistPanel";
import RegulatoryChecklist from "@/components/RegulatoryChecklist";
import { ContentReuseCard } from "@/components/documents/ContentReuseCard";
// Roadmap #22 — which Prescribing Information this document relies on.
import { DocumentPiLinkCard } from "@/components/documents/DocumentPiLinkCard";
import { DocumentIsiLinkCard } from "@/components/documents/DocumentIsiLinkCard";
// Roadmap #21 — copy this document with a reason (localize / repurpose).
import CopyDocumentDialog from "@/components/documents/CopyDocumentDialog";
import MLRComplianceGate from "@/components/mlr/MLRComplianceGate";
import { apiFetch, apiPatch } from "@/lib/api";
import {
  Select, SelectContent, SelectItem, SelectTrigger,
} from "@/components/ui/select";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChainOfCustody } from "@/components/ChainOfCustody";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { slaBadgeFromServer, SLA_TONE_CLASSES } from "@/lib/sla";
import { computeStatus, STATUS_TONE_CLASSES } from "@/lib/document-status";
import { EDGE_STYLE, type ActionType } from "@/lib/document-stage";
import { cn, formatAuditTimestamp } from "@/lib/utils";
import { VersionHistoryTab } from "@/components/documents/VersionHistoryTab";
import { TransitionConfirmDialog, type TransitionConfirmInput } from "@/components/documents/TransitionConfirmDialog";
import { useCrmEmailFeature } from "@/lib/crm-email-feature";
import { AvailableTransitionsRail, transitionPickInput, type AvailableTransitionRow } from "@/components/documents/AvailableTransitionsRail";
import { EmergencyBypassDialog } from "@/components/documents/EmergencyBypassDialog";
import { AmendmentDialog, CompleteAmendmentDialog } from "@/components/documents/AmendmentDialog";
import { PriorityBadge, PRIORITIES, PRIORITY_META, type Priority } from "@/components/documents/PriorityBadge";
import { CartToggleButton } from "@/components/cart/CartToggleButton";
import { RiskScorePanel } from "@/components/documents/RiskBadge";
import { SlaPredictionPanel } from "@/components/documents/SlaPredictionPanel";
import InlineTermTeacher from "@/components/ai/InlineTermTeacher";
import PreReviewPanel from "@/components/ai/PreReviewPanel";
import DocumentChat from "@/components/ai/DocumentChat";
import ReviewSummary from "@/components/ai/ReviewSummary";
import { FairBalanceDialog, type FairBalanceViolation } from "@/components/documents/FairBalanceDialog";
import { ContentIncompleteDialog, type ContentIncompleteDetails } from "@/components/documents/ContentIncompleteDialog";
import { DisableDocumentConfirm } from "@/components/documents/DisableDocumentConfirm";
import { DocumentBindersCard } from "@/components/documents/DocumentBindersCard";
import { DocumentCanvaCard } from "@/components/canva/DocumentCanvaCard";
import { PublishDialog } from "@/components/publishing/PublishDialog";
import { RecallDialog } from "@/components/publishing/RecallDialog";
import { PublicationsTab } from "@/components/documents/PublicationsTab";
import AiHistoryTab from "@/components/documents/AiHistoryTab";
import ClassificationControl from "@/components/documents/ClassificationBadge";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DOC_FEATURE, menuItemShown } from "@/lib/tenantMenu";
import { Badge } from "@/components/ui/badge";
import {
  RELATIONAL_PICKER_TYPES,
  RelationalReferenceFields,
  numericPickerValue,
} from "@/components/documents/RelationalReferenceFields";

// ---------------------------------------------------------------------------
// Inline Access Log tab - visible only to document creator (Initiator)
// ---------------------------------------------------------------------------
interface AccessLogRow {
  id: number;
  requester_id: number;
  requester_name: string;
  requester_email: string;
  requester_role: string | null;
  reason: string;
  status: "pending" | "approved" | "denied";
  denial_reason: string | null;
  approved_at: string | null;
  expires_at: string | null;
  created_at: string;
  approver_name: string | null;
  /** CMS-74: which file this request covers. NULL = legacy document-wide
   *  request that pre-dates per-asset scoping. */
  asset_id: number | null;
  asset_file_name: string | null;
}

// Tabs that open a gated feature. A gated tab named in ?tab= falls back to Details.
const GATED_TABS: Record<string, string> = {
  "mlr-checklist": DOC_FEATURE.mlrChecklist,
  regulatory: DOC_FEATURE.regulatory,
  "ai-pre-review": DOC_FEATURE.aiReview,
  "ai-history": DOC_FEATURE.aiReview,
  design: DOC_FEATURE.design,
  "email-builder": DOC_FEATURE.emailBuilder,
  translations: DOC_FEATURE.translations,
  "chain-of-custody": DOC_FEATURE.chainOfCustody,
  publications: DOC_FEATURE.publishing,
};

function MaybeTermTeacher({ enabled, children, ...props }: { enabled: boolean } & React.ComponentProps<typeof InlineTermTeacher>) {
  return enabled ? <InlineTermTeacher {...props}>{children}</InlineTermTeacher> : <>{children}</>;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtExpDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function StatusBadge({ row }: { row: AccessLogRow }) {
  const expired = row.status === "approved" && row.expires_at && new Date(row.expires_at) < new Date();
  if (expired) {
    return <Badge variant="secondary" className="text-[10px]">Expired</Badge>;
  }
  if (row.status === "approved") {
    return <Badge variant="default" className="bg-emerald-600 text-[10px]">Approved</Badge>;
  }
  if (row.status === "denied") {
    return <Badge variant="destructive" className="text-[10px]">Denied</Badge>;
  }
  return <Badge variant="secondary" className="text-[10px]">Pending</Badge>;
}

function AccessLogTab({ documentId, isWithdrawn = false }: { documentId: number; isWithdrawn?: boolean }) {
  const logQ = useQuery({
    queryKey: ["access-log", documentId],
    queryFn: () => apiFetch<AccessLogRow[]>(`/api/download-requests/access-log/${documentId}`),
  });
  const qc = useQueryClient();

  const approveMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/download-requests/${id}/approve`, { method: "PATCH" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["access-log", documentId] }),
  });
  const denyMut = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      apiFetch(`/api/download-requests/${id}/deny`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ denial_reason: reason }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["access-log", documentId] }),
  });

  const [denyForm, setDenyForm] = useState<{ id: number; reason: string } | null>(null);

  if (logQ.isLoading) {
    return <div className="py-8 text-center text-sm text-muted-foreground">Loading access log…</div>;
  }
  if (logQ.isError) {
    return <div className="py-8 text-center text-sm text-destructive">Failed to load access log.</div>;
  }
  const rows = logQ.data ?? [];
  if (rows.length === 0) {
    return (
      <div className="py-12 text-center">
        <KeyRound className="h-8 w-8 mx-auto text-muted-foreground/50 mb-3" />
        <p className="text-sm text-muted-foreground">No download access requests yet.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground mb-3">
        All source-file access requests for this document. Approved access expires after 24 hours.
      </p>
      {rows.map((row) => (
        <div
          key={row.id}
          className="rounded-lg border border-border bg-card p-3 flex flex-col sm:flex-row sm:items-start gap-3"
        >
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-medium text-sm">{row.requester_name}</span>
              {row.requester_role && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
                  {row.requester_role}
                </span>
              )}
              <span className="text-xs text-muted-foreground">{row.requester_email}</span>
              <StatusBadge row={row} />
            </div>
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">File:</span>{" "}
              {row.asset_file_name ?? "All source files (legacy request, pre-dates per-file access)"}
            </p>
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Reason:</span> {row.reason}
            </p>
            {row.denial_reason && (
              <p className="text-xs text-rose-700">
                <span className="font-medium">Denial reason:</span> {row.denial_reason}
              </p>
            )}
            <p className="text-[11px] text-muted-foreground">
              Requested: {fmtDate(row.created_at)}
              {row.approved_at && ` · Approved: ${fmtDate(row.approved_at)}`}
              {row.expires_at && ` · Expires: ${fmtDate(row.expires_at)}`}
              {row.approver_name && ` · By: ${row.approver_name}`}
            </p>
          </div>
          {row.status === "pending" && !isWithdrawn && (
            <div className="flex gap-2 flex-shrink-0">
              {denyForm?.id === row.id ? (
                <div className="space-y-1 min-w-[220px]">
                  <textarea
                    className="w-full rounded border border-border bg-background px-2 py-1 text-xs resize-none focus:outline-none focus:ring-1 focus:ring-ring"
                    rows={2}
                    placeholder="Denial reason (required)…"
                    value={denyForm.reason}
                    onChange={(e) => setDenyForm({ ...denyForm, reason: e.target.value })}
                  />
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        if (denyForm.reason.trim()) {
                          denyMut.mutate({ id: row.id, reason: denyForm.reason.trim() });
                          setDenyForm(null);
                        }
                      }}
                      className="px-2 py-1 rounded text-[11px] bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                      disabled={denyMut.isPending || !denyForm.reason.trim()}
                    >
                      Confirm Deny
                    </button>
                    <button
                      type="button"
                      onClick={() => setDenyForm(null)}
                      className="px-2 py-1 rounded text-[11px] border hover:bg-muted"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => approveMut.mutate(row.id)}
                    disabled={approveMut.isPending}
                    className="px-3 py-1.5 rounded text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => setDenyForm({ id: row.id, reason: "" })}
                    className="px-3 py-1.5 rounded text-xs font-medium border border-rose-300 text-rose-700 hover:bg-rose-50"
                  >
                    Deny
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

interface PickerOption { value: string | number; label: string; extra?: Record<string, unknown> }
interface FieldDef {
  id: number; name: string; slug: string; field_type: string;
  required: boolean; order_index: number;
  config: Record<string, unknown>;
  options?: PickerOption[];
}
interface SchemaResp { object_type: { id: number; name: string; slug: string; id_prefix: string }; fields: FieldDef[] }

interface Stage {
  id: number; name: string; slug: string; order_index: number; color: string | null;
  owner_role_id: number | null; sla_days: number | null;
  is_medical_review: number; is_legal_review: number; is_regulatory_review: number;
  issues_approval_code: number; requires_esignature: number; applies_watermark: number; triggers_re_review: number;
  [k: string]: unknown;
}

interface OpenAmendment {
  id: number;
  amendment_type: string;
  reason: string;
  requires_full_review: boolean;
  requested_by: number;
  requested_at: string;
  previous_approval_code: string | null;
  child_document_id: number | null;
  /** data_json of the version the amendment started from — drives the diff view. */
  base_data: Record<string, unknown> | null;
}

interface LegalHoldInfo {
  id: number;
  name: string;
  reason: string;
  placed_at: string | null;
  placed_by_name: string | null;
}

interface ParallelReviewAssignment {
  assignment_id: number;
  role_id: number;
  role: string;
  status: "pending" | "approved" | "rejected" | "waived";
  reviewer_user_id: number | null;
  reviewer: string | null;
  decided_at: string | null;
  comment: string | null;
  sla_due_at: string | null;
  is_mandatory: boolean;
}

interface ParallelReviewStatus {
  is_parallel: true;
  stage_id: number;
  round: number;
  required: number;
  assignments: ParallelReviewAssignment[];
  decided_count: number;
  pending_count: number;
  all_decided: boolean;
  can_advance: boolean;
  has_rejection: boolean;
}

interface DocDetail {
  document: {
    id: number; document_number: string; title: string; object_type_id: number;
    lifecycle_id: number; current_stage_id: number; current_version_id: number | null;
    created_by: number; created_at: string;
    brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null;
    target_country: string | null;
    division_id?: number | null;
    document_type_id?: number | null;
    content_type?: "promotional" | "non_promotional";
    is_training?: boolean | number;
    training_type?: string | null;
    needs_re_review?: number;
    re_review_reason?: string | null;
    // Roadmap #22 — the PI this material relies on, and (when a PI change
    // flagged it) when that happened.
    pi_document_id?: number | null;
    needs_pi_rereview_since?: string | null;
    is_locked?: boolean;
    // Step 16: expiry
    expires_at?: string | null;
    approved_at?: string | null;
    // Per-person assignment
    assigned_user_id?: number | null;
    assigned_user_name?: string | null;
    // Step 17: family versioning
    parent_document_id?: number | null;
    version_number?: number;
    restart_reason?: string | null;
    superseded_at?: string | null;
    // CMS-79: one-way, set on first exit from the initial (Draft) stage.
    assets_locked?: number;
    // CMS-87: tenant-admin visibility toggle, independent of stage/workflow.
    is_disabled?: number;
    // Migration 051 — task priority.
    priority?: string;
  };
  currentVersion: {
    id: number; version_number: number; data: Record<string, unknown>;
    major_version?: number; minor_version?: number;
    version_status?: "draft" | "steady_state"; version_label?: string;
  } | null;
  effectiveVersion?: { id: number; version_label: string; created_at: string } | null;
  workingVersion?: { id: number; version_label: string; created_at: string } | null;
  currentStage: Stage | null;
  canEdit: boolean;
  canAnnotate?: boolean;
  // F1: server-set flag - external designer receiving a metadata-stripped payload.
  restricted?: boolean;
  isLocked?: boolean;
  viaAdminBypass?: boolean;
  // Step 27: server-resolved document-type denorm for the Details tab.
  documentType?: {
    id: number; type_code: string; type_label: string;
    description: string | null; category: string | null;
  } | null;
  // Step 16: expiry
  workingDaysRemaining?: number | null;
  expiryCalendarName?: string | null;
  expiryHolidayCount?: number | null;
  slaDaysRemaining?: number | null;
  slaBreached?: boolean;
  // Migration 048 — parallel multi-reviewer gate. Null unless the document is
  // sitting at a stage with parallel_approvers_required > 1.
  parallel_review?: ParallelReviewStatus | null;
  // Active legal hold covering this document, if any. Freezes every action.
  legal_hold?: LegalHoldInfo | null;
  // Migration 049 — open amendment, if any.
  open_amendment?: OpenAmendment | null;
  // CMS-141: true iff the transition onto the current stage was a send-back.
  wasSentBack?: boolean;
}

interface RelatedData {
  brand_name: string | null;
  molecule_name: string | null;
  therapy_area_name: string | null;
  sku: {
    id: number; code: string; label: string;
    strength: string | null; dosage_form: string | null; pack_size: string | null;
  } | null;
  skus: Array<{
    id: number; code: string; label: string;
    strength: string | null; dosage_form: string | null; pack_size: string | null;
  }>;
  country_code: string | null;
  country_name: string | null;
  owner_role_name: string | null;
  current_stage: Stage | null;
  document_state: { id: number; name: string; slug: string; color: string | null } | null;
  lifecycle: { id: number; name: string } | null;
  object_type: { id: number; name: string; slug: string; id_prefix: string } | null;
  creator_name: string | null;
  stages: Stage[];
  stages_visited: number[];
  stages_rejected_from?: number[];
  stage_entered_at: Record<number, string>;
  approval_code: { code: string; issued_at: string; expiry_date: string | null } | null;
}

interface HistoryEntry {
  id: number; from_stage_id: number; to_stage_id: number; from_stage_name: string; to_stage_name: string;
  action_label: string; performed_by_name: string; performed_at: string; comment: string | null;
  approval_code: string | null;
  performed_via_delegation_id: number | null;
  acting_for_name: string | null;
  assigned_to_name: string | null;
  // Migration 048 — set when the row is one reviewer's sub-decision at a
  // parallel stage rather than a stage move (from_stage == to_stage).
  parallel_assignment_id?: number | null;
  // Migration 049 — tenant-admin forced transition.
  is_emergency_bypass?: boolean;
  bypass_reason?: string | null;
}

// CMS-83: system_audit_log rows for this document's asset upload/delete/
// download and download-request create/approve/deny events. row_hash proves
// the row hasn't been altered since it was written (21 CFR Part 11 tamper
// evidence) -- see services/audit.ts.
interface AuditLogEntry {
  id: number;
  actor_id: number | null;
  actor_type: "user" | "admin" | "anonymous";
  action: string;
  target_type: string | null;
  target_id: number | null;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
  row_hash: string | null;
  actor_name: string | null;
}

interface ESignature {
  id: number; signer_name_snapshot: string; signer_email_snapshot: string;
  meaning: string; statement_text: string; binding_hash: string; intent: string;
  ip_address: string | null; user_agent: string | null; signed_at: string;
}

function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function DetailErrorView({ error }: { error: Error & { status?: number; code?: string } }) {
  if (error.status === 403 && error.code === "withdrawn") {
    return (
      <div className="p-8 max-w-2xl">
        <Card className="p-6 space-y-3">
          <h2 className="text-lg font-semibold">Document withdrawn</h2>
          <p className="text-sm text-muted-foreground">
            This document has been withdrawn and is locked.
          </p>
          <div className="flex gap-2 pt-2">
            <Link to="/app/documents" className="px-3 py-1.5 rounded-md border text-sm hover:bg-accent">
              Back to Documents
            </Link>
          </div>
        </Card>
      </div>
    );
  }
  if (error.status === 403) {
    // Most common path here: user just submitted a transition that moved the doc
    // to a stage where their role has no `view` grant (sparse permissions working
    // as designed). Render a friendly handoff instead of bare "Error: forbidden".
    return (
      <div className="p-8 max-w-2xl">
        <Card className="p-6 space-y-3">
          <h2 className="text-lg font-semibold">Document handed off</h2>
          <p className="text-sm text-muted-foreground">
            This document has moved to a stage where your role no longer has view access.
            That's expected when you complete a transition that hands the document to a different review team.
          </p>
          <div className="flex gap-2 pt-2">
            <Link to="/app/my-tasks" className="px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-sm hover:bg-primary/90">
              Go to My Tasks
            </Link>
            <Link to="/app/documents" className="px-3 py-1.5 rounded-md border text-sm hover:bg-accent">
              Back to Documents
            </Link>
          </div>
        </Card>
      </div>
    );
  }
  return <div className="p-8 text-red-600">Error: {error.message}</div>;
}

export default function DocumentDetail() {
  const { id } = useParams<{ id: string }>();
  const docId = Number(id);
  const { user, tenant, userType } = useAuth();
  // Features this page has that prod's document page did not: shown only when
  // switched on for the tenant (Platform Admin > Edit Tenant > Menu items).
  const on = (key: string) => menuItemShown(key, tenant?.enabled_menu_items);
  // CMS-87: only a tenant admin may toggle a document's disabled state.
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  // Recall is narrower than publish: it declares that something already in
  // market is a problem. Mirrors RECALL_ROLE_SLUGS in
  // services/publishing/recall-engine.ts, which the server re-checks — this is
  // only about not offering a button that will 403.
  const canRecall = isTenantAdmin || (user?.roles ?? []).includes("compliance-officer");
  const crmQ = useSalesforceConnection(isTenantAdmin);
  const crmConnected = isSalesforceConnected(crmQ.data);
  const crmEmailOn = useCrmEmailFeature();
  const complianceFrameworks = (tenant?.tagline ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  const navigate = useNavigate();
  const [pendingTransition, setPendingTransition] = useState<TransitionConfirmInput | null>(null);
  const [fbViolations, setFbViolations] = useState<FairBalanceViolation[] | null>(null);
  // Step 21: pre-transition content-gate dialog state + active tab control.
  const [contentIncomplete, setContentIncomplete] = useState<ContentIncompleteDetails | null>(null);
  // Step 17: restart workflow modal
  const [showRestartModal, setShowRestartModal] = useState(false);
  // Migration 049 — emergency bypass + amendment modals.
  const [showBypassModal, setShowBypassModal] = useState(false);
  const [showAmendModal, setShowAmendModal] = useState(false);
  const [showCompleteAmendModal, setShowCompleteAmendModal] = useState(false);
  // Roadmap #80 — SCORM export. The package is built on demand and streamed
  // back as a ZIP, so this is a plain fetch + object-URL download rather than a
  // react-query mutation: there is no cache to invalidate and no state to keep.
  const [scormBusy, setScormBusy] = useState(false);
  // Deep-link support: ?tab=assets lands directly on a given tab (e.g. the
  // duplicate modal's "Open existing" action). Read once on mount.
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<string>(searchParams.get("tab") ?? "details");
  const shownTab = GATED_TABS[activeTab] && !on(GATED_TABS[activeTab]) ? "details" : activeTab;
  const [assetCount, setAssetCount] = useState<number | null>(null);
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false);
  // Roadmap #21 — Document Copy with Reason.
  const [showCopyModal, setShowCopyModal] = useState(false);
  // Publishing (migration 091).
  const [showPublishDialog, setShowPublishDialog] = useState(false);
  const [showRecallDialog, setShowRecallDialog] = useState(false);
  const qc = useQueryClient();

  const detailQ = useQuery({
    queryKey: ["document", docId],
    queryFn: () => apiFetch<DocDetail>(`/api/documents/${docId}`),
    enabled: Number.isFinite(docId),
  });
  // CMS-87: tenant-admin visibility toggle, independent of stage/workflow.
  const disableStatusMut = useMutation({
    mutationFn: (is_disabled: boolean) => apiPatch(`/api/documents/${docId}/disable-status`, { is_disabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["document", docId] }),
  });
  const relatedQ = useQuery({
    queryKey: ["document", docId, "related"],
    queryFn: () => apiFetch<RelatedData>(`/api/documents/${docId}/related-data`),
    enabled: Number.isFinite(docId),
  });
  const historyQ = useQuery({
    queryKey: ["document", docId, "history"],
    queryFn: () => apiFetch<HistoryEntry[]>(`/api/documents/${docId}/history`),
    enabled: Number.isFinite(docId),
  });
  const auditLogQ = useQuery({
    queryKey: ["document", docId, "audit-log"],
    queryFn: () => apiFetch<AuditLogEntry[]>(`/api/documents/${docId}/audit-log`),
    enabled: Number.isFinite(docId),
  });
  const esigQ = useQuery({
    queryKey: ["document", docId, "esignatures"],
    queryFn: () => apiFetch<ESignature[]>(`/api/documents/${docId}/esignatures`),
    enabled: Number.isFinite(docId),
  });
  const transitionsQ = useQuery({
    queryKey: ["document", docId, "available-transitions"],
    queryFn: () => apiFetch<AvailableTransitionRow[]>(`/api/documents/${docId}/available-transitions`),
    enabled: Number.isFinite(docId),
  });
  /**
   * Just the COUNT, for the tab badge and for whether the tab exists at all.
   * The tab's own component fetches the full summary when it mounts; loading
   * the whole publication history on every document view to render a number
   * would be the wrong trade on a page that already makes a dozen requests.
   */
  const publicationsQ = useQuery({
    queryKey: ["publications", docId],
    queryFn: () => apiFetch<{ publications: unknown[] }>(`/api/documents/${docId}/publications`),
    enabled: Number.isFinite(docId),
  });
  const publicationCount = publicationsQ.data?.publications.length ?? 0;
  const schemaQ = useQuery({
    queryKey: ["object-type-schema", detailQ.data?.document.object_type_id],
    queryFn: () => apiFetch<SchemaResp>(`/api/object-types/${detailQ.data!.document.object_type_id}/schema`),
    enabled: !!detailQ.data?.document.object_type_id,
  });

  const status = useMemo(() => computeStatus({
    currentStage: detailQ.data?.currentStage ?? null,
    allStages: relatedQ.data?.stages ?? [],
    transitionCount: historyQ.data?.length ?? 0,
    approvalCode: relatedQ.data?.approval_code ?? null,
    supersededAt: detailQ.data?.document.superseded_at ?? null,
    documentStateSlug: relatedQ.data?.document_state?.slug ?? null,
  }), [detailQ.data, relatedQ.data, historyQ.data]);

  // CMS-164: content-gate check (asset/claim requirements) previously only
  // ran server-side after the user filled in the confirm dialog and clicked
  // Confirm Transition — so an incomplete Draft looked like it worked right
  // up until that last click. Precheck the instant a transition button is
  // clicked and, if incomplete, show Content Incomplete directly instead of
  // ever opening the confirm dialog. Fails open on a precheck error (network
  // hiccup, etc.) — performTransition still enforces this for real on
  // Confirm either way, so a precheck hiccup should never block a
  // legitimate transition.
  async function handlePickTransition(input: TransitionConfirmInput) {
    try {
      const gate = await apiFetch<{
        missing_assets: boolean; missing_claims: boolean;
        mlr_unchecked?: { area: string; unchecked: number }[];
      }>(
        `/api/documents/${docId}/transition-precheck?transition_id=${input.transitionId}`,
      );
      if (gate.missing_assets || gate.missing_claims || gate.mlr_unchecked?.length) {
        setContentIncomplete({
          missing_assets: gate.missing_assets,
          missing_claims: gate.missing_claims,
          mlr_unchecked: gate.mlr_unchecked,
          destination_stage_name: input.toStageName,
          document_number: detailQ.data?.document.document_number ?? "",
          document_type_label: detailQ.data?.documentType?.type_label ?? null,
        });
        return;
      }
    } catch {
      // fail open — see comment above
    }
    setPendingTransition({
      ...input,
      isParallelStage: !!detailQ.data?.parallel_review?.is_parallel,
    });
  }

  // ?start=review (after an Approved Email is submitted): open the review document's one first step at once, with the
  // same precheck and confirm dialog as its button, so the author does not have to find "Submit for …" on the page.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || searchParams.get("start") !== "review" || !transitionsQ.data || !relatedQ.data) return;
    autoStarted.current = true;
    const next = new URLSearchParams(searchParams);
    next.delete("start");
    setSearchParams(next, { replace: true });
    const forward = transitionsQ.data.filter((r) => r.transition.action_type === "forward" && !r.disabledReason);
    if (forward.length !== 1) return;
    const stages = (relatedQ.data.stages ?? []) as Array<{ id: number }>;
    void handlePickTransition(transitionPickInput(forward[0]!, stages.find((st) => st.id === forward[0]!.transition.to_stage_id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, transitionsQ.data, relatedQ.data]);

  if (detailQ.isLoading || relatedQ.isLoading) {
    return <div className="p-8 text-muted-foreground">Loading document…</div>;
  }
  if (detailQ.error) {
    return <DetailErrorView error={detailQ.error as Error & { status?: number; code?: string }} />;
  }
  // F1: External Designer restricted view - server stripped all metadata, so
  // render a minimal page: title, stage, assets (with annotations via the
  // preview modal, watermarked). The related-data query 403s for these users,
  // so this branch must run before the relatedQ.data requirement below.
  if (detailQ.data?.restricted) {
    const rdoc = detailQ.data.document;
    return (
      <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto">
        <Link to="/app/my-tasks" className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-3">
          <ArrowLeft className="h-3.5 w-3.5" /> My Tasks
        </Link>
        <div className="flex items-start justify-between gap-4 mb-6">
          <div>
            <p className="text-xs font-mono text-muted-foreground">{rdoc.document_number}</p>
            <h1 className="text-2xl font-semibold mt-0.5" data-testid="text-doc-title">{rdoc.title}</h1>
            {detailQ.data.currentStage && (
              <span
                className="inline-flex items-center gap-1.5 mt-2 px-2 py-0.5 rounded-full text-xs font-medium border"
                style={{ borderColor: detailQ.data.currentStage.color ?? undefined, color: detailQ.data.currentStage.color ?? undefined }}
              >
                {detailQ.data.currentStage.name}
              </span>
            )}
          </div>
        </div>
        <Card className="p-4 mb-6 bg-muted/40">
          <p className="text-sm text-muted-foreground">
            You have design access to this document. Document metadata is not visible to external designers.
          </p>
        </Card>
        {/* Mobile actions — shown above tabs on narrow screens */}
        <div className="lg:hidden">
          <AvailableTransitionsRail
            transitions={transitionsQ.data ?? []}
            allStages={[]}
            onPick={handlePickTransition}
          />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_280px] gap-6 items-start">
          <div className="min-w-0">
            <AssetsTab
              documentId={rdoc.id}
              documentNumber={rdoc.document_number}
              canEdit={detailQ.data.canEdit && !detailQ.data.isLocked}
              isLocked={!!detailQ.data.isLocked}
              assetsLocked={rdoc.assets_locked === 1}
              isDesigner
              watermarkPreviews
            />
          </div>
          {/* Desktop rail — sticky so it stays visible while scrolling assets */}
          <div className="hidden lg:block">
            <AvailableTransitionsRail
              transitions={transitionsQ.data ?? []}
              allStages={[]}
              onPick={handlePickTransition}
            />
          </div>
        </div>
        <TransitionConfirmDialog
          open={pendingTransition !== null}
          onOpenChange={(o) => { if (!o) setPendingTransition(null); }}
          documentId={rdoc.id}
          documentNumber={rdoc.document_number}
          documentTitle={rdoc.title}
          versionNumber={1}
          signerName={user?.name ?? user?.email ?? ""}
          signerEmail={user?.email ?? ""}
          input={pendingTransition}
          onPreTransitionValidation={(d) => setContentIncomplete(d)}
        />
        <ContentIncompleteDialog
          open={contentIncomplete !== null}
          onOpenChange={(o) => { if (!o) setContentIncomplete(null); }}
          details={contentIncomplete}
          onGoToAssets={() => setContentIncomplete(null)}
          onGoToClaims={() => setContentIncomplete(null)}
        />
      </div>
    );
  }

  if (!detailQ.data || !relatedQ.data) return <div className="p-8">Not found.</div>;

  const doc = detailQ.data.document;
  const sla = slaBadgeFromServer(detailQ.data.slaDaysRemaining, detailQ.data.slaBreached);
  // CMS-115: distinct from isLocked (which also fires for the Final-Approval
  // content lock) — these gates are withdrawn-specific, not general-lock.
  const isWithdrawn = relatedQ.data.document_state?.slug === "withdrawn";
  const canOpenDistribution =
    isTenantAdmin &&
    crmConnected &&
    !isWithdrawn &&
    doc.is_disabled !== 1 &&
    Boolean(doc.approved_at) &&
    !doc.superseded_at &&
    detailQ.data.currentStage?.issues_approval_code === 1;

  // Roadmap #80 — the same "approved and still current" state, without the
  // tenant-admin requirement. See the button for why.
  // An Approved Email's review document: it reaches Salesforce through CRM Publishing -> Email, never as a CLM
  // document (email documents are not CLM-distributable) nor through the generic Publish channels.
  const isCrmEmailDocument = crmEmailOn && detailQ.data.documentType?.type_code === "email";
  const isScormExportable =
    !isWithdrawn &&
    doc.is_disabled !== 1 &&
    Boolean(doc.approved_at) &&
    !doc.superseded_at &&
    detailQ.data.currentStage?.issues_approval_code === 1;

  /**
   * Fetch the SCORM package and hand it to the browser as a download.
   *
   * The error path reads the server's JSON `error` code and says what it means,
   * because the two interesting refusals are actionable and genuinely different
   * things: WATERMARK_PENDING is "wait, it is still rendering", NO_ASSET is "no
   * file has been uploaded". "Export failed" would leave the user with no idea
   * which.
   */
  const downloadScormPackage = async () => {
    setScormBusy(true);
    try {
      const res = await fetch(`/api/documents/${docId}/scorm-package`, {
        credentials: "include",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        const message =
          body.error === "WATERMARK_PENDING"
            ? "The approved watermark is still being generated. Try again in a moment."
            : body.error === "NO_ASSET"
              ? "This document has no uploaded file to package."
              : body.error === "FILE_MISSING"
                ? "The approved file could not be read from storage."
                : body.error === "DOCUMENT_NOT_APPROVED"
                  ? "Only approved documents can be exported to an LMS."
                  : "Could not build the SCORM package.";
        window.alert(message);
        return;
      }
      const blob = await res.blob();
      // Prefer the server's Content-Disposition filename; it is already
      // sanitised there (see scormPackageFileName).
      const disposition = res.headers.get("content-disposition") ?? "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = match?.[1] ?? `document-${docId}-scorm12.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      window.alert("Could not build the SCORM package.");
    } finally {
      setScormBusy(false);
    }
  };

  // Legal hold freezes the whole document — every write affordance below is
  // gated on this, and the server refuses independently (423) if one slips.
  const legalHold = detailQ.data.legal_hold ?? null;
  // Migration 049 — an open MINOR amendment unlocks the document for editing.
  // A full-review amendment runs on a child document and unlocks nothing here.
  const openAmendment = detailQ.data.open_amendment ?? null;

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
      {/* -ml-2 pl-2 + min-h-11: a real 44px tap target on a phone without the
          label visually shifting away from the page's left edge. `w-fit` keeps
          the hit area on the words rather than the whole row. */}
      <Link
        to="/app/documents"
        className="-ml-2 mb-2 flex w-fit min-h-11 items-center gap-1 rounded-md pl-2 pr-3 text-sm text-muted-foreground hover:text-foreground sm:mb-3 sm:min-h-0 sm:ml-0 sm:pl-0"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Documents
      </Link>

      {legalHold && <LegalHoldBanner hold={legalHold} />}

      {/* M9 — an archived (is_disabled) document. Only a tenant admin can open
          one at all; say so before they act on it. */}
      {doc.is_disabled === 1 && (
        <div
          className="mb-4 flex items-start gap-2 rounded-md border border-zinc-300 bg-zinc-50 px-3 py-2 text-sm text-zinc-800"
          role="status"
          data-testid="banner-archived"
        >
          <Archive className="h-4 w-4 mt-0.5 shrink-0" aria-hidden />
          <div>
            <span className="font-semibold">Archived.</span>{" "}
            This document is hidden from the default Documents list, search and every non-admin user.
            {isTenantAdmin && !isWithdrawn && " Use Enable Document to restore it."}
          </div>
        </div>
      )}

      {openAmendment && on(DOC_FEATURE.amendments) && (
        <AmendmentBanner
          amendment={openAmendment}
          currentData={(detailQ.data.currentVersion?.data ?? {}) as Record<string, unknown>}
          onComplete={() => setShowCompleteAmendModal(true)}
        />
      )}

      {/* Header */}
      <div className="mb-6 space-y-3">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          {/* min-w-0 so the title column can shrink instead of forcing the row
              wider than the phone; the actions column below is the only thing
              that may keep its intrinsic width. */}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
              <h1 className="font-mono text-lg sm:text-xl font-semibold break-all sm:break-normal">{doc.document_number}</h1>
              <span className={cn("inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border", STATUS_TONE_CLASSES[status.tone])}>
                {status.label}
              </span>
              {on(DOC_FEATURE.priority) && (
                <PriorityPicker
                  documentId={docId}
                  priority={doc.priority ?? "medium"}
                  disabled={!!legalHold || isWithdrawn}
                />
              )}
              {/* Personal cart (Veeva "Doc Info" +/−). Private to the viewer and
                  grants nothing, so it is offered regardless of workflow state. */}
              {on(DOC_FEATURE.cart) && <CartToggleButton documentId={docId} variant="labelled" />}
              {detailQ.data.currentVersion?.version_label && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-mono font-medium border",
                    detailQ.data.currentVersion.version_status === "steady_state"
                      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                      : "bg-slate-50 text-slate-600 border-slate-200",
                  )}
                  title={detailQ.data.currentVersion.version_status === "steady_state"
                    ? "Steady-State (approved) version"
                    : "Working draft version"}
                  data-testid="badge-doc-version"
                >
                  v{detailQ.data.currentVersion.version_label}
                  <span className="font-sans">
                    {detailQ.data.currentVersion.version_status === "steady_state" ? "Steady-State" : "Draft"}
                  </span>
                </span>
              )}
              {detailQ.data.viaAdminBypass && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200"
                      data-testid="badge-admin-view"
                    >
                      <Shield className="h-3 w-3" /> Admin View
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    You're viewing this document via Tenant Admin oversight. Your role would normally not have access at this stage.
                  </TooltipContent>
                </Tooltip>
              )}
              {doc.is_disabled === 1 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200"
                      data-testid="badge-disabled"
                    >
                      <Archive className="h-3 w-3" /> Archived
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    A tenant admin archived (disabled) this document. It's hidden from every other user, independent of its stage or workflow.
                  </TooltipContent>
                </Tooltip>
              )}
              {doc.assigned_user_name && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-sky-50 text-sky-700 border border-sky-200"
                  data-testid="badge-assigned-to"
                >
                  <UserIcon className="h-3 w-3" /> Assigned to {doc.assigned_user_name}
                </span>
              )}
              {Boolean(doc.is_training) ? (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200"
                  data-testid="badge-is-training"
                >
                  Training · {doc.training_type || "General"}
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-purple-50 text-purple-700 border border-purple-200 capitalize"
                  data-testid="badge-content-type"
                >
                  {doc.content_type ?? "Promotional"}
                </span>
              )}
            </div>
            <p className="text-lg mt-1">{doc.title}</p>
            {/* Secondary metadata - one compact, wrapping chip row */}
            <div className="flex flex-wrap items-center gap-2 mt-2">
              {relatedQ.data.brand_name && (
                <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-muted">
                  <Tag className="h-3 w-3" /> {relatedQ.data.brand_name}
                </span>
              )}
              {relatedQ.data.molecule_name && (
                <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-muted">
                  <Pill className="h-3 w-3" /> {relatedQ.data.molecule_name}
                </span>
              )}
              {relatedQ.data.therapy_area_name && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-muted">{relatedQ.data.therapy_area_name}</span>
              )}
              {(relatedQ.data.skus ?? []).map((s) => (
                <span
                  key={s.id}
                  className="text-xs px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-mono"
                  title={s.label}
                >
                  SKU {s.code}
                </span>
              ))}
              {relatedQ.data.country_code && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-muted">{relatedQ.data.country_code}</span>
              )}
              <span className="text-xs px-2 py-0.5 rounded-full bg-muted inline-flex items-center gap-1" data-testid="chip-created-by">
                <UserIcon className="h-3 w-3" /> {relatedQ.data.creator_name ?? "?"} · {fmtDate(doc.created_at)}
              </span>
              <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-xs border", SLA_TONE_CLASSES[sla.tone])}>
                SLA: {sla.label}
              </span>
              {relatedQ.data.approval_code && (
                <ApprovalCodeChip ac={relatedQ.data.approval_code} />
              )}
              {doc.expires_at && (
                <ExpiryChip
                  expiresAt={fmtDate(doc.expires_at)}
                  workingDaysRemaining={detailQ.data.workingDaysRemaining ?? null}
                  calendarName={detailQ.data.expiryCalendarName ?? null}
                  holidayCount={detailQ.data.expiryHolidayCount ?? null}
                />
              )}
            </div>
          </div>
          {/* On a phone these become a wrapping row of full-height buttons
              under the title rather than a right-aligned column that pushes the
              header off-screen. `[&>button]:min-h-11` gives every one of them a
              real tap target without editing each call site. */}
          <div className="flex w-full flex-row flex-wrap items-stretch gap-2 sm:w-auto sm:flex-col sm:items-end [&>button]:min-h-11 sm:[&>button]:min-h-0">
            {/* CMS-87: tenant-admin-only visibility toggle, independent of
                stage/workflow. */}
            {isTenantAdmin && !isWithdrawn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={cn(
                  "gap-1.5",
                  doc.is_disabled === 1
                    ? "border-emerald-300 text-emerald-700 hover:bg-emerald-50"
                    : "border-rose-300 text-rose-700 hover:bg-rose-50",
                )}
                disabled={disableStatusMut.isPending}
                onClick={() => {
                  if (doc.is_disabled === 1) { disableStatusMut.mutate(false); return; }
                  setDisableConfirmOpen(true);
                }}
                data-testid="btn-toggle-disabled"
              >
                {doc.is_disabled === 1
                  ? <><RotateCcw className="h-3.5 w-3.5" /> Enable Document</>
                  : <><Ban className="h-3.5 w-3.5" /> Disable Document</>}
              </Button>
            )}
            {canOpenDistribution && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                data-testid="button-open-in-distribution"
                disabled={!!legalHold}
                title={legalHold ? "Action blocked — document is under legal hold." : undefined}
                onClick={() => navigate(isCrmEmailDocument
                  ? `/app/publishing/queue?tab=email&documentId=${doc.id}&publish=1`
                  : `/app/publishing/queue?tab=clm&documentId=${doc.id}`)}
              >
                <Send className="h-3.5 w-3.5" /> {isCrmEmailDocument ? "Publish to CRM" : "Send to CRM"}
              </Button>
            )}
            {/* Step 17: Restart Approval Workflow button — never during a hold */}
            {!isWithdrawn && !legalHold && (
              <RestartWorkflowButton
                doc={doc}
                user={user}
                userRoles={user?.roles ?? []}
                onClick={() => setShowRestartModal(true)}
              />
            )}
            {/* Roadmap #21 — Copy Document with Reason. Available on any
                document the user can open; the backend re-checks that they may
                author at all (view-only roles are refused there). Blocked
                during a legal hold like every other state-changing action, and
                on a withdrawn document, whose metadata should not be the
                starting point for new material. */}
            {!isWithdrawn && on(DOC_FEATURE.copyDocument) && (
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                data-testid="button-copy-document"
                disabled={!!legalHold}
                title={legalHold ? "Action blocked — document is under legal hold." : undefined}
                onClick={() => setShowCopyModal(true)}
              >
                <Copy className="h-3.5 w-3.5" /> Copy Document
              </Button>
            )}
            {/* Migration 049 — lightweight amendment on an approved document */}
            {!isWithdrawn && !legalHold && !openAmendment && on(DOC_FEATURE.amendments) &&
              detailQ.data.currentStage?.issues_approval_code === 1 && !doc.superseded_at && (
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                data-testid="button-request-amendment"
                onClick={() => setShowAmendModal(true)}
              >
                <Pencil className="h-3.5 w-3.5" /> Request Amendment
              </Button>
            )}
            {/* Publishing (migration 091). Gated on the same "approved and
                still current" state the SCORM export and the Distribution
                action use — isScormExportable is literally that predicate, so
                it is reused rather than restated. The SERVER re-checks both the
                publisher role and the full ten-check compliance gate; this is
                only about not offering a button that cannot work. Blocked
                during a legal hold like every other state-changing action. */}
            {isScormExportable && on(DOC_FEATURE.publishing) && !isCrmEmailDocument && (
              <Button
                size="sm"
                className="gap-1.5"
                data-testid="button-publish"
                disabled={!!legalHold}
                title={legalHold ? "Action blocked — document is under legal hold." : undefined}
                onClick={() => setShowPublishDialog(true)}
              >
                <Send className="h-3.5 w-3.5" /> Publish
              </Button>
            )}
            {/* Recall (publishing feature 4). Same approved-and-current state
                as Publish, plus the compliance-role gate. Deliberately NOT
                blocked by a legal hold: a hold freezes the WORKFLOW, and
                withdrawing material that is already in market is exactly the
                thing a hold should not prevent. */}
            {isScormExportable && canRecall && on(DOC_FEATURE.publishing) && (
              <Button
                variant="destructive"
                size="sm"
                className="gap-1.5"
                data-testid="button-recall"
                onClick={() => setShowRecallDialog(true)}
              >
                <AlertTriangle className="h-3.5 w-3.5" /> Recall
              </Button>
            )}
            {/* Roadmap #80 — SCORM 1.2 export for LMS training content.
                Gated on the same "approved and still current" state the
                Distribution action uses, but NOT on tenant-admin: producing a
                training package is a read of approved material, and the server
                re-checks both the read policy and the approval state anyway
                (GET /api/documents/:id/scorm-package). */}
            {isScormExportable && on(DOC_FEATURE.scormExport) && (
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                data-testid="button-export-scorm"
                disabled={scormBusy}
                onClick={() => void downloadScormPackage()}
              >
                <GraduationCap className="h-3.5 w-3.5" />
                {scormBusy ? "Building…" : "Export for LMS (SCORM)"}
              </Button>
            )}
            {/* Migration 049 — tenant-admin emergency bypass */}
            {isTenantAdmin && !isWithdrawn && !legalHold && on(DOC_FEATURE.emergencyBypass) && (
              <Button
                variant="destructive"
                size="sm"
                className="gap-1.5"
                data-testid="button-emergency-bypass"
                onClick={() => setShowBypassModal(true)}
              >
                <AlertTriangle className="h-3.5 w-3.5" /> Emergency Bypass
              </Button>
            )}
          </div>
        </div>

        {/* Binder membership (Roadmap #15) — where this document is filed, and
            the single-document add/remove. Sits under the header rather than in
            a tab: it is one line of metadata, and burying it behind a tab would
            make "which binders is this in?" a thing you have to go looking for. */}
        {on(DOC_FEATURE.binders) && <DocumentBindersCard documentId={docId} />}

        {/* F17 — data classification. A line of metadata like the binder row
            above rather than a tab, and the suggestion is shown with its
            reasoning for a person to apply: nothing sets this column silently. */}
        {on(DOC_FEATURE.dataClassification) && (
          <Card className="mt-3 p-3">
            <div className="flex flex-wrap items-start gap-3">
              <div className="text-xs font-medium text-muted-foreground">Data classification</div>
              <ClassificationControl
                documentId={docId}
                canEdit={!!detailQ.data.canEdit && !legalHold && !isWithdrawn}
              />
            </div>
          </Card>
        )}

        {/* Roadmap #50 — Canva. Renders nothing at all when the tenant has no
            Canva app configured, so this is invisible to every organisation
            that does not use it. Disabled (with the reason on the button) under
            a legal hold, like every other action that would write to the
            document — "Save to CMS" attaches a file. */}
        {on(DOC_FEATURE.canva) && (
          <DocumentCanvaCard
            documentId={docId}
            disabledReason={
              legalHold ? "Action blocked — document is under legal hold." : null
            }
          />
        )}

        {/* Roadmap #22 — the PI dependency. Editable on the same terms as the
            rest of the document's content, and never during a legal hold. */}
        {on(DOC_FEATURE.safetyLinks) && (
          <DocumentPiLinkCard
            documentId={docId}
            piDocumentId={doc.pi_document_id ?? null}
            canEdit={!!detailQ.data.canEdit && !detailQ.data.isLocked && !legalHold && !isWithdrawn}
            needsPiRereview={!!doc.needs_pi_rereview_since}
          />
        )}

        {/* Roadmap #28 — the ISI half of the same safety-linkage question,
            directly beneath the PI card because a review stage configured to
            enforce the gate accepts either one. */}
        {on(DOC_FEATURE.safetyLinks) && (
          <DocumentIsiLinkCard
            documentId={docId}
            canEdit={!!detailQ.data.canEdit && !detailQ.data.isLocked && !legalHold && !isWithdrawn}
          />
        )}

        {/* Re-review needed banner - set by claim withdrawal cascade */}
        {doc.needs_re_review === 1 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 flex items-start gap-2 text-sm text-amber-900"
            data-testid="banner-needs-re-review">
            <span className="text-amber-700">!</span>
            <div className="flex-1">
              <strong>Re-Review Required.</strong>{" "}
              {doc.re_review_reason ?? "A linked claim has been withdrawn or updated. Please re-review this document for compliance."}
            </div>
          </div>
        )}

        {/* Stage stepper - visited set comes from server (stages_visited[]). */}
        {relatedQ.data.stages.length > 0 && (
          <StageStepperWithRejection
            stages={relatedQ.data.stages}
            currentStageId={doc.current_stage_id}
            visitedStageIds={new Set(relatedQ.data.stages_visited ?? [])}
            rejectedStageIds={new Set(relatedQ.data.stages_rejected_from ?? [])}
          />
        )}
      </div>

      {/* Parallel multi-reviewer gate — migration 048 */}
      {detailQ.data.parallel_review && (
        <ParallelReviewCard status={detailQ.data.parallel_review} className="mb-4" />
      )}

      {/* AI Feature 5 — the reviewer briefing, collapsed by default. First
          thing on the page because it is what a reviewer wants before they
          start reading, and it carries the complexity badge + time estimate. */}
      {on(DOC_FEATURE.aiReview) && (
        <div className="mb-4">
          <ReviewSummary documentId={docId} />
        </div>
      )}

      {/* Compliance risk score (Innovation Feature 1) + predicted SLA outcome
          (Feature 3). Placed directly above the action rail so the reviewer
          sees "how risky is this / will it land on time" at the moment they
          decide who to route it to and what to do next. */}
      {(on(DOC_FEATURE.riskScore) || on(DOC_FEATURE.slaPrediction)) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
          {on(DOC_FEATURE.riskScore) && <RiskScorePanel documentId={Number(id)} />}
          {on(DOC_FEATURE.slaPrediction) && <SlaPredictionPanel documentId={Number(id)} />}
        </div>
      )}

      {/* Innovation Feature 5 — reuse suggestions, only while the document is
          still early enough for them to be actionable. Once it is locked at an
          approval stage, "you could have reused something" is pure noise. */}
      {!detailQ.data.isLocked && on(DOC_FEATURE.contentReuse) && (
        <div className="mb-4">
          <ContentReuseCard documentId={docId} canCopyClaims />
        </div>
      )}

      {/* Mobile-only actions card above tabs */}
      <div className="lg:hidden mb-4">
        <AvailableTransitionsRail
          transitions={transitionsQ.data ?? []}
          allStages={relatedQ.data.stages}
          onPick={handlePickTransition}
          legalHold={legalHold}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_320px] gap-6 items-start">
        {/* Main tabs */}
        <div className="min-w-0">
        {/* AI Feature 1 — select any text below to teach the system a new
            prohibited / allowed term without leaving the document. Does not
            reach PDF previews (their text layer is deliberately disabled). */}
        <MaybeTermTeacher enabled={on(DOC_FEATURE.aiReview)} brandId={doc.brand_id ?? null} countryCode={doc.target_country ?? null}>
        <Tabs value={shownTab} onValueChange={setActiveTab}>
          {/* Roadmap #17 — the tab strip is the review screen's main
              navigation and there are 16 of them, so it scrolls horizontally
              rather than wrapping into a four-line block. `-mx-4 px-4` lets the
              strip bleed to the screen edges on a phone so the last tab is
              reachable without the page gutter eating the scroll, and
              `overscroll-x-contain` stops a horizontal flick from triggering
              the browser's back gesture. */}
          <div className="-mx-4 overflow-x-auto overscroll-x-contain px-4 sm:mx-0 sm:px-0 max-w-[100vw] sm:max-w-full">
            {/* h-auto + 44px triggers below sm: the 28px default is well under
                any usable tap target on a phone. Desktop keeps the 36px strip. */}
            <TabsList className="w-max h-auto sm:h-9 [&>button]:min-h-11 sm:[&>button]:min-h-0">
              <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="assets" data-testid="tab-assets">
              <Paperclip className="h-3.5 w-3.5 mr-1" />
              Assets
              {assetCount !== null && assetCount > 0 && (
                <span className="ml-1.5 text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted border">{assetCount}</span>
              )}
            </TabsTrigger>
            <TabsTrigger value="claims" data-testid="tab-claims">Claims</TabsTrigger>
            {on(DOC_FEATURE.mlrChecklist) && (
              <TabsTrigger value="mlr-checklist" data-testid="tab-mlr-checklist">
                <Shield className="h-3.5 w-3.5 mr-1" />
                MLR Checklist
              </TabsTrigger>
            )}
            {on(DOC_FEATURE.regulatory) && (
              <TabsTrigger value="regulatory" data-testid="tab-regulatory">
                <Gavel className="h-3.5 w-3.5 mr-1" />
                Regulatory
              </TabsTrigger>
            )}
            {/* AI Features 2/3 — advisory pre-review, deliberately a separate
                tab from the MLR and Regulatory checklists: those are the real
                gates, this is AI guidance that speeds a reviewer up. */}
            {on(DOC_FEATURE.aiReview) && (
              <TabsTrigger value="ai-pre-review" data-testid="tab-ai-pre-review">
                <Sparkles className="h-3.5 w-3.5 mr-1" />
                AI Pre-Review
              </TabsTrigger>
            )}
            {on(DOC_FEATURE.design) && (
              <TabsTrigger value="design" data-testid="tab-design">
                <Pencil className="h-3.5 w-3.5 mr-1" />
                Design
              </TabsTrigger>
            )}
            {/* Roadmap #96 — the CRM Email Builder, shown only for 'email'
                subtype documents. Not a replacement for the Design tab: that
                one is an absolutely-positioned print/creative canvas, and an
                email is a vertical stack of blocks that mail clients flow
                themselves. See services/emailBuilder.ts for why the two cannot
                share a renderer. */}
            {detailQ.data.documentType?.type_code === "email" && on(DOC_FEATURE.emailBuilder) && (
              <TabsTrigger value="email-builder" data-testid="tab-email-builder">
                <Mail className="h-3.5 w-3.5 mr-1" />
                Email Builder
              </TabsTrigger>
            )}
            <TabsTrigger value="comments" data-testid="tab-comments">
              <MessageSquare className="h-3.5 w-3.5 mr-1" />
              Comments
            </TabsTrigger>
            {on(DOC_FEATURE.aiReview) && (
              <TabsTrigger value="ai-history" data-testid="tab-ai-history">
                <Sparkles className="h-3.5 w-3.5 mr-1" />
                AI History
              </TabsTrigger>
            )}
            <TabsTrigger value="history">History</TabsTrigger>
            <TabsTrigger value="esignatures">eSignatures</TabsTrigger>
            <TabsTrigger value="audit">Audit</TabsTrigger>
            {/* Hidden for all users — Access Log / Related Documents / Where Used
                tab panels below stay mounted so deep-links and logic remain intact. */}
            {false && doc.created_by === user?.id && (
              <TabsTrigger value="access-log">
                <KeyRound className="h-3.5 w-3.5 mr-1" />
                Access Log
              </TabsTrigger>
            )}
            {false && (
              <TabsTrigger value="versions">
                <GitBranch className="h-3.5 w-3.5 mr-1" />
                Related Documents
              </TabsTrigger>
            )}
            <TabsTrigger value="version-history" data-testid="tab-version-history">
              <HistoryIcon className="h-3.5 w-3.5 mr-1" />
              Version History
            </TabsTrigger>
            {on(DOC_FEATURE.translations) && (
              <TabsTrigger value="translations" data-testid="tab-translations">
                <Globe2 className="h-3.5 w-3.5 mr-1" />
                Translations
              </TabsTrigger>
            )}
            {on(DOC_FEATURE.chainOfCustody) && (
              <TabsTrigger value="chain-of-custody" data-testid="tab-chain-of-custody">
                <Gavel className="h-3.5 w-3.5 mr-1" />
                Chain of Custody
              </TabsTrigger>
            )}
            {/* Publishing (migration 091). Shown when the document is approved
                OR has ever been published — a recalled or expired publication
                is still the record of what was in market, and hiding the tab
                the moment nothing is live would hide exactly that. */}
            {(isScormExportable || publicationCount > 0) && on(DOC_FEATURE.publishing) && (
              <TabsTrigger value="publications" data-testid="tab-publications">
                <Send className="h-3.5 w-3.5 mr-1" />
                Publications
                {publicationCount > 0 && (
                  <span className="ml-1 text-[10px] text-muted-foreground">({publicationCount})</span>
                )}
              </TabsTrigger>
            )}
            {false && (
              <TabsTrigger value="where-used">
                <Network className="h-3.5 w-3.5 mr-1" />
                Where Used
              </TabsTrigger>
            )}
            </TabsList>
          </div>
          <TabsContent value="ai-history">
            <AiHistoryTab documentId={docId} />
          </TabsContent>
          <TabsContent value="publications">
            <PublicationsTab
              documentId={docId}
              documentNumber={doc.document_number}
              isApproved={isScormExportable}
              canRecall={canRecall}
              canPublish={isScormExportable && !legalHold}
            />
          </TabsContent>
          <TabsContent value="details">
            <DetailsTab
              documentId={docId}
              // CMS-91: Edit Product Hierarchy is Draft-stage-and-creator-only --
              // deliberately narrower than the general canEdit (transition-based)
              // and with no admin bypass, matching canEdit's own "admin = oversight,
              // not godmode" rule elsewhere on this page.
              canEditHierarchy={
                detailQ.data.currentStage?.order_index === 0 &&
                doc.created_by === user?.id &&
                !detailQ.data.isLocked
              }
              divisionId={doc.division_id ?? null}
              fields={schemaQ.data?.fields ?? []}
              data={detailQ.data.currentVersion?.data ?? {}}
              documentType={detailQ.data.documentType ?? null}
              promotionalClass={detailQ.data.document?.content_type ?? "promotional"}
            />
          </TabsContent>
          <TabsContent value="assets">
            <AssetsTab
              documentId={docId}
              documentNumber={doc.document_number}
              uploadBinderId={searchParams.get("binder_id") ?? undefined}
              canEdit={!legalHold && !detailQ.data.isLocked && ((transitionsQ.data?.length ?? 0) > 0 || doc.created_by === user?.id)}
              isLocked={!!detailQ.data.isLocked || !!legalHold}
              assetsLocked={doc.assets_locked === 1}
              isExpired={!!(doc.expires_at && new Date(doc.expires_at) < new Date())}
              isDesigner={(user?.roles ?? []).includes("designer")}
              isInitiator={doc.created_by === user?.id}
              restrictSourceDownload={tenant?.restrict_source_download ?? true}
              isWithdrawn={isWithdrawn}
              canAnnotate={detailQ.data.canAnnotate !== false && !legalHold}
              wasSentBack={detailQ.data.wasSentBack === true}
              hasAvailableTransition={(transitionsQ.data?.length ?? 0) > 0}
              onAssetCountChange={setAssetCount}
            />
          </TabsContent>
          <TabsContent value="claims">
            <ClaimsTab
              documentId={docId}
              canEdit={!legalHold && !detailQ.data.isLocked && ((transitionsQ.data?.length ?? 0) > 0 || doc.created_by === user?.id)}
              harvestClaimsEnabled={Boolean(tenant?.harvest_claims_available)}
            />
          </TabsContent>
          <TabsContent value="comments">
            <CommentsTab documentId={docId} isWithdrawn={isWithdrawn} />
          </TabsContent>
          {detailQ.data.documentType?.type_code === "email" && (
            <TabsContent value="email-builder">
              {/* Same editability expression the Claims tab uses: composing a
                  document from modules goes through the same server gate as
                  linking claims to it (canModifyDocumentClaims), so the button
                  states must agree with it rather than inventing a second rule. */}
              <EmailBuilderTab
                documentId={docId}
                canEdit={!legalHold && !detailQ.data.isLocked && ((transitionsQ.data?.length ?? 0) > 0 || doc.created_by === user?.id)}
                /* The document's market, threaded down to the module picker so
                   it can offer the localization approved for THIS country in
                   preference to the English source (migration 095). Taken from
                   the document detail this page has already loaded rather than
                   refetched — the same field InlineTermTeacher above reads. */
                targetCountry={doc.target_country ?? null}
              />
              <div className="mt-6 pt-6 border-t">
                {/* Same "approved and still current" gate the SCORM export and
                    Publications tab use — see isScormExportable above. */}
                <EmailSendPanel documentId={docId} isApproved={isScormExportable} />
              </div>
            </TabsContent>
          )}
          <TabsContent value="mlr-checklist" className="space-y-3">
            <MLRComplianceGate documentId={docId} />
            <MLRChecklistPanel documentId={docId} />
          </TabsContent>
          <TabsContent value="ai-pre-review" className="space-y-3">
            <PreReviewPanel documentId={docId} />
          </TabsContent>
          {/* Innovation Feature 4 — country regulatory checklist, alongside the
              existing MLR checklist rather than merged into it: MLR items are
              the tenant's own internal review process, these are the market
              regulator's requirements. */}
          <TabsContent value="regulatory" className="space-y-3">
            <RegulatoryChecklist documentId={docId} />
          </TabsContent>
          <TabsContent value="design">
            <Card className="p-6 flex flex-col items-center gap-3 text-center">
              <Pencil className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground max-w-md">
                Open the visual template editor to lay out this document's content with brand-enforced fonts,
                colors, and compliance zones.
              </p>
              <Button onClick={() => navigate(`/app/documents/${docId}/design-editor`)}>Open Editor</Button>
            </Card>
          </TabsContent>
          <TabsContent value="history">
            <HistoryTimeline entries={historyQ.data ?? []} />
          </TabsContent>
          <TabsContent value="esignatures">
            <ESignaturesList items={esigQ.data ?? []} />
          </TabsContent>
          <TabsContent value="access-log">
            <AccessLogTab documentId={docId} isWithdrawn={isWithdrawn} />
          </TabsContent>
          <TabsContent value="audit">
            {complianceFrameworks.length > 0 && (
              <div className="mb-3 flex items-center gap-2 flex-wrap rounded-md border border-primary/20 bg-primary/5 px-3 py-2">
                <Shield className="h-4 w-4 text-primary" />
                <span className="text-xs font-medium text-foreground">Compliance frameworks:</span>
                {complianceFrameworks.map((f) => (
                  <span
                    key={f}
                    className="text-[11px] font-semibold px-2 py-0.5 rounded border border-primary/30 bg-primary/10 text-primary"
                  >
                    {f}
                  </span>
                ))}
              </div>
            )}
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2 mt-4 first:mt-0">
              Workflow Transitions
            </h3>
            <HistoryTimeline entries={historyQ.data ?? []} />
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2 mt-4">
              Asset &amp; Access Events
            </h3>
            <AuditLogTimeline entries={auditLogQ.data ?? []} />
          </TabsContent>
          <TabsContent value="versions">
            <VersionsTab documentId={docId} currentDocId={docId} />
          </TabsContent>
          <TabsContent value="version-history">
            {/* A document in a version family (a restart, or the next version of an Approved Email) shows the family
                first: which document is which version and which one is in force. Nothing for a lone document. */}
            <VersionsTab documentId={docId} currentDocId={docId} familyOnly />
            <VersionHistoryTab documentId={docId} isWithdrawn={isWithdrawn} />
          </TabsContent>
          <TabsContent value="translations">
            <TranslationsTab documentId={docId} />
          </TabsContent>
          <TabsContent value="chain-of-custody">
            <ChainOfCustody itemType="document" itemId={docId} />
          </TabsContent>
          <TabsContent value="where-used">
            <WhereUsedTab documentId={docId} documentNumber={doc.document_number} />
          </TabsContent>
        </Tabs>
        </MaybeTermTeacher>
        </div>

        {/* Right rail: available transitions — desktop only, sticky */}
        <aside className="hidden lg:block sticky top-4 self-start">
          <AvailableTransitionsRail
            transitions={transitionsQ.data ?? []}
            allStages={relatedQ.data.stages}
            onPick={handlePickTransition}
            legalHold={legalHold}
          />
        </aside>
      </div>

      {/* AI Feature 4 — floating "Ask AI" button + slide-out chat panel,
          grounded strictly in this document's own data. */}
      {on(DOC_FEATURE.aiReview) && <DocumentChat documentId={docId} />}

      <TransitionConfirmDialog
        open={pendingTransition !== null}
        onOpenChange={(o) => { if (!o) setPendingTransition(null); }}
        documentId={docId}
        documentNumber={doc.document_number}
        documentTitle={doc.title}
        versionNumber={detailQ.data.currentVersion?.version_number ?? 1}
        versionLabel={detailQ.data.currentVersion?.version_label}
        signerName={user?.name ?? user?.email ?? ""}
        signerEmail={user?.email ?? ""}
        input={pendingTransition}
        onFairBalanceViolation={(v) => setFbViolations(v as FairBalanceViolation[])}
        onPreTransitionValidation={(d) => setContentIncomplete(d)}
      />

      <FairBalanceDialog
        open={fbViolations !== null}
        onOpenChange={(o) => { if (!o) setFbViolations(null); }}
        documentId={docId}
        violations={fbViolations ?? []}
      />

      <ContentIncompleteDialog
        open={contentIncomplete !== null}
        onOpenChange={(o) => { if (!o) setContentIncomplete(null); }}
        details={contentIncomplete}
        onGoToAssets={() => { setActiveTab("assets"); setContentIncomplete(null); }}
        onGoToClaims={() => { setActiveTab("claims"); setContentIncomplete(null); }}
        onGoToMlr={() => { setActiveTab("mlr-checklist"); setContentIncomplete(null); }}
      />

      <EmergencyBypassDialog
        open={showBypassModal}
        onOpenChange={setShowBypassModal}
        documentId={docId}
        documentNumber={doc.document_number}
        currentStageId={doc.current_stage_id}
        stages={relatedQ.data.stages}
      />

      <AmendmentDialog
        open={showAmendModal}
        onOpenChange={setShowAmendModal}
        documentId={docId}
        documentNumber={doc.document_number}
      />

      {openAmendment && (
        <CompleteAmendmentDialog
          open={showCompleteAmendModal}
          onOpenChange={setShowCompleteAmendModal}
          documentId={docId}
          documentNumber={doc.document_number}
          amendmentId={openAmendment.id}
        />
      )}

      <DisableDocumentConfirm
        open={disableConfirmOpen}
        onOpenChange={setDisableConfirmOpen}
        documentNumber={doc.document_number}
        onConfirm={() => disableStatusMut.mutate(true)}
      />

      <CopyDocumentDialog
        open={showCopyModal}
        onOpenChange={setShowCopyModal}
        documentId={doc.id}
        documentNumber={doc.document_number}
        documentTitle={doc.title}
      />

      {/* Publishing (migration 091). Mounted unconditionally and controlled by
          `open`, like every other dialog here, so its react-query subscriptions
          unmount cleanly rather than being torn down mid-flight. */}
      <PublishDialog
        open={showPublishDialog}
        onOpenChange={setShowPublishDialog}
        documentId={doc.id}
        documentNumber={doc.document_number}
      />

      <RecallDialog
        open={showRecallDialog}
        onOpenChange={setShowRecallDialog}
        documentId={doc.id}
        documentNumber={doc.document_number}
      />

      {showRestartModal && (
        <RestartWorkflowModal
          document={doc}
          onClose={() => setShowRestartModal(false)}
          onSuccess={(childId) => {
            setShowRestartModal(false);
            navigate(`/app/documents/${childId}`);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ExpiryChip - Step 16 expiry notice, compact chip form (header declutter).
// Same color spec as the old banner: green >60 working days, amber 30-60,
// red <30, dark-red "Expired". Details live in the hover tooltip.
// ---------------------------------------------------------------------------
function ExpiryChip({ expiresAt, workingDaysRemaining, calendarName, holidayCount }: {
  expiresAt: string;
  workingDaysRemaining: number | null;
  calendarName?: string | null;
  holidayCount?: number | null;
}) {
  const now = new Date();
  const exp = new Date(expiresAt);
  const isExpired = exp < now;
  const d = workingDaysRemaining;

  type Urgency = "expired" | "red" | "amber" | "green";
  const urgency: Urgency = isExpired ? "expired"
    : (d !== null && d < 30)  ? "red"
    : (d !== null && d < 60)  ? "amber"
    : "green";

  const chipClass = {
    expired: "border-red-400 bg-red-50 text-red-900",
    red:     "border-red-300 bg-red-50 text-red-800",
    amber:   "border-amber-300 bg-amber-50 text-amber-800",
    green:   "border-emerald-200 bg-emerald-50 text-emerald-800",
  }[urgency];

  // Format date as DD-MMM-YYYY (e.g. 21-Jul-2027)
  const expiryLabel = exp.toLocaleDateString("en-GB", {
    day: "2-digit", month: "short", year: "numeric",
  }).replace(/ /g, "-");

  const calendarText = calendarName
    ? `Calendar: ${calendarName}${holidayCount !== null && holidayCount !== undefined ? ` · ${holidayCount} public holiday${holidayCount === 1 ? "" : "s"} excluded` : ""}`
    : "No country calendar found - Mon-Fri only (260 working days)";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn("inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border cursor-default font-medium", chipClass)}
          data-testid="chip-expiry"
        >
          <XCircle className="h-3 w-3 flex-shrink-0" />
          {isExpired
            ? `Expired ${fmtExpDate(expiryLabel)}`
            : <>Expires {fmtExpDate(expiryLabel)} {d !== null && <> · {d}d</>}</>}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs text-xs">
        {isExpired
          ? `This document expired on ${fmtExpDate(expiryLabel)}. Distribution must cease immediately. ${calendarText}`
          : `Expires in ${d !== null ? `${d} working day${d === 1 ? "" : "s"}` : "-"} (${fmtExpDate(expiryLabel)}). ${calendarText}`}
      </TooltipContent>
    </Tooltip>
  );
}

function ApprovalCodeChip({ ac }: { ac: { code: string; issued_at: string; expiry_date: string | null } }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border border-indigo-200 bg-indigo-50 text-indigo-800 cursor-default"
          data-testid="chip-approval-code"
        >
          <Award className="h-3 w-3 flex-shrink-0" />
          Approval code: <span className="font-mono font-semibold">{ac.code}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs text-xs">
        Issued {new Date(ac.issued_at).toLocaleString()}
        {ac.expiry_date && (<>{" · "}Expires {fmtDate(ac.expiry_date)}</>)}
      </TooltipContent>
    </Tooltip>
  );
}

// Product Hierarchy: Brand → Therapy → Molecule (Brand drives autofill of
// Therapy/Molecule). SKU / asset-type / target-country stay in this group.
const HIERARCHY_SLUGS = ["brand", "product", "therapy-area", "molecule", "sku", "asset-type", "target-country"];
const CONTEXT_SLUGS   = ["indication-disease", "audience", "language"];

function DetailsTab({ documentId, canEditHierarchy, divisionId, fields, data, documentType, promotionalClass }: {
  documentId: number; canEditHierarchy: boolean;
  divisionId?: number | null;
  fields: FieldDef[]; data: Record<string, unknown>;
  promotionalClass?: "promotional" | "non_promotional";
  documentType?: { id: number; type_code: string; type_label: string; description: string | null; category: string | null } | null;
}) {
  const qc = useQueryClient();
  const [editingHierarchy, setEditingHierarchy] = useState(false);
  const [editValues, setEditValues] = useState<Record<string, unknown>>({});
  const [editErrors, setEditErrors] = useState<Record<string, string>>({});
  const [changeReason, setChangeReason] = useState("");
  const relationalFields = fields.filter((field) => RELATIONAL_PICKER_TYPES.has(field.field_type));

  const saveHierarchy = useMutation({
    mutationFn: () => apiPatch(`/api/documents/${documentId}`, {
      data: editValues,
      change_reason: changeReason.trim(),
    }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["document", documentId] }),
        qc.invalidateQueries({ queryKey: ["document", documentId, "related"] }),
      ]);
      setEditingHierarchy(false);
      setChangeReason("");
      setEditErrors({});
    },
    onError: (error: Error) => setEditErrors((current) => ({ ...current, __server: error.message })),
  });

  const beginHierarchyEdit = () => {
    setEditValues({ ...data });
    setEditErrors({});
    setChangeReason("");
    setEditingHierarchy(true);
  };

  const submitHierarchyEdit = () => {
    const nextErrors: Record<string, string> = {};
    for (const field of relationalFields) {
      if (!field.required || numericPickerValue(editValues[field.slug]) != null) continue;
      if (field.field_type === "therapy_area_picker" || field.field_type === "therapy_area_multi_picker") {
        nextErrors[field.slug] = "Please select a Therapy Area.";
      } else if (field.field_type === "molecule_picker") {
        nextErrors[field.slug] = "Please select a Molecule.";
      } else if (field.field_type === "brand_picker") {
        nextErrors[field.slug] = "Please select a Brand.";
      } else if (field.field_type === "product_picker") {
        nextErrors[field.slug] = "Please select a Product.";
      }
    }
    if (!changeReason.trim()) nextErrors.__change_reason = "Please enter a reason for this change.";
    setEditErrors(nextErrors);
    if (Object.keys(nextErrors).length === 0) saveHierarchy.mutate();
  };

  if (fields.length === 0 && !documentType) {
    return <Card className="p-6 text-sm text-muted-foreground">No fields defined for this ObjectType.</Card>;
  }
  const bySlug = new Map(fields.map((f) => [f.slug, f]));
  const pick = (slugs: string[]) => slugs.map((s) => bySlug.get(s)).filter((x): x is FieldDef => !!x);
  // A Product Picker field sits with the hierarchy whatever its slug (right after Brand).
  const productFields = fields.filter((f) => f.field_type === "product_picker" && !HIERARCHY_SLUGS.includes(f.slug));
  const baseHierarchy = pick(HIERARCHY_SLUGS);
  const brandAt = baseHierarchy.findIndex((f) => f.field_type === "brand_picker");
  const hierarchyFields = productFields.length === 0
    ? baseHierarchy
    : [...baseHierarchy.slice(0, brandAt + 1), ...productFields, ...baseHierarchy.slice(brandAt + 1)];
  const contextFields = pick(CONTEXT_SLUGS);
  const claimedSlugs = new Set([...HIERARCHY_SLUGS, ...CONTEXT_SLUGS, ...productFields.map((f) => f.slug)]);
  const otherFields = fields.filter((f) => !claimedSlugs.has(f.slug));

  return (
    <div className="space-y-4">
      {editingHierarchy && (
        <Card className="p-6 space-y-5">
          <div>
            <h3 className="text-sm font-semibold">Edit product hierarchy</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {relationalFields.some((f) => f.field_type === "product_picker")
                ? "Choose a valid Brand → Product → Therapy Area → Molecule relationship."
                : "Choose a valid Brand → Therapy Area → Molecule relationship."}
            </p>
          </div>
          <RelationalReferenceFields
            fields={relationalFields}
            values={editValues}
            errors={editErrors}
            divisionId={divisionId ?? null}
            requireDivision={divisionId != null}
            onFieldChange={(slug, value) => {
              setEditValues((current) => ({ ...current, [slug]: value }));
              setEditErrors((current) => { const next = { ...current }; delete next[slug]; delete next.__server; return next; });
            }}
            onInvalidSelection={(slug, message) => {
              setEditErrors((current) => ({ ...current, [slug]: message }));
            }}
          />
          <div className="space-y-1.5">
            <label htmlFor="hierarchy-change-reason" className="text-sm font-medium">
              Change reason <span className="text-red-600">*</span>
            </label>
            <Input
              id="hierarchy-change-reason"
              value={changeReason}
              onChange={(event) => {
                setChangeReason(event.target.value);
                setEditErrors((current) => { const next = { ...current }; delete next.__change_reason; return next; });
              }}
              placeholder="Explain why the product hierarchy changed"
            />
            {editErrors.__change_reason && <p className="text-xs text-red-600">{editErrors.__change_reason}</p>}
          </div>
          {editErrors.__server && <p className="text-xs text-red-600">{editErrors.__server}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setEditingHierarchy(false)} disabled={saveHierarchy.isPending}>Cancel</Button>
            <Button onClick={submitHierarchyEdit} disabled={saveHierarchy.isPending}>
              {saveHierarchy.isPending ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </Card>
      )}
      <DetailsSection
        title="Product & Material"
        subtitle="Therapy area -> Molecule -> Brand -> SKU, plus material type and market"
        fields={hierarchyFields}
        data={data}
        headerAction={
          canEditHierarchy && relationalFields.length > 0 && !editingHierarchy ? (
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8"
              onClick={beginHierarchyEdit}
              title="Edit product hierarchy"
              aria-label="Edit product hierarchy"
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          ) : undefined
        }
        prefixRows={[
          {
            label: "Content Type",
            value: (
              <span className={promotionalClass === "non_promotional"
                ? "inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-slate-50 text-slate-700 border-slate-200"
                : "inline-flex items-center px-1.5 py-0.5 rounded text-xs border bg-cyan-50 text-cyan-700 border-cyan-200"}>
                {promotionalClass === "non_promotional" ? "Non-Promotional" : "Promotional"}
              </span>
            ),
          },
          ...(documentType ? [{
            label: "Document Type",
            value: (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium">{documentType.type_label}</span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground border">
                  {documentType.type_code}
                </span>
                {documentType.category && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded border bg-indigo-50 text-indigo-700 border-indigo-200">
                    {documentType.category}
                  </span>
                )}
              </div>
            ),
          }] : []),
        ]}
      />
      <DetailsSection
        title="Audience & Context"
        subtitle="Who the material is for and where it's used"
        fields={contextFields}
        data={data}
      />
      {otherFields.length > 0 && (
        <DetailsSection title="Asset & Other" fields={otherFields} data={data} />
      )}
    </div>
  );
}

function DetailsSection({
  title, subtitle, fields, data, prefixRows, headerAction,
}: {
  title: string; subtitle?: string; fields: FieldDef[]; data: Record<string, unknown>;
  prefixRows?: Array<{ label: string; value: React.ReactNode }>;
  headerAction?: React.ReactNode;
}) {
  if (fields.length === 0 && (!prefixRows || prefixRows.length === 0)) return null;
  return (
    <Card className="p-4 sm:p-6">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
          {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
        </div>
        {headerAction}
      </div>
      <dl className="divide-y">
        {(prefixRows ?? []).map((r, i) => (
          <div key={`pf-${i}`} className="grid grid-cols-1 gap-0.5 sm:grid-cols-3 sm:gap-3 py-3 text-sm">
            <dt className="text-muted-foreground">{r.label}</dt>
            <dd className="sm:col-span-2 min-w-0 break-words">{r.value}</dd>
          </div>
        ))}
        {fields.map((f) => (
          <div key={f.id} className="grid grid-cols-1 gap-0.5 sm:grid-cols-3 sm:gap-3 py-3 text-sm">
            <dt className="text-muted-foreground">{f.name}</dt>
            <dd className="sm:col-span-2 min-w-0 break-words">{renderFieldValue(f, data[f.slug])}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function renderFieldValue(f: FieldDef, raw: unknown): React.ReactNode {
  if (raw == null || raw === "") return <span className="text-muted-foreground">{"-"}</span>;
  if (f.field_type === "date" && typeof raw === "string") {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d.toLocaleDateString();
  }
  if (f.field_type === "long_text") {
    return <span className="whitespace-pre-wrap">{String(raw)}</span>;
  }
  if ((f.field_type === "multi_select" || f.field_type === "indication_picker" || f.field_type === "sku_picker") && Array.isArray(raw)) {
    if (raw.length === 0) return <span className="text-muted-foreground">{"-"}</span>;
    return (
      <div className="flex flex-wrap gap-1">
        {raw.map((v, i) => <span key={i} className="text-xs px-2 py-0.5 rounded-full bg-muted">{labelForOpt(f, v)}</span>)}
      </div>
    );
  }
  if (f.options) return labelForOpt(f, raw);
  return String(raw);
}

function labelForOpt(f: FieldDef, raw: unknown): string {
  if (!f.options) return String(raw);
  const found = f.options.find((o) => String(o.value) === String(raw));
  return found ? found.label : String(raw);
}

function HistoryTimeline({ entries }: { entries: HistoryEntry[] }) {
  if (entries.length === 0) {
    return <Card className="p-6 text-sm text-muted-foreground"><HistoryIcon className="inline h-4 w-4 mr-1.5" />No transitions yet. The document is at its initial stage.</Card>;
  }
  // Newest first for display; the API returns chronological (oldest-first)
  // order since other logic (transitionCount, etc.) depends on that.
  const sorted = [...entries].reverse();
  return (
    <Card className="p-6">
      <ol className="space-y-4">
        {sorted.map((e) => (
          <li key={e.id} className="flex gap-3 text-sm">
            <div className={cn(
              "mt-1 h-2 w-2 rounded-full flex-shrink-0",
              e.is_emergency_bypass ? "bg-red-600" : "bg-primary",
            )} />
            <div className="flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium">{e.performed_by_name}</span>
                {e.is_emergency_bypass && (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide font-semibold bg-red-600 text-white"
                    data-testid="badge-emergency-bypass"
                  >
                    Emergency bypass
                  </span>
                )}
                {e.parallel_assignment_id != null && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide font-medium bg-violet-50 text-violet-700 border border-violet-200">
                    Parallel review decision
                  </span>
                )}
                {e.acting_for_name && (
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200">
                    acting for {e.acting_for_name}
                  </span>
                )}
                <span className="text-xs px-1.5 py-0.5 rounded bg-primary/10 text-primary">{e.action_label}</span>
                <span className="text-muted-foreground text-xs">
                  {e.from_stage_id === e.to_stage_id
                    ? `at ${e.to_stage_name}`
                    : `${e.from_stage_name} -> ${e.to_stage_name}`}
                </span>
                {e.approval_code && (
                  <span className="font-mono text-xs px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-300">{e.approval_code}</span>
                )}
                {e.assigned_to_name && (
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200">
                    assigned to {e.assigned_to_name}
                  </span>
                )}
              </div>
              <div className="text-xs text-muted-foreground mt-0.5">{fmtDate(e.performed_at)}</div>
              {e.comment && <div className="text-sm mt-1 border-l-2 border-muted pl-2 text-muted-foreground">{e.comment}</div>}
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

// CMS-83: human-readable label + icon/tint per audit action. Unrecognized
// actions still render (raw action string as the label) so a future action
// type never disappears from the tab, just shows unstyled.
const AUDIT_ACTION_DEFS: Record<string, { label: string; Icon: typeof Upload; tint: string }> = {
  "asset.upload":            { label: "Uploaded asset",            Icon: Upload,    tint: "bg-sky-50 text-sky-700 border-sky-200" },
  "asset.delete":            { label: "Deleted asset",             Icon: Trash2,    tint: "bg-red-50 text-red-700 border-red-200" },
  // CMS-93: "View & Annotate" renders the file inline (a view); only a real
  // attachment response (explicit "Download source", Tier-3 originals, etc.)
  // is a download. Two actions so the trail says which one actually happened.
  "asset.view":              { label: "Viewed asset",              Icon: Eye,       tint: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  "asset.download":          { label: "Downloaded asset",          Icon: Download,  tint: "bg-slate-50 text-slate-700 border-slate-200" },
  "download_request.create": { label: "Requested download access", Icon: KeyRound,  tint: "bg-amber-50 text-amber-700 border-amber-200" },
  "download_request.approve":{ label: "Approved download request", Icon: Check,     tint: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  "download_request.deny":   { label: "Denied download request",   Icon: XCircle,   tint: "bg-red-50 text-red-700 border-red-200" },
  // An Approved Email's review document also carries its email's events, design to CRM.
  "crm_email_template.submitted":   { label: "Email submitted for MLR review", Icon: Send,          tint: "bg-sky-50 text-sky-700 border-sky-200" },
  "crm_email_template.approved":    { label: "Email approved",                 Icon: Check,         tint: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  "crm_email_template.published":   { label: "Email published to the CRM",     Icon: Globe2,        tint: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  "crm_email_template.withdrawn":   { label: "Email withdrawn from the CRM",   Icon: Ban,           tint: "bg-red-50 text-red-700 border-red-200" },
  "crm_email_template.returned_to_creator": { label: "Email returned to its author", Icon: RotateCcw, tint: "bg-amber-50 text-amber-700 border-amber-200" },
  "crm_email_publication.active":   { label: "Recorded as live (Approved Email channel)", Icon: Globe2, tint: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  "crm_email_publication.recalled": { label: "Recorded as recalled (Approved Email channel)", Icon: Ban, tint: "bg-red-50 text-red-700 border-red-200" },
  "crm_email_publication.expired":  { label: "Recorded as out of market (Approved Email channel)", Icon: Archive, tint: "bg-slate-50 text-slate-700 border-slate-200" },
  "document.claim_auto_linked":     { label: "Claim linked automatically (exact match)", Icon: Tag, tint: "bg-indigo-50 text-indigo-700 border-indigo-200" },
};

// Pull a short one-line summary out of whichever payload the action carries
// (file_name for assets, reason/denial_reason for download requests).
function auditEntrySummary(e: AuditLogEntry): string | null {
  try {
    const after = e.after_json ? (JSON.parse(e.after_json) as Record<string, unknown>) : null;
    const before = e.before_json ? (JSON.parse(e.before_json) as Record<string, unknown>) : null;
    if (e.action === "asset.upload" || e.action === "document.create") {
      const details = [
        typeof after?.file_name === "string" ? after.file_name : null,
        typeof after?.mime_type === "string" ? after.mime_type : null,
        typeof after?.file_size === "number" ? `${after.file_size.toLocaleString()} B` : null,
        after?.binder_id != null ? `Binder ${after.binder_name ?? ""} (#${after.binder_id})` : null,
        after?.binder_section_id != null ? `Section ${after.binder_section_number ?? ""} ${after.binder_section_name ?? ""} (#${after.binder_section_id})` : null,
        after?.upload_batch_id != null ? `Upload batch #${after.upload_batch_id}` : null,
        after?.bulk_job_id != null ? `Bulk job #${after.bulk_job_id}` : null,
      ].filter(Boolean);
      if (details.length) return details.join(" · ");
    }
    const fileName = (after?.file_name ?? before?.file_name) as string | undefined;
    if (fileName) return fileName;
    const reason = (after?.reason ?? after?.denial_reason) as string | undefined;
    return reason ?? null;
  } catch {
    return null;
  }
}

function AuditLogTimeline({ entries }: { entries: AuditLogEntry[] }) {
  if (entries.length === 0) {
    return (
      <Card className="p-6 text-sm text-muted-foreground">
        <Shield className="inline h-4 w-4 mr-1.5" />No asset or access events recorded yet.
      </Card>
    );
  }
  return (
    <Card className="p-6">
      <ol className="space-y-4">
        {entries.map((e) => {
          const def = AUDIT_ACTION_DEFS[e.action] ?? { label: e.action, Icon: Shield, tint: "bg-muted text-muted-foreground border-muted" };
          const summary = auditEntrySummary(e);
          return (
            <li key={e.id} className="flex gap-3 text-sm">
              <span className={cn("mt-0.5 h-5 w-5 shrink-0 rounded-full flex items-center justify-center border", def.tint)}>
                <def.Icon className="h-3 w-3" />
              </span>
              <div className="flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium">{e.actor_name ?? "Unknown user"}</span>
                  {e.actor_id != null && <span className="text-xs text-muted-foreground">User ID {e.actor_id}</span>}
                  <span className={cn("text-xs px-1.5 py-0.5 rounded border", def.tint)}>{def.label}</span>
                  {e.row_hash && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span
                          className="font-mono text-[10px] text-muted-foreground/70 cursor-help"
                          data-testid={`audit-hash-${e.id}`}
                        >
                          #{e.row_hash.slice(0, 8)}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs text-xs font-mono break-all">
                        Tamper-evidence hash (21 CFR Part 11): {e.row_hash}
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">{formatAuditTimestamp(e.created_at)}</div>
                {summary && <div className="text-sm mt-1 border-l-2 border-muted pl-2 text-muted-foreground">{summary}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

function ESignaturesList({ items }: { items: ESignature[] }) {
  if (items.length === 0) {
    return <Card className="p-6 text-sm text-muted-foreground"><FileSignature className="inline h-4 w-4 mr-1.5" />No electronic signatures yet.</Card>;
  }
  return (
    <Card className="p-6 space-y-4">
      {items.map((s) => (
        <div key={s.id} className="border rounded-md p-3 text-sm">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <div className="font-medium">{s.signer_name_snapshot}</div>
              <div className="text-xs text-muted-foreground">{s.signer_email_snapshot}</div>
            </div>
            <div className="text-right space-y-0.5">
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-xs px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">{s.meaning}</span>
                <span className={cn(
                  "text-xs px-1.5 py-0.5 rounded border uppercase tracking-wide",
                  s.intent === "approve" && "bg-emerald-50 text-emerald-700 border-emerald-200",
                  s.intent === "reject" && "bg-red-50 text-red-700 border-red-200",
                  s.intent === "acknowledge" && "bg-amber-50 text-amber-700 border-amber-200",
                )}>{s.intent}</span>
              </div>
              <div className="text-xs text-muted-foreground">{fmtDate(s.signed_at)}</div>
            </div>
          </div>
          <p className="mt-2 italic text-muted-foreground">"{s.statement_text}"</p>
          <div className="mt-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-xs text-muted-foreground font-mono cursor-help">
                  hash: {s.binding_hash.slice(0, 16)}…
                </span>
              </TooltipTrigger>
              <TooltipContent className="font-mono break-all max-w-md">{s.binding_hash}</TooltipContent>
            </Tooltip>
          </div>
          <Collapsible className="mt-2">
            <CollapsibleTrigger className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1 [&[data-state=open]>svg.chev-right]:hidden [&[data-state=closed]>svg.chev-down]:hidden">
              <ChevronRight className="h-3 w-3 chev-right" />
              <ChevronDown className="h-3 w-3 chev-down" />
              Details
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-1.5 text-xs text-muted-foreground space-y-0.5 pl-4 border-l-2 border-muted">
              <div><span className="font-medium">IP:</span> {s.ip_address ?? "-"}</div>
              <div className="break-all"><span className="font-medium">User-Agent:</span> {s.user_agent ?? "-"}</div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ))}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// ParallelReviewCard — migration 048.
// Shows every mandatory reviewer's slot for the CURRENT round of the current
// parallel stage: who has decided, what they said, and how long the reviewers
// still pending have left. Prior rounds stay in the database (never deleted)
// and surface through the History tab's transition trail.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// PriorityPicker — migration 051. Priority is scheduling metadata, not
// regulated content: changing it creates no new document version and is not
// blocked by the approval content-lock (an approved document awaiting
// distribution can still be re-prioritised). A legal hold does block it.
// ---------------------------------------------------------------------------
function PriorityPicker({
  documentId, priority, disabled,
}: {
  documentId: number;
  priority: string;
  disabled?: boolean;
}) {
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const current = (PRIORITIES as readonly string[]).includes(priority)
    ? (priority as Priority)
    : "medium";

  async function change(next: string) {
    if (next === current) return;
    setSaving(true);
    try {
      await apiPatch(`/api/documents/${documentId}`, { priority: next });
      qc.invalidateQueries({ queryKey: ["document", documentId] });
      qc.invalidateQueries({ queryKey: ["my-tasks"] });
    } finally {
      setSaving(false);
    }
  }

  if (disabled) return <PriorityBadge priority={current} />;

  return (
    <Select value={current} onValueChange={change} disabled={saving}>
      <SelectTrigger
        // -my-2 py-2 below sm: a 44px tap target around the badge without the
        // badge itself growing or the header row getting taller.
        className="-my-3 h-auto w-auto gap-1 border-0 bg-transparent px-0 py-3 shadow-none focus:ring-0 sm:my-0 sm:p-0"
        data-testid="select-document-priority"
        aria-label="Document priority"
      >
        <PriorityBadge priority={current} />
      </SelectTrigger>
      <SelectContent>
        {PRIORITIES.map((p) => (
          <SelectItem key={p} value={p}>{PRIORITY_META[p].label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// ---------------------------------------------------------------------------
// AmendmentBanner — migration 049.
//
// Shows the before/after diff of the document's data_json for the open minor
// amendment. This is the deliberate stand-in for "unlock only the fields the
// amendment addresses": there is no field-level lock primitive anywhere in
// this codebase, so the whole document is unlocked for the window and the diff
// is what keeps every change visible.
// ---------------------------------------------------------------------------
function AmendmentBanner({
  amendment, currentData, onComplete,
}: {
  amendment: OpenAmendment;
  currentData: Record<string, unknown>;
  onComplete: () => void;
}) {
  const base = amendment.base_data ?? {};
  const keys = Array.from(new Set([...Object.keys(base), ...Object.keys(currentData)])).sort();
  const changed = keys.filter(
    (k) => JSON.stringify(base[k]) !== JSON.stringify(currentData[k]),
  );
  const show = (v: unknown) => (v === undefined ? "—" : JSON.stringify(v));

  return (
    <div
      className="mb-4 rounded-md border border-amber-400/50 bg-amber-400/10 p-4"
      data-testid="banner-amendment"
      role="status"
    >
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0 text-sm">
          <p className="font-semibold text-amber-700 uppercase tracking-wide text-xs">
            Amendment in progress
            {amendment.requires_full_review && " — full review"}
          </p>
          <p className="mt-1.5 text-amber-800">
            <span className="font-medium">{amendment.amendment_type.replace(/_/g, " ")}</span>
            {" — "}{amendment.reason}
          </p>
          {amendment.requires_full_review ? (
            <p className="mt-1 text-xs text-amber-800/90">
              A child document is running the full lifecycle
              {amendment.child_document_id ? ` (#${amendment.child_document_id})` : ""}. This
              approved document stays locked until that child is approved.
            </p>
          ) : (
            <p className="mt-1 text-xs text-amber-800/90">
              The document is unlocked for editing. Completing the amendment re-locks it and
              issues a new approval code
              {amendment.previous_approval_code
                ? `, superseding ${amendment.previous_approval_code}.`
                : "."}
            </p>
          )}
        </div>
        {!amendment.requires_full_review && (
          <Button size="sm" onClick={onComplete} data-testid="button-complete-amendment">
            Complete Amendment
          </Button>
        )}
      </div>

      {!amendment.requires_full_review && (
        <div className="mt-3 border-t border-amber-400/40 pt-3">
          <p className="text-xs font-semibold text-amber-700 uppercase tracking-wide mb-1.5">
            Changes so far
          </p>
          {changed.length === 0 ? (
            <p className="text-xs text-amber-800/90">Nothing has been changed yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="text-xs w-full">
                <thead>
                  <tr className="text-left text-amber-700/80">
                    <th className="pr-4 pb-1 font-medium">Field</th>
                    <th className="pr-4 pb-1 font-medium">Before</th>
                    <th className="pb-1 font-medium">After</th>
                  </tr>
                </thead>
                <tbody>
                  {changed.map((k) => (
                    <tr key={k} className="align-top">
                      <td className="pr-4 py-0.5 font-mono text-amber-900">{k}</td>
                      <td className="pr-4 py-0.5 text-amber-800/80 line-through">{show(base[k])}</td>
                      <td className="py-0.5 text-amber-900">{show(currentData[k])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// LegalHoldBanner — a held document is frozen. Rendered above everything else
// on the detail page; every action affordance is disabled while it is showing.
// The server enforces this independently (performTransition refuses first of
// all, and every document write route answers 423) — the banner exists so the
// user is told why, not to be the gate.
// ---------------------------------------------------------------------------
function LegalHoldBanner({ hold }: { hold: LegalHoldInfo }) {
  return (
    <div
      className="mb-4 rounded-md border border-red-500/40 bg-red-500/10 p-4"
      data-testid="banner-legal-hold"
      role="alert"
    >
      <div className="flex items-start gap-3">
        <Lock className="h-4 w-4 mt-0.5 text-red-600 shrink-0" />
        <div className="min-w-0 text-sm">
          <p className="font-semibold text-red-700 uppercase tracking-wide text-xs">
            Legal hold: {hold.name}
          </p>
          <p className="mt-1.5 text-red-700"><span className="font-medium">Reason:</span> {hold.reason}</p>
          {(hold.placed_by_name || hold.placed_at) && (
            <p className="mt-0.5 text-red-700/90 text-xs">
              Placed by {hold.placed_by_name ?? "—"}
              {hold.placed_at ? ` on ${new Date(hold.placed_at).toLocaleDateString()}` : ""}
            </p>
          )}
          <p className="mt-2 text-red-700">
            This document is frozen. No transitions, edits, or distribution are permitted until the
            hold is released.
          </p>
          <p className="mt-0.5 text-red-700/90 text-xs">Contact: Compliance Officer</p>
        </div>
      </div>
    </div>
  );
}

function ParallelReviewCard({
  status, className,
}: {
  status: ParallelReviewStatus;
  className?: string;
}) {
  const total = status.assignments.filter((a) => a.is_mandatory).length;
  function slaLabel(a: ParallelReviewAssignment): string | null {
    if (a.status !== "pending" || !a.sla_due_at) return null;
    const days = Math.ceil((new Date(a.sla_due_at).getTime() - Date.now()) / 86_400_000);
    if (days < 0) return `SLA: ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} overdue`;
    return `SLA: ${days} day${days === 1 ? "" : "s"} remaining`;
  }
  const STATUS_STYLE: Record<ParallelReviewAssignment["status"], { label: string; cls: string }> = {
    approved: { label: "Approved", cls: "bg-emerald-500/10 text-emerald-600 border-emerald-500/30" },
    rejected: { label: "Rejected", cls: "bg-red-500/10 text-red-600 border-red-500/30" },
    waived:   { label: "Waived",   cls: "bg-slate-500/10 text-slate-600 border-slate-500/30" },
    pending:  { label: "Pending",  cls: "bg-amber-500/10 text-amber-600 border-amber-500/30" },
  };
  return (
    <Card className={cn("p-4", className)} data-testid="card-parallel-review">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">
          Parallel Review
        </h3>
        <span className="text-xs text-muted-foreground">
          {status.decided_count} of {total} reviewer{total === 1 ? "" : "s"} decided
          {status.round > 1 && <span className="ml-1.5">· round {status.round}</span>}
        </span>
      </div>
      {status.assignments.length === 0 && (
        <p className="text-xs text-muted-foreground">
          No reviewer assignments have been opened for this stage yet — they are created when the
          first reviewer submits a decision.
        </p>
      )}
      <ul className="space-y-2">
        {status.assignments.map((a) => {
          const st = STATUS_STYLE[a.status];
          return (
            <li key={a.assignment_id} className="flex items-start justify-between gap-3 text-sm">
              <div className="min-w-0">
                <span className="font-medium">{a.role}</span>
                {a.reviewer && <span className="text-muted-foreground"> — {a.reviewer}</span>}
                {a.comment && (
                  <div className="text-xs text-muted-foreground truncate">“{a.comment}”</div>
                )}
                {slaLabel(a) && <div className="text-xs text-muted-foreground">{slaLabel(a)}</div>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {a.decided_at && (
                  <span className="text-xs text-muted-foreground">
                    {new Date(a.decided_at).toLocaleDateString()}
                  </span>
                )}
                <span className={cn("text-[10px] px-1.5 py-0.5 rounded border uppercase tracking-wide font-medium", st.cls)}>
                  {st.label}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {status.all_decided && status.has_rejection && (
        <p className="mt-3 text-xs text-red-600">
          All reviewers decided and at least one rejected — the document has been sent back.
        </p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// RestartWorkflowButton - Step 17
// Shown on the detail header when:
//   - document is Approved (current stage issues_approval_code=1)
//   - within 90 calendar days of approved_at
//   - caller is the Initiator OR holds brand-manager role
// Renders disabled with tooltip after the 90-day window.
// ---------------------------------------------------------------------------
function RestartWorkflowButton({
  doc, user, userRoles, onClick,
}: {
  doc: DocDetail["document"] & { issues_approval_code?: number };
  user: { id: number; roles?: string[] } | null;
  userRoles: string[];
  onClick: () => void;
}) {
  const stage = (doc as unknown as { issues_approval_code?: number });
  // We use the detail data via `doc` which has the stage info embedded in
  // the parent component - easier to receive `currentStage` from above, but
  // here we pass the pre-resolved value we already have from `detailQ`.
  // The button is invisible until we know the document is truly Approved.
  // `doc` as stored is the document row from DocDetail; the caller already
  // has `stage` so we use that, but to avoid prop-drilling we accept the
  // full `doc` here and rely on the parent to only render this button
  // when showing an approved document header. The parent unconditionally
  // renders us - we do the eligibility check internally.

  // The component can't inspect `currentStage.issues_approval_code` directly
  // because `DocDetail.document` doesn't include it. Instead we receive
  // `currentStageIssuesApprovalCode` from a caller shim. For simplicity we
  // accept `doc` which now carries `approved_at` and `superseded_at`.

  const isApproved = !!(doc.approved_at) && !(doc.superseded_at);
  if (!isApproved) return null;

  const isInitiator = user?.id === doc.created_by;
  const isBrandManager = userRoles.includes("brand-manager");
  if (!isInitiator && !isBrandManager) return null;

  const approvedAt = doc.approved_at ? new Date(doc.approved_at) : null;
  const daysSinceApproval = approvedAt
    ? (Date.now() - approvedAt.getTime()) / (1000 * 60 * 60 * 24)
    : Infinity;
  const withinWindow = daysSinceApproval <= 90;
  const daysLeft = approvedAt ? Math.max(0, 90 - Math.floor(daysSinceApproval)) : 0;

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={withinWindow ? onClick : undefined}
        disabled={!withinWindow}
        title={withinWindow ? "Restart approval workflow to create a new version" : `90-day restart window closed (${daysLeft} days remaining)`}
        className={cn(
          "inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border font-medium transition-colors",
          withinWindow
            ? "border-violet-300 bg-violet-50 text-violet-700 hover:bg-violet-100 cursor-pointer"
            : "border-slate-200 bg-slate-50 text-slate-400 cursor-not-allowed",
        )}
      >
        <RefreshCw className="h-3 w-3" />
        Restart Workflow
      </button>
      {!withinWindow && (
        <span className="text-[10px] text-muted-foreground">90-day window closed</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// RestartWorkflowModal - Step 17
// Confirmation dialog that collects the restart reason (ΓëÑ20 chars) and calls
// POST /api/documents/:id/restart, then navigates to the child document.
// ---------------------------------------------------------------------------
function RestartWorkflowModal({
  document: doc,
  onClose,
  onSuccess,
}: {
  document: DocDetail["document"];
  onClose: () => void;
  onSuccess: (childId: number) => void;
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (reason.trim().length < 20) {
      setError("Reason must be at least 20 characters.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await apiFetch<{ child_document_id: number; child_document_number: string; version_number: number }>(
        `/api/documents/${doc.id}/restart`,
        { method: "POST", body: JSON.stringify({ reason: reason.trim() }) },
      );
      onSuccess(result.child_document_id);
    } catch (e: unknown) {
      const err = e as { message?: string; body?: { error?: string } };
      const code = err?.body?.error;
      const friendly: Record<string, string> = {
        restart_window_closed: "The 90-day restart window has closed for this document.",
        not_approved: "This document has not yet received an approval code.",
        not_initiator_or_brand_manager: "Only the document Initiator or a Brand Manager can restart the workflow.",
        reason_too_short: "Reason must be at least 20 characters.",
      };
      setError(friendly[code ?? ""] ?? (err?.message ?? "An unexpected error occurred."));
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-background border rounded-lg shadow-xl w-full max-w-md p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="flex-shrink-0 p-2 rounded-md bg-violet-50 border border-violet-200">
            <RefreshCw className="h-5 w-5 text-violet-600" />
          </div>
          <div>
            <h2 className="text-base font-semibold">Restart Approval Workflow</h2>
            <p className="text-sm text-muted-foreground mt-0.5">
              A new version of <strong>{doc.document_number}</strong> will be created at Version {(doc.version_number ?? 1) + 1} and enter Draft. The current approved version will be marked <em>Superseded</em> once the new version is approved.
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="restart-reason" className="text-sm font-medium">
            Reason for restart <span className="text-muted-foreground font-normal">(required, min 20 chars)</span>
          </label>
          <textarea
            id="restart-reason"
            rows={4}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Describe why the workflow needs to be restarted…"
            className="w-full rounded-md border bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-violet-400"
          />
          <div className="flex items-center justify-between">
            <span className={cn("text-xs", reason.trim().length >= 20 ? "text-muted-foreground" : "text-amber-600")}>
              {reason.trim().length} / 20 min chars
            </span>
          </div>
        </div>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-4 py-2 text-sm rounded-md border hover:bg-muted transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || reason.trim().length < 20}
            className="px-4 py-2 text-sm rounded-md bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50 transition-colors"
          >
            {submitting ? "Creating…" : "Restart Workflow"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// VersionsTab - Step 17
// Renders the full version family history for a document.
// Queries GET /api/documents/:id/versions which traverses parent_document_id
// to root, then collects all descendants ordered by version_number ASC.
// ---------------------------------------------------------------------------
interface VersionRow {
  id: number;
  document_number: string;
  version_number: number;
  title: string;
  created_at: string;
  approved_at: string | null;
  superseded_at: string | null;
  restart_reason: string | null;
  current_stage_name: string | null;
  approval_code: string | null;
  is_current: boolean;
}

function VersionsTab({ documentId, currentDocId, familyOnly = false }: { documentId: number; currentDocId: number; familyOnly?: boolean }) {
  const versionsQ = useQuery({
    queryKey: ["document-versions", documentId],
    queryFn: () => apiFetch<VersionRow[]>(`/api/documents/${documentId}/versions`),
  });

  if (familyOnly && (versionsQ.isLoading || versionsQ.isError || (versionsQ.data ?? []).length < 2)) return null;
  if (versionsQ.isLoading) return <div className="p-4 text-muted-foreground text-sm">Loading related documents…</div>;
  if (versionsQ.isError) return <div className="p-4 text-sm text-red-600">Failed to load related documents.</div>;

  const rows = versionsQ.data ?? [];
  if (rows.length === 0) return <div className="p-4 text-sm text-muted-foreground">No related documents.</div>;

  if (rows.length === 1) {
    return (
      <div className="p-4 text-sm text-muted-foreground flex items-center gap-2">
        <GitBranch className="h-4 w-4" />
        This is the only document in this family. Related documents will appear here after a workflow restart.
      </div>
    );
  }

  return (
    <div className="space-y-3 py-2">
      <p className="text-xs text-muted-foreground px-1">
        {rows.length} document{rows.length > 1 ? "s" : ""} in this family{familyOnly ? ": each new version is its own document, and the approved one stays in force until the next is approved" : ""}.
      </p>
      <div className="border rounded-lg overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 border-b">
            <tr>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Version</th>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Document #</th>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Stage</th>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Status</th>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Approved</th>
              <th className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground uppercase tracking-wider">Restart reason</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((row) => {
              const statusLabel = row.superseded_at ? "Superseded"
                : row.approval_code ? "Approved"
                : row.current_stage_name ?? "In Progress";
              const statusClass = row.superseded_at
                ? "bg-slate-100 text-slate-500 border-slate-300"
                : row.approval_code
                ? "bg-emerald-50 text-emerald-700 border-emerald-300"
                : "bg-indigo-50 text-indigo-700 border-indigo-300";

              return (
                <tr key={row.id} className={cn("hover:bg-muted/30 transition-colors", row.id === currentDocId && "bg-primary/5")}>
                  <td className="px-4 py-3 font-medium tabular-nums">
                    v{row.version_number}
                    {row.id === currentDocId && (
                      <span className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-primary text-primary-foreground">current</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <Link
                      to={`/app/documents/${row.id}`}
                      className="text-primary hover:underline font-mono text-xs"
                    >
                      {row.document_number}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">{row.current_stage_name ?? "-"}</td>
                  <td className="px-4 py-3">
                    <span className={cn("inline-flex items-center px-2 py-0.5 rounded text-xs border", statusClass)}>
                      {statusLabel}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted-foreground">
                    {row.approved_at ? fmtDate(row.approved_at) : "-"}
                  </td>
                  <td className="px-4 py-3 max-w-xs">
                    {row.restart_reason ? (
                      <span className="text-xs text-muted-foreground italic truncate block" title={row.restart_reason}>
                        {row.restart_reason.length > 60 ? row.restart_reason.slice(0, 60) + "…" : row.restart_reason}
                      </span>
                    ) : "-"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
