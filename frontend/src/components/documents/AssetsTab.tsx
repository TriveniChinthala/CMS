import { useEffect, useRef, useState, type ReactNode } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive, Download, ExternalLink, File as FileIcon, FileText, Film, GitCompare,
  History, Image as ImageIcon, Loader2, Music, Pen, Presentation,
  Globe, Images, Lock, RefreshCw, Sheet, ShieldCheck, Trash2, Upload,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";
import { AssetCompareModal } from "./AssetCompareModal";
import { DuplicateWarningModal, type DuplicateMatch } from "./DuplicateWarningModal";
import { SourceDownloadRequestButton } from "./SourceDownloadRequestModal";
import { LibraryPickerDialog } from "./LibraryPickerDialog";
import { WebCaptureDialog, webCaptureErrorText } from "./WebCaptureDialog";
import { isTerminal, type BulkJob } from "./bulk/bulk-types";
import { LinkedLibraryAssets } from "./LinkedLibraryAssets";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

interface UploadResponse {
  asset: AssetRow;
  duplicateWarnings: DuplicateMatch[];
  binderFilingError?: string;
}

export interface AssetRow {
  id: number;
  document_id: number;
  file_name: string;
  mime_type: string;
  file_path: string;
  file_size: number;
  asset_version: number;
  version_major: number;
  version_minor: number;
  is_locked: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status:
    | "not_applicable" | "pending" | "completed" | "failed" | "unavailable"
    | null;
  conversion_error: string | null;
  uploaded_by: number | null;
  uploaded_by_name: string | null;
  uploaded_at: string;
  annotation_count: number;
  root_asset_id: number | null;
  version_count?: number;
  /** CMS-250 malware scan by the storage provider (backend services/malwareScan.ts). */
  scan_status?: "pending" | "clean" | "infected" | "unsupported" | "failed" | "not_scanned";
}

// Task #9: translate the raw server error codes from POST /assets/:id/versions
// into plain-language explanations. The matched asset may live on a document the
// user can read but not edit (or that's locked at approval), so adding a new
// version 403s. Always remind the user they can still upload a separate copy.
function friendlyVersionError(code: string): string {
  const fallback =
    "You can still add this file as a separate copy with \u201CUpload Anyway.\u201D";
  switch (code) {
    case "document_locked":
      return `The matched file belongs to an approved document, so its assets are locked and can't take a new version. ${fallback}`;
    case "no_write_permission_on_current_stage":
    case "forbidden":
    case "only_initiator_can_upload_new_version":
      return `Only the document initiator can upload a new asset version. ${fallback}`;
    default:
      return `That file couldn't be added as a new version. ${fallback}`;
  }
}

// Prompt 1 - Asset Page View: open the dedicated /asset-view/:id route in a
// new browser window sized to the full available screen (maximized default).
// BASE_URL already carries the artifact's base path prefix.
function openAssetPageView(assetId: number) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  window.open(
    `${base}/asset-view/${assetId}`,
    `asset-view-${assetId}`,
    `width=${window.screen.availWidth},height=${window.screen.availHeight},left=0,top=0,resizable=yes,scrollbars=yes`,
  );
}

function humanizeBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * First-page PDF thumbnail for the asset list. Lazy: only mounts react-pdf
 * once the row scrolls near the viewport. Falls back to the category icon
 * on failure. Serves PDF bytes for PDFs, completed Office conversions, and
 * locked (watermarked) assets via /api/assets/:id/file.
 */
function PdfThumb({ assetId, fallback }: { assetId: number; fallback: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const [inView, setInView] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <div ref={ref} className="h-full w-full flex items-center justify-center bg-white" data-testid={`asset-thumb-${assetId}`}>
      {failed || !inView ? (
        fallback
      ) : (
        <Document
          file={`/api/assets/${assetId}/file?thumb=1`}
          loading={fallback}
          error={fallback}
          onLoadError={() => setFailed(true)}
          className="h-full w-full flex items-start justify-center overflow-hidden"
        >
          <Page
            pageNumber={1}
            width={112}
            renderTextLayer={false}
            renderAnnotationLayer={false}
            loading={fallback}
            error={fallback}
          />
        </Document>
      )}
    </div>
  );
}

