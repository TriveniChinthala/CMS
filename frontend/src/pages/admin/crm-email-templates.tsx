import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import {
  Mail,
  CheckCircle2,
  Clock,
  CloudUpload,
  AlertTriangle,
  RotateCcw,
  XCircle,
  Ban,
  RefreshCw,
  Layers,
  Pencil,
  CircleCheck,
  CircleX,
  UserCheck,
  ArrowLeft,
  ExternalLink,
  ChevronDown,
  Monitor,
  Smartphone,
  Tablet,
  MessageSquare,
  FlaskConical,
  MailCheck,
} from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { FacetOption } from "@/components/facet-filter";
import { buildResponsivePreviewHtml } from "./email-preview-html";
import { cn } from "@/lib/utils";
import { DetailBody, DetailHeader } from "@/pages/distribution/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { PayloadVerifier } from "./crm-email/payload-verifier";
import { useCrmEmailAccess } from "@/lib/crm-email-feature";
import { ReviewDocumentCard, ReviewStageBadge, reviewDocumentPath, type ReviewDocumentInfo } from "./crm-email/review-document";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  CrmMetadataForm,
  crmMetadataFromRow,
  parseLabels,
  parseFields,
  crmMetadataToRequest,
  crmMetadataErrorsFromApi,
  validateCrmMetadataClient,
  type CrmMetadataValue,
  type CrmMetadataErrors,
} from "./crm-metadata-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CrmTemplateStatus =
  | "pending_approval"
  | "approved"
  | "rejected"
  | "published"
  | "publish_failed"
  | "withdrawn"
  | "expired"
  | "superseded"
  | "in_mlr_review"
  | "returned_to_creator";

export interface CrmEmailTemplateLifecycleRow {
  id: number;
  tenant_id: number;
  email_template_key: string;
  version: number;
  subject_snapshot: string;
  body_html_snapshot: string;
  headline_snapshot: string | null;
  preheader_snapshot: string | null;
  placeholder_tokens: string | null;
  crm_status: CrmTemplateStatus;
  submitted_by: number | null;
  submitted_at: string;
  submittedByName?: string | null;
  /** Migration 182: the MLR review document this submission is a version of, and where it stands. */
  review?: ReviewDocumentInfo | null;
  approved_by: number | null;
  approved_at: string | null;
  approvedByName?: string | null;
  approval_notes: string | null;
  valid_from: string | null;
  valid_until: string | null;
  rejected_by: number | null;
  rejected_at: string | null;
  rejection_reason: string | null;
  crm_template_id: string | null;
  crm_published_at: string | null;
  crm_last_sync_at: string | null;
  crm_publish_error: string | null;
  crm_publish_attempts: number;
  withdrawn_by: number | null;
  withdrawn_at: string | null;
  withdrawal_reason: string | null;
  publish_idempotency_key: string | null;
  cms_document_id: string | null;
  template_name: string | null;
  brand: string | null;
  language: string | null;
  product_sku_code: string | null;
  /** Migration 156: the product of the source document at submission; null on templates from before products. */
  product_id?: number | null;
  product_name?: string | null;
  product_code?: string | null;
  mlr_reference: string | null;
  allowed_content_ids: string | null;
  /** JSON { "<document number>": "<label>" }: the link text of each document. */
  attachment_labels?: string | null;
  /** JSON of the request body of the last publish attempt, exactly as sent to Salesforce. */
  crm_publish_payload?: string | null;
  /** What Salesforce answered to the last successful publish. */
  crm_publish_response?: string | null;
  /** Set when that answer says Salesforce could not do all of it (documents not found). */
  crm_publish_warning?: string | null;
  /** G2 (migration 192): staged in the CRM for testers (under <CRM id>~TEST) and when that ended. */
  crm_staged_at?: string | null;
  crm_unstaged_at?: string | null;
  /** The permanent preview links the published template carries, on this server, to try. */
  previewLinks?: Array<{ cmsDocumentId: string; label: string; url: string }>;
  /** How often each document was opened through the template's permanent preview links. */
  templateViewStats?: Array<{ cmsDocumentId: string; title: string | null; viewCount: number; lastViewedAt: string | null }>;
  fields_json?: string | null;
  source_document_id: number | null;
  /** The MLR review document holding this submission (migration 182). */
  document_id?: number | null;
  content_type: string | null;
  emailsSent?: number;
  emailsFailed?: number;
  lastEmailAt?: string | null;
  asset_url: string | null;
  content_hash: string | null;
  previewHtml?: string;
  updated_at: string;
}

/** One email Salesforce / the iPad reported sending with this template (the CMS does not send emails). */
interface CrmSendHistoryItem {
  id: number;
  request_id: string;
  /** Masked (j***@hospital.org). */
  recipient_email: string;
  crm_record_ref: string | null;
  status: "pending" | "sent" | "failed" | "skipped";
  error: string | null;
  message_id: string | null;
  initiated_at: string;
  lifecycle_id: number | null;
  cms_document_id: string | null;
  template_version: number | null;
  channel: string | null;
  rep_name: string | null;
  sent_at: string | null;
  /** What the rep chose in the template's fields for this email (field key -> value), when it was reported. */
  fieldValues?: Record<string, string> | null;
  /** Codes for values that are not what the template was approved with, e.g. "field_value_not_allowed:product". */
  fieldProblems?: string[];
  /** P1-10 (migration 189): what the CRM's mail provider reported after the send. */
  delivery_status?: "accepted" | "temporary_failure" | "delivered" | "bounced" | "complained" | null;
  bounce_reason?: string | null;
  open_count?: number;
  click_count?: number;
  unsubscribed_at?: string | null;
  complained_at?: string | null;
  /** N2 (migration 191): 0 = sent untracked (no tracking consent), so opens and clicks are never reported. */
  tracked?: number | null;
  /** G2 (migration 192): a tester's send of the staged copy, never to a doctor. */
  is_test?: number;
  /** G1 (migration 194): the approved fragments this email carried, in order. */
  fragments?: Array<{ cmsDocumentId: string; name: string | null; contentHash: string | null; lifecycleId: number | null }>;
  /** Sent, and the template lists documents, but Salesforce never asked for CMS links: the email carried storage addresses. */
  viewLinksMissing?: boolean;
  /** Attached documents: links made for this email and how often the doctor opened them. */
  documentViews?: Array<{
    cmsDocumentId: string;
    title: string | null;
    viewCount: number;
    lastViewedAt: string | null;
    revoked: boolean;
    expiresAt: string;
  }>;
}

interface LifecycleDetailResponse extends CrmEmailTemplateLifecycleRow {
  sendHistory: CrmSendHistoryItem[];
  /** Review comments on this email (migration 177): all of them, and the ones still open. */
}

interface CrmPayloadPreview {
  payload: Record<string, unknown>;
  missingFields: string[];
  /** Not blocking, e.g. "Product not set" on a template submitted before products. */
  warnings?: string[];
  templateFile: { schemaVersion: number; subject: string; bodyText: string; fields?: unknown[]; attachments?: Array<{ cmsDocumentId: string; title: string; url?: string }> };
  /** The application address the links and the file link are built on. */
  baseUrl?: string;
}

interface PublishCheckItem {
  key: string;
  label: string;
  status: "ok" | "fail" | "warn";
  message: string;
}

interface PublishReadiness {
  ready: boolean;
  checks: PublishCheckItem[];
  availableInMs: number | null;
}

