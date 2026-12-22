import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useFieldArray } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Plus, Pencil, Trash2, Loader2, PlusCircle, XCircle, Paperclip, Upload, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { toAsciiCountryName } from "@/lib/iso-countries";
import { useConfirm } from "@/hooks/use-confirm";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import {
  ReferenceSearch, SortableHead, type SortDir,
} from "@/components/admin/reference-table";
import { PaginationBar, PAGE_SIZE_OPTIONS } from "@/components/PaginationBar";
import { PiSectionsFromPdfDialog, type ImportedSection } from "@/components/admin/PiSectionsFromPdfDialog";
import {
  PiAgentSectionsInline,
  IDLE_INLINE_PI_STATE,
  buildInlinePiRows,
  type InlinePiExtractionState,
  type InlinePiRow,
} from "@/components/admin/PiAgentSectionsInline";
import { PiTableEditor } from "@/components/admin/PiTableEditor";
import type { PiContentBlock } from "@/features/agent-studio/review/piTables";
import { useFeatureAgent } from "@/features/agent-studio/business/FeatureAgentRun";
import { studioApi, type FeatureIntegration } from "@/features/agent-studio/host/studioApi";
import { agentApi } from "@/features/agent-studio/api";
import {
  findProposals,
  importBody,
  importOutcome,
  piProposalReviewable,
} from "@/features/agent-studio/review/importModel";
import { completed as isJobCompleted, terminalStatuses, type Job } from "@/features/agent-studio/types";
import { useToast } from "@/hooks/use-toast";

function humanizeBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** API shape from GET /api/admin/reference/pi-documents */
interface ApiSection {
  id?: number;
  section_name: string;
  section_code?: string | null;
  content: string | null;
  content_blocks?: PiContentBlock[];
  ordinal?: number;
}
interface PiDoc {
  id: number;
  brand_id: number | null;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  effective_date: string | null;
  sections: ApiSection[];
  source_url: string | null;
  supersedes_pi_id: number | null;
  status: string;
  // CMS-80: optional attached PDF.
  file_name: string | null;
  file_size: number | null;
  storage_provider?: string;
}
interface PiDocsPage {
  pi_documents: PiDoc[];
  total: number;
  page: number;
  per_page: number;
}
interface Brand { id: number; name: string; }
interface Country {
  id: number;
  country_code: string;
  country_name: string | null;
  is_home: boolean;
}

