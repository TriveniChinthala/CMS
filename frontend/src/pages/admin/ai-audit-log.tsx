import { useMemo, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Search, Sparkles } from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { PaginationBar, PAGE_SIZE_OPTIONS } from "@/components/PaginationBar";

/**
 * Admin > AI Audit Log — F13.
 *
 * Follows the Audit Log / Email Log shape: filter bar, table, row-detail
 * dialog. It is NOT built on LogsBrowser, because that component is
 * cursor-paginated over a `{rows, next_before_id}` shape and this endpoint is
 * offset-paginated with a total — matching it would have meant reshaping the
 * API to fit a component rather than the other way round.
 *
 * The list deliberately shows metadata only. Prompts are fetched one row at a
 * time by the detail dialog because a system prompt here contains approved
 * claim text and PI content by design (see migration 100).
 */

interface AiAuditRow {
  id: number;
  user_id: number | null;
  user_name: string | null;
  surface: string;
  document_id: number | null;
  document_number: string | null;
  document_title: string | null;
  model_used: string;
  model_version: string | null;
  temperature: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  response_time_ms: number | null;
  status: string;
  user_accepted: boolean | null;
  resulting_document_id: number | null;
  created_at: string;
}

interface AiAuditDetail extends AiAuditRow {
  user_prompt: string | null;
  system_prompt: string | null;
  source_data_used: unknown;
  raw_response: string | null;
  parsed_response: unknown;
  max_tokens: number | null;
}

interface ListResponse {
  rows: AiAuditRow[];
  total: number;
  page: number;
  page_size: number;
}

const SURFACE_LABELS: Record<string, string> = {
  brief_generation: "Brief generation",
  brief_variants: "Brief variants",
  content_generation: "Content generation",
  localization: "Localization",
  repurposing: "Repurposing",
  taxonomy_classification: "Classification",
  meeting_minutes: "Meeting minutes",
  precheck: "Pre-check",
  review_summary: "Review summary",
  document_chat: "Document chat",
  asset_autotag: "Asset auto-tag",
  claim_suggestion: "Claim suggestion",
};