export interface ListResponse {
  total: number;
  page: number;
  limit: number;
  /** Templates per status under the chosen filters, whichever tab is open (tab labels and the summary strip). */
  statusCounts?: Record<string, number>;
  /** The choices of the Brand / Product / Distribution type filters with their counts. */
  facets?: { brand: FacetOption[]; product: FacetOption[]; type: FacetOption[] };
  rows: CrmEmailTemplateLifecycleRow[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function getStatusBadge(status: CrmTemplateStatus) {
  switch (status) {
    case "pending_approval":
      return (
        <Badge className="bg-amber-500/15 text-amber-700 hover:bg-amber-500/20 border-amber-300 dark:border-amber-800">
          <Clock className="w-3 h-3 mr-1" /> Pending Review
        </Badge>
      );
    case "approved":
      return (
        <Badge className="bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 border-emerald-300 dark:border-emerald-800">
          <CheckCircle2 className="w-3 h-3 mr-1" /> Approved
        </Badge>
      );
    case "published":
      return (
        <Badge className="bg-blue-500/15 text-blue-700 hover:bg-blue-500/20 border-blue-300 dark:border-blue-800">
          <CloudUpload className="w-3 h-3 mr-1" /> Published to CRM
        </Badge>
      );
    case "publish_failed":
      return (
        <Badge className="bg-rose-500/15 text-rose-700 hover:bg-rose-500/20 border-rose-300 dark:border-rose-800">
          <AlertTriangle className="w-3 h-3 mr-1" /> Publish Failed
        </Badge>
      );
    case "rejected":
      return (
        <Badge className="bg-red-500/15 text-red-700 hover:bg-red-500/20 border-red-300 dark:border-red-800">
          <XCircle className="w-3 h-3 mr-1" /> Rejected
        </Badge>
      );
    case "withdrawn":
      return (
        <Badge className="bg-slate-500/15 text-slate-700 hover:bg-slate-500/20 border-slate-300 dark:border-slate-800">
          <Ban className="w-3 h-3 mr-1" /> Withdrawn
        </Badge>
      );
    case "in_mlr_review":
      return (
        <Badge className="bg-violet-500/15 text-violet-700 hover:bg-violet-500/20 border-violet-300 dark:border-violet-800" title="Medical, Legal and Regulatory reviewers are reviewing it in order, before the final approver.">
          <UserCheck className="w-3 h-3 mr-1" /> In MLR review
        </Badge>
      );
    case "returned_to_creator":
      return (
        <Badge className="bg-orange-500/15 text-orange-700 hover:bg-orange-500/20 border-orange-300 dark:border-orange-800" title="A reviewer sent it back to its creator, who edits it and submits it again.">
          <RotateCcw className="w-3 h-3 mr-1" /> Returned to creator
        </Badge>
      );
    case "expired":
      return (
        <Badge className="bg-stone-500/15 text-stone-700 hover:bg-stone-500/20 border-stone-300 dark:border-stone-800">
          <RotateCcw className="w-3 h-3 mr-1" /> Expired
        </Badge>
      );
    case "superseded":
      return (
        <Badge
          className="bg-purple-500/15 text-purple-700 hover:bg-purple-500/20 border-purple-300 dark:border-purple-800"
          title="A newer version of this template was published to the CRM and replaced this one. It stays here as history and is no longer offered to reps."
        >
          <Layers className="w-3 h-3 mr-1" /> Superseded
        </Badge>
      );
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

const prettyJson = (raw: string): string => {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
};

/** A block of JSON to read and copy: what a test captures to compare with Salesforce and the iPad. */
function CaptureBlock({ label, text, hint, testId }: { label: string; text: string; hint: React.ReactNode; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs text-muted-foreground">{label}</Label>
        <Button
          type="button" variant="ghost" size="sm" className="h-6 px-2 text-[11px]"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="p-2.5 rounded-md border border-border bg-muted/40 text-[11px] font-mono overflow-auto max-h-72 whitespace-pre-wrap break-all" data-testid={testId}>
        {text}
      </pre>
      <p className="text-[11px] text-muted-foreground">{hint}</p>
    </div>
  );
}

/**
 * A group of fields the reader can wrap up: the chevron at the right of the header folds the group away.
 * `summary` stays visible beside the title while it is folded, so the key line is never lost.
 */
function WrapSection({
  title,
  summary,
  defaultOpen = true,
  boxed = false,
  testId,
  children,
}: {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  /** A card of its own (the side column) instead of a bar inside a card. */
  boxed?: boolean;
  testId: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn("rounded-lg border border-border", boxed ? "bg-card" : "bg-muted/20")}
      data-testid={testId}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
          data-testid={`${testId}-toggle`}
          aria-label={`${open ? "Wrap up" : "Open"} ${title}`}
        >
          <span className="shrink-0 text-sm font-semibold">{title}</span>
          {!open && summary && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{summary}</span>}
          <ChevronDown className={cn("ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 border-t border-border px-3 pb-3 pt-3">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/**
 * The approved email as the doctor's mail app draws it: fitted to the width of the frame and not cropped, tall enough to
 * read the whole email, with a phone width beside the desktop one. The frame stays fully sandboxed (no scripts).
 */
export function EmailPreviewFrame({ html, compact = false }: { html: string; compact?: boolean }) {
  const [device, setDevice] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const doc = useMemo(() => buildResponsivePreviewHtml(html), [html]);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-end">
        <span className="inline-flex overflow-hidden rounded-md border text-[11px]" role="group" aria-label="Preview width">
          {([["desktop", "Desktop", Monitor], ["tablet", "iPad", Tablet], ["mobile", "Phone", Smartphone]] as const).map(([d, text, Icon]) => (
            <button
              key={d}
              type="button"
              aria-pressed={device === d}
              onClick={() => setDevice(d)}
              data-testid={`review-preview-${d}`}
              className={cn("inline-flex items-center gap-1 px-2 py-1 transition-colors", device === d ? "bg-indigo-600 text-white" : "bg-background hover:bg-muted")}
            >
              <Icon className="h-3 w-3" /> {text}
            </button>
          ))}
        </span>
      </div>
      {/* No allow-scripts and no allow-same-origin: scripts in the stored snapshot cannot run, and the frame is an isolated browsing context. */}
      <div className="flex justify-center rounded-md border border-border bg-[#f8fafc] p-2 sm:p-3 dark:bg-zinc-950">
        <iframe
          sandbox=""
          srcDoc={doc}
          title="Email body preview (sandboxed)"
          className={cn(
            "block rounded border border-border/70 bg-white shadow-sm transition-all",
            compact ? "h-[58vh] min-h-[420px]" : "h-[72vh] min-h-[480px]",
            device === "mobile" ? "w-[390px] max-w-full" : device === "tablet" ? "w-[820px] max-w-full" : "w-full",
          )}
          data-testid="review-preview-frame"
        />
      </div>
    </div>
  );
}

export interface CrmEmailTabProps {
  /** A CRM Email Approver: sees, corrects the CRM details of, approves, rejects and publishes; no withdrawing or editing the approval. */
  reviewerOnly?: boolean;
  /** The template shown: as a full review page (route .../review/:id) or, when `embedded`, as the detail pane. */
  detailPageId: number;
  /** Render compactly inside the CRM Publishing -> Email Distribution Master-Detail split pane. */
  embedded?: boolean;
  /** Mobile back-to-list callback when embedded in Master-Detail split view. */
  onBackMobile?: () => void;
  /** Notify parent list when a lifecycle mutation completes. */
  onMutated?: () => void;
  /** Open the publish dialog at once (the "Publish to CRM" button of the email editor links here). */
  openPublish?: boolean;
  /** Called when the dialog asked for by `openPublish` is closed, so the caller can clear its link. */
  onPublishOpened?: () => void;
}

/** Review, approve, publish and withdraw one submitted CRM email template (an approver cannot withdraw or edit the approval). */
export function CrmEmailTab({
  reviewerOnly = false,
  detailPageId,
  embedded = false,
  onBackMobile,
  onMutated,
  openPublish = false,
  onPublishOpened,
}: CrmEmailTabProps) {
  // The product of an email exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const { toast } = useToast();
  const qc = useQueryClient();
  // Publishing is for tenant admins and the holders of the CRM Email Publisher permission.
  const { isTenantAdmin, isPublisher } = useCrmEmailAccess();
  const canPublish = isTenantAdmin || isPublisher;
  // The template on screen is always the one the route / split pane names.
  const selectedLifecycleId = detailPageId;
  const [detailTab, setDetailTab] = useState<string>("content");

  useEffect(() => {
    setDetailTab("content");
    setEditingMeta(null);
    setMetaErrors({});
  }, [detailPageId]);

  // Withdrawal modal state
  const [withdrawModalOpen, setWithdrawModalOpen] = useState<boolean>(false);
  const [withdrawalReason, setWithdrawalReason] = useState<string>("");
  const [withdrawLocalOnly, setWithdrawLocalOnly] = useState<boolean>(false);

  // Approved stage: edit validity window + publish checklist
  const [editApprovalOpen, setEditApprovalOpen] = useState<boolean>(false);
  const [editFrom, setEditFrom] = useState<string>("");
  const [editUntil, setEditUntil] = useState<string>("");
  const [editNotes, setEditNotes] = useState<string>("");
  const [publishDialogId, setPublishDialogId] = useState<number | null>(null);

  // ?publish=1: open the publish checklist for this template once it is loaded and publishable.
  const publishOpenedFor = useRef<number | null>(null);
  const closePublishDialog = () => {
    setPublishDialogId(null);
    // Opened from the editor's link: drop ?publish=1 so a reload does not open it again.
    if (openPublish) onPublishOpened?.();
  };
  // CRM details editing (pending submissions only)
  const [editingMeta, setEditingMeta] = useState<CrmMetadataValue | null>(null);
  const [metaErrors, setMetaErrors] = useState<CrmMetadataErrors>({});

  // Query single detail
  const detailQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates", selectedLifecycleId],
    queryFn: () =>
      apiFetch<LifecycleDetailResponse>(
        `/api/admin/crm-email-templates/${selectedLifecycleId}`,
      ),
  });

  useEffect(() => {
    const st = detailQuery.data?.crm_status;
    if (!openPublish || !canPublish || publishOpenedFor.current === detailPageId) return;
    if (st !== "approved" && st !== "publish_failed") return;
    publishOpenedFor.current = detailPageId;
    setPublishDialogId(detailPageId);
  }, [openPublish, canPublish, detailPageId, detailQuery.data?.crm_status]);

  // Dry-run of the exact payload publish will send to Salesforce
  const payloadQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates", selectedLifecycleId, "crm-payload"],
    queryFn: () =>
      apiFetch<CrmPayloadPreview>(
        `/api/admin/crm-email-templates/${selectedLifecycleId}/crm-payload`,
      ),
    enabled: detailTab === "crm",
  });

  const invalidateTemplates = () => {
    qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates"] });
    qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/library"] });
    onMutated?.();
  };

  const saveMetaMutation = useMutation({
    mutationFn: ({ id, meta }: { id: number; meta: CrmMetadataValue }) =>
      apiFetch(`/api/admin/crm-email-templates/${id}/crm`, {
        method: "PATCH",
        body: JSON.stringify({ crm: crmMetadataToRequest(meta) }),
      }),
    onSuccess: () => {
      invalidateTemplates();
      setEditingMeta(null);
      setMetaErrors({});
      toast({ title: "CRM details updated" });
    },
    onError: (err: Error) => {
      const fields = crmMetadataErrorsFromApi(err);
      if (Object.keys(fields).length > 0) {
        setMetaErrors(fields);
        return;
      }
      toast({ title: "Could not save CRM details", description: err.message, variant: "destructive" });
    },
  });

  const publishMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ crm_template_id: string; crm_publish_warning?: string | null }>(
        `/api/admin/crm-email-templates/${id}/publish`,
        { method: "POST" },
      ),
    onSuccess: (data) => {
      invalidateTemplates();
      closePublishDialog();
      // Salesforce stored the template but said something was missing (its documents): do not hide it behind "success".
      toast(
        data.crm_publish_warning
          ? { title: "Published to Salesforce, with a warning", description: data.crm_publish_warning, variant: "destructive" }
          : {
              title: "Published to Salesforce CRM",
              description: `Successfully registered in CRM with Template ID: ${data.crm_template_id || "OK"}. It is now available for iPad reps.`,
            },
      );
    },
    onError: (err: Error) => {
      qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates", publishDialogId, "publish-check"] });
      toast({
        title: "Publish to CRM failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  // G2: stage in the CRM for testers only, and "send me a test" to the signed-in user's own (test-list) address.
  const stageMutation = useMutation({
    mutationFn: (id: number) => apiFetch<CrmEmailTemplateLifecycleRow>(`/api/admin/crm-email-templates/${id}/stage`, { method: "POST" }),
    onSuccess: () => {
      invalidateTemplates();
      toast({
        title: "Staged in Salesforce for testing",
        description: "Only users with the Approved Email Tester permission see it, and they can send it only to the test addresses. It is not approved by this.",
      });
    },
    onError: (err: Error) => toast({ title: "Could not stage it", description: err.message, variant: "destructive" }),
  });
  const testSendMutation = useMutation({
    mutationFn: (id: number) => apiFetch<{ sentTo: string }>(`/api/admin/crm-email-templates/${id}/test-send`, { method: "POST" }),
    onSuccess: (data) => toast({ title: "Test email sent", description: `Sent to ${data.sentTo}, marked [TEST].` }),
    onError: (err: Error) => toast({ title: "Test email not sent", description: err.message, variant: "destructive" }),
  });

  const publishCheckQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates", publishDialogId, "publish-check"],
    queryFn: () =>
      apiFetch<PublishReadiness>(`/api/admin/crm-email-templates/${publishDialogId}/publish-check`),
    enabled: publishDialogId !== null,
  });

  const validityMutation = useMutation({
    mutationFn: (v: { id: number; validFrom: string; validUntil: string; notes: string }) =>
      apiFetch(`/api/admin/crm-email-templates/${v.id}/validity`, {
        method: "PATCH",
        body: JSON.stringify({ validFrom: v.validFrom || null, validUntil: v.validUntil || null, notes: v.notes }),
      }),
    onSuccess: () => {
      invalidateTemplates();
      setEditApprovalOpen(false);
      toast({ title: "Validity window updated", description: "The approved content is unchanged." });
    },
    onError: (err: Error) =>
      toast({ title: "Could not update", description: err.message, variant: "destructive" }),
  });

  const reopenMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/admin/crm-email-templates/${id}/reopen`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => {
      invalidateTemplates();
      setEditApprovalOpen(false);
      toast({
        title: "Sent back for changes",
        description: "It is back with its creator: they edit it and submit it again, and the workflow reviews it from the first stage.",
      });
    },
    onError: (err: Error) =>
      toast({ title: "Could not reopen", description: err.message, variant: "destructive" }),
  });

  // Send a published template to Salesforce again, as the same version (e.g. once its documents exist there).
  const resyncMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ crm_publish_warning?: string | null }>(`/api/admin/crm-email-templates/${id}/resync`, { method: "POST" }),
    onSuccess: (data) => {
      invalidateTemplates();
      toast(
        data.crm_publish_warning
          ? { title: "Sent again, with a warning", description: data.crm_publish_warning, variant: "destructive" }
          : { title: "Sent to Salesforce again", description: "Salesforce rebuilt the template and answered without a warning." },
      );
    },
    onError: (err: Error) => toast({ title: "Could not send it again", description: err.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: ({ id, reason, localOnly }: { id: number; reason?: string; localOnly?: boolean }) =>
      apiFetch(`/api/admin/crm-email-templates/${id}/withdraw`, {
        method: "POST",
        body: JSON.stringify({ reason, localOnly: localOnly === true }),
      }),
    onSuccess: (_d, vars) => {
      invalidateTemplates();
      setWithdrawModalOpen(false);
      setWithdrawalReason("");
      setWithdrawLocalOnly(false);
      toast({
        title: "Template withdrawn",
        description: vars.localOnly
          ? "Withdrawn in the CMS only. Salesforce was NOT notified — the template may still be offered on iPads until it is re-pushed."
          : "Salesforce was notified; the template will disappear from iPads on their next sync and queued sends will be rejected.",
      });
    },
    onError: (err: Error) => {
      toast({
        title: "Withdrawal failed",
        description: err.message,
        variant: "destructive",
      });
    },
  });

  const openEditApproval = (row: CrmEmailTemplateLifecycleRow) => {
    setEditFrom(row.valid_from ? row.valid_from.slice(0, 10) : "");
    setEditUntil(row.valid_until ? row.valid_until.slice(0, 10) : "");
    setEditNotes(row.approval_notes ?? "");
    setEditApprovalOpen(true);
  };

  /** Attached documents of a reported email: how often the doctor opened each CMS link. */
  /** P1-10: delivery and engagement of one email, as the CRM reported it. Nothing when nothing was reported. */
  function renderDelivery(sh: CrmSendHistoryItem) {
    const labels: Record<string, { text: string; cls: string }> = {
      accepted: { text: "Accepted by the mail provider", cls: "text-slate-600" },
      temporary_failure: { text: "Delivery delayed", cls: "text-amber-700" },
      delivered: { text: "Delivered", cls: "text-emerald-700" },
      bounced: { text: "Bounced", cls: "text-rose-700" },
      complained: { text: "Marked as spam", cls: "text-rose-700" },
    };
    const parts: string[] = [];
    if ((sh.open_count ?? 0) > 0) parts.push(`opened ${sh.open_count}×`);
    if ((sh.click_count ?? 0) > 0) parts.push(`clicked ${sh.click_count}×`);
    if (sh.unsubscribed_at) parts.push("unsubscribed");
    if (sh.tracked === 0) parts.push("not tracked (no tracking consent)");
    if (sh.is_test) parts.unshift("TEST send");
    const label = sh.delivery_status ? labels[sh.delivery_status] : null;
    if (!label && parts.length === 0) return null;
    return (
      <div className="text-[11px]" data-testid="send-delivery">
        {label && <span className={label.cls}>{label.text}</span>}
        {sh.delivery_status === "bounced" && sh.bounce_reason && <span className="text-muted-foreground">: {sh.bounce_reason}</span>}
        {parts.length > 0 && <span className="text-muted-foreground">{label ? " · " : ""}{parts.join(" · ")}</span>}
      </div>
    );
  }

  /** G1: the fragments the rep added to this email, in order. */
  function renderFragments(sh: CrmSendHistoryItem) {
    if (!sh.fragments || sh.fragments.length === 0) return null;
    return (
      <p className="mt-0.5 text-[11px] text-muted-foreground break-words" data-testid="send-fragments">
        Fragments: {sh.fragments.map((f, i) => (
          <span key={f.cmsDocumentId}>{i > 0 ? ", " : ""}<span className="text-foreground">{f.name ?? f.cmsDocumentId}</span>{f.lifecycleId == null ? " (unknown version)" : ""}</span>
        ))}
      </p>
    );
  }

  function renderDocumentViews(sh: CrmSendHistoryItem) {
    if (sh.viewLinksMissing) {
      return (
        <p className="mt-1 flex items-start gap-1 text-[11px] text-amber-700" data-testid="view-links-missing">
          <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
          No CMS document links: Salesforce did not ask the CMS for them, so this email carried storage addresses and the doctor's view is not tracked or recallable.
        </p>
      );
    }
    if (!sh.documentViews || sh.documentViews.length === 0) return null;
    return (
      <ul className="mt-1 space-y-0.5" data-testid="document-views">
        {sh.documentViews.map((d) => (
          <li key={d.cmsDocumentId} className="text-[11px] text-muted-foreground break-words">
            <span className="font-medium text-foreground">{d.title ?? d.cmsDocumentId}</span>
            {d.revoked
              ? " · link revoked"
              : d.viewCount > 0
                ? ` · opened ${d.viewCount}×${d.lastViewedAt ? `, last ${new Date(d.lastViewedAt.replace(" ", "T") + "Z").toLocaleString()}` : ""}`
                : " · not opened yet"}
          </li>
        ))}
      </ul>
    );
  }

  /** What the rep chose in the template's fields for a reported email, and any value that is not what was approved. */
  function renderFieldValues(sh: CrmSendHistoryItem) {
    const values = sh.fieldValues ? Object.entries(sh.fieldValues) : [];
    if (values.length === 0) return null;
    const labels = new Map(parseFields(detailQuery.data?.fields_json).map((f) => [f.key, f.label || f.key]));
    const say = (code: string) => {
      const [kind, key = ""] = code.split(":");
      const name = `"${labels.get(key) ?? key}"`;
      if (kind === "field_value_not_allowed") return `${name}: the value is not one of the approved options.`;
      if (kind === "field_value_too_long") return `${name}: the text is longer than the approved maximum.`;
      if (kind === "field_required_missing") return `${name}: a required field was not filled.`;
      if (kind === "field_unknown") return `${name}: this template has no such field.`;
      return code;
    };
    return (
      <div className="mt-1" data-testid="field-values">
        <ul className="space-y-0.5">
          {values.map(([key, value]) => (
            <li key={key} className="text-[11px] text-muted-foreground break-words">
              <span className="font-medium text-foreground">{labels.get(key) ?? key}</span>: {value}
            </li>
          ))}
        </ul>
        {sh.fieldProblems && sh.fieldProblems.length > 0 && (
          <p className="mt-0.5 flex items-start gap-1 text-[11px] text-amber-700" data-testid="field-values-problems">
            <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
            {sh.fieldProblems.map(say).join(" ")}
          </p>
        )}
      </div>
    );
  }

  /** Actions for the template on screen. */
  function renderRowActions(row: CrmEmailTemplateLifecycleRow) {
    // In review, every decision happens in the workflow on the review page; nothing is offered here.
    return (
      <>
        {/* Approved / failed: edit the approval (tenant admins), then publish after a readiness check */}
        {(row.crm_status === "approved" || row.crm_status === "publish_failed") && (
          <>
            {!reviewerOnly && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => openEditApproval(row)}
                className="h-8 text-xs gap-1"
                data-testid={`button-edit-approval-${row.id}`}
              >
                <Pencil className="h-3.5 w-3.5" /> Edit
              </Button>
            )}
            {!canPublish ? (
              <span className="text-[11px] text-muted-foreground max-w-[180px] leading-tight" data-testid={`text-awaiting-admin-${row.id}`}>
                Approved. A publisher sends it to Salesforce.
              </span>
            ) : (
              <Button
                size="sm"
                onClick={() => {
                  setPublishDialogId(row.id);
                }}
                className="h-8 text-xs bg-indigo-600 hover:bg-indigo-700 text-white gap-1"
                data-testid={`button-publish-${row.id}`}
              >
                <CloudUpload className="h-3.5 w-3.5" />
                Publish to CRM
              </Button>
            )}
          </>
        )}

        {/* G2: try it end to end before any doctor can receive it */}
        {canPublish && ["in_mlr_review", "pending_approval", "approved", "publish_failed"].includes(row.crm_status) && (
          <Button
            variant="outline"
            size="sm"
            disabled={stageMutation.isPending}
            onClick={() => stageMutation.mutate(row.id)}
            className="h-8 text-xs gap-1"
            title="Push a test copy to Salesforce. Only testers see it, and only test addresses can receive it. Publishing or leaving review removes it."
            data-testid={`button-stage-${row.id}`}
          >
            <FlaskConical className="h-3.5 w-3.5" />
            {row.crm_staged_at && !row.crm_unstaged_at ? "Re-stage" : "Stage for testing"}
          </Button>
        )}
        {canPublish && (
          <Button
            variant="ghost"
            size="sm"
            disabled={testSendMutation.isPending}
            onClick={() => testSendMutation.mutate(row.id)}
            className="h-8 text-xs gap-1"
            title="Email this template to your own address (it must be on the test list), marked [TEST]."
            data-testid={`button-test-send-${row.id}`}
          >
            <MailCheck className="h-3.5 w-3.5" />
            Send me a test
          </Button>
        )}

        {/* Published: send again (same version), and withdraw */}
        {canPublish && row.crm_status === "published" && (
          <Button
            variant="outline"
            size="sm"
            disabled={resyncMutation.isPending}
            onClick={() => resyncMutation.mutate(row.id)}
            className="h-8 text-xs gap-1"
            title="Send this published template to Salesforce again, as the same version (use it once its documents exist in Salesforce)."
            data-testid={`button-resync-${row.id}`}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${resyncMutation.isPending && resyncMutation.variables === row.id ? "animate-spin" : ""}`} /> Re-send
          </Button>
        )}
        {!reviewerOnly && row.crm_status === "published" && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setWithdrawModalOpen(true);
            }}
            className="h-8 text-xs text-slate-700 hover:bg-slate-100"
          >
            <Ban className="h-3.5 w-3.5 mr-1" /> Withdraw
          </Button>
        )}
      </>
    );
  }

  /** Whether the review page's Actions card has anything to offer (in review, the workflow card holds the actions). */
  function hasPageActions(row: CrmEmailTemplateLifecycleRow): boolean {
    if (row.crm_status === "approved" || row.crm_status === "publish_failed") return true;
    if (row.crm_status === "published") return canPublish || !reviewerOnly;
    return false;
  }

  // The template's content, CRM details, payload, email log and audit: the main column of the review page.
  const detailBody = detailQuery.isLoading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-muted-foreground">
              <RefreshCw className="h-6 w-6 animate-spin text-indigo-600" />
              <span>Loading snapshot details…</span>
            </div>
          ) : detailQuery.data ? (
            <div className="space-y-4">
              {/* Sub-Tabs: Content Snapshot, CRM Payload, Email log, Audit Info. The MLR review — its route, comments,
                  e-signatures and history — lives in the review document (migration 182). */}
              <Tabs value={detailTab} onValueChange={setDetailTab}>
                <TabsList className="bg-muted/70 w-full justify-start overflow-x-auto">
                  <TabsTrigger value="content" className="text-xs">
                    Content Snapshot
                  </TabsTrigger>
                  <TabsTrigger value="crm" className="text-xs" data-testid="tab-crm-payload">
                    CRM Payload
                  </TabsTrigger>
                  <TabsTrigger value="send_history" className="text-xs">
                    Email log ({detailQuery.data.sendHistory?.length || 0})
                  </TabsTrigger>
                  <TabsTrigger value="audit" className="text-xs">
                    Audit & Review Details
                  </TabsTrigger>
                </TabsList>

                {/* Tab: Content */}
                <TabsContent value="content" className="space-y-3 pt-2">
                  {/* Subject, headline and preheader in one group the reader can wrap up. */}
                  <WrapSection title="Email details" summary={detailQuery.data.subject_snapshot} testId="review-email-details">
                    <div className="space-y-1">
                      <Label className="text-xs text-muted-foreground">
                        Subject Line
                      </Label>
                      <div className="p-2.5 rounded-md border border-border bg-card font-medium text-sm">
                        {detailQuery.data.subject_snapshot}
                      </div>
                    </div>

                    {detailQuery.data.headline_snapshot && (
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">
                          Headline
                        </Label>
                        <div className="p-2 rounded-md border border-border bg-card text-xs">
                          {detailQuery.data.headline_snapshot}
                        </div>
                      </div>
                    )}

                    {detailQuery.data.preheader_snapshot && (
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">
                          Preheader / Snippet
                        </Label>
                        <div className="p-2 rounded-md border border-border bg-card text-xs">
                          {detailQuery.data.preheader_snapshot}
                        </div>
                      </div>
                    )}
                  </WrapSection>

                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">
                      Body HTML (Rendered Immutable Snapshot)
                    </Label>
                    {(detailQuery.data.review?.openComments ?? 0) > 0 && (
                      <Link
                        to={reviewDocumentPath(detailQuery.data.review!)}
                        className="flex w-full items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-left text-xs text-amber-900 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950/20 dark:text-amber-300"
                        data-testid="snapshot-comments-indicator"
                      >
                        <MessageSquare className="h-4 w-4 shrink-0" />
                        <span className="flex-1">
                          {detailQuery.data.review!.openComments} open comment{detailQuery.data.review!.openComments === 1 ? "" : "s"} on this email
                        </span>
                        <span className="font-medium underline">Open the review document</span>
                      </Link>
                    )}
                    <EmailPreviewFrame html={detailQuery.data.previewHtml || detailQuery.data.body_html_snapshot} compact={embedded} />
                  </div>

                  {detailQuery.data.placeholder_tokens && (
                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted-foreground">
                        Allowed Placeholders
                      </Label>
                      <div className="flex flex-wrap gap-1.5">
                        {(() => {
                          try {
                            const tokens: string[] = JSON.parse(
                              detailQuery.data.placeholder_tokens,
                            );
                            return tokens.map((t) => (
                              <Badge
                                key={t}
                                variant="secondary"
                                className="font-mono text-xs"
                              >
                                {`{{${t}}}`}
                              </Badge>
                            ));
                          } catch {
                            return null;
                          }
                        })()}
                      </div>
                    </div>
                  )}
                </TabsContent>

                {/* Tab: CRM payload — the exact fields Salesforce / the iPad receive */}
                <TabsContent value="crm" className="space-y-3 pt-2">
                  {editingMeta ? (
                    <div className="space-y-3">
                      <CrmMetadataForm
                        value={editingMeta}
                        onChange={(v) => {
                          setEditingMeta(v);
                          setMetaErrors({});
                        }}
                        errors={metaErrors}
                        idPrefix="edit-crm"
                        disabled={saveMetaMutation.isPending}
                      />
                      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setEditingMeta(null);
                            setMetaErrors({});
                          }}
                          disabled={saveMetaMutation.isPending}
                        >
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          disabled={saveMetaMutation.isPending}
                          onClick={() => {
                            const errs = validateCrmMetadataClient(editingMeta);
                            if (Object.keys(errs).length > 0) {
                              setMetaErrors(errs);
                              return;
                            }
                            saveMetaMutation.mutate({
                              id: detailQuery.data!.id,
                              meta: editingMeta,
                            });
                          }}
                        >
                          {saveMetaMutation.isPending ? "Saving…" : "Save CRM details"}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {payloadQuery.data && payloadQuery.data.missingFields.length > 0 && (
                        <div className="p-2.5 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/20 text-amber-800 dark:text-amber-300 text-xs">
                          This submission has no CRM details for:{" "}
                          <span className="font-mono">
                            {payloadQuery.data.missingFields.join(", ")}
                          </span>
                          . It cannot be published — reject it and resubmit with the CRM details.
                        </div>
                      )}
                      {(payloadQuery.data?.warnings ?? []).map((w) => (
                        <div key={w} className="p-2.5 rounded-md border border-amber-200 bg-amber-50/60 dark:bg-amber-950/10 text-amber-800 dark:text-amber-300 text-xs" data-testid="crm-payload-warning">
                          {w}
                        </div>
                      ))}
                      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                        {(
                          [
                            ["CMS document ID", detailQuery.data.cms_document_id, true],
                            ["Template name", detailQuery.data.template_name, false],
                            ["Brand", detailQuery.data.brand, false],
                            ...(productsOn
                              ? [
                                  ["Product name", detailQuery.data.product_name || "Product not set", false] as [string, string | null | undefined, boolean],
                                  ["Product code", detailQuery.data.product_code || "Product not set", true] as [string, string | null | undefined, boolean],
                                ]
                              : []),
                            ["Product SKU code", detailQuery.data.product_sku_code, true],
                            ["Language", detailQuery.data.language, false],
                            [
                              "Content type (CRM approval status)",
                              detailQuery.data.content_type === "non_promotional"
                                ? "Non-promotional"
                                : detailQuery.data.content_type === "promotional"
                                  ? "Promotional"
                                  : null,
                              false,
                            ],
                            ["MLR reference", detailQuery.data.mlr_reference, true],
                            ["Version", `${detailQuery.data.version}.0`, true],
                            [
                              "Expiry date",
                              detailQuery.data.valid_until
                                ? detailQuery.data.valid_until.slice(0, 10)
                                : "Set at approval",
                              false,
                            ],
                          ] as Array<[string, string | null, boolean]>
                        ).map(([label, val, mono]) => (
                          <div key={label} className="min-w-0">
                            <dt className="text-muted-foreground">{label}</dt>
                            <dd className={`break-words ${mono ? "font-mono" : ""}`}>
                              {val || "—"}
                            </dd>
                          </div>
                        ))}
                        {(detailQuery.data.previewLinks?.length ?? 0) > 0 && (
                          <div className="sm:col-span-2 min-w-0" data-testid="detail-preview-links">
                            <dt className="text-muted-foreground">Preview links a doctor opens (try them)</dt>
                            <dd className="mt-0.5 space-y-1">
                              {detailQuery.data.previewLinks!.map((l) => (
                                <div key={l.cmsDocumentId} className="min-w-0">
                                  <a href={l.url} target="_blank" rel="noopener noreferrer" className="font-medium text-indigo-700 underline underline-offset-2">
                                    {l.label}
                                  </a>
                                  <div className="font-mono text-[11px] text-muted-foreground break-all">{l.url}</div>
                                </div>
                              ))}
                            </dd>
                          </div>
                        )}
                        {(detailQuery.data.templateViewStats?.length ?? 0) > 0 && (
                          <div className="sm:col-span-2 min-w-0" data-testid="detail-template-views">
                            <dt className="text-muted-foreground">Opened from the template&apos;s preview links</dt>
                            <dd className="mt-0.5 space-y-0.5">
                              {detailQuery.data.templateViewStats!.map((v) => (
                                <div key={v.cmsDocumentId}>
                                  {v.title || v.cmsDocumentId} <span className="font-mono text-[11px] text-muted-foreground">({v.cmsDocumentId})</span> — {v.viewCount} view{v.viewCount === 1 ? "" : "s"}
                                  {v.lastViewedAt ? `, last ${v.lastViewedAt.slice(0, 16)} UTC` : ""}
                                </div>
                              ))}
                            </dd>
                          </div>
                        )}
                        {Object.keys(parseLabels(detailQuery.data.attachment_labels)).length > 0 && (
                          <div className="sm:col-span-2 min-w-0" data-testid="detail-attachment-labels">
                            <dt className="text-muted-foreground">Link text in the email</dt>
                            <dd className="mt-0.5 space-y-0.5">
                              {Object.entries(parseLabels(detailQuery.data.attachment_labels)).map(([number, label]) => (
                                <div key={number}><span className="font-mono text-[11px] text-muted-foreground">{number}</span> → {label}</div>
                              ))}
                            </dd>
                          </div>
                        )}
                        <div className="sm:col-span-2 min-w-0">
                          <dt className="text-muted-foreground">Allowed attachments</dt>
                          <dd className="flex flex-wrap gap-1.5 mt-0.5">
                            {(() => {
                              try {
                                const ids: string[] = detailQuery.data.allowed_content_ids
                                  ? JSON.parse(detailQuery.data.allowed_content_ids)
                                  : [];
                                return ids.length > 0 ? (
                                  ids.map((id) => (
                                    <Badge key={id} variant="secondary" className="font-mono text-[10px]">
                                      {id}
                                    </Badge>
                                  ))
                                ) : (
                                  <span>None</span>
                                );
                              } catch {
                                return <span>None</span>;
                              }
                            })()}
                          </dd>
                        </div>
                      </dl>

                      {detailQuery.data.crm_status === "pending_approval" && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingMeta(crmMetadataFromRow(detailQuery.data!))}
                        >
                          Edit CRM details
                        </Button>
                      )}

                      <div className="space-y-3" data-testid="crm-capture">
                        {detailQuery.data.crm_status === "published" && <PayloadVerifier key={detailQuery.data.id} lifecycleId={detailQuery.data.id} />}
                        {detailQuery.data.crm_publish_warning && (
                          <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/20 p-3 text-xs flex gap-2" role="alert" data-testid="crm-publish-warning">
                            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
                            <span className="break-words">{detailQuery.data.crm_publish_warning}</span>
                          </div>
                        )}
                        {detailQuery.data.crm_publish_response && (
                          <CaptureBlock
                            testId="crm-publish-response"
                            label="What Salesforce answered to the publish"
                            text={prettyJson(detailQuery.data.crm_publish_response)}
                            hint="Salesforce's own message: if it says content ids were not found, those documents are not in Salesforce yet."
                          />
                        )}
                        <CaptureBlock
                          testId="crm-payload-json"
                          label={detailQuery.data.crm_publish_payload ? "Request body last sent to Salesforce (the template API)" : "Request body that will be sent to Salesforce on publish (dry run)"}
                          text={
                            detailQuery.data.crm_publish_payload
                              ? prettyJson(detailQuery.data.crm_publish_payload)
                              : payloadQuery.isLoading ? "Loading…" : payloadQuery.data ? JSON.stringify(payloadQuery.data.payload, null, 2) : "Unavailable"
                          }
                          hint={
                            <>
                              <span className="font-mono">assetUrl</span> is the short link to the template file below and{" "}
                              <span className="font-mono">contentHash</span> is that file&apos;s SHA-256
                              {detailQuery.data.crm_publish_payload ? "." : "; the dry run shows the values publishing will use."}
                            </>
                          }
                        />
                        <CaptureBlock
                          testId="crm-template-file-json"
                          label="Template file the iPad downloads (carries the preview link of each document)"
                          text={payloadQuery.isLoading ? "Loading…" : payloadQuery.data ? JSON.stringify(payloadQuery.data.templateFile, null, 2) : "Unavailable"}
                          hint={
                            <>
                              Each <span className="font-mono">attachments[].url</span> is the preview link a doctor opens, on {payloadQuery.data?.baseUrl ?? "this application"}.
                              {detailQuery.data.asset_url && (
                                <>
                                  {" "}Published file:{" "}
                                  <a href={detailQuery.data.asset_url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 text-indigo-700 break-all" data-testid="link-template-file">
                                    {detailQuery.data.asset_url}
                                  </a>
                                </>
                              )}
                            </>
                          }
                        />
                      </div>
                    </>
                  )}
                </TabsContent>

                {/* Tab: Email log — emails Salesforce / the iPad reported sending with this template */}
                <TabsContent value="send_history" className="pt-2 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    The CMS does not send these emails. Salesforce and the iPad send them with their own mail
                    settings and report each one here, so you can see how this template is used. Recipient
                    addresses are masked.
                  </p>
                  {detailQuery.data.sendHistory?.length === 0 ? (
                    <div className="text-center py-8 text-muted-foreground text-xs border border-dashed rounded-md">
                      No emails reported yet for this template.
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-3 gap-2" data-testid="email-log-summary">
                        {(
                          [
                            ["Sent", "sent", "text-emerald-600"],
                            ["Failed", "failed", "text-rose-600"],
                            ["Queued", "pending", "text-slate-600"],
                          ] as const
                        ).map(([label, st, cls]) => (
                          <div key={st} className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                            <div className="text-[11px] text-muted-foreground">{label}</div>
                            <div className={`text-lg font-semibold ${cls}`}>
                              {detailQuery.data.sendHistory.filter((h) => h.status === st).length}
                            </div>
                          </div>
                        ))}
                      </div>

                      {/* Phones: cards */}
                      <ul className="md:hidden space-y-2">
                        {detailQuery.data.sendHistory.map((sh) => (
                          <li key={sh.id} className="rounded-lg border border-border p-3 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-muted-foreground">
                                {new Date(sh.sent_at ? sh.sent_at.replace(" ", "T") + "Z" : sh.initiated_at.replace(" ", "T") + "Z").toLocaleString()}
                              </span>
                              {sh.status === "sent" ? (
                                <Badge className="bg-emerald-500/15 text-emerald-700 border-emerald-300">Sent</Badge>
                              ) : sh.status === "failed" ? (
                                <Badge className="bg-rose-500/15 text-rose-700 border-rose-300">Failed</Badge>
                              ) : (
                                <Badge variant="secondary">Queued</Badge>
                              )}
                            </div>
                            <div className="text-xs break-words">
                              {sh.rep_name ? `${sh.rep_name} · ` : ""}
                              {sh.channel ?? "crm"} · {sh.recipient_email}
                              {sh.template_version ? ` · v${sh.template_version}` : ""}
                            </div>
                            {renderDelivery(sh)}
                            {sh.error && <div className="text-[11px] text-rose-700 break-words">{sh.error}</div>}
                            {renderFragments(sh)}
                            {renderDocumentViews(sh)}
                            {renderFieldValues(sh)}
                            <div className="font-mono text-[10px] text-muted-foreground break-all">{sh.request_id}</div>
                          </li>
                        ))}
                      </ul>

                      {/* Tablet and up: table */}
                      <div className="hidden md:block rounded-md border border-border overflow-hidden">
                        <Table>
                          <TableHeader>
                            <TableRow className="bg-muted/30 text-xs">
                              <TableHead>When</TableHead>
                              <TableHead>Status</TableHead>
                              <TableHead>Channel / rep</TableHead>
                              <TableHead>Recipient</TableHead>
                              <TableHead>Version</TableHead>
                              <TableHead>Request / error</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {detailQuery.data.sendHistory.map((sh) => (
                              <TableRow key={sh.id} className="text-xs">
                                <TableCell className="text-[11px] whitespace-nowrap">
                                  {new Date(sh.sent_at ? sh.sent_at.replace(" ", "T") + "Z" : sh.initiated_at.replace(" ", "T") + "Z").toLocaleString()}
                                </TableCell>
                                <TableCell>
                                  {sh.status === "sent" ? (
                                    <Badge className="bg-emerald-500/15 text-emerald-700 border-emerald-300">Sent</Badge>
                                  ) : sh.status === "failed" ? (
                                    <Badge className="bg-rose-500/15 text-rose-700 border-rose-300">Failed</Badge>
                                  ) : (
                                    <Badge variant="secondary">Queued</Badge>
                                  )}
                                  {renderDelivery(sh)}
                                </TableCell>
                                <TableCell>
                                  <div>{sh.channel ?? "crm"}</div>
                                  <div className="text-[10px] text-muted-foreground">{sh.rep_name ?? "—"}</div>
                                </TableCell>
                                <TableCell className="font-mono text-[11px]">{sh.recipient_email}</TableCell>
                                <TableCell>{sh.template_version ? `v${sh.template_version}` : "—"}</TableCell>
                                <TableCell className="max-w-[220px]">
                                  <div className="font-mono text-[10px] text-muted-foreground truncate" title={sh.request_id}>
                                    {sh.request_id}
                                  </div>
                                  {sh.error && <div className="text-[11px] text-rose-700 break-words">{sh.error}</div>}
                                  {renderFragments(sh)}
                            {renderDocumentViews(sh)}
                            {renderFieldValues(sh)}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </>
                  )}
                </TabsContent>

                {/* Tab: Audit */}
                <TabsContent value="audit" className="space-y-3 pt-2 text-xs">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-3 rounded-lg border border-border bg-card space-y-1">
                      <div className="font-semibold text-foreground">
                        Submission
                      </div>
                      <div>Submitted At: {detailQuery.data.submitted_at}</div>
                      <div>
                        User ID: {detailQuery.data.submitted_by || "System"}
                      </div>
                    </div>

                    <div className="p-3 rounded-lg border border-border bg-card space-y-1">
                      <div className="font-semibold text-foreground">
                        Review / Approval
                      </div>
                      <div>
                        Approved At:{" "}
                        {detailQuery.data.approved_at || "Not yet approved"}
                      </div>
                      <div>
                        Approver ID: {detailQuery.data.approved_by || "—"}
                      </div>
                      {detailQuery.data.approval_notes && (
                        <div className="text-muted-foreground italic mt-1">
                          "{detailQuery.data.approval_notes}"
                        </div>
                      )}
                    </div>

                    {detailQuery.data.rejection_reason && (
                      <div className="p-3 sm:col-span-2 rounded-lg border border-red-200 bg-red-50 dark:bg-red-950/20 text-red-800 dark:text-red-300 space-y-1">
                        <div className="font-semibold">Rejection Feedback</div>
                        <div>Reason: {detailQuery.data.rejection_reason}</div>
                        <div>Rejected on: {detailQuery.data.rejected_at}</div>
                      </div>
                    )}

                    <div className="p-3 sm:col-span-2 rounded-lg border border-border bg-card space-y-1">
                      <div className="font-semibold text-foreground">
                        Salesforce CRM Integration
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1 break-words">
                        <div>
                          CRM Template ID:{" "}
                          <span className="font-mono">
                            {detailQuery.data.crm_template_id || "None"}
                          </span>
                        </div>
                        <div>
                          Published At:{" "}
                          {detailQuery.data.crm_published_at || "Not published"}
                        </div>
                        <div>
                          Sync Attempts: {detailQuery.data.crm_publish_attempts}
                        </div>
                        <div>
                          Idempotency Key:{" "}
                          <span className="font-mono truncate">
                            {detailQuery.data.publish_idempotency_key || "—"}
                          </span>
                        </div>
                      </div>
                      {detailQuery.data.crm_publish_error && (
                        <div className="p-2 rounded bg-rose-50 border border-rose-200 text-rose-700 mt-2 font-mono text-[11px]">
                          Error: {detailQuery.data.crm_publish_error}
                        </div>
                      )}
                    </div>
                  </div>
                </TabsContent>
              </Tabs>
            </div>
          ) : null;

  return (
    <div className="space-y-6">

      {/* ------------------------------------------------------------------- */}
      {/* Detail / Snapshot Modal */}
      {/* ------------------------------------------------------------------- */}
      {/* Review page or embedded Master-Detail split view */}
      {embedded && (
        <div data-testid="crm-email-embedded-detail">
          <DetailHeader
            onBack={onBackMobile}
            eyebrow={
              (detailQuery.data?.cms_document_id || detailQuery.data?.email_template_key || `Template #${detailPageId}`)
              + (detailQuery.data ? ` · v${detailQuery.data.version}` : "")
            }
            title={detailQuery.data?.template_name || detailQuery.data?.email_template_key || `Template #${detailPageId}`}
            titleTestId="email-detail-title"
            badges={detailQuery.data && (
              <>
                {getStatusBadge(detailQuery.data.crm_status)}
                {detailQuery.data.review && <ReviewStageBadge review={detailQuery.data.review} />}
                {detailQuery.data.crm_template_id && (
                  <span className="max-w-full truncate font-mono text-[11px] text-indigo-700 dark:text-indigo-400">
                    CRM {detailQuery.data.crm_template_id}
                  </span>
                )}
              </>
            )}
            meta={detailQuery.data && (
              <span title="UTC. Valid until is sent to Salesforce as the expiry date.">
                {detailQuery.data.valid_from ? `Valid from ${detailQuery.data.valid_from.slice(0, 10)}` : "Valid on publish"}
                {detailQuery.data.valid_until ? ` until ${detailQuery.data.valid_until.slice(0, 10)}` : ", no expiry"}
              </span>
            )}
            actions={
              <>
                {!reviewerOnly && detailQuery.data && ["returned_to_creator", "rejected", "published", "withdrawn", "expired"].includes(detailQuery.data.crm_status) && (
                  <Button asChild size="sm" variant={detailQuery.data.crm_status === "returned_to_creator" ? "default" : "outline"} className="gap-1.5" data-testid="button-edit-email-template">
                    <Link to={`/app/admin/crm-email-templates/${encodeURIComponent(detailQuery.data.email_template_key)}`}>
                      <Pencil className="h-3.5 w-3.5" />
                      {detailQuery.data.crm_status === "returned_to_creator" || detailQuery.data.crm_status === "rejected"
                        ? "Edit & resubmit for MLR"
                        : "Edit / New version"}
                    </Link>
                  </Button>
                )}
                <Button asChild variant="outline" size="sm" className="gap-1.5" data-testid="button-open-full-email-review">
                  <Link to={`/app/admin/crm-email-templates/review/${detailPageId}`}>
                    <ExternalLink className="h-3.5 w-3.5" /> Full view
                  </Link>
                </Button>
              </>
            }
          />
          <DetailBody>
            {detailQuery.error && (
              <p className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700" role="alert">
                Could not load this template: {(detailQuery.error as Error).message}
              </p>
            )}

            {detailQuery.data && (
              <div className="space-y-3">
                <ReviewDocumentCard review={detailQuery.data.review} status={detailQuery.data.crm_status} compact />
                {(hasPageActions(detailQuery.data) || canPublish) && (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/20 p-3" data-testid="detail-actions">
                    {renderRowActions(detailQuery.data)}
                  </div>
                )}
              </div>
            )}

            {detailBody}
          </DetailBody>
        </div>
      )}

      {!embedded && (
        <div className="space-y-4" data-testid="crm-review-page">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button variant="ghost" size="sm" asChild className="gap-1.5">
              <Link to="/app/publishing/queue?tab=email"><ArrowLeft className="h-4 w-4" /> Back to Publish Content</Link>
            </Button>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Mail className="h-5 w-5 shrink-0 text-indigo-600" />
              <h1 className="truncate text-xl font-semibold tracking-tight" data-testid="review-page-title">
                {detailQuery.data?.template_name || detailQuery.data?.email_template_key || `Template #${detailPageId}`}
              </h1>
              {detailQuery.data && <span className="text-xs text-muted-foreground">version {detailQuery.data.version}</span>}
              {detailQuery.data && getStatusBadge(detailQuery.data.crm_status)}
              {detailQuery.data?.review && <ReviewStageBadge review={detailQuery.data.review} />}
              {detailQuery.data && (
                <p className="basis-full pl-7 font-mono text-[11px] text-muted-foreground" data-testid="review-page-key">
                  {detailQuery.data.email_template_key}
                  {detailQuery.data.crm_template_id && <> · Salesforce ID <span className="text-indigo-600">{detailQuery.data.crm_template_id}</span></>}
                  {" · "}
                  <span data-testid="review-page-validity" title="UTC. Valid until is sent to Salesforce as the expiry date.">
                    {detailQuery.data.valid_from ? `valid from ${detailQuery.data.valid_from.slice(0, 10)}` : "valid on publish"}
                    {detailQuery.data.valid_until ? ` until ${detailQuery.data.valid_until.slice(0, 10)}` : ", no expiry date"}
                  </span>
                </p>
              )}
            </div>
            <Button variant="outline" size="sm" className="ml-auto h-8 gap-1.5 text-xs" onClick={() => detailQuery.refetch()} disabled={detailQuery.isFetching}>
              <RefreshCw className={`h-3.5 w-3.5 ${detailQuery.isFetching ? "animate-spin" : ""}`} /> Refresh
            </Button>
          </div>
          {detailQuery.error && (
            <p className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700" role="alert">
              Could not load this template: {(detailQuery.error as Error).message}
            </p>
          )}
          <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_19rem] 2xl:grid-cols-[minmax(0,1fr)_21rem] [&:has(>aside:empty)]:grid-cols-1">
            <div className="min-w-0 rounded-lg border border-border bg-card p-4 sm:p-5">{detailBody}</div>
            {/* First on a phone (the reviewer's decision comes first), a sticky column beside the template on a wide screen. */}
            <aside className="order-first min-w-0 space-y-3 empty:hidden xl:sticky xl:top-4 xl:order-none" data-testid="review-aside">
              {detailQuery.data && <ReviewDocumentCard review={detailQuery.data.review} status={detailQuery.data.crm_status} />}
              {detailQuery.data && hasPageActions(detailQuery.data) && (
                <WrapSection title="Actions" boxed testId="review-actions">
                  <div className="flex flex-wrap gap-2" data-testid="detail-actions">
                    {renderRowActions(detailQuery.data)}
                  </div>
                </WrapSection>
              )}
            </aside>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------------- */}
      {/* Approved stage: edit validity window */}
      {/* ------------------------------------------------------------------- */}
      <Dialog open={editApprovalOpen} onOpenChange={setEditApprovalOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-md max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="h-4 w-4" />
              Edit approved template
            </DialogTitle>
            <DialogDescription>
              Change when the template is valid. The approved content and CRM details stay frozen; to change those,
              send it back for changes.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="editFrom">Valid from (UTC)</Label>
                <Input id="editFrom" type="date" value={editFrom} onChange={(e) => setEditFrom(e.target.value)} className="text-xs" />
                <p className="text-[11px] text-muted-foreground">Empty = valid immediately. Starts 00:00 UTC.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="editUntil">Valid until (UTC)</Label>
                <Input id="editUntil" type="date" value={editUntil} onChange={(e) => setEditUntil(e.target.value)} className="text-xs" />
                <p className="text-[11px] text-muted-foreground">Sent to the CRM as the expiry date. Ends 23:59 UTC.</p>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="editNotes">Review notes</Label>
              <Textarea id="editNotes" value={editNotes} onChange={(e) => setEditNotes(e.target.value)} rows={3} className="text-xs" />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Dates are UTC: a date you pick starts at 00:00 UTC, which can be several hours into that day in your
              local time.
            </p>
          </div>
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
            <Button
              variant="ghost"
              className="text-amber-700 sm:mr-auto"
              disabled={reopenMutation.isPending || validityMutation.isPending}
              onClick={() => selectedLifecycleId && reopenMutation.mutate(selectedLifecycleId)}
            >
              <RotateCcw className="h-4 w-4 mr-1" /> Send back for changes
            </Button>
            <Button variant="outline" onClick={() => setEditApprovalOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={validityMutation.isPending || reopenMutation.isPending}
              onClick={() =>
                selectedLifecycleId &&
                validityMutation.mutate({
                  id: selectedLifecycleId,
                  validFrom: editFrom,
                  validUntil: editUntil,
                  notes: editNotes,
                })
              }
            >
              {validityMutation.isPending ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------------------------- */}
      {/* Publish: readiness checklist */}
      {/* ------------------------------------------------------------------- */}
      <Dialog
        open={publishDialogId !== null}
        onOpenChange={(o) => {
          if (!o) closePublishDialog();
        }}
      >
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-lg max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CloudUpload className="h-4 w-4 text-indigo-600" />
              Publish to CRM
            </DialogTitle>
            <DialogDescription>
              The checks below are the same rules the publish step enforces. Nothing is sent until you confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-1" data-testid="publish-checklist">
            {publishCheckQuery.isLoading && <p className="text-xs text-muted-foreground">Checking…</p>}
            {publishCheckQuery.isError && (
              <p className="text-xs text-destructive">Could not run the checks: {(publishCheckQuery.error as Error).message}</p>
            )}
            {publishCheckQuery.data?.checks.map((c) => (
              <div
                key={c.key}
                className={`flex gap-2 rounded-md border p-2 text-xs ${
                  c.status === "fail"
                    ? "border-rose-300 bg-rose-50 dark:bg-rose-950/20"
                    : c.status === "warn"
                      ? "border-amber-300 bg-amber-50 dark:bg-amber-950/20"
                      : "border-border"
                }`}
              >
                {c.status === "fail" ? (
                  <CircleX className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
                ) : c.status === "warn" ? (
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                ) : (
                  <CircleCheck className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-medium">{c.label}</div>
                  <div className="text-muted-foreground break-words">{c.message}</div>
                </div>
              </div>
            ))}
          </div>
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
            {!reviewerOnly && publishCheckQuery.data?.checks.some((c) => c.key === "valid_from" || c.key === "valid_until") &&
              !publishCheckQuery.data.ready && (
                <Button
                  variant="ghost"
                  className="sm:mr-auto"
                  onClick={() => {
                    const row = detailQuery.data;
                    closePublishDialog();
                    if (row) openEditApproval(row);
                  }}
                >
                  <Pencil className="h-4 w-4 mr-1" /> Edit validity
                </Button>
              )}
            <Button variant="outline" onClick={closePublishDialog}>
              Cancel
            </Button>
            <Button
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
              disabled={!publishCheckQuery.data?.ready || publishMutation.isPending}
              onClick={() => publishDialogId && publishMutation.mutate(publishDialogId)}
              data-testid="button-confirm-publish"
            >
              {publishMutation.isPending ? "Publishing…" : "Publish"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------------------------- */}
      {/* Withdrawal Dialog */}
      {/* ------------------------------------------------------------------- */}
      <Dialog open={withdrawModalOpen} onOpenChange={setWithdrawModalOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-md max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Ban className="h-5 w-5 text-slate-700" />
              Withdraw from CRM
            </DialogTitle>
            <DialogDescription>
              Salesforce is told the template is withdrawn, so it is removed from
              iPads on their next sync and queued sends are rejected. If
              Salesforce cannot be reached, the withdrawal fails and the
              template stays published.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="withdrawalReason">
                Withdrawal Reason (optional)
              </Label>
              <Textarea
                id="withdrawalReason"
                placeholder="Reason for withdrawing this template from active circulation…"
                value={withdrawalReason}
                onChange={(e) => setWithdrawalReason(e.target.value)}
                rows={3}
                className="text-xs"
              />
            </div>
            <label className="flex items-start gap-2 text-xs text-muted-foreground cursor-pointer">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={withdrawLocalOnly}
                onChange={(e) => setWithdrawLocalOnly(e.target.checked)}
              />
              <span>
                Withdraw in the CMS only (CRM unreachable). The template stays live in
                Salesforce until it is re-pushed.
              </span>
            </label>
          </div>

          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row">
            <Button
              variant="outline"
              onClick={() => setWithdrawModalOpen(false)}
              disabled={withdrawMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() =>
                selectedLifecycleId &&
                withdrawMutation.mutate({
                  id: selectedLifecycleId,
                  reason: withdrawalReason,
                  localOnly: withdrawLocalOnly,
                })
              }
              disabled={withdrawMutation.isPending}
              variant="destructive"
            >
              {withdrawMutation.isPending
                ? "Withdrawing…"
                : "Confirm Withdrawal"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