const schema = z.object({
  brand_id: z.string().optional(),
  country_code: z.string().optional(),
  version: z.string().min(1, "Version is required"),
  effective_date: z.string().optional(),
  source_url: z.string().optional(),
  status: z.string().min(1),
  // Form matches Replit UI: section name + content only.
  // `section_code` is kept in form state (hidden) so existing codes are not wiped on save.
  // `id` is the persisted pi_sections.id — required so saves update in place
  // instead of delete+reinsert (which breaks claim_pi_sections FKs).
  sections: z.array(z.object({
    id: z.number().optional(),
    section_name: z.string().min(1, "Section name required"),
    section_code: z.string().optional(),
    content: z.string(),
    content_blocks: z.custom<PiContentBlock[]>().optional(),
  })),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: PiDoc): FormData {
  return {
    brand_id: item?.brand_id != null ? String(item.brand_id) : "",
    country_code: item?.country_code ?? "",
    version: item?.version ?? "",
    effective_date: item?.effective_date ?? "",
    source_url: item?.source_url ?? "",
    status: item?.status ?? "active",
    sections: (item?.sections ?? []).map((s) => ({
      id: s.id,
      section_name: s.section_name ?? "",
      section_code: s.section_code ?? "",
      content: s.content ?? "",
      content_blocks: Array.isArray(s.content_blocks) ? s.content_blocks : undefined,
    })),
  };
}

function findMatchingPiJob(jobs: Job[], doc: PiDoc): Job | undefined {
  return jobs.find((j) => {
    const refs = j.input_manifest?.references ?? [];
    return refs.some(
      (r) =>
        r.pi_document_id === doc.id &&
        (!doc.file_name || !r.pi_file_name || r.pi_file_name === doc.file_name),
    );
  });
}

function buildInlineImportPayload(
  state: InlinePiExtractionState,
  piDocId: number,
  selectedRows: InlinePiRow[],
) {
  const anyEdited = selectedRows.some((r) => r.edited);
  if (!anyEdited) {
    return importBody(state.proposal!, state.rows, state.resultSha256!, piDocId);
  }
  return {
    result_sha256: state.resultSha256!,
    result_path: state.proposal!.path,
    confirm_count: selectedRows.length,
    pi_document_id: piDocId,
    source_indices: selectedRows.map((r) => r.index),
    reviewed_edits: true,
    sections: selectedRows.map((r) => ({
      section_name: r.title.trim(),
      section_code: r.code.trim() || null,
      content: r.text,
      content_blocks: r.blocks,
    })),
  };
}

export default function PiDocuments() {
  const { confirm, dialog } = useConfirm();
  const { user, userType } = useAuth();
  const isTenantAdmin =
    userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  // CMS-119: PI create/edit is medical-only (non-promotional content access).
  // Null scope = unrestricted (admin / both). Promotional-only users can view
  // the library but cannot create or maintain PI documents.
  const scope = user?.content_type_scope;
  const canManagePi =
    userType === "admin"
    || isTenantAdmin
    || scope == null
    || scope.includes("non_promotional");
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<PiDoc | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  // CMS-80: PDF attachment, held separately from react-hook-form state since
  // it uploads via its own multipart request after the JSON create/update.
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // One action chooses the mapped workflow or the built-in proposal dialog.
  const { toast } = useToast();
  const [fromPdfOpen, setFromPdfOpen] = useState(false);
  const piAgent = useFeatureAgent("pi_extraction");
  const [inlinePi, setInlinePi] = useState<InlinePiExtractionState>(IDLE_INLINE_PI_STATE);
  const inlinePollRef = useRef<number | null>(null);
  const inlineRunTokenRef = useRef(0);
  const [checkingExtraction, setCheckingExtraction] = useState(false);

  const canQueryPiJobs = Boolean(user?.agent_capabilities?.run || user?.agent_capabilities?.manage);
  const piJobsQ = useQuery({
    queryKey: ["pi-documents", "agent-jobs"],
    queryFn: ({ signal }) =>
      agentApi.jobs({ feature_key: "pi_extraction", limit: 50, offset: 0 }, signal),
    enabled: canQueryPiJobs,
    refetchInterval: (q) => {
      const jobs = q.state.data?.jobs ?? [];
      return jobs.some((j) => !terminalStatuses.has(j.status)) ? 3000 : false;
    },
  });
  const piJobs = piJobsQ.data?.jobs ?? [];

  function stopInlinePolling() {
    if (inlinePollRef.current !== null) {
      window.clearTimeout(inlinePollRef.current);
      inlinePollRef.current = null;
    }
  }

  function resetInlinePi() {
    inlineRunTokenRef.current += 1;
    stopInlinePolling();
    setInlinePi(IDLE_INLINE_PI_STATE);
  }

  useEffect(() => () => stopInlinePolling(), []);

  async function loadCompletedPiResult(
    jobId: string,
    fileName: string | null,
    token: number,
  ) {
    const { result } = await agentApi.result(jobId);
    if (inlineRunTokenRef.current !== token) return;
    if (!result || result.outcome !== "COMPLETED" || !result.result_sha256) {
      setInlinePi((prev) => ({
        ...prev,
        phase: "error",
        error: "Extraction completed, but no verified result is available.",
      }));
      return;
    }
    const proposal = findProposals(result.result_payload).find((p) => p.kind === "pi-sections");
    if (!proposal || !piProposalReviewable(proposal.value)) {
      setInlinePi((prev) => ({
        ...prev,
        phase: "error",
        error: "The extracted result is not eligible for review import. Check the bound PI workflow.",
      }));
      return;
    }
    const existingNames = new Set(
      form.getValues("sections")
        .map((s) => s.section_name.trim().toLowerCase())
        .filter(Boolean),
    );
    setInlinePi({
      phase: "ready",
      jobId,
      statusLabel: null,
      error: null,
      proposal,
      resultSha256: result.result_sha256,
      rows: buildInlinePiRows(proposal, existingNames),
      fileName,
    });
  }

  function attachInlinePolling(jobId: string, fileName: string | null, token: number) {
    const poll = async () => {
      if (inlineRunTokenRef.current !== token) return;
      try {
        const { job: current } = await agentApi.job(jobId);
        if (inlineRunTokenRef.current !== token) return;
        if (!terminalStatuses.has(current.status)) {
          setInlinePi((prev) => ({ ...prev, phase: "running", jobId, statusLabel: current.status }));
          inlinePollRef.current = window.setTimeout(() => { void poll(); }, 1500);
          return;
        }
        void qc.invalidateQueries({ queryKey: ["pi-documents", "agent-jobs"] });
        if (!isJobCompleted(current.status)) {
          setInlinePi((prev) => ({
            ...prev,
            phase: "error",
            jobId,
            error: current.error_message || `Extraction ended with status ${current.status}.`,
          }));
          return;
        }
        await loadCompletedPiResult(jobId, fileName, token);
      } catch (err) {
        if (inlineRunTokenRef.current !== token) return;
        setInlinePi((prev) => ({
          ...prev,
          phase: "error",
          jobId,
          error: err instanceof Error ? err.message : "Could not load extraction progress.",
        }));
      }
    };
    inlinePollRef.current = window.setTimeout(() => { void poll(); }, 500);
  }

  async function recoverInlinePiJob(piDoc: PiDoc) {
    if (!canQueryPiJobs || !piDoc.file_name) return;
    resetInlinePi();
    const token = inlineRunTokenRef.current;
    try {
      const { jobs } = await agentApi.jobs({ feature_key: "pi_extraction", limit: 50, offset: 0 });
      if (inlineRunTokenRef.current !== token) return;
      const match = findMatchingPiJob(jobs, piDoc);
      if (!match) return;
      if (!terminalStatuses.has(match.status)) {
        setInlinePi({
          ...IDLE_INLINE_PI_STATE,
          phase: "running",
          jobId: match.id,
          statusLabel: match.status,
          fileName: piDoc.file_name,
        });
        attachInlinePolling(match.id, piDoc.file_name, token);
        return;
      }
      if (isJobCompleted(match.status) && match.import_status === "pending") {
        setInlinePi({
          ...IDLE_INLINE_PI_STATE,
          phase: "starting",
          jobId: match.id,
          fileName: piDoc.file_name,
        });
        await loadCompletedPiResult(match.id, piDoc.file_name, token);
      }
    } catch {
      // Recovery is best-effort; user can still click Create from PDF manually.
    }
  }

  async function startInlineAgentExtraction(piDoc: PiDoc, forceNew = false) {
    // Prevent duplicate active jobs for the same PI document & attachment.
    if (!forceNew && canQueryPiJobs && piDoc.file_name) {
      try {
        const { jobs } = await agentApi.jobs({ feature_key: "pi_extraction", limit: 50, offset: 0 });
        const active = findMatchingPiJob(
          jobs.filter((j) => !terminalStatuses.has(j.status)),
          piDoc,
        );
        if (active) {
          resetInlinePi();
          const token = inlineRunTokenRef.current;
          setInlinePi({
            ...IDLE_INLINE_PI_STATE,
            phase: "running",
            jobId: active.id,
            statusLabel: active.status,
            fileName: piDoc.file_name,
          });
          attachInlinePolling(active.id, piDoc.file_name, token);
          return;
        }
      } catch {
        // Proceed to submit below; backend idempotency still protects against duplicates.
      }
    }
    resetInlinePi();
    const token = inlineRunTokenRef.current;
    setInlinePi({
      ...IDLE_INLINE_PI_STATE,
      phase: "starting",
      fileName: piDoc.file_name,
    });
    try {
      const { job } = await studioApi.run({
        feature_key: "pi_extraction",
        inputs: { file: { pi_document_id: piDoc.id } },
        idempotency_key: crypto.randomUUID(),
      });
      if (inlineRunTokenRef.current !== token) return;
      void qc.invalidateQueries({ queryKey: ["pi-documents", "agent-jobs"] });
      setInlinePi((prev) => ({
        ...prev,
        phase: "running",
        jobId: job.id,
        statusLabel: job.status,
      }));
      attachInlinePolling(job.id, piDoc.file_name, token);
    } catch (err) {
      if (inlineRunTokenRef.current !== token) return;
      setInlinePi({
        ...IDLE_INLINE_PI_STATE,
        phase: "error",
        error: err instanceof Error ? err.message : "Could not start PI extraction.",
      });
    }
  }
  // CMS-80: ?highlight=<id> deep-link from a claim's PI reference/substantiation
  // in the asset viewer -- scroll to and briefly flash the matching row.
  // Captured once into state (not re-derived from searchParams) so it
  // survives the URL cleanup below regardless of render order.
  const [searchParams, setSearchParams] = useSearchParams();
  const [highlightId] = useState<number | null>(() => Number(searchParams.get("highlight")) || null);
  const [flashId, setFlashId] = useState<number | null>(highlightId);
  // Strip the param once captured so back/forward navigation isn't sticky.
  useEffect(() => {
    if (searchParams.has("highlight")) {
      const next = new URLSearchParams(searchParams);
      next.delete("highlight");
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // CMS-163: search + sort + pagination are applied server-side (SQL
  // WHERE/ORDER BY/LIMIT), mirroring GET /api/documents. The one exception
  // is a highlight deep-link: the target row could be on any page, so that
  // load fetches the full matching set (unpaginated) to guarantee it's
  // present, then behaves like a normal paginated list again once the
  // highlight is consumed.
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);
  const [sortKey, setSortKey] = useState("brand_name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  function toggleSort(key: string) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  }
  const PAGE_SIZE_KEY = "pi-documents.pageSize";
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
    return PAGE_SIZE_OPTIONS.includes(saved) ? saved : 25;
  });
  useEffect(() => {
    try { window.localStorage.setItem(PAGE_SIZE_KEY, String(pageSize)); } catch { /* ignore */ }
  }, [pageSize]);
  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, sortKey, sortDir]);

  const fetchAll = highlightId != null;
  const { data, isLoading } = useQuery({
    queryKey: ["pi-documents", "list", debouncedSearch, sortKey, sortDir, fetchAll ? "all" : page, pageSize],
    queryFn: () => {
      const params = new URLSearchParams();
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
      params.set("sort", sortKey);
      params.set("dir", sortDir);
      if (!fetchAll) {
        params.set("page", String(page));
        params.set("per_page", String(pageSize));
      }
      return apiFetch<PiDoc[] | PiDocsPage>(`/api/admin/reference/pi-documents?${params}`);
    },
  });
  const docs: PiDoc[] = Array.isArray(data) ? data : (data?.pi_documents ?? []);
  const totalItems = Array.isArray(data) ? data.length : (data?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const { data: brands = [] } = useQuery({
    queryKey: ["brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });
  const { data: countries = [] } = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  // keyName must NOT be "id" — that field holds the DB pi_sections.id.
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "sections",
    keyName: "_key",
  });

  useEffect(() => {
    if (open) {
      form.reset(toForm(editing ?? undefined));
      setServerError(null);
      setPendingFile(null);
      if (editing) {
        void recoverInlinePiJob(editing);
      } else {
        resetInlinePi();
      }
    } else {
      // Closing Edit PI Document stops local polling only; backend jobs continue.
      resetInlinePi();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  // CMS-80: once the highlighted PI has loaded, scroll to it and fade the
  // flash after a few seconds -- same timing as the claim-anchor highlight
  // in AssetPreviewModal.tsx.
  useEffect(() => {
    if (!highlightId || docs.length === 0) return;
    // Re-arm on every highlightId change (not just first mount) -- covers
    // clicking a second PI link while already on this page, where the
    // component doesn't remount and the initial useState wouldn't re-fire.
    setFlashId(highlightId);
    document.getElementById(`pi-row-${highlightId}`)?.scrollIntoView({ behavior: "auto", block: "center" });
    const t = setTimeout(() => setFlashId(null), 3000);
    return () => clearTimeout(t);
  }, [highlightId, docs.length]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["pi-documents"] });

  const saveMutation = useMutation({
    mutationFn: async (data: FormData) => {
      const selectedInline =
        inlinePi.phase === "ready"
          ? inlinePi.rows.filter((r) => r.selected && !r.alreadyExists)
          : [];
      let importedSummary: string | null = null;
      let createdSections: ImportedSection[] = [];
      if (
        editing &&
        selectedInline.length > 0 &&
        inlinePi.jobId &&
        inlinePi.proposal &&
        inlinePi.resultSha256
      ) {
        const importRes = await agentApi.import(
          inlinePi.jobId,
          "pi-sections",
          buildInlineImportPayload(inlinePi, editing.id, selectedInline),
        );
        createdSections = (importRes.created ?? []) as ImportedSection[];
        importedSummary = importOutcome(importRes);
        if (!form.formState.isDirty && !pendingFile) {
          return { doc: editing, importedSummary };
        }
      }
      const existingPayload = data.sections.map((s, i) => ({
        id: s.id,
        section_name: s.section_name.trim(),
        section_code: s.section_code?.trim() || null,
        content: s.content,
        ...(s.content_blocks !== undefined ? { content_blocks: s.content_blocks } : {}),
        ordinal: i,
      }));
      const appendedPayload = createdSections.map((c, idx) => ({
        id: c.id,
        section_name: c.section_name,
        section_code: c.section_code ?? null,
        content: c.content ?? "",
        ordinal: existingPayload.length + idx,
      }));
      const payload = {
        brand_id: data.brand_id ? parseInt(data.brand_id, 10) : null,
        country_code: data.country_code || null,
        version: data.version,
        effective_date: data.effective_date || null,
        source_url: data.source_url || null,
        status: data.status,
        sections: [...existingPayload, ...appendedPayload],
      };
      const doc = editing
        ? await apiPut<PiDoc>(`/api/admin/reference/pi-documents/${editing.id}`, payload)
        : await apiPost<PiDoc>("/api/admin/reference/pi-documents", payload);
      // CMS-80: upload the attached PDF (if any) right after create/update,
      // now that we have an id either way.
      if (pendingFile) {
        const fd = new FormData();
        fd.append("file", pendingFile);
        const res = await fetch(`/api/admin/reference/pi-documents/${doc.id}/attachment`, {
          method: "POST", credentials: "include", body: fd,
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
          throw new Error(err?.error ?? `HTTP ${res.status}`);
        }
      }
      return { doc, importedSummary };
    },
    onSuccess: (res) => {
      if (res?.importedSummary) {
        toast({ title: "PI sections saved", description: res.importedSummary });
      }
      invalidate();
      resetInlinePi();
      setOpen(false);
      setPendingFile(null);
    },
    onError: (e: Error & { payload?: { detail?: string; error?: string } }) => {
      const detail = e.payload?.detail;
      const code = e.payload?.error ?? e.message;
      if (code === "content_type_not_permitted") {
        setServerError(detail ?? "Only medical users can create or edit PI documents.");
        return;
      }
      if (code === "duplicate_section_name") {
        setServerError(detail ?? "Each section name must be unique within this PI document.");
        return;
      }
      if (code === "pi_section_in_use") {
        setServerError(detail ?? "A section linked to claims cannot be removed.");
        return;
      }
      setServerError(detail ?? e.message);
    },
  });

  const removeAttachmentMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/pi-documents/${id}/attachment`),
    onSuccess: () => {
      invalidate();
      setEditing((e) => (e ? { ...e, file_name: null, file_size: null } : e));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/pi-documents/${id}`),
    onSuccess: invalidate,
  });

  const hasActiveFilter = debouncedSearch.trim() !== "";
  const emptyMsg = isLoading
    ? "Loading…"
    : totalItems > 0
      ? ""
      : hasActiveFilter
        ? "No matching PI documents."
        : "No PI documents yet.";
  const colSpan = canManagePi ? 7 : 6;

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">PI Documents</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Prescribing information document library</p>
        </div>
        {canManagePi && (
          <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
            <Plus className="h-4 w-4" /> New PI Document
          </Button>
        )}
      </div>

      <div className="mb-3">
        <ReferenceSearch value={search} onChange={setSearch} placeholder="Search brand, country, version, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Brand" columnKey="brand_name" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortableHead label="Country" columnKey="country_code" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortableHead label="Version" columnKey="version" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortableHead label="Effective Date" columnKey="effective_date" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <TableHead>Sections</TableHead>
              <SortableHead label="Status" columnKey="status" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              {canManagePi && <TableHead className="w-24" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={colSpan} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : docs.map((d) => (
              <TableRow
                key={d.id}
                id={`pi-row-${d.id}`}
                className={cn(flashId === d.id && "bg-emerald-50 transition-colors duration-1000")}
              >
                <TableCell className="font-medium">{d.brand_name ?? "-"}</TableCell>
                <TableCell className="font-mono text-xs">{d.country_code ?? "-"}</TableCell>
                <TableCell>{d.version}</TableCell>
                <TableCell>{fmtDate(d.effective_date)}</TableCell>
                <TableCell className="text-muted-foreground text-sm">{d.sections?.length ?? 0}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={d.status === "active" ? "default" : "secondary"}>{d.status}</Badge>
                    {(() => {
                      const job = findMatchingPiJob(piJobs, d);
                      if (!job) return null;
                      if (!terminalStatuses.has(job.status)) {
                        return (
                          <Badge variant="outline" className="gap-1 border-blue-300 bg-blue-50 text-[10px] text-blue-800">
                            <Loader2 className="h-2.5 w-2.5 animate-spin" /> Extracting…
                          </Badge>
                        );
                      }
                      if (isJobCompleted(job.status) && job.import_status === "pending") {
                        return (
                          <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-[10px] text-emerald-800">
                            Ready for review
                          </Badge>
                        );
                      }
                      return null;
                    })()}
                    {d.file_name && (
                      <a
                        href={`/api/admin/reference/pi-documents/${d.id}/file`}
                        target="_blank" rel="noreferrer"
                        className="text-muted-foreground hover:text-primary"
                        title={d.file_name}
                      >
                        <Paperclip className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                </TableCell>
                {canManagePi && (
                  <TableCell>
                    <div className="flex items-center gap-1 justify-end">
                      <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Edit PI document" onClick={() => { setEditing(d); setOpen(true); }}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                        onClick={async () => {
                          if (await confirm({ title: `Delete PI v${d.version}?`, confirmLabel: "Delete" })) {
                            deleteMutation.mutate(d.id);
                          }
                        }}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!fetchAll && (
          <PaginationBar
            page={page}
            totalPages={totalPages}
            pageSize={pageSize}
            totalItems={totalItems}
            onPage={setPage}
            onPageSize={setPageSize}
            noun="PI document"
            testIdPrefix="pi-documents"
          />
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit PI Document" : "New PI Document"}</DialogTitle>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <FormField control={form.control} name="brand_id" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Brand</FormLabel>
                      <FormControl>
                        <SearchableSelect
                          value={String(field.value ?? "")}
                          onChange={field.onChange}
                          options={activeOnly(brands, field.value as string | number | null | undefined).map((b) => ({ value: String(b.id), label: b.name }))}
                          placeholder="- No brand -"
                          searchPlaceholder="Search brand…"
                          emptyLabel="No brands found."
                          noneLabel="- No brand -"
                          testId="select-pi-brand"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                )} />
                <FormField control={form.control} name="country_code" render={({ field }) => {
                  const selected = (field.value ?? "").toUpperCase();
                  const inRegistry = countries.some(
                    (c) => c.country_code.toUpperCase() === selected,
                  );
                  const countryOptions = [
                    ...(selected && !inRegistry
                      ? [{ value: selected, label: `${selected} (not in registry)` }]
                      : []),
                    ...countries.map((c) => {
                      const code = c.country_code.toUpperCase();
                      const name = c.country_name ? toAsciiCountryName(c.country_name) : "";
                      return {
                        value: code,
                        label: [code, name].filter(Boolean).join(" — ") + (c.is_home ? " (home)" : ""),
                        keywords: `${name} ${c.is_home ? "home" : ""}`,
                      };
                    }),
                  ];
                  return (
                    <FormItem>
                      <FormLabel>Country Code</FormLabel>
                      <FormControl>
                        <SearchableSelect
                          value={selected}
                          onChange={field.onChange}
                          options={countryOptions}
                          placeholder="Select country"
                          searchPlaceholder="Search country…"
                          emptyLabel="No countries found."
                          noneLabel="- No country -"
                          testId="select-pi-country"
                        />
                      </FormControl>
                      {countries.length === 0 && (
                        <p className="text-xs text-muted-foreground">
                          No countries in the registry yet. Add countries under Reference Data → Countries first.
                        </p>
                      )}
                      <FormMessage />
                    </FormItem>
                  );
                }} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FormField control={form.control} name="version" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Version <span className="text-destructive">*</span></FormLabel>
                    <FormControl><Input placeholder="e.g. 1.0" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="effective_date" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Effective Date</FormLabel>
                    <FormControl><Input type="date" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <FormField control={form.control} name="source_url" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Source URL</FormLabel>
                    <FormControl><Input placeholder="https://…" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="status" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Status</FormLabel>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl><SelectTrigger><SelectValue /></SelectTrigger></FormControl>
                      <SelectContent>
                        <SelectItem value="active">Active</SelectItem>
                        <SelectItem value="superseded">Superseded</SelectItem>
                        <SelectItem value="withdrawn">Withdrawn</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>

              {/* CMS-80: attach a PDF on create or edit. */}
              <div>
                <label className="text-sm font-medium leading-none">Attachment</label>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  onChange={(e) => setPendingFile(e.target.files?.[0] ?? null)}
                />
                <div className="mt-2 flex items-center gap-2 border border-dashed border-border rounded-md p-3">
                  {pendingFile ? (
                    <>
                      <FileText className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <span className="text-sm flex-1 truncate">{pendingFile.name}</span>
                      <span className="text-xs text-muted-foreground">{humanizeBytes(pendingFile.size)}</span>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setPendingFile(null)}>
                        Cancel
                      </Button>
                    </>
                  ) : editing?.file_name ? (
                    <>
                      <Paperclip className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <a
                        href={`/api/admin/reference/pi-documents/${editing.id}/file`}
                        target="_blank" rel="noreferrer"
                        className="text-sm flex-1 truncate text-primary hover:underline"
                      >
                        {editing.file_name}
                      </a>
                      {editing.file_size != null && (
                        <span className="text-xs text-muted-foreground">{humanizeBytes(editing.file_size)}</span>
                      )}
                      <Button type="button" size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                        Replace
                      </Button>
                      <Button
                        type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive"
                        disabled={removeAttachmentMutation.isPending}
                        onClick={() => editing && removeAttachmentMutation.mutate(editing.id)}
                      >
                        Remove
                      </Button>
                    </>
                  ) : (
                    <>
                      <Upload className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                      <span className="text-sm text-muted-foreground flex-1">No PDF attached.</span>
                      <Button type="button" size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                        Attach PDF
                      </Button>
                    </>
                  )}
                </div>
              </div>

              {/* Sections */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-sm font-medium leading-none">Sections</label>
                  <div className="flex items-center gap-2">
                    {editing?.file_name && !pendingFile && (
                      <Button type="button" size="sm" variant="outline" className="h-7 gap-1 text-xs"
                        data-testid="btn-pi-sections-from-pdf"
                        disabled={checkingExtraction || inlinePi.phase === "starting" || inlinePi.phase === "running"}
                        onClick={async () => {
                          setServerError(null);
                          setCheckingExtraction(true);
                          try {
                            let readiness: { mode: "legacy" } | { mode: "agent"; feature: FeatureIntegration };
                            try {
                              readiness = await apiFetch<typeof readiness>(`/api/admin/reference/pi-documents/${editing.id}/extraction-readiness`);
                            } catch (error) {
                              const missingRoute = error as { status?: number; code?: string };
                              if (missingRoute.status !== 404 || !["request_failed", "not_found"].includes(missingRoute.code ?? "")) throw error;
                              // A preflight-less CMS build can still resolve the existing feature route.
                              const feature = await piAgent.refresh();
                              if (feature?.binding && !feature.active) {
                                const messages: Record<string, string> = {
                                  joint_acceptance_required: "This CMS has a saved PI mapping, but mapped Agent execution is disabled here. Ask the CMS operator to use an approved Agent runtime.",
                                  runtime_not_configured: "PI Agent execution requires request and response queues and a region. Check AI Playground Operations.",
                                  incompatible_agent: "The mapped version is incompatible with PI extraction. Select a compatible published version in Integration.",
                                  mapped_version_unavailable: "The mapped PI Agent or published version is unavailable. Check Integration.",
                                };
                                throw new Error(messages[feature.reason] ?? "The PI mapping is unavailable. Check the published version in Integration.");
                              }
                              if (feature?.readiness_issues?.length) throw new Error(feature.readiness_issues.join(" "));
                              if (feature?.binding && editing.storage_provider && editing.storage_provider !== "s3")
                                throw new Error("This PI PDF is stored locally. Use an attachment saved in approved, versioned S3 storage.");
                              readiness = feature?.binding ? { mode: "agent", feature } : { mode: "legacy" };
                            }
                            if (readiness.mode === "legacy") {
                              setFromPdfOpen(true);
                              return;
                            }
                            if (form.formState.isDirty && !(await confirm({
                              title: "Extract sections from the saved PDF?",
                              description: "Extraction runs on the currently saved PI document. Unsaved metadata edits can still be saved afterwards.",
                              confirmLabel: "Extract sections",
                            }))) return;
                            void startInlineAgentExtraction(editing);
                          } catch (cause) {
                            const code = (cause as { code?: string })?.code;
                            setServerError(code === "forbidden" ? "You need Agent execution permission to run the mapped PI workflow."
                              : !code || code === "request_failed" || code === "server_error"
                                ? (cause instanceof Error && !code && !(cause instanceof TypeError)
                                  ? cause.message : "Could not check PI extraction. Click Create from PDF to retry.")
                                : cause instanceof Error ? cause.message : "Could not check PI extraction. Click Create from PDF to retry.");
                          } finally { setCheckingExtraction(false); }
                        }}>
                        <FileText className="h-3.5 w-3.5" /> Create from PDF
                      </Button>
                    )}
                    <Button type="button" size="sm" variant="outline" className="h-7 gap-1 text-xs"
                      onClick={() => append({ section_name: "", section_code: "", content: "" })}>
                      <PlusCircle className="h-3.5 w-3.5" /> Add Section
                    </Button>
                  </div>
                </div>
                <PiAgentSectionsInline
                  state={inlinePi}
                  onChangeRows={(updater) =>
                    setInlinePi((prev) => ({ ...prev, rows: updater(prev.rows) }))
                  }
                  onCancel={() => {
                    const activeJobId = inlinePi.jobId;
                    resetInlinePi();
                    if (activeJobId) void agentApi.cancel(activeJobId).catch(() => undefined);
                  }}
                  onRetry={() => {
                    if (editing) void startInlineAgentExtraction(editing, true);
                  }}
                  onDismiss={() => resetInlinePi()}
                />
                <div className="space-y-3">
                  {fields.length === 0 && inlinePi.phase === "idle" && (
                    <p className="text-xs text-muted-foreground border border-dashed border-border rounded-md p-3 text-center">
                      No sections yet. Click "Add Section" to begin.
                    </p>
                  )}
                  {fields.map((field, index) => {
                    const savedBlocks = form.watch(`sections.${index}.content_blocks`);
                    const hasTables = Array.isArray(savedBlocks) && savedBlocks.some((b) => b.kind === "table");
                    return (
                      <div key={field._key} className="min-w-0 overflow-hidden border border-border rounded-md p-3 space-y-2">
                        <div className="flex items-center gap-2">
                          <FormField control={form.control} name={`sections.${index}.section_name`} render={({ field }) => (
                            <FormItem className="flex-1">
                              <FormControl><Input placeholder="Section name" className="h-8 text-sm" {...field} /></FormControl>
                              <FormMessage />
                            </FormItem>
                          )} />
                          <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground hover:text-destructive flex-shrink-0"
                            onClick={() => remove(index)}>
                            <XCircle className="h-4 w-4" />
                          </Button>
                        </div>
                        {hasTables && savedBlocks ? (
                          <div className="space-y-2">
                            {savedBlocks.map((block, bIdx) =>
                              block.kind === "table" ? (
                                <PiTableEditor
                                  key={`saved-tbl-${bIdx}`}
                                  table={block.table}
                                  onChange={(nextTable) => {
                                    const nextBlocks = savedBlocks.map((b, i) =>
                                      i === bIdx ? { kind: "table" as const, table: nextTable } : b,
                                    );
                                    form.setValue(`sections.${index}.content_blocks`, nextBlocks, { shouldDirty: true });
                                  }}
                                  onRemoveTable={() => {
                                    const nextBlocks = savedBlocks.filter((_, i) => i !== bIdx);
                                    form.setValue(`sections.${index}.content_blocks`, nextBlocks, { shouldDirty: true });
                                  }}
                                />
                              ) : (
                                <Textarea
                                  key={`saved-txt-${bIdx}`}
                                  className="text-sm min-h-[70px] resize-y"
                                  value={block.content}
                                  onChange={(e) => {
                                    const nextBlocks = savedBlocks.map((b, i) =>
                                      i === bIdx ? { kind: "text" as const, content: e.target.value } : b,
                                    );
                                    form.setValue(`sections.${index}.content_blocks`, nextBlocks, { shouldDirty: true });
                                  }}
                                />
                              ),
                            )}
                          </div>
                        ) : (
                          <FormField control={form.control} name={`sections.${index}.content`} render={({ field }) => (
                            <FormItem>
                              <FormControl><Textarea placeholder="Section content…" className="text-sm min-h-[80px] resize-y" {...field} /></FormControl>
                              <FormMessage />
                            </FormItem>
                          )} />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {serverError && <p className="text-xs text-destructive">{serverError}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                <Button type="submit" disabled={!form.formState.isValid || saveMutation.isPending}>
                  {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
      {dialog}
      {editing && (
        <PiSectionsFromPdfDialog
          open={fromPdfOpen}
          onOpenChange={setFromPdfOpen}
          piDocId={editing.id}
          version={editing.version}
          onImported={(created: ImportedSection[]) => {
            // They are already saved. Add them to the form WITH their ids so a
            // later Save updates them in place instead of duplicating them.
            created.forEach((c) => append({ id: c.id, section_name: c.section_name, section_code: c.section_code ?? "", content: c.content ?? "" }));
            invalidate();
          }}
        />
      )}
    </div>
  );
}
