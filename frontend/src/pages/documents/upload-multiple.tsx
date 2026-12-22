/**
 * Upload multiple documents — Veeva "Uploading Multiple Documents" /
 * "Editing Fields for Multiple Documents" parity.
 *
 *   Step 1  pick a content type (and workflow when it has several) and drop or
 *           pick up to MAX_FILES_PER_BATCH files.
 *   Step 2  a grid of the files: select one or many, set field values in the
 *           right-hand panel, Apply. Title is per-file only; prev / next
 *           apply-and-move; the red X drops a file from the batch; each file
 *           carries a status icon and the batch an overall status.
 *   Save    every file becomes its own document through the EXISTING
 *           single-document endpoints — POST /api/documents, then
 *           POST /api/documents/:id/assets — three at a time.
 *
 * There is deliberately no server-side "multi-create" endpoint. Going through
 * the single-document routes means every gate they run (view-only block,
 * document-type pairing, content-type scope, relational reference validation,
 * extension allowlist + magic-byte sniff, one-asset rule, tenant upload limit,
 * duplicate fingerprinting, audit) is inherited unchanged. The price is that a
 * document can be created and then have its file rejected or cancelled. M12:
 * the document is created marked as waiting for its file (pending_upload), and
 * when the file step fails or is cancelled the page discards it again
 * (POST /api/documents/:id/discard), so no empty Draft is left behind; Retry
 * then creates it afresh. Only if that discard itself fails is the row shown as
 * a real document without a file, with a retry that re-attaches to the SAME
 * document; the server's hourly cleanup removes it if nobody does. Files over
 * the tenant's size limit never get this far (planBatchAdd marks them invalid).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Document, Page, pdfjs } from "react-pdf";
import {
  AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, ChevronLeft, ChevronRight, CircleDashed,
  File as FileIcon, Loader2, RotateCcw, Upload, X, XCircle,
} from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PRIORITIES, PRIORITY_META, type Priority } from "@/components/documents/PriorityBadge";
import {
  RELATIONAL_PICKER_TYPES,
  RelationalReferenceFields,
} from "@/components/documents/RelationalReferenceFields";
import {
  FieldRenderer,
  validateDynamicFields,
  type FieldDef,
} from "@/components/documents/DocumentFieldRenderer";
import type { DuplicateMatch } from "@/components/documents/DuplicateWarningModal";
import { cn } from "@/lib/utils";
import {
  ALLOWED_EXTENSIONS, MAX_BATCH_BYTES, MAX_FILES_PER_BATCH, extOf, fmtSize, fmtSpeed, planBatchAdd,
  uploadFailureReason,
} from "@/lib/uploadValidation";
import { takeDroppedFiles } from "@/lib/pendingUploads";
import { binderDefaultValues, useBinderFromQuery } from "@/components/binders/binderContext";
import { sectionLabel } from "@/components/binders/binderApi";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

/** Parallel create+attach pipelines during Save. */
const SAVE_CONCURRENCY = 3;

const ACCEPT = Array.from(ALLOWED_EXTENSIONS).map((e) => `.${e}`).join(",");

interface ObjectTypeMini {
  id: number; name: string; description: string | null;
  content_type_flag: "promotional" | "non_promotional" | null;
}
interface LifecycleMini { id: number; name: string; version: number }
interface ContentTypeRow {
  id: number; type_label: string; category: string | null;
  content_type_flag: "promotional" | "non_promotional" | null;
}
interface NamedRow { id: number; name: string }

/**
 * CMS-251: a file's state while it is being saved: Creating, Uploading with a
 * 0-100% bar and its speed, Processing, Complete, or Failed (the reason is the
 * row's error line). Nothing before Save is pressed.
 */
function ItemProgress({ item, label }: { item: BatchItem; label: string }) {
  const s = item.status;
  if (s === "pending" || s === "invalid") return null;
  if (s === "failed_create" || s === "failed_upload") {
    return <div className="text-[11px] font-medium text-red-700" data-testid="upload-item-status">Failed</div>;
  }
  if (s === "cancelled") {
    return <div className="text-[11px] font-medium text-muted-foreground" data-testid="upload-item-status">{label}</div>;
  }
  if (s === "saved") {
    return <div className="text-[11px] font-medium text-emerald-700" data-testid="upload-item-status">{label}</div>;
  }
  const p = item.progress;
  const pct = s === "processing" ? 100 : p && p.total > 0 ? Math.round((p.loaded / p.total) * 100) : 0;
  const elapsed = p ? (Date.now() - p.startedAt) / 1000 : 0;
  const speed = s === "uploading" && p && elapsed > 0.2 ? fmtSpeed(p.loaded / elapsed) : "";
  return (
    <div className="space-y-0.5 pt-0.5" data-testid="upload-item-status">
      {s !== "creating" && (
        <div className="h-1 rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${item.file.name} upload progress`}>
          <div className="h-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
        </div>
      )}
      <div className="text-[11px] text-primary">
        {s === "creating" ? "Creating document…" : s === "processing" ? "Processing…" : `${label} ${pct}%${speed ? ` · ${speed}` : ""}`}
      </div>
    </div>
  );
}

type ItemStatus =
  | "invalid"          // CMS-250: failed validation on the way in; never uploaded (reason in `error`)
  | "pending"          // not saved yet (ready / incomplete is derived)
  | "creating"
  | "uploading"
  | "processing"       // CMS-251: every byte sent; the server is storing / checking / converting it
  | "cancelled"        // CMS-251: the user stopped the upload; M12: its document was discarded (documentId null) unless that failed
  | "saved"
  | "failed_create"    // no document exists
  | "failed_upload";   // the document EXISTS, its file did not attach (M12: only when discarding it failed)

interface BatchItem {
  key: string;
  file: File;
  previewUrl: string | null;
  title: string;
  documentTypeId: number | null;
  divisionId: number | null;
  priority: Priority;
  methodIds: number[];
  values: Record<string, unknown>;
  status: ItemStatus;
  documentId: number | null;
  documentNumber: string | null;
  error: string | null;
  duplicateWarnings: DuplicateMatch[];
  /** CMS-251: bytes sent so far while uploading; null when no upload is in flight. */
  progress: { loaded: number; total: number; startedAt: number } | null;
}

/** postWithProgress's status for an upload the user cancelled. */
const UPLOAD_CANCELLED = -1;

/**
 * CMS-251: POST a file with upload progress, which fetch() cannot report.
 * Resolves with the reply (status 0 = no reply at all, UPLOAD_CANCELLED =
 * aborted through the request handed to onStart); never rejects.
 */
