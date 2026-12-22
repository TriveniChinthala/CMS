import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useGetEmailTemplate, usePutEmailTemplate } from "@workspace/api-client-react";
import { AlertTriangle, ArrowLeft, ArrowUpRight, Code2, Eye, Layers, ListChecks, Loader2, MessageSquare, Paperclip, Puzzle, Save, Send, Tag, Wand2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { FragmentSlotSettings } from "./fragment-slot-settings";
import { useToast } from "@/hooks/use-toast";
import { useCrmEmailAccess, useCrmEmailFeature, useCrmFunctions } from "@/lib/crm-email-feature";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  CrmMetadataForm, useDistributedDocuments, emptyCrmMetadata, crmMetadataFromRow, crmMetadataToRequest,
  crmMetadataErrorsFromApi, validateCrmMetadataClient, attachmentLabel, parseLabels,
  type CrmMetadataValue, type CrmMetadataErrors, type CrmTemplateField,
  parseFragmentSlot,
} from "../crm-metadata-form";
import { getStatusBadge } from "../crm-email-templates";
import { MANDATORY_BLOCK, hasMandatoryBlock, layoutsFor, type CrmElement, type CrmLayout } from "./layouts";
import { useCrmThemes } from "./use-themes";
import { checkTemplate } from "./template-checks";
import { useRemembered } from "./use-remembered";
import { useLivePreview } from "./use-live-preview";
import { ThemePicker } from "./theme-picker";
import { TextToolbar } from "./text-toolbar";
import { useCaretInsert } from "./use-caret-insert";
import { CrmDraftBuilder } from "./draft-builder";
import { ElementsPanel } from "./elements-panel";
import { DocumentsPanel } from "./documents-panel";
import { PreviewPane } from "./preview-pane";
import { AddFieldDialog } from "./add-field-dialog";
import { ReviewMetadataForm, ReviewSetupNotice, useReviewMetadata, useReviewSetup } from "./review-document";
import type { Content } from "./types";
import type { AvailableTransitionRow } from "@/components/documents/AvailableTransitionsRail";

interface TemplateMeta {
  eventType: string;
  /** Migration 170: 'design' templates were made from a library layout and edit in the visual builder. */
  renderEngine?: "legacy" | "design";
  /** G1: an email template reps send, or an approved fragment they add to a template's slot. */
  kind?: "template" | "fragment";
  draft: { sourceDocumentId: number | null; skuId?: number | null; language?: string | null; brand?: string | null; templateName: string; allowedContent: string[]; attachmentLabels?: Record<string, string>; theme?: string | null; footer?: string; fields: unknown[]; fragmentSlot?: unknown } | null;
  lifecycle: null | { id: number; version: number; status: string; documentId?: number | null };
}

const normaliseField = (f: Partial<CrmTemplateField>): CrmTemplateField => ({
  key: f.key ?? "",
  type: f.type === "picklist" ? "picklist" : "text",
  label: f.label ?? "",
  required: f.required === true,
  defaultValue: f.defaultValue ?? "",
  maxLength: Number(f.maxLength) || 200,
  options: Array.isArray(f.options) ? f.options : [],
  emit: f.emit === "label" ? "label" : "value",
});

