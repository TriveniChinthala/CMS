import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive, CheckCircle2, Download, Files, FolderInput, Gavel, History, Loader2, Pencil, ShieldCheck, Upload,
  UserCog, Workflow,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import type { StageMini } from "./document-filters";
import { BulkActionWizard, type SubmitOutcome } from "./bulk/BulkActionWizard";
import { BulkUploadJobReport } from "./bulk/BulkUploadJobReport";
import { BulkUploadTemplatePanel } from "./bulk/BulkUploadTemplatePanel";
import type { BulkJob, BulkJobQueued, PermissionReport } from "./bulk/bulk-types";
import { ChangeStateStep, type ChangeStateValue } from "./bulk/ChangeStateStep";
import {
  EMPTY_EDIT_FIELDS, EditFieldsStep, EditFieldsSummary, buildUpdates, editFieldsValid, hasDataEdits,
  type EditFieldsValue, type EditableFieldsReport,
} from "./bulk/EditFieldsStep";
import {
  DEFAULT_EXPORT_OPTIONS, ExportOptionsStep, describeExport, exportOptionsValid, exportRequestBody,
  type ExportOptionsValue,
} from "./bulk/ExportOptionsStep";
import {
  EMPTY_LEGAL_HOLD, HoldRemovalPasswordField, LegalHoldStep, legalHoldValid, type HoldRow, type LegalHoldValue,
} from "./bulk/LegalHoldStep";
import { ReassignStep, type ReassignValue } from "./bulk/ReassignStep";
import { PackageFieldsEditor, useComplianceEnabled } from "@/components/binders/CompliancePackagePanel";

/**
 * Bulk action toolbar for the documents list. Mirrors the Asset Library's
 * selection UX (count + action menu + confirmation dialog + progress), with
 * one important difference forced by what documents are: every action is
 * per-document on the server, so the result is a partial-success report rather
 * than a single pass/fail — the dialog shows exactly which documents failed and
 * why instead of collapsing that into one toast.
 *
 * M4: the selection actions live in a bar pinned to the bottom of the page's
 * scroll container (the app shell's <main>), not above the list, so the first
 * selection never pushes the table down under the user's pointer. Whatever
 * stays above the list (the upload row) renders the same with or without a
 * selection.
 */

interface ExportJob {
  job_id: number;
  status: "pending" | "processing" | "complete" | "failed";
  total_items: number;
  processed_items: number;
  output_file_name: string | null;
  note: string | null;
  error_message: string | null;
  download_url: string | null;
  expires_at: string | null;
}

type Action = "transition" | "update" | "export" | "archive" | "upload" | "binder" | "hold" | "reassign" | "package";

/** Roadmap #15 — the binder rows GET /api/document-binders returns. */
interface BinderRow {
  id: number;
  name: string;
  parent_binder_id: number | null;
}

/** Indent a flat binder list so the dropdown reads as a tree. */
function binderDepth(b: BinderRow, byId: Map<number, BinderRow>): number {
  let depth = 0;
  let cursor = b.parent_binder_id;
  // Bounded by the server's own MAX_BINDER_DEPTH; the guard is against a cycle
  // that should be impossible rather than against legitimate deep nesting.
  while (cursor !== null && depth < 12) {
    depth++;
    cursor = byId.get(cursor)?.parent_binder_id ?? null;
  }
  return depth;
}

/** The manifest columns the server accepts, shown in the dialog so an author
 *  does not have to go and find the API docs to build the CSV. */
const MANIFEST_HINT = "title, object_type, document_type, filename"
  + " (plus lifecycle_id, division, priority, brand, molecule, therapy_area,"
  + " country, indication, language, field:<slug>)";

/**
 * Live status of a document export job (export_jobs; POST /bulk/export).
 * Exports keep their own job table and download endpoint; the bulk-job
 * notification links here once Group 4's export options land.
 */