function postWithProgress(
  url: string,
  body: FormData,
  onProgress: (loaded: number, total: number) => void,
  onSent: () => void,
  onStart: (xhr: XMLHttpRequest) => void,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    onStart(xhr);
    xhr.open("POST", url);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    xhr.upload.onload = onSent;
    xhr.onload = () => {
      let parsed: unknown = null;
      try { parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { parsed = null; }
      resolve({ status: xhr.status, body: parsed });
    };
    xhr.onerror = () => resolve({ status: 0, body: null });
    xhr.onabort = () => resolve({ status: UPLOAD_CANCELLED, body: null });
    xhr.send(body);
  });
}

/** An existing document that already has a file of the same name for the same brand. */
interface NameClashDoc { id: number; document_number: string; title: string }

/** The batch-level fields the right-hand panel edits (title excluded). */
type PanelKey = "documentTypeId" | "divisionId" | "priority" | "methodIds" | `field:${string}`;

function titleFromFilename(name: string): string {
  return name
    .replace(/\.[^./\\]+$/, "")
    .replace(/[_.-]+/g, " ")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || name;
}

let keySeq = 0;
function nextKey(): string {
  keySeq += 1;
  return `f${Date.now()}_${keySeq}`;
}

// ---------------------------------------------------------------------------
// Thumbnail of a LOCAL file (before it has become an asset). Images via an
// object URL, PDFs via the same react-pdf first-page render DocThumbnail
// uses for stored assets, everything else an icon.
// ---------------------------------------------------------------------------
function LocalThumb({ item, size = 44 }: { item: BatchItem; size?: number }) {
  const [failed, setFailed] = useState(false);
  const ext = extOf(item.file.name);
  const box = { width: size, height: size };
  if (item.previewUrl && !failed) {
    return (
      <img
        src={item.previewUrl}
        alt=""
        style={box}
        className="rounded border object-cover bg-muted shrink-0"
        onError={() => setFailed(true)}
      />
    );
  }
  if (ext === "pdf" && !failed) {
    return (
      <div style={box} className="rounded border bg-white overflow-hidden shrink-0 flex items-start justify-center">
        <Document file={item.file} onLoadError={() => setFailed(true)} loading={null} error={null}>
          <Page pageNumber={1} width={size} renderTextLayer={false} renderAnnotationLayer={false} />
        </Document>
      </div>
    );
  }
  return (
    <div style={box} className="rounded border bg-muted flex flex-col items-center justify-center shrink-0">
      <FileIcon className="h-4 w-4 text-muted-foreground" />
      <span className="text-[9px] uppercase text-muted-foreground">{ext || "file"}</span>
    </div>
  );
}

