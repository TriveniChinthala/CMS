/**
 * Migration 182: an Approved Email template is MLR-reviewed by the DOCUMENT workflow, like every other piece of
 * promotional material. Each submission is a version of a review document whose file is the frozen email; the
 * reviewers comment, annotate, e-sign and approve there (Documents → the review document), and the template
 * follows. This module shows, in the CRM Email workspace, where that review stands and links to it.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, FileCheck2, MessageSquare } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PRIORITIES, PRIORITY_META, type Priority } from "@/components/documents/PriorityBadge";
import { FieldRenderer, validateDynamicFields, type FieldDef } from "@/components/documents/DocumentFieldRenderer";
import { RelationalReferenceFields, RELATIONAL_PICKER_TYPES } from "@/components/documents/RelationalReferenceFields";

/** Where a submission's review document stands (GET /api/admin/crm-email-templates and /:id, field `review`). */
export interface ReviewDocumentInfo {
  documentId: number;
  documentNumber: string;
  stageName: string;
  stageColor: string | null;
  /** Open annotations on this submission's copy of the email. */
  openComments: number;
}

export function reviewDocumentPath(review: Pick<ReviewDocumentInfo, "documentId">): string {
  return `/app/documents/${review.documentId}`;
}

/** The review document's workflow stage, in the stage's own colour, beside the status badge. */
export function ReviewStageBadge({ review }: { review: ReviewDocumentInfo }) {
  return (
    <Badge
      variant="outline"
      className="font-normal"
      style={review.stageColor ? { color: review.stageColor, borderColor: review.stageColor } : undefined}
      title={`MLR review in document ${review.documentNumber}`}
      data-testid="review-stage-badge"
    >
      {review.stageName}
    </Badge>
  );
}