export function extFromName(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export type AssetCategory =
  | "pdf" | "image" | "presentation" | "document" | "spreadsheet"
  | "video" | "audio" | "adobe" | "archive" | "metadata" | "other" | "html";

export function categorizeAsset(file_name: string, mime: string): AssetCategory {
  const ext = extFromName(file_name);
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime.startsWith("image/") || ["png","jpg","jpeg","gif","webp"].includes(ext)) return "image";
  if (["pptx","ppt"].includes(ext)) return "presentation";
  if (["docx","doc"].includes(ext)) return "document";
  if (["xlsx","xls"].includes(ext)) return "spreadsheet";
  if (mime.startsWith("video/") || ["mp4","webm","mov"].includes(ext)) return "video";
  if (mime.startsWith("audio/") || ["mp3","aac","wav","ogg"].includes(ext)) return "audio";
  if (["indd","idml","ai","psd","eps","afdesign","afpub"].includes(ext)) return "adobe";
  if (ext === "zip") return "archive";
  if (["txt","csv","json"].includes(ext)) return "metadata";
  if (mime === "text/html" || ext === "html") return "html";
  return "other";
}

interface CategoryStyle {
  Icon: typeof FileIcon;
  tint: string;       // text + bg tint for icon container
  chipLabel: string;  // short label for format chip
}

export function styleFor(cat: AssetCategory, file_name: string): CategoryStyle {
  const ext = extFromName(file_name).toUpperCase();
  switch (cat) {
    case "pdf":          return { Icon: FileText,     tint: "text-red-600 bg-red-50",        chipLabel: "PDF" };
    case "image":        return { Icon: ImageIcon,    tint: "text-purple-600 bg-purple-50",  chipLabel: ext || "IMG" };
    case "presentation": return { Icon: Presentation, tint: "text-orange-600 bg-orange-50",  chipLabel: ext || "PPT" };
    case "document":     return { Icon: FileText,     tint: "text-blue-600 bg-blue-50",      chipLabel: ext || "DOC" };
    case "spreadsheet":  return { Icon: Sheet,        tint: "text-green-600 bg-green-50",    chipLabel: ext || "XLS" };
    case "video":        return { Icon: Film,         tint: "text-purple-600 bg-purple-50",  chipLabel: ext || "VID" };
    case "audio":        return { Icon: Music,        tint: "text-purple-600 bg-purple-50",  chipLabel: ext || "AUD" };
    case "adobe":        return { Icon: Pen,          tint: "text-pink-600 bg-pink-50",      chipLabel: ext || "ADB" };
    case "archive":      return { Icon: Archive,      tint: "text-slate-600 bg-slate-100",   chipLabel: "ZIP" };
    case "metadata":     return { Icon: FileText,     tint: "text-slate-600 bg-slate-100",   chipLabel: ext || "TXT" };
    case "html":
  return {
    Icon: FileText,
    tint: "text-orange-600 bg-orange-50",
    chipLabel: "HTML",
  };
  default:       
    return { Icon: FileIcon,     tint: "text-slate-600 bg-slate-100",   chipLabel: ext || "FILE" };
  }
}

const ACCEPT = [
  ".pdf",".png",".jpg",".jpeg",".gif",".webp",
  ".pptx",".ppt",".docx",".doc",".xlsx",".xls",
  ".mp4",".webm",".mov",".mp3",".aac",".wav",".ogg",
  ".indd",".idml",".ai",".psd",".eps",".afdesign",".afpub",
  ".zip",".txt",".csv",".json",".html",".svg",
].join(",");

// CMS-250: only states someone should notice. Clean files and local-disk files
// (which have no scanner) show nothing, rather than a badge on every file.
const SCAN_BADGE: Partial<Record<NonNullable<AssetRow["scan_status"]>, { label: string; title: string; cls: string }>> = {
  pending: {
    label: "Virus scan pending",
    title: "The storage provider is scanning this file for malware.",
    cls: "bg-slate-50 text-slate-700 border-slate-300",
  },
  infected: {
    label: "Malware detected — blocked",
    title: "The malware scan flagged this file. It cannot be downloaded or previewed.",
    cls: "bg-red-100 text-red-800 border-red-300",
  },
  unsupported: {
    label: "Could not be scanned",
    title: "The malware scanner does not support this file (e.g. a password-protected archive).",
    cls: "bg-amber-50 text-amber-800 border-amber-300",
  },
  failed: {
    label: "Scan failed",
    title: "The malware scan failed or its result could not be read.",
    cls: "bg-amber-50 text-amber-800 border-amber-300",
  },
};