export default function UploadMultipleDocuments() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { tenant, user } = useAuth();
  const maxUploadMb = tenant?.max_upload_mb ?? 500;
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");

  const [step, setStep] = useState<1 | 2>(1);
  const [objectTypeId, setObjectTypeId] = useState<number | null>(null);
  const [lifecycleId, setLifecycleId] = useState<number | null>(null);
  const [items, setItems] = useState<BatchItem[]>([]);
  const [rejects, setRejects] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Object URLs are revoked when their item leaves the batch or the page unmounts.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => () => {
    for (const it of itemsRef.current) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
  }, []);

  // ---- reference data (the same endpoints the single-document wizard uses)
  const otsQ = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectTypeMini[]>("/api/object-types"),
  });
  const objectTypes = otsQ.data ?? [];
  const objectType = objectTypes.find((o) => o.id === objectTypeId) ?? null;

  const lifecyclesQ = useQuery({
    queryKey: ["object-type-lifecycles", objectTypeId],
    queryFn: () => apiFetch<LifecycleMini[]>(`/api/object-types/${objectTypeId}/lifecycles`),
    enabled: objectTypeId != null,
  });
  const lifecycles = useMemo(() => lifecyclesQ.data ?? [], [lifecyclesQ.data]);
  useEffect(() => {
    if (lifecycles.length > 0 && (lifecycleId == null || !lifecycles.some((l) => l.id === lifecycleId))) {
      setLifecycleId(lifecycles[0].id);
    }
  }, [lifecycles, lifecycleId]);

  const schemaQ = useQuery({
    queryKey: ["object-type-schema", objectTypeId],
    queryFn: () => apiFetch<{ fields: FieldDef[] }>(`/api/object-types/${objectTypeId}/schema`),
    enabled: objectTypeId != null,
  });
  const fields = useMemo(() => schemaQ.data?.fields ?? [], [schemaQ.data]);

  // CMS-250: before upload, warn when a file of the same name already exists
  // on a document of the brand chosen for it. Advisory — never blocks Save.
  const brandSlug = fields.find((f) => f.field_type === "brand_picker")?.slug ?? null;
  const [nameClashes, setNameClashes] = useState<Record<string, NameClashDoc[]>>({});
  const nameCheckKey = useMemo(() => {
    if (!brandSlug) return "";
    const byBrand: Record<string, string[]> = {};
    for (const it of items) {
      const brandId = Number(it.values[brandSlug]);
      if (it.status !== "pending" || !Number.isInteger(brandId) || brandId <= 0) continue;
      (byBrand[brandId] ??= []).push(it.file.name);
    }
    return JSON.stringify(byBrand);
  }, [items, brandSlug]);
  useEffect(() => {
    const byBrand = nameCheckKey ? (JSON.parse(nameCheckKey) as Record<string, string[]>) : {};
    let cancelled = false;
    const timer = setTimeout(async () => {
      const clashes: Record<string, NameClashDoc[]> = {};
      for (const [brandId, names] of Object.entries(byBrand)) {
        const res = await apiPost<{ matches: Array<{ file_name: string; documents: NameClashDoc[] }> }>(
          "/api/assets/filename-check", { brand_id: Number(brandId), file_names: names },
        ).catch(() => ({ matches: [] }));
        for (const m of res.matches) clashes[`${brandId}:${m.file_name.toLowerCase()}`] = m.documents;
      }
      if (!cancelled) setNameClashes(clashes);
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [nameCheckKey]);
  const clashesFor = (it: BatchItem): NameClashDoc[] =>
    brandSlug ? nameClashes[`${Number(it.values[brandSlug])}:${it.file.name.toLowerCase()}`] ?? [] : [];

  // "Upload multiple here" from a binder page: ?binder_id= pre-fills each new
  // file's EMPTY fields with the binder's context defaults (editable in the
  // grid like any other value) and files every created document into it.
  const [searchParams] = useSearchParams();
  const { binderId, detail: binderDetail } = useBinderFromQuery(searchParams.get("binder_id"));
  const binderApplied = useRef(new Set<string>());
  // A content-type change resets every file's values, so defaults re-apply.
  useEffect(() => { binderApplied.current.clear(); }, [objectTypeId]);
  useEffect(() => {
    if (!binderDetail || fields.length === 0) return;
    const pendingKeys = items.filter((it) => it.documentId == null && !binderApplied.current.has(it.key)).map((it) => it.key);
    if (pendingKeys.length === 0) return;
    for (const k of pendingKeys) binderApplied.current.add(k);
    setItems((prev) => prev.map((it) => (pendingKeys.includes(it.key)
      ? { ...it, values: { ...it.values, ...binderDefaultValues(fields, binderDetail.effective_defaults, it.values) } }
      : it)));
  }, [binderDetail, fields, items]);

  const contentTypesQ = useQuery({
    queryKey: ["content-types", "active", objectTypeId],
    queryFn: () => apiFetch<ContentTypeRow[]>(`/api/content-types?active=1&object_type_id=${objectTypeId}`),
    enabled: objectTypeId != null,
  });
  // Every Document Type the admin linked to this material type: its flag does not hide any, and choosing one never
  // changes the content type of the document (that is the material type's).
  const documentTypes = useMemo(() => (Array.isArray(contentTypesQ.data) ? contentTypesQ.data : []), [contentTypesQ.data]);

  const divisionsQ = useQuery({
    queryKey: ["divisions", "active"],
    queryFn: () => apiFetch<Array<NamedRow & { slug: string }>>("/api/divisions?active=1"),
  });
  const divisions = divisionsQ.data ?? [];
  const methodsQ = useQuery({
    queryKey: ["methods-of-delivery", "active"],
    queryFn: () => apiFetch<Array<NamedRow & { slug: string }>>("/api/methods-of-delivery?active=1"),
  });
  const methods = methodsQ.data ?? [];

  // ---- per-item validation: the wizard's own rules ----------------------
  const itemErrors = useCallback((it: BatchItem): Record<string, string> => {
    const errs: Record<string, string> = {};
    if (!it.title.trim()) errs.__title = "Title is required";
    if (it.documentTypeId == null) errs.__document_type = "Document type is required";
    if (divisions.length > 0 && it.divisionId == null) errs.__division = "Division is required";
    if (methods.length > 0 && it.methodIds.length === 0) errs.__method_ids = "At least one method of delivery is required";
    Object.assign(errs, validateDynamicFields(fields, it.values));
    return errs;
  }, [divisions.length, methods.length, fields]);

  // ---- adding files (picker + drag/drop) ---------------------------------
  function addFiles(list: FileList | File[] | null) {
    if (!list) return;
    // A problem with one file stays on that file's own row (CMS-250), so the
    // user sees exactly which file and why; batch-level ones go in the banner.
    const plan = planBatchAdd(
      Array.from(list),
      items.map((it) => ({ file: it.file, valid: it.status !== "invalid" })),
      { maxFileBytes: maxUploadBytes, maxFileMb: maxUploadMb },
    );
    const accepted: BatchItem[] = plan.added.map(({ file: f, problem }) => ({
      key: nextKey(),
      file: f,
      previewUrl: !problem && f.type.startsWith("image/") ? URL.createObjectURL(f) : null,
      title: titleFromFilename(f.name),
      documentTypeId: null,
      divisionId: null,
      priority: "medium",
      methodIds: [],
      values: {},
      status: problem ? "invalid" : "pending",
      documentId: null,
      documentNumber: null,
      error: problem,
      duplicateWarnings: [],
      progress: null,
    }));
    const problems = plan.duplicates.map((f) => `${f.name}: already in this batch.`);
    if (plan.overflow > 0) {
      problems.unshift(
        `A batch holds at most ${MAX_FILES_PER_BATCH} files. ${plan.overflow} file${plan.overflow === 1 ? " was" : "s were"} `
        + "left out — upload them in a second batch.",
      );
    }
    setRejects(problems);
    if (accepted.length > 0) setItems((prev) => [...prev, ...accepted]);
  }

  // CMS-248: files dropped on the Documents list or a Binder page arrive here
  // and queue exactly like files dropped on this page's own drop area.
  useEffect(() => {
    const dropped = takeDroppedFiles();
    if (dropped.length > 0) addFiles(dropped);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function removeItem(key: string) {
    setItems((prev) => {
      const it = prev.find((x) => x.key === key);
      if (it?.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return prev.filter((x) => x.key !== key);
    });
    setSelected((prev) => prev.filter((k) => k !== key));
  }

  // ---- selection + panel -------------------------------------------------
  const [selected, setSelected] = useState<string[]>([]);
  const validItems = items.filter((it) => it.status !== "invalid");
  const batchBytes = validItems.reduce((n, it) => n + it.file.size, 0);
  const selectedItems = items.filter((it) => selected.includes(it.key));
  const single = selectedItems.length === 1 ? selectedItems[0] : null;

  // Panel draft. With one file selected it mirrors that file; with several it
  // starts empty and only the fields the user touches are applied (Veeva:
  // "set the same Product for all, a different Country for each").
  const [draftTitle, setDraftTitle] = useState("");
  const [draft, setDraft] = useState<{
    documentTypeId: number | null; divisionId: number | null; priority: Priority;
    methodIds: number[]; values: Record<string, unknown>;
  }>({ documentTypeId: null, divisionId: null, priority: "medium", methodIds: [], values: {} });
  const [touched, setTouched] = useState<Set<PanelKey>>(new Set());
  const [titleTouched, setTitleTouched] = useState(false);

  const selectionKey = selected.join(",");
  useEffect(() => {
    if (single) {
      setDraftTitle(single.title);
      setDraft({
        documentTypeId: single.documentTypeId, divisionId: single.divisionId,
        priority: single.priority, methodIds: single.methodIds, values: { ...single.values },
      });
    } else {
      setDraftTitle("");
      setDraft({ documentTypeId: null, divisionId: null, priority: "medium", methodIds: [], values: {} });
    }
    setTouched(new Set());
    setTitleTouched(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);

  // What the user chose stays. Switching the material type drops a file's document type only when the new material
  // type does not offer that document type (the admin's links), once its list has loaded.
  useEffect(() => {
    if (!contentTypesQ.isSuccess || contentTypesQ.isFetching) return;
    const offered = new Set(documentTypes.map((d) => d.id));
    setItems((prev) => (
      prev.some((it) => it.documentTypeId != null && it.documentId == null && !offered.has(it.documentTypeId))
        ? prev.map((it) => (it.documentTypeId != null && it.documentId == null && !offered.has(it.documentTypeId) ? { ...it, documentTypeId: null } : it))
        : prev
    ));
  }, [contentTypesQ.isSuccess, contentTypesQ.isFetching, documentTypes]);

  // The panel shows the selected file's document type: when it changes without the user touching the panel, follow it.
  const singleTypeId = single?.documentTypeId ?? null;
  useEffect(() => {
    if (single && !touched.has("documentTypeId")) {
      setDraft((d) => (d.documentTypeId === singleTypeId ? d : { ...d, documentTypeId: singleTypeId }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singleTypeId]);

  function touch(k: PanelKey) {
    setTouched((prev) => new Set(prev).add(k));
  }
  function setDraftField(slug: string, value: unknown) {
    setDraft((d) => ({ ...d, values: { ...d.values, [slug]: value } }));
    touch(`field:${slug}`);
  }

  /** The batch as it would be with the panel applied (pure). */
  function withPanelApplied(current: BatchItem[]): BatchItem[] {
    if (selectedItems.length === 0 || (touched.size === 0 && !titleTouched)) return current;
    return current.map((it) => {
      if (!selected.includes(it.key) || it.status === "saved" || it.documentId != null) return it;
      const out: BatchItem = { ...it, values: { ...it.values } };
      if (single && titleTouched) out.title = draftTitle;
      for (const k of touched) {
        if (k === "documentTypeId") out.documentTypeId = draft.documentTypeId;
        else if (k === "divisionId") out.divisionId = draft.divisionId;
        else if (k === "priority") out.priority = draft.priority;
        else if (k === "methodIds") out.methodIds = [...draft.methodIds];
        else if (k.startsWith("field:")) {
          const slug = k.slice(6);
          out.values[slug] = draft.values[slug];
        }
      }
      return out;
    });
  }

  /** Apply the panel to the selected files. Returns the updated list. */
  function applyPanel(current: BatchItem[] = items): BatchItem[] {
    const next = withPanelApplied(current);
    setItems(next);
    setTouched(new Set());
    setTitleTouched(false);
    return next;
  }

  function moveSingle(delta: -1 | 1) {
    if (!single) return;
    const updated = applyPanel();
    const idx = updated.findIndex((it) => it.key === single.key);
    const target = updated[idx + delta];
    if (target) setSelected([target.key]);
  }

  // ---- status ------------------------------------------------------------
  type Derived = "incomplete" | "ready" | ItemStatus;
  function derivedStatus(it: BatchItem): Derived {
    if (it.status !== "pending") return it.status;
    return Object.keys(itemErrors(it)).length === 0 ? "ready" : "incomplete";
  }
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const it of items) {
      const s = derivedStatus(it);
      c[s] = (c[s] ?? 0) + 1;
    }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, itemErrors]);
  const saving = (counts.creating ?? 0) + (counts.uploading ?? 0) + (counts.processing ?? 0) > 0;
  const unsaved = items.filter((it) => it.status === "pending");
  // Save applies any unapplied panel changes first, so readiness is judged on
  // the batch as it will be saved.
  const allUnsavedReady = unsaved.length > 0
    && withPanelApplied(items).filter((it) => it.status === "pending")
      .every((it) => Object.keys(itemErrors(it)).length === 0);
  const failedItems = items.filter((it) => it.status === "failed_create" || it.status === "failed_upload");

  // CMS-251: the upload request of each file in flight, so its row can cancel it.
  const inFlight = useRef(new Map<string, XMLHttpRequest>());
  const uploadBatchId = useRef<number | undefined>(undefined);
  const savingBatch = useRef(false);

  function patchItem(key: string, patch: Partial<BatchItem>) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  }

  // M12: closing the tab mid-save would leave documents without their files
  // (the server cleans them up after a day, but the user should know).
  useEffect(() => {
    if (!saving) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saving]);

  /**
   * M12: undo the create when the file step did not complete. "discarded" — the
   * document is gone; "arrived" — the server says the file is attached after
   * all (the reply was lost); "kept" — it could not be discarded and stays as a
   * document without its file.
   */
  async function discardCreated(documentId: number): Promise<"discarded" | "arrived" | "kept"> {
    try {
      await apiPost(`/api/documents/${documentId}/discard`, {});
      return "discarded";
    } catch (e) {
      const reason = ((e as { payload?: { reason?: unknown } }).payload ?? {}).reason;
      return reason === "has_file" || reason === "not_pending_upload" ? "arrived" : "kept";
    }
  }

  // ---- save: create + attach through the single-document endpoints -------
  async function saveOne(it: BatchItem, batchId: number): Promise<void> {
    let documentId = it.documentId;
    let documentNumber = it.documentNumber;
    if (documentId == null) {
      // M12: never create a document for a file the server will refuse as too
      // large (planBatchAdd already marks these invalid; this guards a retry).
      if (it.file.size > maxUploadBytes) {
        patchItem(it.key, { status: "failed_create", error: `File is over your organisation's ${maxUploadMb} MB limit.` });
        return;
      }
      patchItem(it.key, { status: "creating", error: null });
      try {
        const created = await apiPost<{ id: number; document_number: string }>("/api/documents", {
          object_type_id: objectTypeId,
          title: it.title.trim(),
          data: it.values,
          document_type_id: it.documentTypeId,
          ...(it.divisionId != null ? { division_id: it.divisionId } : {}),
          priority: it.priority,
          ...(it.methodIds.length > 0 ? { method_ids: it.methodIds } : {}),
          ...(lifecycleId != null ? { lifecycle_id: lifecycleId } : {}),
          // M12: waiting for its file — discardable until the file attaches.
          pending_upload: true,
          upload_batch_id: batchId,
        });
        documentId = created.id;
        documentNumber = created.document_number;
        patchItem(it.key, { documentId, documentNumber });
      } catch (e) {
        patchItem(it.key, { status: "failed_create", error: (e as Error).message });
        return;
      }
    }
    const startedAt = Date.now();
    patchItem(it.key, { status: "uploading", error: null, progress: { loaded: 0, total: it.file.size, startedAt } });
    const fd = new FormData();
    fd.append("file", it.file);
    if (binderId != null) fd.append("binder_id", String(binderId));
    // Progress events can fire every few ms; re-render at most every 200 ms
    // per file (and always on the last byte).
    let lastPaint = 0;
    const res = await postWithProgress(
      `/api/documents/${documentId}/assets`,
      fd,
      (loaded, total) => {
        const now = Date.now();
        if (loaded < total && now - lastPaint < 200) return;
        lastPaint = now;
        patchItem(it.key, { progress: { loaded, total, startedAt } });
      },
      () => patchItem(it.key, { status: "processing" }),
      (xhr) => { inFlight.current.set(it.key, xhr); },
    );
    inFlight.current.delete(it.key);
    if (res.status >= 200 && res.status < 300) {
      const body = (res.body ?? {}) as { duplicateWarnings?: DuplicateMatch[]; binderFilingError?: string };
      patchItem(it.key, {
        status: "saved", documentId, documentNumber, progress: null,
        duplicateWarnings: body.duplicateWarnings ?? [],
        error: body.binderFilingError ? `Uploaded, but binder filing failed. ${body.binderFilingError}` : null,
      });
      return;
    }
    const cancelled = res.status === UPLOAD_CANCELLED;
    const reason = cancelled ? null : uploadFailureReason(res.status, res.body);
    const outcome = await discardCreated(documentId);
    if (outcome === "arrived") {
      let error: string | null = null;
      if (binderId != null) {
        const membership = await apiFetch<{ binders: Array<{ id: number }> }>(
          `/api/document-binders/for-document/${documentId}`,
        ).catch(() => null);
        if (!membership?.binders.some((binder) => binder.id === binderId)) {
          error = "Uploaded, but binder filing could not be confirmed. Check the binder before filing the document.";
        }
      }
      patchItem(it.key, { status: "saved", documentId, documentNumber, progress: null, error });
    } else if (outcome === "discarded") {
      // Nothing is left on the server; Retry creates the document again.
      patchItem(it.key, {
        status: cancelled ? "cancelled" : "failed_create", documentId: null, documentNumber: null,
        progress: null, error: reason,
      });
    } else {
      patchItem(it.key, {
        status: cancelled ? "cancelled" : "failed_upload", documentId, documentNumber, progress: null, error: reason,
      });
    }
  }

  async function runSave(targets: BatchItem[]) {
    if (savingBatch.current || targets.length === 0) return;
    savingBatch.current = true;
    try {
      if (uploadBatchId.current === undefined) {
        try {
          const batch = await apiPost<{ upload_batch_id: number }>("/api/documents/upload-batches", {});
          uploadBatchId.current = batch.upload_batch_id;
        } catch (e) {
          for (const item of targets) {
            patchItem(item.key, { status: "failed_create", error: (e as Error).message });
          }
          return;
        }
      }
      const batchId = uploadBatchId.current;
      const queue = [...targets];
      const worker = async () => {
        for (let it = queue.shift(); it; it = queue.shift()) await saveOne(it, batchId);
      };
      await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, queue.length) }, worker));
      void qc.invalidateQueries({ queryKey: ["documents"] });
    } finally {
      savingBatch.current = false;
    }
  }

  function saveAll() {
    const updated = applyPanel();
    const targets = updated.filter((it) => it.status === "pending");
    if (!targets.every((it) => Object.keys(itemErrors(it)).length === 0)) return;
    void runSave(targets);
  }

  function retryFailed() {
    void runSave(failedItems);
  }

  // ---- render -----------------------------------------------------------
  if (isViewOnly) {
    return (
      <div className="p-8">
        <Card className="p-6 text-sm text-muted-foreground">Your role cannot create documents.</Card>
      </div>
    );
  }

  const statusMeta: Record<Derived, { icon: React.ReactNode; label: string }> = {
    invalid: { icon: <XCircle className="h-4 w-4 text-red-600" />, label: "Invalid — will not be uploaded" },
    incomplete: { icon: <AlertTriangle className="h-4 w-4 text-amber-600" />, label: "Required fields missing" },
    ready: { icon: <CircleDashed className="h-4 w-4 text-emerald-600" />, label: "Ready to save" },
    pending: { icon: <CircleDashed className="h-4 w-4" />, label: "Pending" },
    creating: { icon: <Loader2 className="h-4 w-4 animate-spin text-primary" />, label: "Creating document…" },
    uploading: { icon: <Loader2 className="h-4 w-4 animate-spin text-primary" />, label: "Uploading" },
    processing: { icon: <Loader2 className="h-4 w-4 animate-spin text-primary" />, label: "Processing" },
    cancelled: { icon: <XCircle className="h-4 w-4 text-muted-foreground" />, label: "Cancelled" },
    saved: { icon: <CheckCircle2 className="h-4 w-4 text-emerald-600" />, label: "Complete" },
    failed_create: { icon: <XCircle className="h-4 w-4 text-red-600" />, label: "Upload failed — no document was created" },
    failed_upload: { icon: <XCircle className="h-4 w-4 text-red-600" />, label: "Document created, but its file did not attach" },
  };

  const overall = (() => {
    const n = items.length;
    if (n === 0) return { text: "No files", tone: "text-muted-foreground", hover: "" };
    const parts = (Object.keys(statusMeta) as Derived[])
      .filter((k) => counts[k])
      .map((k) => `${counts[k]} ${statusMeta[k].label.toLowerCase()}`);
    if (saving) return { text: "Saving…", tone: "text-primary", hover: parts.join(" · ") };
    if (failedItems.length > 0) return { text: `${failedItems.length} failed`, tone: "text-red-700", hover: parts.join(" · ") };
    if (counts.cancelled) return { text: `${counts.saved ?? 0} saved · ${counts.cancelled} cancelled`, tone: "text-muted-foreground", hover: parts.join(" · ") };
    if ((counts.saved ?? 0) === n) return { text: `All ${n} saved`, tone: "text-emerald-700", hover: parts.join(" · ") };
    if (allUnsavedReady) return { text: `${unsaved.length} ready to save`, tone: "text-emerald-700", hover: parts.join(" · ") };
    return { text: `${counts.incomplete ?? 0} need required fields`, tone: "text-amber-700", hover: parts.join(" · ") };
  })();

  // CMS-251: overall progress across the files being saved. Bytes for the bar
  // (a 200 MB video outweighs a 1 MB PDF); files for the count.
  const uploadable = items.filter((it) => it.status !== "invalid");
  const started = uploadable.some((it) => it.status !== "pending");
  const filesUploaded = counts.saved ?? 0;
  const filesCancelled = counts.cancelled ?? 0;
  // A cancelled file is no longer coming, so the bar measures the rest.
  const toSend = uploadable.filter((it) => it.status !== "cancelled");
  const totalBytes = toSend.reduce((n, it) => n + it.file.size, 0);
  const sentBytes = toSend.reduce((n, it) =>
    n + (it.status === "saved" || it.status === "processing" ? it.file.size : it.progress?.loaded ?? 0), 0);
  // 100% only once every file is done: a large file finishing first would
  // otherwise round the bar to 100% while small ones are still uploading.
  const overallPct = totalBytes === 0 ? 0
    : filesUploaded === toSend.length ? 100
    : Math.min(99, Math.round((sentBytes / totalBytes) * 100));

  const panelLocked = selectedItems.length > 0 && selectedItems.every((it) => it.documentId != null);
  // For a single file the panel IS that file's (possibly unapplied) state, so
  // validate what is on screen rather than what was last applied.
  const singleErrors = single
    ? itemErrors({
        ...single,
        title: draftTitle,
        documentTypeId: draft.documentTypeId,
        divisionId: draft.divisionId,
        methodIds: draft.methodIds,
        values: draft.values,
      })
    : {};

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <button
            onClick={() => navigate("/app/documents")}
            className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Documents
          </button>
          <h1 className="text-2xl font-semibold">
            Upload multiple documents{objectType ? ` (${objectType.name})` : ""}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Each file becomes its own document, created and validated exactly as the New Document form
            does it. Up to {MAX_FILES_PER_BATCH} files per batch, {maxUploadMb} MB each.
          </p>
          {binderDetail && (
            <p className="text-sm text-sky-800 mt-1" data-testid="upload-binder-banner">
              Every document will be filed in <b>{sectionLabel(binderDetail.binder, binderDetail.show_section_numbers)}</b>;
              its context defaults pre-fill empty fields and stay editable.
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className={cn("px-2 py-1 rounded-full", step === 1 ? "bg-primary text-primary-foreground" : "bg-muted")}>1 Files</span>
          <span className="text-muted-foreground">→</span>
          <span className={cn("px-2 py-1 rounded-full", step === 2 ? "bg-primary text-primary-foreground" : "bg-muted")}>2 Fields &amp; save</span>
        </div>
      </div>

      {step === 1 && (
        <Card className="p-6 space-y-5 max-w-4xl">
          <div className="space-y-1.5">
            <Label>Content type <span className="text-red-600">*</span></Label>
            {otsQ.isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : objectTypes.length === 0 ? (
              <p className="text-sm text-muted-foreground">No content types are available to you.</p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {objectTypes.map((ot) => (
                  <button
                    key={ot.id}
                    type="button"
                    disabled={items.some((it) => it.documentId != null)}
                    onClick={() => {
                      if (ot.id !== objectTypeId) {
                        setObjectTypeId(ot.id);
                        setLifecycleId(null);
                        // Field values belong to a content type's schema. The document type each file was given is
                        // kept: it is dropped only if the new material type does not offer it (see below).
                        setItems((prev) => prev.map((it) => ({ ...it, values: {} })));
                      }
                    }}
                    className={cn(
                      "text-left p-3 rounded-md border transition-colors",
                      ot.id === objectTypeId ? "border-primary bg-primary/5" : "hover:border-primary/60",
                    )}
                  >
                    <div className="font-medium text-sm">{ot.name}</div>
                    {ot.description && <div className="text-xs text-muted-foreground mt-0.5">{ot.description}</div>}
                  </button>
                ))}
              </div>
            )}
          </div>

          {lifecycles.length > 1 && (
            <div className="space-y-1.5">
              <Label>Workflow <span className="text-red-600">*</span></Label>
              <Select
                value={lifecycleId == null ? "" : String(lifecycleId)}
                onValueChange={(v) => setLifecycleId(v ? Number(v) : null)}
              >
                <SelectTrigger className="max-w-sm"><SelectValue placeholder="Select the approval workflow" /></SelectTrigger>
                <SelectContent>
                  {lifecycles.map((l) => (
                    <SelectItem key={l.id} value={String(l.id)}>{l.name} (v{l.version})</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Applies to every document in this batch and cannot be changed later.</p>
            </div>
          )}

          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); }}
            className={cn(
              "rounded-md border-2 border-dashed p-8 text-center transition-colors",
              dragOver ? "border-primary bg-primary/5" : "border-muted-foreground/25",
            )}
            data-testid="upload-multiple-dropzone"
          >
            <Upload className="h-6 w-6 mx-auto text-muted-foreground" />
            <p className="text-sm mt-2">Drag files here, or</p>
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => fileInputRef.current?.click()}>
              Choose files
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPT}
              className="hidden"
              data-testid="upload-multiple-input"
              onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
            />
            <p className="text-xs text-muted-foreground mt-2" data-testid="upload-multiple-limits">
              {validItems.length} of {MAX_FILES_PER_BATCH} files · {fmtSize(batchBytes)} of {fmtSize(MAX_BATCH_BYTES)}
              {" "}· max {maxUploadMb} MB each
            </p>
          </div>

          {rejects.length > 0 && (
            <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-0.5">
              {rejects.map((r, i) => <div key={i}>{r}</div>)}
            </div>
          )}

          {items.length > 0 && (
            <ul className="divide-y rounded border max-h-72 overflow-y-auto">
              {items.map((it) => (
                <li
                  key={it.key}
                  className={cn("flex items-center gap-3 px-3 py-2 text-sm", it.status === "invalid" && "bg-red-50/60")}
                  data-testid={`upload-file-${it.file.name}`}
                >
                  <LocalThumb item={it} size={32} />
                  <div className="flex-1 min-w-0">
                    <div className="truncate">{it.file.name}</div>
                    {it.status === "invalid" && (
                      <div className="text-xs text-red-700" data-testid="upload-file-error">{it.error}</div>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground">{fmtSize(it.file.size)}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${it.file.name}`}
                    className="text-red-600 hover:bg-red-50 rounded p-1"
                    onClick={() => removeItem(it.key)}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="flex justify-end">
            <Button
              disabled={objectTypeId == null || validItems.length === 0 || (lifecycles.length > 1 && lifecycleId == null)}
              onClick={() => { setStep(2); if (validItems.length > 0 && selected.length === 0) setSelected([validItems[0].key]); }}
            >
              Next: set fields <ArrowRight className="h-4 w-4 ml-1.5" />
            </Button>
          </div>
        </Card>
      )}

      {step === 2 && objectTypeId != null && (
        <div className="flex gap-4 items-start">
          {/* ---------------- left: file grid ---------------- */}
          <Card className="w-[380px] shrink-0 p-0 overflow-hidden">
            <div className="flex items-center gap-2 px-3 py-2 border-b bg-muted/40">
              <Checkbox
                checked={items.length > 0 && selected.length === items.length}
                aria-label="Select all files"
                onCheckedChange={(c) => setSelected(c ? items.map((it) => it.key) : [])}
              />
              <span className="text-sm font-medium flex-1">{items.length} file{items.length === 1 ? "" : "s"}</span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className={cn("text-xs font-medium cursor-default", overall.tone)} data-testid="upload-multiple-overall">
                    {overall.text}
                  </span>
                </TooltipTrigger>
                {overall.hover && <TooltipContent>{overall.hover}</TooltipContent>}
              </Tooltip>
            </div>
            {started && (
              <div className="px-3 py-2 border-b space-y-1" data-testid="upload-multiple-progress">
                <div className="flex justify-between text-xs">
                  <span className="font-medium">
                    {filesUploaded} of {uploadable.length} files uploaded
                    {filesCancelled > 0 && <span className="text-muted-foreground font-normal"> · {filesCancelled} cancelled</span>}
                  </span>
                  <span className="text-muted-foreground">{overallPct}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuenow={overallPct} aria-valuemin={0} aria-valuemax={100} aria-label="Overall upload progress">
                  <div className="h-full bg-primary transition-[width] duration-200" style={{ width: `${overallPct}%` }} />
                </div>
              </div>
            )}
            <ul className="max-h-[65vh] overflow-y-auto divide-y">
              {withPanelApplied(items).map((preview, idx) => {
                // Status reflects unapplied panel edits too (Save applies them).
                const it = items[idx];
                const st = derivedStatus(preview);
                const meta = statusMeta[st];
                const isSel = selected.includes(it.key);
                return (
                  <li
                    key={it.key}
                    className={cn("flex items-center gap-2 px-3 py-2 cursor-pointer", isSel && "bg-primary/5")}
                    onClick={(e) => {
                      // Plain click = select just this file; ctrl/cmd = toggle.
                      if (e.metaKey || e.ctrlKey) {
                        setSelected((prev) => (prev.includes(it.key) ? prev.filter((k) => k !== it.key) : [...prev, it.key]));
                      } else {
                        setSelected([it.key]);
                      }
                    }}
                    data-testid={`upload-item-${it.file.name}`}
                  >
                    <span onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={isSel}
                        aria-label={`Select ${it.file.name}`}
                        onCheckedChange={() =>
                          setSelected((prev) => (prev.includes(it.key) ? prev.filter((k) => k !== it.key) : [...prev, it.key]))}
                      />
                    </span>
                    <LocalThumb item={it} />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm truncate" title={it.title}>{it.title || <span className="italic text-muted-foreground">Untitled</span>}</div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        {it.documentNumber ? <span className="font-mono">{it.documentNumber} · </span> : null}
                        {it.file.name}
                        <span data-testid="upload-item-size"> · {fmtSize(it.file.size)}</span>
                      </div>
                      <ItemProgress item={it} label={statusMeta[st].label} />
                      {it.error && <div className="text-[11px] text-red-700 line-clamp-2" title={it.error}>{it.error}</div>}
                      {it.status === "pending" && clashesFor(it).length > 0 && (
                        <div
                          className="text-[11px] text-amber-700"
                          data-testid="upload-name-clash"
                          title={clashesFor(it).map((d) => `${d.document_number} — ${d.title}`).join("\n")}
                        >
                          A file named {it.file.name} already exists for this brand:{" "}
                          {clashesFor(it).map((d) => d.document_number).join(", ")}
                        </div>
                      )}
                      {it.duplicateWarnings.length > 0 && (
                        <div
                          className="text-[11px] text-amber-700"
                          title={it.duplicateWarnings.map((w) => w.message).join("\n")}
                        >
                          Possible duplicate of {it.duplicateWarnings.map((w) => w.existingAsset.documentNumber).join(", ")}
                        </div>
                      )}
                    </div>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span aria-label={meta.label} data-status={st}>{meta.icon}</span>
                      </TooltipTrigger>
                      <TooltipContent>{meta.label}</TooltipContent>
                    </Tooltip>
                    {it.status === "uploading" && (
                      <button
                        type="button"
                        aria-label={`Cancel uploading ${it.file.name}`}
                        title="Cancel this upload"
                        className="text-muted-foreground hover:bg-muted rounded p-0.5"
                        onClick={(e) => { e.stopPropagation(); inFlight.current.get(it.key)?.abort(); }}
                        data-testid={`upload-item-cancel-${it.file.name}`}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                    {(it.status === "failed_create" || it.status === "failed_upload" || it.status === "cancelled") && (
                      <button
                        type="button"
                        aria-label={`Retry ${it.file.name}`}
                        title="Retry this file"
                        className="text-primary hover:bg-primary/10 rounded p-0.5"
                        onClick={(e) => { e.stopPropagation(); void runSave([it]); }}
                        data-testid={`upload-item-retry-${it.file.name}`}
                      >
                        <RotateCcw className="h-4 w-4" />
                      </button>
                    )}
                    {it.documentId == null && !saving && (
                      <button
                        type="button"
                        aria-label={`Remove ${it.file.name} from the batch`}
                        className="text-red-600 hover:bg-red-50 rounded p-0.5"
                        onClick={(e) => { e.stopPropagation(); removeItem(it.key); }}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="border-t p-3 space-y-2">
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setStep(1)} disabled={saving}>
                  <ArrowLeft className="h-4 w-4 mr-1" /> Files
                </Button>
                <div className="flex-1" />
                {failedItems.length > 0 && !saving && (
                  <Button variant="outline" size="sm" onClick={retryFailed} data-testid="upload-multiple-retry">
                    <RotateCcw className="h-4 w-4 mr-1" /> Retry failed ({failedItems.length})
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={saving || !allUnsavedReady}
                  onClick={saveAll}
                  data-testid="upload-multiple-save"
                  title={!allUnsavedReady ? "Every file needs its required fields before saving." : undefined}
                >
                  {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                  Save {unsaved.length > 0 ? unsaved.length : ""}
                </Button>
              </div>
              {items.some((it) => (it.status === "failed_upload" || it.status === "cancelled") && it.documentId != null) && (
                <p className="text-[11px] text-red-700">
                  Documents marked with a red cross and a number were created without their file. Retry
                  re-attaches the file to the same document, or open it and upload from the Assets tab.
                </p>
              )}
              {(counts.saved ?? 0) > 0 && !saving && (
                <p className="text-[11px] text-muted-foreground">
                  Saved:{" "}
                  {items.filter((it) => it.status === "saved").map((it, i) => (
                    <span key={it.key}>
                      {i > 0 && ", "}
                      <Link className="underline" to={`/app/documents/${it.documentId}`}>{it.documentNumber}</Link>
                    </span>
                  ))}
                </p>
              )}
            </div>
          </Card>

          {/* ---------------- right: field panel ---------------- */}
          <Card className="flex-1 p-5 space-y-4 min-w-0">
            {selectedItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">Select one or more files on the left to set their fields.</p>
            ) : panelLocked ? (
              <p className="text-sm text-muted-foreground">
                {selectedItems.length === 1
                  ? "This file has already been created as a document. Edit it from the document page."
                  : "These files have already been created as documents. Edit them from their document pages."}
              </p>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <h2 className="font-semibold flex-1">
                    {single ? single.file.name : `Editing ${selectedItems.length} files`}
                  </h2>
                  {single && (
                    <>
                      <Button
                        size="icon" variant="outline" aria-label="Apply and go to previous file"
                        disabled={items.findIndex((it) => it.key === single.key) === 0}
                        onClick={() => moveSingle(-1)}
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </Button>
                      <Button
                        size="icon" variant="outline" aria-label="Apply and go to next file"
                        disabled={items.findIndex((it) => it.key === single.key) === items.length - 1}
                        onClick={() => moveSingle(1)}
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Button>
                    </>
                  )}
                </div>
                {!single && (
                  <p className="text-xs text-muted-foreground">
                    Only the fields you change here are applied, to all {selectedItems.length} files; every other
                    field keeps each file&apos;s own value.
                  </p>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="mu-title">Title <span className="text-red-600">*</span></Label>
                  <Input
                    id="mu-title"
                    value={single ? draftTitle : ""}
                    disabled={!single}
                    placeholder={single ? "" : "Title is set per file — select a single file to edit it"}
                    onChange={(e) => { setDraftTitle(e.target.value); setTitleTouched(true); }}
                  />
                  {single && singleErrors.__title && <p className="text-xs text-red-600">{singleErrors.__title}</p>}
                </div>

                <div className="space-y-1.5">
                  <Label>Document Type <span className="text-red-600">*</span></Label>
                  <Select
                    value={draft.documentTypeId == null ? "" : String(draft.documentTypeId)}
                    onValueChange={(v) => { setDraft((d) => ({ ...d, documentTypeId: v ? Number(v) : null })); touch("documentTypeId"); }}
                  >
                    <SelectTrigger><SelectValue placeholder={single ? "Select the document type" : "(keep each file's value)"} /></SelectTrigger>
                    <SelectContent>
                      {documentTypes.map((ct) => (
                        <SelectItem key={ct.id} value={String(ct.id)}>
                          {ct.type_label}{ct.category ? ` · ${ct.category}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {single && singleErrors.__document_type && <p className="text-xs text-red-600">{singleErrors.__document_type}</p>}
                </div>

                {divisions.length > 0 && (
                  <div className="space-y-1.5">
                    <Label>Division <span className="text-red-600">*</span></Label>
                    <Select
                      value={draft.divisionId == null ? "" : String(draft.divisionId)}
                      onValueChange={(v) => {
                        setDraft((d) => {
                          // Brand options are division-scoped — clear the product
                          // hierarchy on change, as the wizard does.
                          const values = { ...d.values };
                          for (const f of fields) {
                            if (RELATIONAL_PICKER_TYPES.has(f.field_type) || f.field_type === "sku_picker") {
                              values[f.slug] = f.field_type === "sku_picker" ? [] : null;
                              touch(`field:${f.slug}`);
                            }
                          }
                          return { ...d, divisionId: v ? Number(v) : null, values };
                        });
                        touch("divisionId");
                      }}
                    >
                      <SelectTrigger><SelectValue placeholder={single ? "Select the division" : "(keep each file's value)"} /></SelectTrigger>
                      <SelectContent>
                        {divisions.map((d) => <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    {single && singleErrors.__division && <p className="text-xs text-red-600">{singleErrors.__division}</p>}
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label>Priority</Label>
                  <Select
                    value={draft.priority}
                    onValueChange={(v) => { setDraft((d) => ({ ...d, priority: v as Priority })); touch("priority"); }}
                  >
                    <SelectTrigger className="max-w-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {PRIORITIES.map((p) => <SelectItem key={p} value={p}>{PRIORITY_META[p].label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>

                <RelationalReferenceFields
                  fields={fields}
                  values={draft.values}
                  errors={single ? singleErrors : {}}
                  onFieldChange={setDraftField}
                  divisionId={draft.divisionId}
                  requireDivision={divisions.length > 0}
                />

                {methods.length > 0 && (
                  <div className="space-y-1.5">
                    <Label>Method of Delivery <span className="text-red-600">*</span></Label>
                    <div className="border rounded-md p-2 space-y-1 max-h-40 overflow-y-auto">
                      {methods.map((m) => (
                        <label key={m.id} className="flex items-center gap-2 text-sm cursor-pointer">
                          <Checkbox
                            checked={draft.methodIds.includes(m.id)}
                            onCheckedChange={(c) => {
                              setDraft((d) => ({
                                ...d,
                                methodIds: c ? [...d.methodIds, m.id] : d.methodIds.filter((x) => x !== m.id),
                              }));
                              touch("methodIds");
                            }}
                          />
                          {m.name}
                        </label>
                      ))}
                    </div>
                    {single && singleErrors.__method_ids && <p className="text-xs text-red-600">{singleErrors.__method_ids}</p>}
                  </div>
                )}

                {fields.filter((f) => !RELATIONAL_PICKER_TYPES.has(f.field_type)).map((f) => (
                  <FieldRenderer
                    key={f.id}
                    field={f}
                    value={draft.values[f.slug]}
                    error={single ? singleErrors[f.slug] : undefined}
                    onChange={(v) => setDraftField(f.slug, v)}
                    allValues={draft.values}
                    allFields={fields}
                  />
                ))}

                <div className="flex items-center justify-between pt-2 border-t">
                  <span className="text-xs text-muted-foreground">
                    {touched.size + (titleTouched ? 1 : 0) > 0
                      ? `${touched.size + (titleTouched ? 1 : 0)} change${touched.size + (titleTouched ? 1 : 0) === 1 ? "" : "s"} not applied yet`
                      : "No unapplied changes"}
                  </span>
                  <Button
                    onClick={() => applyPanel()}
                    disabled={touched.size === 0 && !titleTouched}
                    data-testid="upload-multiple-apply"
                  >
                    Apply to {selectedItems.length} file{selectedItems.length === 1 ? "" : "s"}
                  </Button>
                </div>
              </>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