function statusChip(status: string) {
  const tone = status === "completed"
    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
    : status === "ai_unavailable"
      ? "bg-slate-50 text-slate-600 border-slate-200"
      : "bg-rose-50 text-rose-700 border-rose-200";
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${tone}`}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function AiAuditLogPage() {
  const { user } = useAuth();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");

  const [surface, setSurface] = useState("all");
  const [status, setStatus] = useState("all");
  const [documentId, setDocumentId] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<AiAuditRow | null>(null);

  const metaQ = useQuery({
    queryKey: ["ai-audit-meta"],
    queryFn: () => apiFetch<{ surfaces: string[]; model: { model: string; version: string | null; source: string } }>(
      "/api/admin/ai-audit/meta",
    ),
    enabled: isTenantAdmin,
    staleTime: Infinity,
  });

  const qs = useMemo(() => {
    const p = new URLSearchParams();
    if (surface !== "all") p.set("surface", surface);
    if (status !== "all") p.set("status", status);
    if (documentId.trim() && Number(documentId) > 0) p.set("document_id", documentId.trim());
    p.set("page", String(page));
    p.set("page_size", String(pageSize));
    return `?${p.toString()}`;
  }, [surface, status, documentId, page, pageSize]);

  const listQ = useQuery({
    queryKey: ["ai-audit", qs],
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ai-audit${qs}`),
    enabled: isTenantAdmin,
    placeholderData: (prev) => prev,
  });

  const detailQ = useQuery({
    queryKey: ["ai-audit-detail", selected?.id],
    queryFn: () => apiFetch<{ entry: AiAuditDetail }>(`/api/admin/ai-audit/${selected!.id}`),
    enabled: selected != null,
  });

  if (!isTenantAdmin) return <Navigate to="/app/tasks" replace />;

  const rows = listQ.data?.rows ?? [];
  const total = listQ.data?.total ?? 0;

  return (
    <div className="p-8">
      <div className="mb-6 flex items-start justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold">
            <Sparkles className="h-5 w-5" /> AI Audit Log
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Every interaction between this tenant's content and an AI model — the prompt, the
            grounding data, the response, the model and the token cost.
          </p>
          {metaQ.data && (
            <p className="mt-1 text-xs text-muted-foreground">
              Current model: <span className="font-mono">{metaQ.data.model.model}</span>
              {metaQ.data.model.source === "env" ? " (set by AI_MODEL)" : " (default)"}
            </p>
          )}
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-64">
          <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-8"
            placeholder="Filter by document id…"
            value={documentId}
            onChange={(e) => { setDocumentId(e.target.value.replace(/\D/g, "")); setPage(1); }}
            data-testid="input-ai-audit-document"
          />
        </div>
        <Select value={surface} onValueChange={(v) => { setSurface(v); setPage(1); }}>
          <SelectTrigger className="w-48" data-testid="select-ai-audit-surface">
            <SelectValue placeholder="All surfaces" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All surfaces</SelectItem>
            {(metaQ.data?.surfaces ?? []).map((s) => (
              <SelectItem key={s} value={s}>{SURFACE_LABELS[s] ?? s}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
          <SelectTrigger className="w-40"><SelectValue placeholder="All statuses" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="ai_unavailable">AI unavailable</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="overflow-x-auto rounded-md border border-border bg-card">
        <table className="w-full min-w-[980px] caption-bottom text-sm">
          <TableHeader>
            <TableRow>
              <TableHead className="w-40">When</TableHead>
              <TableHead className="w-40">Surface</TableHead>
              <TableHead>Document</TableHead>
              <TableHead className="w-36">User</TableHead>
              <TableHead className="w-48">Model</TableHead>
              <TableHead className="w-28">Tokens</TableHead>
              <TableHead className="w-24">Time</TableHead>
              <TableHead className="w-28">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {listQ.isLoading && (
              <TableRow><TableCell colSpan={8} className="py-8 text-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…
              </TableCell></TableRow>
            )}
            {!listQ.isLoading && rows.length === 0 && (
              <TableRow><TableCell colSpan={8} className="py-8 text-center text-sm text-muted-foreground">
                No AI interactions recorded for these filters.
              </TableCell></TableRow>
            )}
            {rows.map((r) => (
              <TableRow
                key={r.id}
                className="cursor-pointer"
                onClick={() => setSelected(r)}
                data-testid={`ai-audit-row-${r.id}`}
              >
                <TableCell className="whitespace-nowrap text-xs">{fmtTime(r.created_at)}</TableCell>
                <TableCell className="text-xs">{SURFACE_LABELS[r.surface] ?? r.surface}</TableCell>
                <TableCell className="text-xs">
                  {r.document_number ? (
                    <span>
                      <span className="font-mono">{r.document_number}</span>
                      <span className="text-muted-foreground"> — {r.document_title}</span>
                    </span>
                  ) : r.resulting_document_id ? (
                    <span className="text-muted-foreground">created #{r.resulting_document_id}</span>
                  ) : <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell className="text-xs">{r.user_name ?? "—"}</TableCell>
                <TableCell className="font-mono text-[11px]">{r.model_used}</TableCell>
                <TableCell className="text-xs">
                  {r.input_tokens != null || r.output_tokens != null
                    ? `${r.input_tokens ?? "?"} / ${r.output_tokens ?? "?"}`
                    : "—"}
                </TableCell>
                <TableCell className="text-xs">
                  {r.response_time_ms != null ? `${r.response_time_ms} ms` : "—"}
                </TableCell>
                <TableCell>{statusChip(r.status)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </table>
      </div>

      <PaginationBar
        page={page}
        totalPages={Math.max(1, Math.ceil(total / pageSize))}
        pageSize={pageSize}
        totalItems={total}
        onPage={setPage}
        onPageSize={(n) => { setPageSize(n); setPage(1); }}
        noun="interaction"
        testIdPrefix="ai-audit"
        pageSizeOptions={PAGE_SIZE_OPTIONS}
      />

      <Dialog open={selected != null} onOpenChange={(o) => { if (!o) setSelected(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>AI interaction #{selected?.id}</DialogTitle>
          </DialogHeader>
          {detailQ.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {detailQ.data && <DetailBody entry={detailQ.data.entry} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function DetailBody({ entry }: { entry: AiAuditDetail }) {
  const pairs: [string, string][] = [
    ["Surface", SURFACE_LABELS[entry.surface] ?? entry.surface],
    ["When", fmtTime(entry.created_at)],
    ["User", entry.user_name ?? "—"],
    ["Document", entry.document_number ? `${entry.document_number} — ${entry.document_title}` : "—"],
    ["Model", entry.model_used],
    ["Model version", entry.model_version ?? "—"],
    // Deliberately shown as "not set" rather than a number: no call site in
    // this system passes a temperature, so there is no configured value.
    ["Temperature", entry.temperature != null ? String(entry.temperature) : "not set"],
    ["Max tokens", entry.max_tokens != null ? String(entry.max_tokens) : "—"],
    ["Input tokens", entry.input_tokens != null ? String(entry.input_tokens) : "—"],
    ["Output tokens", entry.output_tokens != null ? String(entry.output_tokens) : "—"],
    ["Response time", entry.response_time_ms != null ? `${entry.response_time_ms} ms` : "—"],
    ["Status", entry.status],
  ];

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
        {pairs.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      {entry.resulting_document_id && (
        <Link
          to={`/app/documents/${entry.resulting_document_id}`}
          className="inline-block text-xs underline"
        >
          Open the document this produced
        </Link>
      )}

      <Section title="Grounding data supplied" body={JSON.stringify(entry.source_data_used, null, 2)} mono />
      <Section title="System prompt" body={entry.system_prompt} mono />
      <Section title="User prompt" body={entry.user_prompt} mono />
      <Section title="Raw response" body={entry.raw_response} mono />
      {entry.parsed_response != null && (
        <Section title="Parsed response" body={JSON.stringify(entry.parsed_response, null, 2)} mono />
      )}
    </div>
  );
}

function Section({ title, body, mono }: { title: string; body: string | null; mono?: boolean }) {
  if (!body) return null;
  return (
    <div>
      <p className="mb-1 text-xs font-semibold">{title}</p>
      <pre className={`max-h-64 overflow-auto rounded border bg-muted/40 p-2 text-[11px] whitespace-pre-wrap ${mono ? "font-mono" : ""}`}>
        {body}
      </pre>
    </div>
  );
}