export function AssetsTab({
  documentId,
  documentNumber = "",
  uploadBinderId,
  canEdit,
  isLocked = false,
  // CMS-79: one-way — true once the document has ever left its initial
  // (Draft) stage. Blocks new asset uploads and the Delete button, even after
  // a send-back to Draft for rework. "Upload new version" stays available.
  assetsLocked = false,
  isDesigner = false,
  isInitiator = false,
  isExpired = false,
  restrictSourceDownload = true,
  watermarkPreviews = false,
  isWithdrawn = false,
  canAnnotate = true,
  wasSentBack = false,
  hasAvailableTransition = false,
  onAssetCountChange,
}: {
  documentId: number;
  documentNumber?: string;
  uploadBinderId?: string;
  canEdit: boolean;
  isLocked?: boolean;
  assetsLocked?: boolean;
  isDesigner?: boolean;
  isInitiator?: boolean;
  isExpired?: boolean;
  restrictSourceDownload?: boolean;
  watermarkPreviews?: boolean;
  // CMS-115: withdrawn hides Compare and Request Access outright (view-only),
  // distinct from isLocked which only blocks writes.
  isWithdrawn?: boolean;
  // CMS-130: mirrors the backend's canAnnotateDocument (false at Draft) --
  // drives the "View" vs "View & Annotate" button label.
  canAnnotate?: boolean;
  // CMS-141: true iff the transition that put the document on its current
  // stage was a send-back. "New version" only makes sense once a reviewer
  // has kicked it back for revision -- never on the pristine initial Draft,
  // never while forward-progressing through review.
  wasSentBack?: boolean;
  // CMS-141 follow-up: whether THIS user can perform any transition out of
  // the current stage (role-based -- same signal that gates the transition
  // rail). "New version" must follow whoever the doc was actually sent back
  // to, not doc.created_by -- a document can be created by one person (e.g.
  // an admin standing up test data) and authored/submitted by another; the
  // creator having no stage-authorized role would let them upload a file
  // nobody can then resubmit.
  hasAvailableTransition?: boolean;
  onAssetCountChange?: (n: number) => void;
}) {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  // Tenant-configured upload ceiling (tenant_settings.max_upload_mb), surfaced
  // on the auth payload. Falls back to the 5 MB default if absent.
  const { tenant, user } = useAuth();
  const maxUploadMb = tenant?.max_upload_mb ?? 500;
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const versionInputRef = useRef<HTMLInputElement>(null);
  const [compareAsset, setCompareAsset] = useState<AssetRow | null>(null);
  // Asset id whose "Upload new version" file picker is currently open.
  const [versioningAssetId, setVersioningAssetId] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // Step 29 - duplicate pre-check: when a selected file matches existing assets
  // we hold it here and show a warning modal before committing the upload.
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingWarnings, setPendingWarnings] = useState<DuplicateMatch[]>([]);
  // Task #12: when "Add as new version" fails, keep the modal open and show
  // the friendly error inline so "Upload Anyway" remains available.
  const [pendingVersionError, setPendingVersionError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);

  const attachLibraryAsset = useMutation({
    mutationFn: (assetId: number) =>
      apiFetch(`/api/dam/assets/${assetId}/usage`, {
        method: "POST",
        body: JSON.stringify({ document_id: documentId, usage_type: "embedded" }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["document", documentId, "library-assets"] });
      toast({ title: "Library asset linked to this document" });
    },
    onError: (e: Error) =>
      toast({ title: "Could not link asset", description: e.message, variant: "destructive" }),
  });

  const [webCaptureOpen, setWebCaptureOpen] = useState(false);
  // AssetsTab (not the dialog) follows the capture job, so the list still
  // refreshes if the dialog is closed before it finishes.
  const [webCaptureJobId, setWebCaptureJobId] = useState<number | null>(null);
  const webCaptureJobQ = useQuery({
    queryKey: ["bulk-job", webCaptureJobId],
    queryFn: () => apiFetch<BulkJob>(`/api/documents/bulk/jobs/${webCaptureJobId}`),
    enabled: webCaptureJobId !== null,
    refetchInterval: (q) => (isTerminal(q.state.data?.status) ? false : 2000),
    retry: false,
  });
  const webCaptureJob = webCaptureJobQ.data;
  useEffect(() => {
    if (webCaptureJobId === null) return;
    if (webCaptureJobQ.isError) { setWebCaptureJobId(null); return; }
    if (!webCaptureJob || webCaptureJob.id !== webCaptureJobId || !isTerminal(webCaptureJob.status)) return;
    qc.invalidateQueries({ queryKey: ["document", documentId, "assets"] });
    if (webCaptureJob.status === "failed" || webCaptureJob.succeeded === 0) {
      toast({
        title: "Web page capture failed",
        description: webCaptureJob.results?.[0]
          ? webCaptureErrorText(webCaptureJob.results[0].error, webCaptureJob.results[0].message)
          : "The page could not be captured.", // never the job's raw error_message
        variant: "destructive",
      });
    }
    setWebCaptureJobId(null);
  }, [webCaptureJobId, webCaptureJob, webCaptureJobQ.isError, qc, documentId]);

  const webCaptureStatusQ = useQuery({
    queryKey: ["web-capture-status"],
    queryFn: () => apiFetch<{ enabled: boolean }>("/api/web-capture/status"),
    staleTime: 5 * 60_000,
  });

  // Poll while any asset is in pending conversion - cheap and bounded.
  const assetsQ = useQuery({
    queryKey: ["document", documentId, "assets"],
    queryFn: async () => {
      const rows = await apiFetch<AssetRow[]>(`/api/documents/${documentId}/assets`);
      onAssetCountChange?.(rows.length);
      return rows;
    },
    refetchInterval: (q) => {
      const rows = q.state.data as AssetRow[] | undefined;
      return rows?.some((r) => r.conversion_status === "pending") ? 2000 : false;
    },
  });

  const uploadMut = useMutation({
    mutationFn: async (file: File) => {
      const fd = new FormData();
      fd.append("file", file);
      if (uploadBinderId) fd.append("binder_id", uploadBinderId);
      const res = await fetch(`/api/documents/${documentId}/assets`, {
        method: "POST", credentials: "include", body: fd,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.message ?? err?.error ?? `HTTP ${res.status}`);
      }
      return res.json() as Promise<UploadResponse>;
    },
    onSuccess: ({ asset, duplicateWarnings, binderFilingError }) => {
      toast({ title: "Asset uploaded", description: `${asset.file_name}  |  v${asset.version_major}.${asset.version_minor}` });
      if (binderFilingError) {
        toast({ title: "Binder filing failed", description: binderFilingError, variant: "destructive" });
      }
      // Multi-file selections and any path that skipped the pre-check modal still
      // get the server's advisory warnings surfaced here so they're never lost.
      if (duplicateWarnings.length > 0) {
        toast({
          title: "Possible duplicate",
          description: `${asset.file_name} resembles ${duplicateWarnings.length} existing asset${duplicateWarnings.length === 1 ? "" : "s"} elsewhere.`,
        });
      }
      qc.invalidateQueries({ queryKey: ["document", documentId, "assets"] });
      qc.invalidateQueries({ queryKey: ["document", documentId, "audit-log"] });
    },
    onError: (e: Error) => {
      toast({ title: "Upload failed", description: e.message, variant: "destructive" });
    },
  });

  const deleteMut = useMutation({
    mutationFn: async (assetId: number) => {
      const res = await fetch(`/api/assets/${assetId}`, { method: "DELETE", credentials: "include" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.error ?? `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast({ title: "Asset deleted" });
      qc.invalidateQueries({ queryKey: ["document", documentId, "assets"] });
    },
    onError: (e: Error) => {
      toast({ title: "Delete failed", description: e.message, variant: "destructive" });
    },
  });

  const newVersionMut = useMutation({
    mutationFn: async ({ assetId, file }: { assetId: number; file: File }) => {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/assets/${assetId}/versions`, {
        method: "POST", credentials: "include", body: fd,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.error ?? `HTTP ${res.status}`);
      }
      return res.json() as Promise<UploadResponse>;
    },
    onSuccess: ({ asset, duplicateWarnings }) => {
      toast({ title: "New version uploaded", description: `${asset.file_name}  |  v${asset.version_major}.${asset.version_minor}` });
      if (duplicateWarnings.length > 0) {
        toast({
          title: "Possible duplicate",
          description: `This version resembles ${duplicateWarnings.length} existing asset${duplicateWarnings.length === 1 ? "" : "s"} elsewhere.`,
        });
      }
      // If this version add was launched from the duplicate-warning modal,
      // success closes the modal (Task #12: only success closes it).
      setPendingFile(null);
      setPendingWarnings([]);
      setPendingVersionError(null);
      qc.invalidateQueries({ queryKey: ["document", documentId, "assets"] });
    },
    onError: (e: Error, vars) => {
      const friendly = friendlyVersionError(e.message);
      // Task #12: if the attempt came from the duplicate-warning modal (the
      // pending file is still held), keep the modal open and show the error
      // inline so "Upload Anyway" / "Cancel" remain available. Only the
      // row-level "New version" picker falls back to a toast.
      if (pendingFile && vars.file === pendingFile) {
        setPendingVersionError(friendly);
        return;
      }
      toast({
        title: "Couldn't add as a new version",
        description: friendly,
        variant: "destructive",
      });
    },
  });

  const retryMut = useMutation({
    mutationFn: async (assetId: number) => {
      const res = await fetch(`/api/assets/${assetId}/convert`, {
        method: "POST", credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.error ?? `HTTP ${res.status}`);
      }
    },
    onSuccess: () => {
      toast({ title: "Conversion retried" });
      qc.invalidateQueries({ queryKey: ["document", documentId, "assets"] });
    },
    onError: (e: Error) => toast({ title: "Retry failed", description: e.message, variant: "destructive" }),
  });

  // Step 29: for a single selected file, ask the server whether it duplicates
  // an existing asset BEFORE uploading. If so, hold it and surface the warning
  // modal; otherwise upload straight away. Multi-file selections skip the
  // per-file modal and upload directly (rare; keeps the UX simple).
  async function runPreCheck(file: File) {
    setChecking(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/documents/${documentId}/assets/check-duplicate`, {
        method: "POST", credentials: "include", body: fd,
      });
      if (res.ok) {
        const { duplicateWarnings } = (await res.json()) as { duplicateWarnings: DuplicateMatch[] };
        if (duplicateWarnings.length > 0) {
          setPendingFile(file);
          setPendingWarnings(duplicateWarnings);
          return;
        }
      }
      // No duplicates, or the check failed - never block: upload directly.
      uploadMut.mutate(file);
    } catch {
      uploadMut.mutate(file);
    } finally {
      setChecking(false);
    }
  }

  function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;

    // Client-side size check against the tenant's limit. The server enforces
    // this too (and aborts the stream), but catching it here saves the user a
    // failed upload.
    const tooBig = Array.from(files).filter((f) => f.size > maxUploadBytes);
    if (tooBig.length > 0) {
      const names = tooBig.map((f) => `${f.name} (${(f.size / (1024 * 1024)).toFixed(1)} MB)`);
      toast({
        title: `File exceeds the ${maxUploadMb} MB limit`,
        description: names.join(", "),
        variant: "destructive",
      });
      const rest = Array.from(files).filter((f) => f.size <= maxUploadBytes);
      if (rest.length === 0) return;
      if (rest.length === 1) { void runPreCheck(rest[0]); return; }
      rest.forEach((f) => uploadMut.mutate(f));
      return;
    }

    if (files.length === 1) {
      void runPreCheck(files[0]);
      return;
    }
    Array.from(files).forEach((f) => uploadMut.mutate(f));
  }

  function confirmPendingUpload() {
    if (pendingFile) uploadMut.mutate(pendingFile);
    setPendingFile(null);
    setPendingWarnings([]);
    setPendingVersionError(null);
  }

  function cancelPendingUpload() {
    setPendingFile(null);
    setPendingWarnings([]);
    setPendingVersionError(null);
  }

  // Task #6: instead of creating a duplicate, add the pending file as a new
  // version of the matched asset's family (the matched asset may live on a
  // different document - the versions endpoint appends to that family). Stays
  // advisory: if the user lacks write access there, the server 403s and the
  // mutation's onError surfaces the reason.
  // Task #12: keep the pending file/warnings held while the mutation runs -
  // on success the mutation's onSuccess closes the modal; on failure the
  // modal stays open with the error shown inline so the user can still
  // "Upload Anyway" (save a separate copy) without re-selecting the file.
  function addPendingAsVersion(match: DuplicateMatch) {
    if (!pendingFile) return;
    setPendingVersionError(null);
    newVersionMut.mutate({ assetId: match.existingAsset.id, file: pendingFile });
  }

  // CMS-79: adding a brand-new, distinct asset is only ever allowed once, and
  // only before the document has ever left Draft. "Upload new version"
  // (the New version button below) is a separate action, gated to the
  // document initiator only — reviewers with stage write access cannot use it.
  const hasAsset = (assetsQ.data?.length ?? 0) > 0;
  const canAddNewAsset = canEdit && !assetsLocked && !hasAsset;
  const canUploadNewVersion = canEdit && wasSentBack && hasAvailableTransition;

  return (
    <Card className="p-4 space-y-4">
      {isLocked && (
        <div
          className="flex items-start gap-2.5 rounded-md border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-700"
          data-testid="banner-document-locked"
        >
          <Lock className="h-4 w-4 mt-0.5 flex-shrink-0 text-slate-500" />
          {/* CMS-162: isLocked is true for both an approved AND a withdrawn
              document (see isDocumentLocked) -- the copy needs to match
              which one it actually is. */}
          {isWithdrawn ? (
            <div>
              <p className="font-medium text-slate-900">Document withdrawn - assets locked.</p>
              <p className="mt-0.5 text-slate-600">
                Assets remain locked for audit purposes and can no longer be changed.
              </p>
            </div>
          ) : (
            <div>
              <p className="font-medium text-slate-900">Document approved - assets locked.</p>
              <p className="mt-0.5 text-slate-600">
                To make changes, the document must first be sent back for revision.
              </p>
            </div>
          )}
        </div>
      )}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">Assets</h3>
          <p className="text-xs text-muted-foreground">
            PDF, images, Office docs, video, audio, Adobe source - up to {maxUploadMb} MB.
          </p>
        </div>
        {canAddNewAsset && (
          <Button
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploadMut.isPending || checking}
            data-testid="button-upload-asset"
          >
            <Upload className="h-3.5 w-3.5 mr-1.5" />
            {checking ? "Checking…" : uploadMut.isPending ? "Uploading…" : "Upload asset"}
          </Button>
        )}
        {canAddNewAsset && webCaptureStatusQ.data?.enabled && webCaptureJobId === null && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setWebCaptureOpen(true)}
            data-testid="button-capture-web-page"
          >
            <Globe className="h-3.5 w-3.5 mr-1.5" />
            Capture web page
          </Button>
        )}
        {!canEdit && isLocked && (
          <span
            className="text-xs text-slate-500 italic"
            title="Asset upload disabled: document is at approval stage"
            data-testid="hint-upload-disabled"
          >
            Upload disabled
          </span>
        )}
        {/* CMS-79: canEdit is true here (otherwise the branch above would have
            matched), so the reason upload is unavailable is specifically the
            one-asset rule. */}
        {canEdit && !canAddNewAsset && !isLocked && assetsLocked && (
          <span
            className="text-xs text-slate-500 italic"
            title={isInitiator
              ? "This document has been submitted for review. Use 'New version' on the existing asset instead."
              : "This document has been submitted for review. Only the initiator can upload a new asset version."}
            data-testid="hint-upload-locked-after-review"
          >
            {isInitiator
              ? 'Submitted - use "New version" to update'
              : "Submitted - asset uploads locked"}
          </span>
        )}
        {canEdit && !canAddNewAsset && !isLocked && !assetsLocked && hasAsset && (
          <span
            className="text-xs text-slate-500 italic"
            title={isInitiator
              ? "Only one asset is allowed before submitting for review. Use 'New version' to replace it."
              : "Only one asset is allowed before submitting for review. Only the initiator can upload a new version."}
            data-testid="hint-one-asset-limit"
          >
            {isInitiator
              ? 'One asset only - use "New version" to replace'
              : "One asset only"}
          </span>
        )}
        {/* DAM: reusing an existing library asset is a separate, additive path
            from the one-asset-per-document upload above — it records an
            asset_usage link instead of creating another asset row, so the
            one_asset_limit rule is untouched. */}
        {canEdit && !isLocked && (
          <Button
            size="sm"
            variant="outline"
            type="button"
            onClick={() => setLibraryPickerOpen(true)}
            data-testid="button-browse-library"
          >
            <Images className="h-3.5 w-3.5 mr-1.5" /> Browse Library
          </Button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }}
        />
      </div>

      <LibraryPickerDialog
        open={libraryPickerOpen}
        onOpenChange={setLibraryPickerOpen}
        onPick={async (asset) => { await attachLibraryAsset.mutateAsync(asset.id); }}
      />

      <WebCaptureDialog
        documentId={documentId}
        open={webCaptureOpen}
        onOpenChange={setWebCaptureOpen}
        onQueued={setWebCaptureJobId}
      />

      <LinkedLibraryAssets documentId={documentId} canEdit={canEdit && !isLocked} />

      {canAddNewAsset && (
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); handleFiles(e.dataTransfer.files); }}
          onClick={() => fileInputRef.current?.click()}
          className={cn(
            "border-2 border-dashed rounded-md p-6 text-center text-sm cursor-pointer transition",
            dragOver ? "border-indigo-500 bg-indigo-50/60" : "border-muted-foreground/30 hover:border-indigo-300",
          )}
          data-testid="dropzone-asset"
        >
          <Upload className="h-5 w-5 mx-auto text-muted-foreground mb-1" />
          Drag & drop a file here, or click to browse
        </div>
      )}

      {assetsQ.isLoading && <p className="text-sm text-muted-foreground">Loading assets…</p>}
      {assetsQ.error && <p className="text-sm text-red-600">Error loading assets</p>}

      {assetsQ.data && assetsQ.data.length === 0 && (
        <p className="text-sm text-muted-foreground italic">No assets uploaded yet.</p>
      )}

      {assetsQ.data && assetsQ.data.length > 0 && (
        <ul className="divide-y border rounded-md" data-testid="assets-list">
          {assetsQ.data.map((a) => {
            const cat = categorizeAsset(a.file_name, a.mime_type);
            const { Icon, tint, chipLabel } = styleFor(cat, a.file_name);
            const isImage = cat === "image";
            const isPdf = cat === "pdf";
            const isOffice = cat === "presentation" || cat === "document" || cat === "spreadsheet";
            const isTier3 = cat === "adobe" || cat === "archive" || cat === "metadata" || cat === "other";
            // Architect §3: Office assets are always openable - the modal
            // has explicit fallback states for pending/failed/unavailable
            // (download original + status banner). Gating clickability on
            // `completed` made those fallbacks unreachable from the list.
            const previewable =
              isPdf || isImage || cat === "video" || cat === "audio" ||  cat === "html" || isTier3 || isOffice;

            // Thumbnail: images render directly (including locked/watermarked);
            // videos show a muted first frame; PDFs / converted Office render
            // the first page via react-pdf; everything else keeps its icon.
            const showImageThumb = isImage;
            const showVideoThumb = cat === "video";
            const showPdfThumb =
              !showImageThumb &&
              !showVideoThumb &&
              (isPdf ||
                (isOffice && a.conversion_status === "completed") ||
                (isOffice && a.is_locked === 1));

            let viewButtonLabel = "View & Annotate";
            if (isTier3) viewButtonLabel = "Details";
            else if (isWithdrawn || !canAnnotate) viewButtonLabel = "View";

            let downloadSlot: ReactNode;
            if (isExpired) {
              downloadSlot = (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span tabIndex={0}>
                      <Button size="sm" variant="outline" type="button" disabled className="opacity-50 cursor-not-allowed">
                        <Download className="h-3.5 w-3.5 mr-1.5" /> Download
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>This document has expired</TooltipContent>
                </Tooltip>
              );
            } else if (restrictSourceDownload && !isInitiator && a.uploaded_by !== user?.id) {
              // CMS-74: the uploader of THIS asset already possesses the
              // source bytes and is exempt from the request flow, same as
              // the backend gate in routes/assets.ts (asset.uploaded_by
              // check). Missing this meant every non-initiator uploader
              // saw "Request access" on their own files.
              downloadSlot = isWithdrawn ? null : (
                <SourceDownloadRequestButton
                  documentId={documentId}
                  documentNumber={documentNumber}
                  assetId={a.id}
                  fileName={a.file_name}
                />
              );
            } else {
              downloadSlot = (
                <a
                  href={`/api/assets/${a.id}/file?variant=original`}
                  download={a.file_name}
                  data-testid={`button-download-${a.id}`}
                >
                  <Button size="sm" variant="outline" type="button">
                    <Download className="h-3.5 w-3.5 mr-1.5" /> Download
                  </Button>
                </a>
              );
            }

            // The server refuses an infected file (CMS-250); don't offer it.
            if (a.scan_status === "infected") downloadSlot = null;

            return (
              <li key={a.id} className="flex items-center gap-3 p-3" data-testid={`asset-row-${a.id}`}>
                <div className={cn("h-20 w-28 flex-shrink-0 rounded border overflow-hidden flex items-center justify-center", tint)}>
                  {showImageThumb ? (
                    <img src={`/api/assets/${a.id}/file?thumb=1`} alt="" className="h-full w-full object-contain bg-white" />
                  ) : showVideoThumb ? (
                    <video
                      src={`/api/assets/${a.id}/file?thumb=1#t=0.1`}
                      muted
                      playsInline
                      preload="metadata"
                      className="h-full w-full object-cover bg-black pointer-events-none"
                      aria-hidden
                    />
                  ) : showPdfThumb ? (
                    <PdfThumb assetId={a.id} fallback={<Icon className="h-10 w-10" />} />
                  ) : (
                    <Icon className="h-10 w-10" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-sm truncate" data-testid={`asset-name-${a.id}`}>{a.file_name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted border font-mono">{chipLabel}</span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border font-mono",
                        (a.version_count ?? 1) > 1
                          ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                          : "bg-muted",
                      )}
                      data-testid={`asset-version-chip-${a.id}`}
                    >
                      v{a.version_major}.{a.version_minor}
                      {(a.version_count ?? 1) > 1 && (
                        <span className="inline-flex items-center gap-0.5 pl-1 border-l border-indigo-300">
                          <History className="h-2.5 w-2.5" />
                          {a.version_count}
                        </span>
                      )}
                    </span>
                    {a.scan_status && SCAN_BADGE[a.scan_status] && (
                      <span
                        className={cn("text-[10px] font-semibold px-1.5 py-0.5 rounded border", SCAN_BADGE[a.scan_status]!.cls)}
                        title={SCAN_BADGE[a.scan_status]!.title}
                        data-testid={`asset-scan-${a.id}`}
                      >
                        {SCAN_BADGE[a.scan_status]!.label}
                      </span>
                    )}
                    {/* CMS-162: is_locked is a one-way "was watermarked at
                        approval" flag -- withdrawal never clears it, so a
                        withdrawn document's assets would otherwise still
                        show APPROVED. */}
                    {a.is_locked === 1 && !isWithdrawn && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300"
                        data-testid={`asset-approved-${a.id}`}>
                        <ShieldCheck className="h-3 w-3" /> APPROVED
                      </span>
                    )}
                    {isOffice && a.conversion_status === "pending" && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200"
                        data-testid={`asset-converting-${a.id}`}>
                        <Loader2 className="h-3 w-3 animate-spin" /> Converting…
                      </span>
                    )}
                    {isOffice && a.conversion_status === "failed" && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200"
                        data-testid={`asset-conversion-failed-${a.id}`}>
                        Conversion failed
                      </span>
                    )}
                    {isOffice && a.conversion_status === "unavailable" && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-300"
                        data-testid={`asset-conversion-unavailable-${a.id}`}>
                        Preview unavailable
                      </span>
                    )}
                    {isTier3 && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-600 border border-slate-200">
                        Download-only
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">
                    {humanizeBytes(a.file_size)}  | {" "}
                    {a.annotation_count > 0 ? `${a.annotation_count} annotation${a.annotation_count === 1 ? "" : "s"}` : "-"}
                    {"  |  "}uploaded by {a.uploaded_by_name ?? "?"}  |  {fmtDate(a.uploaded_at)}
                  </div>
                  {a.conversion_status === "failed" && a.conversion_error && (
                    <div className="text-[10px] text-amber-700 mt-1 italic line-clamp-1">
                      {a.conversion_error}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {previewable && (
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => openAssetPageView(a.id)}
                      title="Open in a dedicated full-screen window"
                      data-testid={`button-view-${a.id}`}
                    >
                      <ExternalLink className="h-3.5 w-3.5 mr-1.5" /> {viewButtonLabel}
                    </Button>
                  )}
                  {downloadSlot}
                  {(a.version_count ?? 1) > 1 && !isWithdrawn && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setCompareAsset(a)}
                      data-testid={`button-compare-${a.id}`}
                    >
                      <GitCompare className="h-3.5 w-3.5 mr-1.5" /> Compare
                    </Button>
                  )}
                  {canUploadNewVersion && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setVersioningAssetId(a.id);
                        versionInputRef.current?.click();
                      }}
                      disabled={newVersionMut.isPending}
                      data-testid={`button-new-version-${a.id}`}
                      title="Upload a new version of this asset (must keep the original extension)"
                    >
                      <Upload className="h-3.5 w-3.5 mr-1.5" />
                      New version
                    </Button>
                  )}
                  {isOffice && canEdit && (a.conversion_status === "failed" || a.conversion_status === "unavailable") && (
                    <Button size="sm" variant="outline"
                      onClick={() => retryMut.mutate(a.id)}
                      disabled={retryMut.isPending}
                      data-testid={`button-retry-conversion-${a.id}`}>
                      <RefreshCw className="h-3.5 w-3.5 mr-1.5" /> Retry
                    </Button>
                  )}
                  {/* CMS-79: delete is permanently removed once the document has
                      ever left Draft, regardless of uploader or role. */}
                  {canEdit && !assetsLocked && a.is_locked === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        if (await confirm({ title: `Delete ${a.file_name}?`, confirmLabel: "Delete" })) {
                          deleteMut.mutate(a.id);
                        }
                      }}
                      data-testid={`button-delete-${a.id}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <AssetCompareModal
        asset={compareAsset}
        onClose={() => setCompareAsset(null)}
        isWithdrawn={isWithdrawn}
      />
      {/* Hidden per-row file picker for "Upload new version" - same input
          reused; versioningAssetId tracks which row triggered it. */}
      <input
        ref={versionInputRef}
        type="file"
        accept={ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const assetId = versioningAssetId;
          e.target.value = "";
          setVersioningAssetId(null);
          if (file && assetId != null) newVersionMut.mutate({ assetId, file });
        }}
      />
      {pendingFile && (
        <DuplicateWarningModal
          fileName={pendingFile.name}
          matches={pendingWarnings}
          onCancel={cancelPendingUpload}
          onConfirm={confirmPendingUpload}
          onAddAsVersion={isInitiator ? addPendingAsVersion : undefined}
          errorMessage={pendingVersionError}
          busy={uploadMut.isPending || newVersionMut.isPending}
        />
      )}
      {dialog}
    </Card>
  );
}