/** The aside card on a template's page: the review document, its stage, its open comments, and the way in. */
export function ReviewDocumentCard({
  review,
  status,
  compact = false,
}: {
  review: ReviewDocumentInfo | null | undefined;
  status: string;
  compact?: boolean;
}) {
  if (!review) {
    return status === "pending_approval" || status === "in_mlr_review" ? (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900" data-testid="review-document-missing">
        This submission has no MLR review document (it was submitted before reviews moved to the document workflow).
        Withdraw it and submit it again.
      </div>
    ) : null;
  }
  if (compact) {
    return (
      <div
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2.5"
        data-testid="review-document-card"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <FileCheck2 className="h-3.5 w-3.5 text-indigo-600 shrink-0" /> MLR review
            </span>
            {review.openComments > 0 && (
              <span className="inline-flex items-center gap-1 text-xs text-amber-700" data-testid="review-open-comments">
                <MessageSquare className="h-3.5 w-3.5" /> {review.openComments} open comment{review.openComments === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground break-words">
            Reviewed, annotated, e-signed and approved in document{" "}
            <span className="font-mono text-foreground">{review.documentNumber}</span>.
          </p>
        </div>
        <Button
          asChild
          size="sm"
          className="h-8 w-full sm:w-auto shrink-0 gap-1.5 text-xs"
          data-testid="open-review-document"
        >
          <Link to={reviewDocumentPath(review)}>
            Open review document <ExternalLink className="h-3.5 w-3.5" />
          </Link>
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="review-document-card">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <FileCheck2 className="h-4 w-4 text-indigo-600" /> MLR review
      </div>
      <p className="text-xs text-muted-foreground">
        Reviewed, annotated, e-signed and approved in document{" "}
        <span className="font-mono text-foreground">{review.documentNumber}</span>, by your promotional MLR workflow.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <ReviewStageBadge review={review} />
        {review.openComments > 0 && (
          <span className="inline-flex items-center gap-1 text-amber-700" data-testid="review-open-comments">
            <MessageSquare className="h-3.5 w-3.5" /> {review.openComments} open comment{review.openComments === 1 ? "" : "s"}
          </span>
        )}
      </div>
      <Button asChild size="sm" className="h-8 w-full gap-1.5 text-xs" data-testid="open-review-document">
        <Link to={reviewDocumentPath(review)}>
          Open review document <ExternalLink className="h-3.5 w-3.5" />
        </Link>
      </Button>
    </div>
  );
}

/** GET /review-setup: the content type and workflow a submission will be reviewed by, or why it cannot be. */
export interface ReviewSetup {
  ready: boolean;
  contentType?: string;
  /** The review content type (object type) whose fields the review document's metadata uses. */
  objectTypeId?: number;
  documentTypeId?: number | null;
  workflow?: string | null;
  /** A resubmission after a send-back: a new version of this document, which keeps its own metadata. */
  continuesDocument?: { documentId: number; documentNumber: string } | null;
  /** A change to an email approved before: the review document becomes the next version of this one's family. */
  previousVersion?: { documentId: number; documentNumber: string; versionNumber: number; emailVersion: number } | null;
  /** The source document's values for the review content type's fields, to start from. */
  prefill?: Record<string, unknown>;
  /** The source document's Division, Priority and Methods of Delivery. */
  prefillDetails?: { divisionId: number | null; priority: string | null; methodIds: number[] } | null;
  /** The new review document's first step (e.g. "Submit for MLR review" → Medical Review) and who may take it. */
  firstStep?: {
    actionLabel: string;
    stageName: string;
    candidates: Array<{ id: number; name: string; email: string }>;
    /** The only eligible reviewer, or who had this step last for the brand. */
    suggestedId: number | null;
  } | null;
  message?: string;
}

export function useReviewSetup(enabled = true, opts: { templateKey?: string; sourceDocumentId?: number | null } = {}) {
  const qs = new URLSearchParams();
  if (opts.templateKey) qs.set("templateKey", opts.templateKey);
  if (opts.sourceDocumentId) qs.set("sourceDocumentId", String(opts.sourceDocumentId));
  const suffix = qs.toString() ? `?${qs}` : "";
  return useQuery({
    queryKey: ["/api/admin/crm-email-templates/review-setup", opts.templateKey ?? null, opts.sourceDocumentId ?? null],
    queryFn: () => apiFetch<ReviewSetup>(`/api/admin/crm-email-templates/review-setup${suffix}`),
    enabled,
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------------------
// The review document's metadata, captured in the submit dialog
// ---------------------------------------------------------------------------

/** Slugs the dialog never shows: the title has its own input and the content type is always promotional. */
const SYSTEM_FIELD_SLUGS = new Set(["title", "content_type"]);

interface DocumentTypeRow { id: number; type_label: string; description: string | null }
interface NamedRow { id: number; name: string; slug: string }
interface LifecycleRow { id: number; name: string; version: number }

export interface ReviewMetadataState {
  title: string;
  documentTypeId: number | null;
  divisionId: number | null;
  priority: Priority;
  methodIds: number[];
  lifecycleId: number | null;
  values: Record<string, unknown>;
  errors: Record<string, string>;
  fields: FieldDef[];
  documentTypes: DocumentTypeRow[];
  divisions: NamedRow[];
  methods: NamedRow[];
  lifecycles: LifecycleRow[];
  loading: boolean;
  setTitle: (t: string) => void;
  setDocumentTypeId: (id: number | null) => void;
  setDivisionId: (id: number | null) => void;
  setPriority: (p: Priority) => void;
  toggleMethod: (id: number, on: boolean) => void;
  setLifecycleId: (id: number | null) => void;
  setField: (slug: string, value: unknown) => void;
  setErrors: (e: Record<string, string>) => void;
  /** The New Document form's rules (title, document type, division, methods, required fields). True = OK. */
  validate: () => boolean;
  /** The `reviewDocument` part of POST /api/admin/crm-email-templates. */
  payload: () => {
    title: string; data: Record<string, unknown>; documentTypeId: number | null; divisionId: number | null;
    priority: Priority; methodIds: number[]; lifecycleId: number | null;
  };
}

/**
 * The review document's details, exactly as the New Document form asks for them (pages/documents/new.tsx): the same
 * endpoints for the content type's fields, document types, divisions, methods of delivery and workflows, and the same
 * required rules. Starts from the source document (fields, division, priority, methods), the "Email" document type
 * and — when nothing else is known — the "Email" method of delivery. Only for a submission that starts a new review
 * document.
 */
export function useReviewMetadata(setup: ReviewSetup | undefined, defaultTitle: string, enabled: boolean): ReviewMetadataState {
  const objectTypeId = setup?.ready && !setup.continuesDocument ? setup.objectTypeId : undefined;
  const on = enabled && !!objectTypeId;
  const schemaQ = useQuery({
    queryKey: ["object-type-schema", objectTypeId],
    queryFn: () => apiFetch<{ fields: FieldDef[] }>(`/api/object-types/${objectTypeId}/schema`),
    enabled: on,
  });
  const docTypesQ = useQuery({
    queryKey: ["content-types", "active", objectTypeId],
    queryFn: () => apiFetch<DocumentTypeRow[]>(`/api/content-types?active=1&object_type_id=${objectTypeId}`),
    enabled: on,
  });
  const divisionsQ = useQuery({ queryKey: ["divisions", "active"], queryFn: () => apiFetch<NamedRow[]>("/api/divisions?active=1"), enabled: on });
  const methodsQ = useQuery({
    queryKey: ["methods-of-delivery", "active"],
    queryFn: () => apiFetch<NamedRow[]>("/api/methods-of-delivery?active=1"),
    enabled: on,
  });
  const lifecyclesQ = useQuery({
    queryKey: ["object-type-lifecycles", objectTypeId],
    queryFn: () => apiFetch<LifecycleRow[]>(`/api/object-types/${objectTypeId}/lifecycles`),
    enabled: on,
  });
  const fields = (schemaQ.data?.fields ?? []).filter((f) => !SYSTEM_FIELD_SLUGS.has(f.slug));
  const documentTypes = docTypesQ.data ?? [];
  const divisions = divisionsQ.data ?? [];
  const methods = methodsQ.data ?? [];
  const lifecycles = lifecyclesQ.data ?? [];

  const [title, setTitle] = useState(defaultTitle);
  const [documentTypeId, setDocumentTypeId] = useState<number | null>(null);
  const [divisionId, setDivisionIdRaw] = useState<number | null>(null);
  const [priority, setPriority] = useState<Priority>("medium");
  const [methodIds, setMethodIds] = useState<number[]>([]);
  const [lifecycleId, setLifecycleId] = useState<number | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const clearError = (k: string) => setErrors((e) => { const n = { ...e }; delete n[k]; return n; });

  // A new dialog (or another source document) starts again from the source document. Methods of delivery: the
  // source document's, else Email — decided here, together, once the list of methods is known, so a late answer
  // of either query cannot undo the other.
  const prefillKey = JSON.stringify([setup?.prefill ?? {}, setup?.prefillDetails ?? null]);
  const emailMethodId = methods.find((m) => m.slug === "email" || m.name.trim().toLowerCase() === "email")?.id ?? null;
  useEffect(() => {
    setValues({ ...(setup?.prefill ?? {}) });
    setDivisionIdRaw(setup?.prefillDetails?.divisionId ?? null);
    const p = setup?.prefillDetails?.priority;
    setPriority(p && (PRIORITIES as readonly string[]).includes(p) ? (p as Priority) : "medium");
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillKey, objectTypeId]);
  useEffect(() => {
    const fromSource = (setup?.prefillDetails?.methodIds ?? []).filter((id) => methods.some((m) => m.id === id));
    setMethodIds(fromSource.length > 0 ? fromSource : emailMethodId != null ? [emailMethodId] : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillKey, objectTypeId, methods.length, emailMethodId]);
  useEffect(() => { setTitle(defaultTitle); }, [defaultTitle]);
  // Document type: the "Email" type the server resolved, when it is offered for this content type.
  useEffect(() => {
    if (documentTypeId == null && setup?.documentTypeId && documentTypes.some((d) => d.id === setup.documentTypeId)) {
      setDocumentTypeId(setup.documentTypeId);
    }
  }, [documentTypes, setup?.documentTypeId, documentTypeId]);
  useEffect(() => {
    if (lifecycleId == null && lifecycles.length > 0) setLifecycleId(lifecycles[0].id);
  }, [lifecycles, lifecycleId]);

  return {
    title, documentTypeId, divisionId, priority, methodIds, lifecycleId, values, errors, fields,
    documentTypes, divisions, methods, lifecycles,
    loading: schemaQ.isLoading || docTypesQ.isLoading || divisionsQ.isLoading || methodsQ.isLoading,
    setTitle: (t) => { setTitle(t); clearError("__title"); },
    setDocumentTypeId: (id) => { setDocumentTypeId(id); clearError("__document_type"); },
    setDivisionId: (id) => {
      setDivisionIdRaw(id);
      // Brand options are division-scoped: the product hierarchy is cleared on change (as on New Document).
      setValues((v) => {
        const n = { ...v };
        for (const f of fields) {
          if (RELATIONAL_PICKER_TYPES.has(f.field_type) || f.field_type === "sku_picker") n[f.slug] = f.field_type === "sku_picker" ? [] : null;
        }
        return n;
      });
      clearError("__division");
    },
    setPriority,
    toggleMethod: (id, checked) => {
      setMethodIds((cur) => (checked ? [...new Set([...cur, id])] : cur.filter((x) => x !== id)));
      clearError("__method_ids");
    },
    setLifecycleId,
    setField: (slug, value) => { setValues((v) => ({ ...v, [slug]: value })); clearError(slug); },
    setErrors,
    validate: () => {
      const errs = validateDynamicFields(fields, values);
      if (!title.trim()) errs.__title = "Title is required";
      if (documentTypeId == null) errs.__document_type = "Document type is required";
      if (divisions.length > 0 && divisionId == null) errs.__division = "Division is required";
      if (methods.length > 0 && methodIds.length === 0) errs.__method_ids = "At least one method of delivery is required";
      setErrors(errs);
      return Object.keys(errs).length === 0;
    },
    payload: () => ({
      title: title.trim(), data: values, documentTypeId, divisionId, priority, methodIds,
      lifecycleId: lifecycles.length > 1 ? lifecycleId : null,
    }),
  };
}

/** The "Review document details" section of the submit dialog: the New Document form's fields, in its order. */
export function ReviewMetadataForm({ setup, state, disabled }: { setup: ReviewSetup | undefined; state: ReviewMetadataState; disabled?: boolean }) {
  if (!setup?.ready) return null;
  if (setup.continuesDocument) {
    return (
      <div className="rounded-md border border-border bg-muted/40 p-3 text-xs" data-testid="review-metadata-continues">
        This goes back for review as a new version of document{" "}
        <Link to={`/app/documents/${setup.continuesDocument.documentId}`} className="font-mono underline">
          {setup.continuesDocument.documentNumber}
        </Link>
        , which keeps its details. Change them on the document itself if needed.
      </div>
    );
  }
  const err = (k: string) => (state.errors[k] ? <p className="text-xs text-red-600">{state.errors[k]}</p> : null);
  const prev = setup.previousVersion;
  const previousNote = prev ? (
    <div className="rounded-md border border-sky-200 bg-sky-50 dark:bg-sky-950/20 dark:border-sky-900 p-3 text-xs" data-testid="review-metadata-next-version">
      This is a new version of an approved email. Its review document is the next version of{" "}
      <Link to={`/app/documents/${prev.documentId}`} className="font-mono underline">{prev.documentNumber}</Link>
      {" "}(email version {prev.emailVersion}), starting from its details. {prev.documentNumber} stays approved, and live in
      the CRM if it is published, until this version is approved and published.
    </div>
  ) : null;
  const relational = state.fields.filter((f) => RELATIONAL_PICKER_TYPES.has(f.field_type));
  const skus = state.fields.filter((f) => f.field_type === "sku_picker");
  const rest = state.fields.filter((f) => !RELATIONAL_PICKER_TYPES.has(f.field_type) && f.field_type !== "sku_picker");
  const fieldRow = (f: FieldDef) => (
    <FieldRenderer
      key={f.id} field={f} value={state.values[f.slug]} error={state.errors[f.slug]}
      onChange={(v) => state.setField(f.slug, v)} allValues={state.values} allFields={state.fields}
    />
  );
  return (
    <fieldset className="space-y-3 rounded-md border border-border p-3" disabled={disabled} data-testid="review-metadata-form">
      <legend className="px-1 text-sm font-medium">Review document details</legend>
      {previousNote}
      <p className="text-xs text-muted-foreground">
        The email is reviewed as a document of the content type <strong>{setup.contentType}</strong>. Its details are
        filled in from the source document where possible; complete the rest as you would for any new document.
      </p>
      <div className="space-y-1.5">
        <Label htmlFor="review-doc-title">Title <span className="text-red-600">*</span></Label>
        <Input id="review-doc-title" value={state.title} onChange={(e) => state.setTitle(e.target.value)} data-testid="input-review-title" />
        {err("__title")}
      </div>
      {state.loading ? (
        <p className="text-xs text-muted-foreground">Loading the content type's fields…</p>
      ) : (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="review-doc-type">Document Type <span className="text-red-600">*</span></Label>
            <Select value={state.documentTypeId == null ? "" : String(state.documentTypeId)} onValueChange={(v) => state.setDocumentTypeId(v ? Number(v) : null)}>
              <SelectTrigger id="review-doc-type" data-testid="select-review-doc-type">
                <SelectValue placeholder="Select the document type for this document" />
              </SelectTrigger>
              <SelectContent>
                {state.documentTypes.map((d) => <SelectItem key={d.id} value={String(d.id)}>{d.type_label}</SelectItem>)}
              </SelectContent>
            </Select>
            {err("__document_type")}
          </div>
          {state.divisions.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="review-doc-division">Division <span className="text-red-600">*</span></Label>
              <Select value={state.divisionId == null ? "" : String(state.divisionId)} onValueChange={(v) => state.setDivisionId(v ? Number(v) : null)}>
                <SelectTrigger id="review-doc-division" data-testid="select-review-division"><SelectValue placeholder="Select the division" /></SelectTrigger>
                <SelectContent>
                  {state.divisions.map((d) => <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>)}
                </SelectContent>
              </Select>
              {err("__division")}
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="review-doc-priority">Priority</Label>
            <Select value={state.priority} onValueChange={(v) => state.setPriority(v as Priority)}>
              <SelectTrigger id="review-doc-priority" data-testid="select-review-priority"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PRIORITIES.map((p) => <SelectItem key={p} value={p}>{PRIORITY_META[p].label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {state.lifecycles.length > 1 && (
            <div className="space-y-1.5">
              <Label htmlFor="review-doc-workflow">Workflow</Label>
              <Select value={state.lifecycleId == null ? "" : String(state.lifecycleId)} onValueChange={(v) => state.setLifecycleId(v ? Number(v) : null)}>
                <SelectTrigger id="review-doc-workflow"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {state.lifecycles.map((l) => <SelectItem key={l.id} value={String(l.id)}>{l.name} (v{l.version})</SelectItem>)}
                </SelectContent>
              </Select>
              {err("__lifecycle")}
            </div>
          )}
          {relational.length > 0 && (
            <RelationalReferenceFields
              fields={relational} values={state.values} errors={state.errors} onFieldChange={state.setField}
              divisionId={state.divisionId} requireDivision={state.divisions.length > 0}
            />
          )}
          {skus.map(fieldRow)}
          {state.methods.length > 0 && (
            <div className="space-y-1.5">
              <Label>Method of Delivery <span className="text-red-600">*</span></Label>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2" data-testid="review-methods">
                {state.methods.map((m) => (
                  <label key={m.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox checked={state.methodIds.includes(m.id)} onCheckedChange={(c) => state.toggleMethod(m.id, c === true)} />
                    {m.name}
                  </label>
                ))}
              </div>
              {err("__method_ids")}
            </div>
          )}
          {rest.map(fieldRow)}
        </>
      )}
    </fieldset>
  );
}

/** In the submit dialog: what happens on submit, or the reason submitting is blocked. */
export function ReviewSetupNotice({ setup }: { setup: ReviewSetup | undefined }) {
  if (!setup) return null;
  if (!setup.ready) {
    return (
      <div className="flex gap-2 rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800" role="alert" data-testid="review-setup-blocked">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>{setup.message}</span>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-indigo-100 bg-indigo-50/60 p-3 text-xs text-indigo-900" data-testid="review-setup">
      Submitting creates an MLR review document ({setup.contentType}
      {setup.workflow ? <>, workflow <span className="font-medium">{setup.workflow}</span></> : null}) holding this email.
      Open it to link the email's claims and send it into review; the reviewers decide there.
    </div>
  );
}