export function ExportJobStatus({ jobId }: { jobId: number }) {
  const exportJob = useQuery({
    queryKey: ["documents-export-job", jobId],
    queryFn: () => apiFetch<ExportJob>(`/api/documents/bulk/export/${jobId}/status`),
    retry: false,
    refetchInterval: (query) => {
      if (query.state.status === "error") return false;
      const status = query.state.data?.status;
      return status === "complete" || status === "failed" ? false : 2000;
    },
  });
  const exportData = exportJob.data;
  const exportPercent = exportData && exportData.total_items > 0
    ? Math.min(100, Math.round((exportData.processed_items / exportData.total_items) * 100))
    : 0;
  return (
    <div className="space-y-2" data-testid="export-job-status">
      {exportJob.isError && (
        <div className="rounded border border-red-200 bg-red-50 px-2.5 py-2 text-sm text-red-800">
          {(exportJob.error as Error).message}
        </div>
      )}
      {(!exportData || exportData.status === "pending" || exportData.status === "processing") && (
        <>
          <Progress value={exportPercent} />
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin" />
            {exportData
              ? `${exportData.processed_items} of ${exportData.total_items} document(s) processed`
              : "Queuing…"}
          </p>
        </>
      )}
      {exportData?.status === "failed" && (
        <p className="text-sm text-red-700">{exportData.error_message ?? "Export failed."}</p>
      )}
      {exportData?.status === "complete" && (
        <>
          <p className="text-sm flex items-center gap-1.5 text-emerald-700">
            <CheckCircle2 className="h-4 w-4" /> {exportData.output_file_name}
          </p>
          {exportData.note && <p className="text-xs text-muted-foreground">{exportData.note}</p>}
          <Button asChild className="w-full">
            <a href={exportData.download_url ?? "#"} download>
              <Download className="h-4 w-4 mr-1" /> Download
            </a>
          </Button>
          {exportData.expires_at && (
            <p className="text-[11px] text-muted-foreground">
              Available until {new Date(exportData.expires_at).toLocaleString()}.
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function DocumentBulkToolbar({
  selectedIds,
  isTenantAdmin,
  isViewOnly = false,
  onClearSelection,
  onChanged,
  extraActions,
  showUpload = true,
  binderId = null,
  binderName = null,
  selectionNote,
  wholeLibrary = false,
}: {
  selectedIds: number[];
  /** Kept for callers that still pass it; Change State now derives its
   *  targets from the selection itself (POST /bulk/transition-options). */
  stages?: StageMini[];
  isTenantAdmin: boolean;
  /** Mirrors the New Document gate: a view-only role cannot author, and the
   *  bulk-upload endpoint refuses such a caller with 403 view_only_role. */
  isViewOnly?: boolean;
  onClearSelection: () => void;
  onChanged: () => void;
  /** Extra selection actions rendered after the built-in ones (e.g. Add to Cart). */
  extraActions?: React.ReactNode;
  /** The cart reuses this toolbar for its bulk actions but has nothing to upload. */
  showUpload?: boolean;
  /** The binder the list is showing, if any — the export can mirror its folders. */
  binderId?: number | null;
  binderName?: string | null;
  /** Replaces the plain "N selected" in the selection bar (e.g. to add "select
   *  all matching"), so callers don't mount their own banner above the list. */
  selectionNote?: React.ReactNode;
  /** M5: the selection came from "select all matching" with no filter and no
   *  search — the destructive wizards then always ask for the typed count. */
  wholeLibrary?: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [action, setAction] = useState<Action | null>(null);
  // POST /bulk/upload answers 202 with a bulk job (M1); the dialog then shows
  // that job's progress and per-row report.
  const [uploadJobId, setUploadJobId] = useState<number | null>(null);
  const [createDuplicates, setCreateDuplicates] = useState(false);
  const manifestRef = useRef<HTMLInputElement>(null);
  const archiveRef = useRef<HTMLInputElement>(null);
  const [manifestFile, setManifestFile] = useState<File | null>(null);
  const [archiveFile, setArchiveFile] = useState<File | null>(null);

  // Per-action wizard state.
  const [stateValue, setStateValue] = useState<ChangeStateValue>({ targetStageId: null, comment: "", assigneeId: null });
  const [stateValid, setStateValid] = useState(false);
  const onStateValid = useCallback((v: boolean) => setStateValid(v), []);
  const [editValue, setEditValue] = useState<EditFieldsValue>(EMPTY_EDIT_FIELDS);
  const [binderTargetId, setBinderTargetId] = useState<string>("");
  const [exportOptions, setExportOptions] = useState<ExportOptionsValue>(DEFAULT_EXPORT_OPTIONS);
  const [holdValue, setHoldValue] = useState<LegalHoldValue>(EMPTY_LEGAL_HOLD);
  // M6: removal re-authenticates. Kept out of holdValue and cleared on every
  // open and after every attempt, so the password never outlives one submit.
  const [holdPassword, setHoldPassword] = useState("");
  const [holdPasswordError, setHoldPasswordError] = useState<string | null>(null);
  const [reassignValue, setReassignValue] = useState<ReassignValue>({ toUserId: null, reason: "" });
  const [reassignValid, setReassignValid] = useState(false);
  const onReassignValid = useCallback((v: boolean) => setReassignValid(v), []);
  // Compliance package binder (migration 111) — only when the tenant enables it.
  const complianceEnabled = useComplianceEnabled();
  const [pkgName, setPkgName] = useState("");
  const [pkgFields, setPkgFields] = useState<Record<string, unknown>>({ enforce_steady_state: true, package_kind: "standard" });
  const [pkgLimit, setPkgLimit] = useState(true);
  const [pkgGenerate, setPkgGenerate] = useState(true);
  const selectionProducts = useQuery({
    queryKey: ["compliance-selection-products", selectedIds.join(",")],
    queryFn: () => apiPost<{ products: Array<{ id: number; name: string }> }>("/api/compliance-packages/selection-products", { document_ids: selectedIds }),
    enabled: action === "package" && selectedIds.length > 0,
  });

  function openAction(a: Action) {
    setStateValue({ targetStageId: null, comment: "", assigneeId: null });
    setStateValid(false);
    setEditValue(EMPTY_EDIT_FIELDS);
    setBinderTargetId("");
    setExportOptions(DEFAULT_EXPORT_OPTIONS);
    setHoldValue(EMPTY_LEGAL_HOLD);
    setHoldPassword("");
    setHoldPasswordError(null);
    setReassignValue({ toUserId: null, reason: "" });
    setReassignValid(false);
    setPkgName("");
    setPkgFields({ enforce_steady_state: true, package_kind: "standard" });
    setPkgLimit(true);
    setPkgGenerate(true);
    setAction(a);
  }

  // A fully successful job clears the selection — but only once its dialog
  // closes, otherwise the toolbar (and the result it is showing) would
  // unmount the moment the job finishes.
  const clearOnClose = useRef(false);

  function close() {
    if (clearOnClose.current) { clearOnClose.current = false; onClearSelection(); }
    setAction(null);
    setHoldPassword("");
    setUploadJobId(null);
    setCreateDuplicates(false);
    setManifestFile(null);
    setArchiveFile(null);
    if (manifestRef.current) manifestRef.current.value = "";
    if (archiveRef.current) archiveRef.current.value = "";
  }

  function onError(e: Error) {
    toast({ title: "Bulk action failed", description: e.message, variant: "destructive" });
  }

  /** A queued job reached its end: refresh the list; clear a fully-successful selection. */
  function jobFinished(job: BulkJob | null) {
    onChanged();
    void qc.invalidateQueries({ queryKey: ["documents"] });
    void qc.invalidateQueries({ queryKey: ["in-app-notifications"] });
    if (job && job.failed === 0 && job.status !== "failed") clearOnClose.current = true;
  }

  async function queue(url: string, body: Record<string, unknown>): Promise<SubmitOutcome> {
    const res = await apiPost<BulkJobQueued>(url, body);
    return { kind: "job", jobId: res.job_id };
  }

  const divisionsQ = useQuery({
    queryKey: ["divisions"],
    queryFn: () => apiFetch<Array<{ id: number; name: string; status: string }>>("/api/divisions"),
    enabled: action === "update",
  });
  const editFieldsQ = useQuery({
    queryKey: ["bulk-editable-fields", selectedIds.join(",")],
    queryFn: () => apiPost<EditableFieldsReport>("/api/documents/bulk/editable-fields", { document_ids: selectedIds }),
    enabled: action === "update" && selectedIds.length > 0,
  });

  // Roadmap #15 — file the selection into a binder. The binder list is loaded
  // only when the dialog opens, so the toolbar costs nothing extra until used.
  const binders = useQuery({
    queryKey: ["document-binders"],
    queryFn: () => apiFetch<{ binders: BinderRow[] }>("/api/document-binders"),
    enabled: action === "binder",
  });
  const targetBinderName = (binders.data?.binders ?? []).find((b) => String(b.id) === binderTargetId)?.name;

  // Bulk upload CREATES documents from a manifest, so unlike every other action
  // here it does not act on the selection. It goes through fetch directly rather
  // than apiPost because the body is multipart/form-data — the same shape
  // AssetsTab's single-file upload uses. Since M1 the server only validates and
  // stores the files, answering 202 with a bulk job; the rows are processed in
  // the background and BulkUploadJobReport polls the job.
  const bulkUpload = useMutation({
    mutationFn: async () => {
      const fd = new FormData();
      fd.append("on_duplicate", createDuplicates ? "create" : "skip");
      fd.append("manifest", manifestFile!);
      fd.append("archive", archiveFile!);
      const res = await fetch("/api/documents/bulk/upload", {
        method: "POST", credentials: "include", body: fd,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.message ?? err?.error ?? `HTTP ${res.status}`);
      }
      return res.json() as Promise<BulkJobQueued>;
    },
    onSuccess: (data) => {
      setUploadJobId(data.job_id);
      void qc.invalidateQueries({ queryKey: ["bulk-jobs"] });
    },
    onError,
  });

  const uploadFinished = useCallback((job: BulkJob) => {
    onChanged();
    void qc.invalidateQueries({ queryKey: ["documents"] });
    void qc.invalidateQueries({ queryKey: ["in-app-notifications"] });
    void qc.invalidateQueries({ queryKey: ["bulk-jobs"] });
    const results = job.results ?? [];
    const created = results.filter((r) => r.outcome === "created").length;
    const skipped = results.filter((r) => r.outcome === "skipped_duplicate").length;
    const failed = results.filter((r) => r.outcome === "failed").length;
    if (job.status === "failed") {
      toast({ title: "Bulk upload stopped", description: job.error_message ?? undefined, variant: "destructive" });
    } else {
      toast({
        title: `${created} document${created === 1 ? "" : "s"} created`,
        description: [
          skipped > 0 ? `${skipped} skipped as duplicate${skipped === 1 ? "" : "s"}` : null,
          failed > 0 ? `${failed} row${failed === 1 ? "" : "s"} could not be imported` : null,
        ].filter(Boolean).join(" · ") || undefined,
      });
    }
  }, [onChanged, qc]);


  const count = selectedIds.length;

  // M4: the selection bar is portalled to the end of the nearest <main> (the
  // scroll container) and sticks to its bottom. Being the last thing in the
  // scrolled content, it never covers the last rows; it adds height below
  // the list only, so nothing above the bar moves.
  const anchorRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [scrollHost, setScrollHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setScrollHost(anchorRef.current?.closest("main") ?? null);
  }, []);

  const uploadButton = !isViewOnly && showUpload && (
    <>
      {/* Veeva-style multi-file upload with a metadata grid — creates each
          document through the single-document endpoints (see
          pages/documents/upload-multiple.tsx). */}
      <Button
        size="sm"
        variant="outline"
        className="gap-1.5"
        onClick={() => navigate("/app/documents/upload-multiple")}
        data-testid="button-upload-multiple"
      >
        <Files className="h-3.5 w-3.5" /> Upload multiple
      </Button>
      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setAction("upload")}>
        <Upload className="h-3.5 w-3.5" /> Bulk Upload (CSV + ZIP)
      </Button>
    </>
  );

  const uploadDialog = (
    <Dialog open={action === "upload"} onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Bulk upload documents</DialogTitle>
          <DialogDescription>
            Pick a CSV manifest and a ZIP of the files it names. Each row is created as its own
            document with its own file, through the same validation and audit trail as creating
            one by hand — a row that fails a check is reported below and nothing is created for it.
            Large uploads run in the background: you can close this dialog and a notification
            will list the outcome.
          </DialogDescription>
        </DialogHeader>

        {uploadJobId !== null ? (
          <BulkUploadJobReport jobId={uploadJobId} onFinished={uploadFinished} />        ) : (
          <div className="space-y-3">
            <BulkUploadTemplatePanel />
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="bulk-manifest">CSV manifest</label>
              <input
                id="bulk-manifest"
                ref={manifestRef}
                type="file"
                accept=".csv,text/csv"
                className="block w-full text-sm file:mr-3 file:rounded-md file:border file:bg-muted file:px-2.5 file:py-1 file:text-sm"
                onChange={(e) => setManifestFile(e.target.files?.[0] ?? null)}
              />
              <p className="text-xs text-muted-foreground">Columns: {MANIFEST_HINT}</p>
              <p className="text-xs text-muted-foreground">
                Values are matched by the label the app shows (e.g. content type
                <span className="font-mono"> Promotional</span>), the stored name, code or id —
                ignoring letter case — against the same options the New Document form offers. Separate several values for a multi-select field with
                <span className="font-mono"> ; </span>. A value under an unrecognised column, or for
                a field the content type does not have, fails that row — it is never dropped.
              </p>
              <p className="text-xs text-muted-foreground" data-testid="bulk-upload-required-hint">
                Every field the content type marks as required on the New Document form (for
                example Brand, Molecule, Therapy Area, Country, Language, Start Date) must have a
                column with a value in each row — use the matching column above, or
                <span className="font-mono"> field:&lt;slug&gt;</span> for any other field. A row
                missing one fails with the field and column to fill.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="bulk-archive">ZIP of files</label>
              <input
                id="bulk-archive"
                ref={archiveRef}
                type="file"
                accept=".zip,application/zip"
                className="block w-full text-sm file:mr-3 file:rounded-md file:border file:bg-muted file:px-2.5 file:py-1 file:text-sm"
                onChange={(e) => setArchiveFile(e.target.files?.[0] ?? null)}
              />
              <p className="text-xs text-muted-foreground">
                Each row's <span className="font-mono">filename</span> must match a file in the ZIP
                by name.
              </p>
            </div>
            <div className="space-y-1">
              <label className="flex items-start gap-2 text-sm" htmlFor="bulk-create-duplicates">
                <input
                  id="bulk-create-duplicates"
                  type="checkbox"
                  className="mt-0.5"
                  checked={createDuplicates}
                  onChange={(e) => setCreateDuplicates(e.target.checked)}
                  data-testid="bulk-upload-create-duplicates"
                />
                <span>Create duplicates anyway</span>
              </label>
              <p className="text-xs text-muted-foreground" data-testid="bulk-upload-duplicate-hint">
                A row whose title and file both match a document that already exists (or an earlier
                row of this manifest) is skipped and reported, so re-uploading the same files never
                creates the documents twice. Tick this only if you really want second copies.
              </p>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={close}>{uploadJobId !== null ? "Close" : "Cancel"}</Button>
          {uploadJobId === null && (
            <Button
              disabled={bulkUpload.isPending || !manifestFile || !archiveFile}
              onClick={() => bulkUpload.mutate()}
            >
              {bulkUpload.isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              Upload
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  // Always rendered, selection or not, so the list never moves (M4). The live
  // region announces the selection count; the skip button (visible on focus
  // only, out of flow) jumps keyboard users from the list to the bar.
  const persistent = (
    <>
      <div ref={anchorRef} className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {count > 0 ? `${count} selected. Bulk actions are in the bar at the bottom of the list.` : ""}
      </div>
      {count > 0 && (
        // Absolute wrapper: Button's own styles set position: relative.
        <div className="absolute z-40">
          <Button
            size="sm"
            variant="secondary"
            className="pointer-events-none opacity-0 focus:pointer-events-auto focus:opacity-100"
            onClick={() => barRef.current?.querySelector<HTMLElement>("button, a[href]")?.focus()}
          >
            Jump to bulk actions
          </Button>
        </div>
      )}
      {!isViewOnly && showUpload && (
        <div
          className="flex flex-wrap items-center gap-2 mb-3"
          data-testid="documents-bulk-toolbar-idle"
        >
          {uploadButton}
          <Button size="sm" variant="ghost" className="gap-1.5" asChild>
            <Link to="/app/bulk-jobs"><History className="h-3.5 w-3.5" /> Bulk job history</Link>
          </Button>
        </div>
      )}
      {/* Bulk upload (ZIP + CSV manifest) */}
      {uploadDialog}
    </>
  );

  // No selection: the selection-scoped actions have nothing to act on, but bulk
  // upload still does.
  if (count === 0) return persistent;

  const n = (k: number) => `${k} document${k === 1 ? "" : "s"}`;
  // M3: summaries count the documents the action will actually process (the
  // permission report's allowed count), not the raw selection.
  const acting = (ids: number[], report: PermissionReport | undefined) => report ? report.allowed : ids.length;

  const bar = (
    <div
      ref={barRef}
      role="region"
      aria-label="Bulk actions"
      className={
        (scrollHost ? "sticky" : "fixed inset-x-0") +
        " bottom-0 z-30 flex flex-wrap items-center gap-2 border-t bg-background/95 px-4 py-2.5 shadow-[0_-4px_12px_rgba(0,0,0,0.06)] backdrop-blur supports-[backdrop-filter]:bg-background/80"
      }
      data-testid="documents-bulk-toolbar"
    >
      {selectionNote ?? <span className="text-sm font-medium">{count} selected</span>}
      <Button size="sm" variant="ghost" onClick={onClearSelection}>Clear</Button>
      <div className="flex-1" />

      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("transition")}>
        <Workflow className="h-3.5 w-3.5" /> Change State
      </Button>
      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("update")}>
        <Pencil className="h-3.5 w-3.5" /> Edit Fields
      </Button>
      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("binder")}>
        <FolderInput className="h-3.5 w-3.5" /> Add to Binder
      </Button>
      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("export")}>
        <Download className="h-3.5 w-3.5" /> Export
      </Button>
      <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("reassign")}>
        <UserCog className="h-3.5 w-3.5" /> Reassign
      </Button>
      {isTenantAdmin && (
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("hold")} data-testid="button-bulk-legal-hold">
          <Gavel className="h-3.5 w-3.5" /> Legal hold…
        </Button>
      )}
      {isTenantAdmin && (
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("archive")}>
          <Archive className="h-3.5 w-3.5" /> Archive
        </Button>
      )}
      {complianceEnabled && !isViewOnly && (
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => openAction("package")} data-testid="button-bulk-compliance-package">
          <ShieldCheck className="h-3.5 w-3.5" /> Create Compliance Package Binder
        </Button>
      )}
      {extraActions}

      {/* Change State */}
      <BulkActionWizard
        open={action === "transition"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`Change state of ${n(count)}`}
        description={
          <>Each document is transitioned individually through the normal workflow, with its own audit
          entry. Only documents in the same lifecycle and stage can move together; a stage that needs an
          e-signature or issues an approval code is not available in bulk — transition those documents
          individually or through a review meeting.</>
        }
        initialIds={selectedIds}
        steps={["refine", "configure", "confirm"]}
        permissionAction="transition"
        configureValid={stateValid}
        renderConfigure={({ ids, setIds }) => (
          <ChangeStateStep ids={ids} setIds={setIds} value={stateValue} onChange={setStateValue} onValidChange={onStateValid} />
        )}
        renderSummary={({ ids, report }) => (
          <p className="text-sm">
            Move {n(acting(ids, report))} to the selected stage
            {stateValue.assigneeId ? ", assigned to the chosen reviewer" : ""}
            {stateValue.comment.trim() ? `, with the comment “${stateValue.comment.trim()}”` : ""}.
            Documents that fail a gate stay where they are and are listed in the result.
          </p>
        )}
        wholeLibrary={wholeLibrary}
        submit={(ids, confirmCount) => queue("/api/documents/bulk/transition", {
          document_ids: ids,
          confirm_count: confirmCount,
          target_stage_id: stateValue.targetStageId,
          comment: stateValue.comment.trim() || undefined,
          assigned_user_id: stateValue.assigneeId ?? undefined,
        })}
        finishLabel="Change state"
        onFinished={jobFinished}
      />

      {/* Edit Fields */}
      <BulkActionWizard
        open={action === "update"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`Edit fields on ${n(count)}`}
        description="Set or clear fields shared by every selected document. A new value replaces the old one; a cleared field is emptied; every field you do not touch keeps each document's own value."
        initialIds={selectedIds}
        steps={["configure", "refine", "confirm"]}
        permissionAction={hasDataEdits(editValue) ? "update_fields" : "update_division"}
        configureValid={editFieldsValid(editValue)}
        renderConfigure={({ ids }) => <EditFieldsStep ids={ids} value={editValue} onChange={setEditValue} />}
        renderSummary={() => (
          <EditFieldsSummary
            value={editValue}
            report={editFieldsQ.data}
            divisionName={(id) => id === null ? "Common (no division)" : (divisionsQ.data ?? []).find((d) => d.id === id)?.name ?? String(id)}
          />
        )}
        wholeLibrary={wholeLibrary}
        submit={(ids, confirmCount) => queue("/api/documents/bulk/update", {
          document_ids: ids, updates: buildUpdates(editValue), confirm_count: confirmCount,
        })}
        finishLabel="Apply changes"
        onFinished={jobFinished}
        wide
      />

      {/* Add to binder */}
      <BulkActionWizard
        open={action === "binder"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`File ${n(count)} into a binder`}
        description="A document can be filed in as many binders as you like — adding it here does not remove it from anywhere else, and does not change who can see it."
        initialIds={selectedIds}
        steps={["configure", "refine", "confirm"]}
        permissionAction="binder_add"
        configureValid={!!binderTargetId}
        renderConfigure={() => (
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="bulk-binder">Binder</label>
            {binders.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading binders…</p>
            ) : (binders.data?.binders.length ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground">No binders yet. Create one from the Binders panel beside the list.</p>
            ) : (
              <select
                id="bulk-binder"
                className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
                value={binderTargetId}
                onChange={(e) => setBinderTargetId(e.target.value)}
              >
                <option value="">Choose a binder…</option>
                {(() => {
                  const rows = binders.data?.binders ?? [];
                  const byId = new Map(rows.map((b) => [b.id, b]));
                  return rows.map((b) => (
                    <option key={b.id} value={String(b.id)}>
                      {" ".repeat(binderDepth(b, byId) * 2)}{b.name}
                    </option>
                  ));
                })()}
              </select>
            )}
          </div>
        )}
        renderSummary={({ ids, report }) => <p className="text-sm">File {n(acting(ids, report))} into <b>{targetBinderName}</b>.</p>}
        submit={(ids) => queue("/api/documents/bulk/binder-add", { document_ids: ids, binder_id: Number(binderTargetId) })}
        finishLabel="Add to binder"
        onFinished={(job) => { void qc.invalidateQueries({ queryKey: ["document-binders"] }); jobFinished(job); }}
      />

      {/* Export (Veeva "Document Export") */}
      <BulkActionWizard
        open={action === "export"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`Export ${n(count)}`}
        description="Builds a ZIP in the background; a notification with the download link arrives when it is ready (available for 24 hours)."
        initialIds={selectedIds}
        steps={["refine", "configure", "confirm"]}
        permissionAction="export"
        configureValid={exportOptionsValid(exportOptions)}
        renderConfigure={() => <ExportOptionsStep value={exportOptions} onChange={setExportOptions} binderName={binderId != null ? binderName ?? "current" : null} />}
        renderSummary={({ ids, report }) => (
          <p className="text-sm">
            Export {n(acting(ids, report))}: {describeExport(exportOptions, binderId != null)}
            {binderId != null && exportOptions.mirrorBinder ? `, in the ${binderName ?? "binder"} folder structure` : ""}.
            Anything the download rules withhold is listed in export-summary.csv.
          </p>
        )}
        submit={async (ids) => {
          const res = await apiPost<{ job_id: number }>("/api/documents/bulk/export", exportRequestBody(ids, exportOptions, binderId));
          return { kind: "custom", node: <ExportJobStatus jobId={res.job_id} /> };
        }}
        finishLabel="Start export"
        wide
      />

      {/* Legal hold (tenant admins) */}
      {isTenantAdmin && (
        <BulkActionWizard
          open={action === "hold"}
          onOpenChange={(o) => { if (!o) close(); }}
          title={holdValue.mode === "add" ? `Apply a legal hold to ${n(count)}` : `Remove ${n(count)} from a legal hold`}
          description="A held document is frozen: no transitions, edits, asset changes or archiving until the hold is released. Reading and exporting stay open."
          initialIds={selectedIds}
          steps={["configure", "refine", "confirm"]}
          permissionAction="legal_hold"
          configureValid={legalHoldValid(holdValue)}
          renderConfigure={() => <LegalHoldStep value={holdValue} onChange={setHoldValue} />}
          renderSummary={({ ids, report }) => (
            <p className="text-sm">
              {holdValue.mode === "add"
                ? <>Place {n(acting(ids, report))} under {holdValue.createNew ? <>a new hold <b>{holdValue.newName}</b></> : "the chosen hold"}{holdValue.cascade ? ", with their related documents" : ""}.</>
                : <>Remove {n(acting(ids, report))} from the chosen hold, reason “{holdValue.removeReason.trim()}”. Linked documents added automatically with them are released too.</>}
            </p>
          )}
          renderConfirmExtra={holdValue.mode === "remove" ? () => (
            <HoldRemovalPasswordField
              value={holdPassword}
              onChange={(v) => { setHoldPassword(v); setHoldPasswordError(null); }}
              error={holdPasswordError}
            />
          ) : undefined}
          finishValid={holdValue.mode !== "remove" || holdPassword !== ""}
          wholeLibrary={wholeLibrary}
          submit={async (ids, confirmCount) => {
            let holdId = holdValue.holdId;
            if (holdValue.mode === "add" && holdValue.createNew) {
              // The admin screen's own create endpoint, same required fields.
              const created = await apiPost<{ hold: HoldRow }>("/api/admin/legal-holds", {
                name: holdValue.newName.trim(),
                reason: holdValue.newReason.trim(),
                description: holdValue.newDescription.trim() || undefined,
              });
              holdId = created.hold.id;
              void qc.invalidateQueries({ queryKey: ["admin", "legal-holds"] });
            }
            if (holdValue.mode === "remove") {
              if (!holdPassword) {
                setHoldPasswordError("Enter your password to confirm.");
                throw new Error("Enter your password to confirm.");
              }
              try {
                return await queue("/api/documents/bulk/legal-hold", {
                  document_ids: ids, hold_id: holdId, mode: "remove",
                  reason: holdValue.removeReason.trim(), password: holdPassword,
                  confirm_count: confirmCount,
                });
              } catch (e) {
                setHoldPasswordError((e as Error).message);
                throw e;
              } finally {
                setHoldPassword("");
              }
            }
            return queue("/api/documents/bulk/legal-hold", {
              document_ids: ids, hold_id: holdId, mode: holdValue.mode, cascade: holdValue.cascade,
              confirm_count: confirmCount,
            });
          }}
          finishLabel={holdValue.mode === "add" ? "Apply hold" : "Remove from hold"}
          onFinished={jobFinished}
        />
      )}

      {/* Reassign */}
      <BulkActionWizard
        open={action === "reassign"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`Reassign ${n(count)}`}
        description="Hands each document's current task to another person eligible at its stage — the same check as reassigning one at a time. Documents under legal hold or withdrawn are left as they are."
        initialIds={selectedIds}
        steps={["refine", "configure", "confirm"]}
        permissionAction="reassign"
        configureValid={reassignValid}
        renderConfigure={({ ids, setIds }) => (
          <ReassignStep ids={ids} setIds={setIds} value={reassignValue} onChange={setReassignValue} onValidChange={onReassignValid} />
        )}
        renderSummary={({ ids, report }) => (
          <p className="text-sm">
            Reassign {n(acting(ids, report))} to the chosen person{reassignValue.reason.trim() ? `, reason “${reassignValue.reason.trim()}”` : ""}.
          </p>
        )}
        wholeLibrary={wholeLibrary}
        submit={(ids, confirmCount) => queue("/api/documents/bulk/reassign", {
          document_ids: ids, to_user_id: reassignValue.toUserId, reason: reassignValue.reason.trim() || undefined,
          confirm_count: confirmCount,
        })}
        finishLabel="Reassign"
        onFinished={jobFinished}
      />

      {/* Archive */}
      <BulkActionWizard
        open={action === "archive"}
        onOpenChange={(o) => { if (!o) close(); }}
        title={`Archive ${n(count)}?`}
        description="Archiving disables each document: it stays in place with its full history, its stage and approvals untouched, but disappears from every non-admin list, task view and search. A document under an active legal hold is refused. There is no bulk delete."
        initialIds={selectedIds}
        steps={["refine", "confirm"]}
        permissionAction="archive"
        renderSummary={({ ids, report }) => <p className="text-sm">Archive (disable) {n(acting(ids, report))}.</p>}
        wholeLibrary={wholeLibrary}
        submit={(ids, confirmCount) => queue("/api/documents/bulk/archive", { document_ids: ids, confirm_count: confirmCount })}
        finishLabel="Archive"
        onFinished={jobFinished}
      />

      {/* Create Compliance Package Binder (US FDA Form 2253) */}
      {complianceEnabled && (
        <BulkActionWizard
          open={action === "package"}
          onOpenChange={(o) => { if (!o) close(); }}
          title={`Create a compliance package binder from ${n(count)}`}
          description="Creates a new binder, makes it a US compliance package, and files the selected documents of the package's product into it (only approved documents when approved-only is on — the rest are listed with the reason). Optionally generates the Form 2253 data sheet at the end. Nothing on the package is pre-filled."
          initialIds={selectedIds}
          steps={["configure", "refine", "confirm"]}
          permissionAction="binder_add"
          configureValid={!!pkgName.trim() && typeof pkgFields.brand_id === "number"}
          renderConfigure={() => (
            <div className="space-y-3" data-testid="bulk-compliance-package">
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="pkg-binder-name">Binder name</label>
                <input id="pkg-binder-name" className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={pkgName} maxLength={120} onChange={(e) => setPkgName(e.target.value)} />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={pkgLimit} onChange={(e) => setPkgLimit(e.target.checked)} />
                Limit the primary product to products on the selected documents
              </label>
              <PackageFieldsEditor
                value={pkgFields}
                onChange={setPkgFields}
                limitToBrandIds={pkgLimit ? (selectionProducts.data?.products ?? []).map((p) => p.id) : null}
              />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={pkgGenerate} onChange={(e) => setPkgGenerate(e.target.checked)} />
                Generate the Form 2253 data sheet when the binder is ready
              </label>
            </div>
          )}
          renderSummary={({ ids }) => (
            <p className="text-sm">
              Create <b>{pkgName.trim()}</b> as a US compliance package and file the eligible documents of its product
              from {n(ids.length)}{pkgGenerate ? ", then generate the Form 2253 data sheet" : ""}.
            </p>
          )}
          submit={(ids) => queue("/api/compliance-packages/bulk-create", {
            document_ids: ids, binder_name: pkgName.trim(), package: pkgFields, generate: pkgGenerate,
          })}
          finishLabel="Create package"
          onFinished={(job) => { void qc.invalidateQueries({ queryKey: ["document-binders"] }); jobFinished(job); }}
          wide
        />
      )}

    </div>
  );

  return (
    <>
      {persistent}
      {scrollHost ? createPortal(bar, scrollHost) : bar}
    </>
  );
}