export default function CrmTemplateEditorPage() {
  const { key = "" } = useParams();
  const enabled = useCrmEmailFeature();
  const richEnabled = useCrmFunctions().rich_templates;
  const linksInBody = useCrmFunctions().inline_document_links;
  const navigate = useNavigate();
  const qc = useQueryClient();
  // Publishers (and tenant admins) publish an approved email; the button for it is offered on this page too.
  const { isTenantAdmin, isPublisher } = useCrmEmailAccess();
  const { toast } = useToast();

  const detail = useGetEmailTemplate(key, { query: { enabled: !!key, queryKey: ["getEmailTemplate", key] } });
  const metaQuery = useQuery({
    queryKey: ["/api/admin/crm-email-templates/templates", key],
    queryFn: () => apiFetch<TemplateMeta>(`/api/admin/crm-email-templates/templates/${encodeURIComponent(key)}`),
    enabled: !!key && enabled,
    retry: false,
  });
  const putMut = usePutEmailTemplate();
  // Sent back (or rejected): the reviewers' comments are on the email in its review document.
  const cameBack = metaQuery.data?.lifecycle?.status === "returned_to_creator" || metaQuery.data?.lifecycle?.status === "rejected";

  const [content, setContent] = useState<Content | null>(null);
  const [meta, setMeta] = useState<CrmMetadataValue>(emptyCrmMetadata());
  const [metaErrors, setMetaErrors] = useState<CrmMetadataErrors>({});
  const [metaLoaded, setMetaLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState("design");
  const [layoutOpen, setLayoutOpen] = useState(false);
  // Design engine: the documents live behind a compact chip; this dialog holds the full panel.
  const [docsDialogOpen, setDocsDialogOpen] = useState(false);
  const [pendingLayout, setPendingLayout] = useState<CrmLayout | null>(null);
  const [fieldDialog, setFieldDialog] = useState<null | "text" | "picklist">(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  // Migration 182: the template is MLR-reviewed by the document workflow of the review content type.
  const reviewSetupQuery = useReviewSetup(enabled, { templateKey: key, sourceDocumentId: meta.sourceDocumentId });
  const reviewSetup = reviewSetupQuery.data;
  // The review document's title and metadata (the review content type's fields), captured in the submit dialog.
  const isFragment = metaQuery.data?.kind === "fragment";
  const reviewMeta = useReviewMetadata(reviewSetup, `${(meta.templateName || key).trim()} (${isFragment ? "Email Fragment" : "Approved Email"})`, enabled);
  // When the template is valid: asked here, shown to the reviewers, kept by the approval (UTC dates).
  const [validFrom, setValidFrom] = useState<string>("");
  // Who the first review step goes to: Submit creates the review document AND sends it to them ("" = only create it).
  const [sendTo, setSendTo] = useState<string>("");
  const firstStep = reviewSetup?.ready && !reviewSetup.continuesDocument ? reviewSetup.firstStep ?? null : null;
  useEffect(() => {
    if (submitOpen) setSendTo(firstStep?.suggestedId != null ? String(firstStep.suggestedId) : "");
  }, [submitOpen, firstStep?.suggestedId]);
  const [validUntil, setValidUntil] = useState<string>("");
  const todayUtc = new Date().toISOString().slice(0, 10);
  const validityProblem = validUntil && validUntil <= todayUtc
    ? "The expiry date must be in the future."
    : validFrom && validUntil && validUntil <= validFrom ? "Valid until must be after valid from." : null;
  const reviewersReady = reviewSetup?.ready === true && !validityProblem;
  const isPhone = typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;
  const [elementsOpen, setElementsOpen] = useRemembered("crm-editor-elements-open", !isPhone);
  const [docsOpen, setDocsOpen] = useRemembered("crm-editor-docs-open", true);
  const [previewOpen, setPreviewOpen] = useRemembered("crm-editor-preview-open", true);

  const markDirty = useCallback(() => setDirty(true), []);
  const { subjectRef, bodyRef, handlers, insert } = useCaretInsert(setContent, markDirty);

  // Leaving the page with unsaved work asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const d = detail.data;
  useEffect(() => {
    if (!d) return;
    setContent({ subject: d.subjectTemplate, headline: d.headlineTemplate ?? "", preheader: d.preheaderTemplate ?? "", bodyHtml: d.bodyHtmlTemplate });
    setDirty(false);
  }, [d?.eventType, d?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // The CRM details: the saved draft, or (for a template submitted earlier) its latest submission.
  const lifecycleId = metaQuery.data?.lifecycle?.id ?? null;
  const lifecycleRow = useQuery({
    queryKey: ["/api/admin/crm-email-templates", lifecycleId],
    queryFn: () => apiFetch<Parameters<typeof crmMetadataFromRow>[0]>(`/api/admin/crm-email-templates/${lifecycleId}`),
    enabled: !!lifecycleId && metaQuery.data?.draft === null,
  });
  useEffect(() => {
    const m = metaQuery.data;
    if (!m || metaLoaded) return;
    if (m.draft) {
      setMeta({
        ...emptyCrmMetadata(key, d?.label ?? ""),
        sourceDocumentId: m.draft.sourceDocumentId,
        // An email without documents: its Product Master SKU and language.
        skuId: m.draft.sourceDocumentId ? null : m.draft.skuId ?? null,
        brand: m.draft.sourceDocumentId ? "" : m.draft.brand ?? "",
        language: m.draft.language === "Hindi" || m.draft.language === "Other" ? m.draft.language : "English",
        templateName: m.draft.templateName || d?.label || "",
        allowedContent: m.draft.allowedContent,
        attachmentLabels: parseLabels(m.draft.attachmentLabels),
        theme: m.draft.theme ?? "",
        footer: m.draft.footer ?? "",
        fields: (m.draft.fields as Partial<CrmTemplateField>[]).map(normaliseField),
        fragmentSlot: parseFragmentSlot(m.draft.fragmentSlot ?? null),
      });
      setMetaLoaded(true);
    } else if (lifecycleRow.data) {
      setMeta(crmMetadataFromRow(lifecycleRow.data));
      setMetaLoaded(true);
    } else if (!m.lifecycle) {
      setMeta(emptyCrmMetadata(key, d?.label ?? ""));
      setMetaLoaded(true);
    }
  }, [metaQuery.data, lifecycleRow.data, metaLoaded, key, d?.label]);

  // Documents
  const docsQuery = useDistributedDocuments();
  const allDocs = docsQuery.data;
  const sourceDoc = useMemo(() => allDocs?.find((x) => x.id === meta.sourceDocumentId) ?? null, [allDocs, meta.sourceDocumentId]);
  const attachedDocs = useMemo(
    () => meta.allowedContent.map((n) => allDocs?.find((x) => x.documentNumber === n)).filter((x): x is NonNullable<typeof x> => !!x),
    [allDocs, meta.allowedContent],
  );
  // Where {{attachments}} sits the doctor gets a link for the document the email is about, then the extra ones.
  const attachmentTitles = useMemo(
    () => [...(sourceDoc ? [attachmentLabel(meta.attachmentLabels, sourceDoc.documentNumber, sourceDoc.title)] : []), ...attachedDocs.map((x) => attachmentLabel(meta.attachmentLabels, x.documentNumber, x.title))],
    [sourceDoc, attachedDocs, meta.attachmentLabels],
  );
  const setAttachmentLabel = useCallback((documentNumber: string, label: string) => {
    setMeta((m) => ({ ...m, attachmentLabels: { ...m.attachmentLabels, [documentNumber]: label } }));
    setDirty(true);
  }, []);
  const brandName = meta.brand || sourceDoc?.brand || "";
  // The option the author tries for each picklist in the preview (field key -> option value); not saved with the template.
  const [previewChoices, setPreviewChoices] = useState<Record<string, string>>({});
  // "rep": the email as the rep composes it on the iPad (dropdowns inside the sentence); "doctor": the text the doctor gets.
  const [previewMode, setPreviewMode] = useState<"rep" | "doctor">("rep");
  const choosePreviewOption = useCallback((key: string, value: string) => setPreviewChoices((c) => ({ ...c, [key]: value })), []);
  const { preview, isPending: previewPending, isError: previewFailed, retry: retryPreview } = useLivePreview(content, { themeId: meta.theme, documents: attachmentTitles, brand: brandName, footer: meta.footer, fields: meta.fields, choices: previewChoices, mode: previewMode });
  // Picking a brand look also adds the Mandatory information block (simple legal text) when the email has none.
  const setFooter = useCallback((footer: string) => {
    setMeta((m) => ({ ...m, footer }));
    setDirty(true);
  }, []);
  const setTheme = useCallback((theme: string) => {
    setMeta((m) => ({ ...m, theme }));
    if (theme !== "") setContent((c) => (c && !hasMandatoryBlock(c.bodyHtml) ? { ...c, bodyHtml: `${c.bodyHtml.trimEnd()}\n${MANDATORY_BLOCK}` } : c));
    setThemeTouched(true);
    setDirty(true);
  }, []);
  // A new template gets the look that fits its brand, once; the designer can change it or choose Plain.
  const [themeTouched, setThemeTouched] = useState(false);
  const themesData = useCrmThemes(brandName).data;
  const suggestedTheme = themesData?.suggested ?? null;
  const bodyColors = themesData?.themes.find((t) => t.id === meta.theme)?.colors ?? themesData?.plainColors ?? { text: [], highlight: [] };
  const fontSizes = themesData?.fontSizes ?? [];
  const isNewTemplate = metaLoaded && !metaQuery.data?.lifecycle && metaQuery.data?.draft == null;
  useEffect(() => {
    if (suggestedTheme && isNewTemplate && !themeTouched && meta.theme === "") setTheme(suggestedTheme);
  }, [suggestedTheme, isNewTemplate, themeTouched, meta.theme, setTheme]);

  // Migration 170: a design-engine template edits in the visual builder, whose server checks replace these
  // client mirrors (the legacy body field holds only a placeholder note there).
  const isDesignEngine = metaQuery.data?.renderEngine === "design";
  const checks = useMemo(
    () => isDesignEngine
      ? { errors: [] as string[], warnings: [] as string[], used: new Set<string>(), needsRich: meta.allowedContent.length > 0 }
      : checkTemplate(content ?? { subject: "", bodyHtml: "" }, meta.fields, meta.allowedContent, linksInBody, meta.theme !== "", isFragment ? "fragment" : "template"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [content, meta.fields, meta.allowedContent, meta.theme, isDesignEngine, isFragment],
  );

  const editContent = useCallback((patch: Partial<Content>) => {
    setContent((c) => (c ? { ...c, ...patch } : c));
    setDirty(true);
  }, []);
  const editMeta = useCallback((next: CrmMetadataValue) => {
    setMeta(next);
    setMetaErrors({});
    setDirty(true);
  }, []);

  const applyElement = useCallback(
    (el: CrmElement) => {
      if (el.kind === "text-field") setFieldDialog("text");
      else if (el.kind === "picklist-field") setFieldDialog("picklist");
      else if (el.insert) insert(el.insert, el.kind === "merge" ? undefined : "body");
    },
    [insert],
  );
  const insertToken = useCallback((token: string) => insert(`{{${token}}}`), [insert]);
  // Design engine: the builder's Insert-field menu opens the same dialog; `current` then places the
  // token into the text block the menu belonged to, instead of the legacy body textarea.
  const designFieldDone = useRef<((key: string) => void) | null>(null);
  const createDesignField = useCallback((kind: "text" | "picklist", done: (key: string) => void) => {
    designFieldDone.current = done;
    setFieldDialog(kind);
  }, []);
  const closeFieldDialog = useCallback(() => {
    designFieldDone.current = null;
    setFieldDialog(null);
  }, []);
  const addField = useCallback(
    (field: CrmTemplateField) => {
      setMeta((m) => ({ ...m, fields: [...m.fields, field] }));
      setMetaErrors({});
      setDirty(true);
      if (designFieldDone.current) {
        designFieldDone.current(field.key);
        designFieldDone.current = null;
      } else {
        insert(`{{${field.key}}}`);
      }
      setFieldDialog(null);
      toast({ title: "Field added", description: `Reps will fill in "${field.label}" where {{${field.key}}} sits.` });
    },
    [insert, toast],
  );

  function applyLayout(l: CrmLayout) {
    setContent({ subject: l.subject || "Message from {{Rep Name}}", headline: l.headline, preheader: l.preheader, bodyHtml: l.bodyHtml });
    setMeta((m) => ({ ...m, fields: l.fields, allowedContent: l.bodyHtml.includes("{{attachments}}") ? m.allowedContent : [] }));
    setDirty(true);
    setPendingLayout(null);
    setLayoutOpen(false);
  }

  const saveAll = async (): Promise<boolean> => {
    if (!content) return false;
    try {
      await putMut.mutateAsync({
        eventType: key,
        data: {
          subjectTemplate: content.subject,
          bodyHtmlTemplate: content.bodyHtml,
          headlineTemplate: content.headline || null,
          preheaderTemplate: content.preheader || null,
          ctaLabel: null,
          enabled: true,
        },
      });
      await apiFetch(`/api/admin/crm-email-templates/templates/${encodeURIComponent(key)}/draft`, {
        method: "PUT",
        body: JSON.stringify(crmMetadataToRequest(meta)),
      });
      setDirty(false);
      qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/library"] });
      qc.invalidateQueries({ queryKey: ["getEmailTemplate", key] });
      return true;
    } catch (e) {
      toast({ title: "Save failed", description: (e as Error).message, variant: "destructive" });
      return false;
    }
  };

  const save = useMutation({
    mutationFn: saveAll,
    onSuccess: (ok) => ok && toast({ title: "Saved", description: "Your draft is saved. Submit it for approval when it is ready." }),
  });

  const submit = useMutation({
    mutationFn: async () => {
      // A new review document needs its details, checked here as the document create form checks them.
      if (reviewSetup?.ready && !reviewSetup.continuesDocument && !reviewMeta.validate()) throw new Error("review_metadata_incomplete");
      if (!(await saveAll())) throw new Error("save_failed");
      const created = await apiFetch<{ id: number; document_id?: number | null }>("/api/admin/crm-email-templates", {
        method: "POST",
        body: JSON.stringify({
          emailTemplateKey: key,
          crm: crmMetadataToRequest(meta),
          ...(validFrom ? { validFrom } : {}),
          ...(validUntil ? { validUntil } : {}),
          ...(reviewSetup?.ready && !reviewSetup.continuesDocument ? { reviewDocument: reviewMeta.payload() } : {}),
        }),
      });
      const docId = created?.document_id ?? null;
      const reviewer = firstStep?.candidates.find((c) => String(c.id) === sendTo) ?? null;
      if (!docId || !reviewer) return { docId, sent: null as null | { stage: string; to: string; claims: number }, problem: null as string | null };
      return { docId, ...(await sendToFirstReviewer(docId, reviewer.id, reviewer.name)) };
    },
    onSuccess: ({ docId, sent, problem }) => {
      qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates"] });
      setSubmitOpen(false);
      if (sent) {
        toast({
          title: `Sent to ${sent.stage}`,
          description: `${sent.to} has the review task.${sent.claims > 0 ? ` ${sent.claims} claim${sent.claims === 1 ? "" : "s"} from the email ${sent.claims === 1 ? "was" : "were"} linked from the claims library.` : ""}`,
        });
        navigate(docId ? `/app/documents/${docId}` : "/app/templates?tab=email");
        return;
      }
      toast({
        title: "Submitted for MLR review",
        description: problem
          ? `Not sent to the reviewers yet: ${problem} Its review document is open with the first step ready.`
          : "Its review document is open with the first review step ready: confirm it to send the email to the reviewers.",
      });
      // ?start=review opens the review document's first step at once, so the author does not look for the button.
      navigate(docId ? `/app/documents/${docId}?start=review` : "/app/templates?tab=email");
    },
    onError: (e: Error) => {
      if (e.message === "save_failed" || e.message === "review_metadata_incomplete") return;
      // The server's own required-field check on the review document: show it on the form, keep the dialog open.
      const payload = (e as { payload?: { error?: string; details?: { fields?: Record<string, string> } } }).payload;
      if (payload?.error === "review_metadata_invalid") {
        reviewMeta.setErrors(payload.details?.fields ?? {});
        return;
      }
      setSubmitOpen(false);
      const fieldErrors = crmMetadataErrorsFromApi(e);
      if (Object.keys(fieldErrors).length > 0) {
        setMetaErrors(fieldErrors);
        setTab("details");
        toast({ title: "Check the CRM details", description: Object.values(fieldErrors).join(" "), variant: "destructive" });
        return;
      }
      toast({
        title: "Could not submit",
        description: e.message.includes("already_pending")
          ? "This template already has a version waiting for approval."
          : e.message,
        variant: "destructive",
      });
    },
  });

  async function trySubmit() {
    const errs = validateCrmMetadataClient(meta);
    if (Object.keys(errs).length > 0) {
      setMetaErrors(errs);
      setTab("details");
      return;
    }
    // Save first, so the review document's details start from what the email says now (brand, SKU, language).
    if (dirty && !(await saveAll())) return;
    await qc.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/review-setup", key] });
    setSubmitOpen(true);
  }

  const goChangeDocuments = useCallback(() => setTab("details"), []);
  const toggleDocs = useCallback(() => setDocsOpen(!docsOpen), [docsOpen, setDocsOpen]);
  const toggleElements = useCallback(() => setElementsOpen(!elementsOpen), [elementsOpen, setElementsOpen]);

  if (!enabled && !metaQuery.isLoading && metaQuery.isError) {
    return (
      <div className="max-w-xl mx-auto p-6 mt-12 text-center space-y-3">
        <h1 className="text-xl font-semibold">CRM Email is not available</h1>
        <Button asChild variant="outline"><Link to="/app/templates?tab=email">Back to Templates</Link></Button>
      </div>
    );
  }
  if (detail.isLoading || !content || !metaLoaded) {
    if (detail.isError || metaQuery.isError) {
      return (
        <div className="max-w-xl mx-auto p-6 mt-12 text-center space-y-3" data-testid="crm-editor-missing">
          <h1 className="text-xl font-semibold">Template not found</h1>
          <p className="text-sm text-muted-foreground">It may have been deleted, or it is not a CRM template.</p>
          <Button asChild variant="outline"><Link to="/app/templates?tab=email">Back to Templates</Link></Button>
        </div>
      );
    }
    return <div className="flex justify-center py-24"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
  }

  const lifecycle = metaQuery.data?.lifecycle ?? null;
  const locked = lifecycle && ["pending_approval", "in_mlr_review", "approved", "published"].includes(lifecycle.status);
  // The review lock: while reviewers are deciding, the draft may not change (the server refuses saves too).
  const underReview = lifecycle != null && (lifecycle.status === "pending_approval" || lifecycle.status === "in_mlr_review");
  // G1: a template with a {{insertEmailFragments}} slot shows its slot settings in Details & fields.
  const hasSlot = /\{\{\s*insertEmailFragments\s*\}\}/i.test(content?.bodyHtml ?? "");
  const busy = save.isPending || submit.isPending;

  const closePreview = () => setPreviewOpen(false);
  const previewPane = (onClose?: () => void) => (
    <PreviewPane
      onClose={onClose}
      preview={preview}
      fallbackSubject={content.subject}
      attachmentTitles={attachmentTitles}
      pending={previewPending}
      failed={previewFailed}
      onRetry={retryPreview}
      fields={meta.fields}
      choices={previewChoices}
      onChoose={choosePreviewOption}
      mode={previewMode}
      onModeChange={setPreviewMode}
    />
  );

  return (
    <div className="w-full max-w-[1500px] mx-auto p-4 sm:p-6 space-y-5">
      {/* Top bar */}
      <header className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <Button
            variant="ghost" size="icon" className="shrink-0 mt-0.5" aria-label="Back to Templates"
            onClick={() => (dirty ? setLeaveOpen(true) : navigate("/app/templates?tab=email"))}
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-semibold tracking-tight break-words" data-testid="text-page-title">{d?.label}</h1>
              {lifecycle ? getStatusBadge(lifecycle.status as never) : <Badge variant="outline">Draft</Badge>}
              {isFragment && <Badge variant="secondary" className="gap-1 font-normal" data-testid="badge-fragment"><Puzzle className="h-3 w-3" />Fragment</Badge>}
              {brandName && <Badge variant="secondary" className="gap-1 font-normal"><Tag className="h-3 w-3" />{brandName}</Badge>}
              {dirty && <Badge className="bg-amber-100 text-amber-800 border-amber-300 hover:bg-amber-100">Unsaved changes</Badge>}
            </div>
            <p className="text-xs text-muted-foreground font-mono mt-0.5">{key}{lifecycle ? ` · version ${lifecycle.version}` : ""}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 lg:justify-end">
          {!isDesignEngine && (
            <Button variant="outline" onClick={() => setLayoutOpen(true)} disabled={busy} data-testid="button-change-layout">
              <Layers className="h-4 w-4 mr-1.5" /> Layouts
            </Button>
          )}
          <Button variant="outline" onClick={() => save.mutate()} disabled={busy || !dirty || underReview} data-testid="button-crm-save">
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <Save className="h-4 w-4 mr-1.5" />} Save
          </Button>
          <Button
            onClick={trySubmit}
            disabled={busy || checks.errors.length > 0 || lifecycle?.status === "pending_approval" || lifecycle?.status === "in_mlr_review" || lifecycle?.status === "published"}
            className="bg-indigo-600 hover:bg-indigo-700 text-white"
            title={checks.errors.length > 0 ? "Fix the checks below first" : undefined}
            data-testid="button-crm-submit"
          >
            {submit.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <ArrowUpRight className="h-4 w-4 mr-1.5" />}
            Submit for approval
          </Button>
          {/* Approved: the next step is publishing, offered here so the author does not hunt for it in CRM Publishing.
              It opens the same publish checklist and dialog as the CRM Publishing list. */}
          {lifecycle && (lifecycle.status === "approved" || lifecycle.status === "publish_failed") && (isTenantAdmin || isPublisher) && (
            <Button
              onClick={() => navigate(`/app/publishing/queue?tab=email&lifecycleId=${lifecycle.id}&publish=1`)}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              data-testid="button-crm-publish"
            >
              <Send className="h-4 w-4 mr-1.5" /> Publish to CRM
            </Button>
          )}
        </div>
      </header>

      {cameBack && metaQuery.data?.lifecycle && (() => {
        const lc = metaQuery.data.lifecycle;
        return (
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-900 p-3" role="status" data-testid="returned-banner">
            <MessageSquare className="h-5 w-5 text-amber-700 shrink-0" />
            <div className="flex-1 min-w-0 text-sm">
              <p className="font-medium text-amber-900 dark:text-amber-200">
                {lc.status === "rejected" ? "Rejected in MLR review" : "Sent back to you by MLR review"}
              </p>
              <p className="text-xs text-amber-900/80 dark:text-amber-300/80">
                The reviewers' comments are on the email in its review document. Fix the template and submit it again: it becomes
                version {lc.version + 1}{lc.status === "rejected" ? " in a new review document" : " of the same review document"}.
              </p>
            </div>
            {lc.documentId && (
              <Button size="sm" variant="outline" onClick={() => navigate(`/app/documents/${lc.documentId}`)} data-testid="button-returned-comments">
                <MessageSquare className="h-4 w-4 mr-1.5" /> Review comments
              </Button>
            )}
          </div>
        );
      })()}

      {locked && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-900 px-4 py-3 text-sm flex gap-2.5" role="status">
          <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
          <span>
            {underReview ? (
              <>Version {lifecycle!.version} is <strong>{lifecycle!.status.replace(/_/g, " ")}</strong>. Editing is locked
              until a reviewer approves it, rejects it or sends it back — reviewers must judge a standing target.</>
            ) : (
              <>Version {lifecycle!.version} is <strong>{lifecycle!.status.replace(/_/g, " ")}</strong>. The approved version never changes;
              what you edit here becomes version {lifecycle!.version + 1}, which needs its own MLR approval. Version{" "}
              {lifecycle!.version} stays {lifecycle!.status === "published" ? "live in the CRM" : "approved"} until version{" "}
              {lifecycle!.version + 1} is approved{lifecycle!.status === "published" ? " and published" : ""}.</>
            )}
          </span>
        </div>
      )}

      {lifecycle?.status === "returned_to_creator" && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 dark:bg-rose-950/20 dark:border-rose-900 px-4 py-3 text-sm flex gap-2.5" role="status" data-testid="returned-to-creator">
          <AlertTriangle className="h-4 w-4 text-rose-600 mt-0.5 shrink-0" />
          <span>
            A reviewer sent this template back to you. The comment is in its review history (CRM Email → Review). Edit it and submit it again:
            the review starts again from the first reviewer.
          </span>
        </div>
      )}

      {checks.needsRich && !richEnabled && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-950/20 dark:border-amber-900 px-4 py-3 text-sm flex gap-2.5" role="status" data-testid="rich-not-enabled">
          <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
          <span>
            This template uses rep fields or attached documents, which your platform administrator has switched off for this
            organisation. You can design and approve it, but it cannot be published until they switch <strong>rich templates</strong> back
            on (Salesforce connection), or you remove the fields and documents.
          </span>
        </div>
      )}

      {(checks.errors.length > 0 || checks.warnings.length > 0) && (
        <div className="rounded-lg border bg-card p-3 space-y-1.5 text-sm" data-testid="crm-checks">
          {checks.errors.map((m) => (
            <p key={m} className="flex gap-2 text-destructive"><AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />{m}</p>
          ))}
          {checks.warnings.map((m) => (
            <p key={m} className="flex gap-2 text-amber-700 dark:text-amber-400"><AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />{m}</p>
          ))}
        </div>
      )}

      <div className={`grid gap-5 items-start ${previewOpen && !isDesignEngine ? "xl:grid-cols-[minmax(0,1fr)_460px]" : ""}`}>
        <Tabs value={tab} onValueChange={setTab} className="min-w-0">
          <TabsList className="h-auto p-1 w-full sm:w-auto">
            <TabsTrigger value="design" className="gap-1.5 flex-1 sm:flex-none"><Wand2 className="h-4 w-4" /> Design</TabsTrigger>
            <TabsTrigger value="details" className="gap-1.5 flex-1 sm:flex-none"><ListChecks className="h-4 w-4" /> Details &amp; fields</TabsTrigger>
            {!isDesignEngine && <TabsTrigger value="preview" className="gap-1.5 flex-1 sm:flex-none xl:hidden"><Eye className="h-4 w-4" /> Preview</TabsTrigger>}
          </TabsList>
          {!previewOpen && (
            <Button type="button" variant="outline" size="sm" className="ml-2 hidden xl:inline-flex" onClick={() => setPreviewOpen(true)} data-testid="button-show-preview">
              <Eye className="h-4 w-4 mr-1.5" /> Show preview
            </Button>
          )}

          <TabsContent value="design" className="mt-4">
            {isDesignEngine ? (
              <div className="space-y-3 min-w-0">
                {/* One slim bar: subject, preview text and a documents chip. The email itself is the builder below. */}
                <Card className="p-3">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="flex-1 min-w-[220px] space-y-1">
                      <Label htmlFor="crm-subject-d" className="text-xs">Subject</Label>
                      <Input id="crm-subject-d" className="h-9" value={content.subject} maxLength={300} disabled={underReview} onChange={(e) => editContent({ subject: e.target.value })} />
                    </div>
                    <div className="flex-1 min-w-[220px] space-y-1">
                      <Label htmlFor="crm-preheader-d" className="text-xs">Preview text <span className="text-muted-foreground font-normal">(under the subject in the inbox)</span></Label>
                      <Input id="crm-preheader-d" className="h-9" value={content.preheader} maxLength={300} disabled={underReview} onChange={(e) => editContent({ preheader: e.target.value })} />
                    </div>
                    <Button
                      type="button" variant="outline" className="h-9"
                      onClick={() => setDocsDialogOpen(true)}
                      data-testid="button-docs-chip"
                    >
                      <Paperclip className="h-4 w-4 mr-1.5" />
                      {/* An email made with "No documents" has no main document: count only what is really attached. */}
                      {(() => {
                        const n = (meta.sourceDocumentId ? 1 : 0) + attachedDocs.length;
                        return n === 0 ? "No documents" : `${n} document${n === 1 ? "" : "s"}`;
                      })()}
                    </Button>
                  </div>
                </Card>
                <CrmDraftBuilder eventKey={key} readOnly={underReview} fields={meta.fields} onCreateField={createDesignField} />
              </div>
            ) : (
            <fieldset disabled={underReview} className="min-w-0 disabled:opacity-80">
            <div className={`grid gap-4 items-start transition-[grid-template-columns] ${elementsOpen ? "lg:grid-cols-[250px_minmax(0,1fr)]" : "lg:grid-cols-[48px_minmax(0,1fr)]"}`}>
              <ElementsPanel open={elementsOpen} onToggle={toggleElements} fields={meta.fields} used={checks.used} onElement={applyElement} onInsertToken={insertToken} hasThemes={(themesData?.themes.length ?? 0) > 0} kind={isFragment ? "fragment" : "template"} />

              <div className="space-y-4 min-w-0">
                <ThemePicker value={meta.theme} brand={brandName} footer={meta.footer} disabled={!!locked} onChange={setTheme} onFooter={setFooter} />
                <DocumentsPanel brandName={brandName} sourceDoc={sourceDoc} attachedDocs={attachedDocs} labels={meta.attachmentLabels} onLabel={setAttachmentLabel} open={docsOpen} onToggle={toggleDocs} onChange={goChangeDocuments} />

                <Card className="p-3 space-y-3 min-w-0">
                  {/* G1: a fragment is a block inside an email: it has no subject, headline or preview text of its own. */}
                  {!isFragment && <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="crm-subject">Subject</Label>
                      <Input
                        id="crm-subject" ref={subjectRef} value={content.subject} maxLength={300}
                        {...handlers("subject")}
                        onChange={(e) => editContent({ subject: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="crm-headline">Headline <span className="text-muted-foreground font-normal">(top of the email)</span></Label>
                      <Input id="crm-headline" value={content.headline} maxLength={200} onChange={(e) => editContent({ headline: e.target.value })} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="crm-preheader">Preview text</Label>
                      <Input id="crm-preheader" value={content.preheader} maxLength={300} onChange={(e) => editContent({ preheader: e.target.value })} />
                    </div>
                  </div>}
                  <div className="space-y-1.5">
                    <Label htmlFor="crm-body" className="flex items-center gap-1.5"><Code2 className="h-4 w-4" /> Body</Label>
                    <TextToolbar textareaRef={bodyRef} colors={bodyColors} sizes={fontSizes} branded={meta.theme !== ""} />
                    <textarea
                      id="crm-body" ref={bodyRef} value={content.bodyHtml} rows={14} spellCheck={false}
                      {...handlers("body")}
                      onChange={(e) => editContent({ bodyHtml: e.target.value })}
                      className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono leading-relaxed"
                      data-testid="crm-body"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      HTML is allowed. Use the elements to add fields; <span className="font-mono">{"{{name}}"}</span> marks where a value goes.
                    </p>
                  </div>
                </Card>
              </div>
            </div>
            </fieldset>
            )}
          </TabsContent>

          <TabsContent value="details" className="mt-4 space-y-4">
            <Card className="p-4 space-y-3">
              <div>
                <h2 className="text-sm font-semibold">CRM details</h2>
                <p className="text-xs text-muted-foreground">Brand, SKU, MLR reference and language come from the distributed document you pick. An email with no documents takes its brand and SKU from the Product Master and its MLR reference from its own approval.</p>
              </div>
              <fieldset disabled={underReview} className="min-w-0 disabled:opacity-80">
                <CrmMetadataForm value={meta} onChange={editMeta} errors={metaErrors} idPrefix="editor-crm" />
              </fieldset>
            </Card>
            {isFragment ? (
              <Card className="p-4 space-y-1" data-testid="fragment-info">
                <h2 className="text-sm font-semibold flex items-center gap-1.5"><Puzzle className="h-4 w-4 text-indigo-600" /> This is an email fragment</h2>
                <p className="text-xs text-muted-foreground">
                  An approved block about one product that reps add to an email's fragment slot. It is reviewed and approved on
                  its own and never sent alone. It has no rep fields, and required content (ISI, fair balance) stays in the email.
                </p>
              </Card>
            ) : hasSlot ? (
              <FragmentSlotSettings
                value={meta.fragmentSlot}
                onChange={(fragmentSlot) => { setMeta((m) => ({ ...m, fragmentSlot })); setMetaErrors({}); setDirty(true); }}
                productId={meta.productId}
                error={(metaErrors as Record<string, string | undefined>).fragmentSlot}
                disabled={underReview}
              />
            ) : null}
          </TabsContent>

          <TabsContent value="preview" className="mt-4 xl:hidden">{previewPane()}</TabsContent>
        </Tabs>

        {previewOpen && !isDesignEngine && <div className="hidden xl:block xl:sticky xl:top-4">{previewPane(closePreview)}</div>}
      </div>

      <AddFieldDialog kind={fieldDialog} existing={meta.fields.map((f) => f.key)} onClose={closeFieldDialog} onAdd={addField} />

      <Dialog open={docsDialogOpen} onOpenChange={setDocsDialogOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-3xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Paperclip className="h-4 w-4" /> Documents in this email</DialogTitle>
            <DialogDescription>
              The document the email is about, and the extras a rep may attach. The labels are the button texts a doctor sees.
            </DialogDescription>
          </DialogHeader>
          <fieldset disabled={underReview} className="min-w-0 disabled:opacity-80">
            <DocumentsPanel
              brandName={brandName} sourceDoc={sourceDoc} attachedDocs={attachedDocs}
              labels={meta.attachmentLabels} onLabel={setAttachmentLabel}
              open onToggle={() => undefined}
              onChange={() => { setDocsDialogOpen(false); goChangeDocuments(); }}
            />
          </fieldset>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDocsDialogOpen(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={layoutOpen} onOpenChange={setLayoutOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-3xl max-h-[92vh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Start from a layout</DialogTitle>
            <DialogDescription>Applying a layout replaces the subject, body and fields. Your CRM details and documents stay.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {layoutsFor(themesData !== undefined && themesData.themes.length > 0).map((l) => (
              <button
                key={l.id} type="button" onClick={() => setPendingLayout(l)} data-testid={`apply-layout-${l.id}`}
                className="text-left rounded-xl border p-3 hover:border-indigo-400 hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-colors"
              >
                <div className="font-medium text-sm">{l.name}</div>
                <p className="text-xs text-muted-foreground mt-1">{l.description}</p>
              </button>
            ))}
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setLayoutOpen(false)}>Close</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!pendingLayout}
        onOpenChange={(o) => !o && setPendingLayout(null)}
        title={`Apply “${pendingLayout?.name}”?`}
        description="This replaces the current subject, body and rep fields."
        confirmLabel="Apply layout"
        variant="default"
        onConfirm={() => pendingLayout && applyLayout(pendingLayout)}
      />
      <Dialog open={submitOpen} onOpenChange={(o) => !submit.isPending && setSubmitOpen(o)}>
        {/* The scroll area inside the dialog is a grid: [&>div]:grid-cols-[minmax(0,1fr)] lets its one column shrink, so a long "name (email)" is cut with an ellipsis instead of pushing the dialog wider than the screen. */}
        <DialogContent className="w-[calc(100vw-1rem)] sm:max-w-2xl [&>div]:grid-cols-[minmax(0,1fr)]" data-testid="dialog-crm-submit">
          <DialogHeader>
            <DialogTitle>Submit for approval</DialogTitle>
            <DialogDescription>
              The email is MLR-reviewed like any other promotional material: by your document workflow, with its stages,
              roles, e-signatures, annotations and approval code.
            </DialogDescription>
          </DialogHeader>
          <ReviewSetupNotice setup={reviewSetup} />
          <ReviewMetadataForm setup={reviewSetup} state={reviewMeta} disabled={submit.isPending} />
          {firstStep && firstStep.candidates.length > 0 && (
            <div className="space-y-1" data-testid="submit-send-to">
              <Label htmlFor="crm-send-to">Send to {firstStep.stageName}</Label>
              <select
                id="crm-send-to" value={sendTo} onChange={(e) => setSendTo(e.target.value)} disabled={submit.isPending}
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                data-testid="select-send-to"
              >
                {firstStep.candidates.map((c) => <option key={c.id} value={String(c.id)}>{c.name} ({c.email})</option>)}
                <option value="">Don't send yet: open the review document</option>
              </select>
              <p className="text-[11px] text-muted-foreground">
                Submit creates the review document, links the approved claims the email quotes, and sends it to this reviewer
                ("{firstStep.actionLabel}").
              </p>
            </div>
          )}
          {reviewSetup?.ready && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="submit-validity">
                <div className="space-y-1">
                  <Label htmlFor="crm-valid-from">Valid from (UTC)</Label>
                  <input
                    id="crm-valid-from" type="date" value={validFrom} onChange={(e) => setValidFrom(e.target.value)}
                    disabled={submit.isPending}
                    className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                    data-testid="input-valid-from"
                  />
                  <p className="text-[11px] text-muted-foreground">Empty = valid as soon as it is published. Starts 00:00 UTC.</p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="crm-valid-until">Valid until (UTC)</Label>
                  <input
                    id="crm-valid-until" type="date" value={validUntil} min={validFrom || undefined} onChange={(e) => setValidUntil(e.target.value)}
                    disabled={submit.isPending}
                    className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                    data-testid="input-valid-until"
                  />
                  <p className="text-[11px] text-muted-foreground">Sent to Salesforce as the expiry date. Ends 23:59 UTC.</p>
                </div>
                {validityProblem && <p className="text-xs text-red-600 sm:col-span-2" role="alert">{validityProblem}</p>}
                <p className="text-[11px] text-muted-foreground sm:col-span-2">
                  The reviewers see these dates. The approval never lets the email run past the review document's own expiry.
                </p>
              </div>
            </>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSubmitOpen(false)} disabled={submit.isPending}>Cancel</Button>
            <Button onClick={() => submit.mutate()} disabled={submit.isPending || !reviewersReady} className="bg-indigo-600 hover:bg-indigo-700 text-white" data-testid="button-crm-submit-confirm">
              {submit.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : <ArrowUpRight className="h-4 w-4 mr-1.5" />}
              {sendTo ? "Submit and send" : "Submit"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        title="Leave without saving?"
        description="Your changes to this template will be lost."
        confirmLabel="Leave"
        onConfirm={() => navigate("/app/templates?tab=email")}
      />
    </div>
  );
}

/**
 * After Submit created the review document: link the claims the email quotes (the claims library's own near-verbatim
 * auto-link, as Suggest Links does), then take its one first step to the chosen reviewer — the same transition the
 * document page's button performs. Anything it cannot do (a gate still unmet, a signature or comment required) is
 * left to the review document's own confirm dialog, with the reason.
 */
async function sendToFirstReviewer(docId: number, reviewerId: number, reviewerName: string): Promise<{ sent: { stage: string; to: string; claims: number } | null; problem: string | null }> {
  let claims = 0;
  try {
    const scan = await apiFetch<{ auto_accepted?: unknown[] }>(`/api/documents/${docId}/claim-suggestions/scan`, { method: "POST", body: "{}" });
    claims = scan.auto_accepted?.length ?? 0;
  } catch { /* the reviewers' own claim check still applies */ }
  try {
    const rows = await apiFetch<AvailableTransitionRow[]>(`/api/documents/${docId}/available-transitions`);
    const forward = rows.filter((r) => r.transition.action_type === "forward");
    if (forward.length !== 1) return { sent: null, problem: null };
    const row = forward[0]!;
    if (row.disabledReason) return { sent: null, problem: row.disabledReason };
    if (row.esignatureRequired || row.commentRequired) return { sent: null, problem: null };
    await apiFetch(`/api/documents/${docId}/transition`, {
      method: "POST",
      body: JSON.stringify({ transition_id: row.transition.id, comment: "", assigned_user_id: reviewerId, notification_user_ids: [reviewerId] }),
    });
    return { sent: { stage: row.toStageName, to: reviewerName, claims }, problem: null };
  } catch (e) {
    const msg = (e as Error).message;
    return { sent: null, problem: /claim/i.test(msg) ? "link at least one claim on the Claims tab." : `${msg}.` };
  }
}
