import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ScrollText, Search, Download, AlertCircle, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { PAGE_SIZE_OPTIONS } from "@/components/PaginationBar";
import { apiFetch } from "@/lib/api";
import { cn, formatAuditTimestamp } from "@/lib/utils";

export interface LogListResponse {
  rows: Record<string, unknown>[];
  next_before_id: number | null;
  fields?: string[];
}

function friendlyAction(action: unknown): string {
  if (typeof action !== "string" || !action) return "—";
  if (action.startsWith("document.workflow.")) {
    const kind = action.slice("document.workflow.".length).replace(/_/g, " ");
    if (kind === "forward") return "Forward / send to review";
    if (kind === "send back") return "Send back";
    if (kind === "re open") return "Re-open";
    if (kind === "restart") return "Restart approval";
    return `Workflow: ${kind}`;
  }
  const labels: Record<string, string> = {
    "document.create": "Create document",
    "document.comment": "Comment",
    "document.claim_link": "Link claim",
    "document.claim_unlink": "Unlink claim",
    "document.data_edit": "Edit document data",
    "document.division_change": "Change division",
    "document.disable": "Disable document",
    "document.enable": "Enable document",
    "annotation.create": "Add annotation",
    "annotation.update": "Update annotation",
    "annotation.delete": "Delete annotation",
    "annotation.resolve": "Resolve annotation",
    "asset.upload": "Upload file",
    "asset.delete": "Delete file",
    "asset.download": "Download file",
  };
  return labels[action] ?? action;
}

function fmt(v: unknown, key?: string): string {
  if (v == null || v === "") return "—";
  if (typeof v === "object") {
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  const s = String(v);
  if (key === "file_size" && typeof v === "number") return `${v.toLocaleString()} bytes`;
  if (key === "occurred_at" || key === "created_at") return formatAuditTimestamp(s);
  const t = Date.parse(s);
  if (s.length >= 19 && Number.isFinite(t) && (s.includes("T") || s.includes("-"))) {
    return new Date(t).toLocaleString();
  }
  return s;
}

function present(v: unknown): boolean {
  return v != null && v !== "";
}

/** Fill gaps for older rows that stored actor_id but not display name. */
export function displayLogRow(row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  if (!present(out.actor_display_name)) {
    out.actor_display_name = present(out.actor_username)
      ? out.actor_username
      : present(out.actor_id)
        ? `${out.actor_type ?? "user"} #${out.actor_id}`
        : null;
  }
  if (!present(out.module) && typeof out.action === "string" && out.action.includes(".")) {
    out.module = out.action.slice(0, out.action.indexOf("."));
  }
  if (!present(out.entity_label)) {
    const parts = [out.entity_type, out.entity_id].filter(present);
    out.entity_label = parts.length ? parts.join(" ") : null;
  }
  const changes = parseFieldChanges(out.field_changes);
  if (changes.length > 0) {
    out.change_summary = changes
      .map((c) => `${c.field}: ${shortVal(c.old)} → ${shortVal(c.new)}`)
      .join("; ");
    out.field_changes = changes;
  } else if (present(out.reason) && !present(out.change_summary)) {
    out.change_summary = String(out.reason);
  }
  return out;
}

function parseFieldChanges(raw: unknown): Array<{ field: string; old: unknown; new: unknown }> {
  let v: unknown = raw;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return []; }
  }
  if (!Array.isArray(v)) return [];
  return v.filter((c): c is { field: string; old: unknown; new: unknown } =>
    !!c && typeof c === "object" && typeof (c as { field?: unknown }).field === "string");
}

function shortVal(v: unknown): string {
  if (v == null || v === "") return "—";
  const s = String(v);
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

function cellClass(key: string): string {
  switch (key) {
    case "occurred_at":
      return "whitespace-nowrap";
    case "actor_display_name":
      return "whitespace-nowrap min-w-[10rem]";
    case "action":
      return "whitespace-nowrap min-w-[12rem]";
    case "module":
    case "result":
    case "severity":
    case "error_code":
      return "whitespace-nowrap";
    case "entity_label":
      return "min-w-[18rem] max-w-[32rem]";
    case "change_summary":
      return "min-w-[22rem] max-w-[40rem] whitespace-normal";
    case "reason":
      return "min-w-[16rem] max-w-[28rem] whitespace-normal";
    case "message":
      return "min-w-[22rem] max-w-[40rem] whitespace-normal";
    case "http_path":
      return "min-w-[14rem] max-w-[28rem]";
    default:
      return "min-w-[8rem]";
  }
}

function resultBadge(result: unknown) {
  const r = String(result ?? "");
  if (r === "success") return <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200">success</Badge>;
  if (r === "failed") return <Badge variant="outline" className="bg-rose-50 text-rose-700 border-rose-200">failed</Badge>;
  if (r === "error" || r === "fatal") return <Badge variant="outline" className="bg-rose-50 text-rose-700 border-rose-200">{r}</Badge>;
  if (r === "warn") return <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-200">warn</Badge>;
  return r ? <Badge variant="outline">{r}</Badge> : null;
}

async function downloadExport(url: string, format: string) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}format=${format}`, { credentials: "include" });
  if (!res.ok) throw new Error("export_failed");
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `log.${format === "xlsx" ? "xlsx" : "csv"}`;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function LogsBrowser({
  title,
  description,
  listUrl,
  exportUrl,
  canExport,
  kind,
  extraFilters,
  columns,
}: {
  title: string;
  description: string;
  listUrl: string;
  exportUrl?: string;
  canExport?: boolean;
  kind: "audit" | "error";
  extraFilters?: React.ReactNode;
  columns: Array<{ key: string; label: string }>;
}) {
  const [q, setQ] = useState("");
  const [result, setResult] = useState("all");
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [pageSize, setPageSize] = useState(50);
  const [cursors, setCursors] = useState<(number | null)[]>([null]);

  useEffect(() => {
    setCursors([null]);
  }, [q, result, pageSize, listUrl]);

  const beforeId = cursors[cursors.length - 1] ?? null;

  const qs = useMemo(() => {
    const p = new URLSearchParams();
    if (q.trim()) p.set("q", q.trim());
    if (kind === "audit" && result !== "all") p.set("result", result);
    if (kind === "error" && result !== "all") p.set("severity", result);
    p.set("limit", String(pageSize));
    if (beforeId != null) p.set("before_id", String(beforeId));
    return `?${p.toString()}`;
  }, [q, result, kind, pageSize, beforeId]);

  const exportQs = useMemo(() => {
    const p = new URLSearchParams();
    if (q.trim()) p.set("q", q.trim());
    if (kind === "audit" && result !== "all") p.set("result", result);
    if (kind === "error" && result !== "all") p.set("severity", result);
    const s = p.toString();
    return s ? `?${s}` : "";
  }, [q, result, kind]);

  const listQ = useQuery({
    queryKey: ["logs", listUrl, qs],
    queryFn: () => apiFetch<LogListResponse>(`${listUrl}${qs}`),
    placeholderData: (prev) => prev,
  });

  const rows = (listQ.data?.rows ?? []).map(displayLogRow);
  const visibleCols = columns.filter((c) => rows.length === 0 || rows.some((r) => c.key in r) || !listQ.data?.fields);
  const hasNext = listQ.data?.next_before_id != null;
  const page = cursors.length;
  const canPrev = cursors.length > 1;

  return (
    <div className="box-border flex h-full min-h-0 w-full min-w-0 flex-col gap-3 px-4 py-4">
      <header className="flex shrink-0 flex-wrap items-end justify-between gap-4 border-b border-border pb-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            {kind === "error" ? <AlertCircle className="h-6 w-6 text-rose-600" /> : <ScrollText className="h-6 w-6 text-indigo-600" />}
            {title}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">{description}</p>
        </div>
        {canExport && exportUrl && (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void downloadExport(`${exportUrl}${exportQs}`, "csv")}>
              <Download className="h-3.5 w-3.5" /> CSV
            </Button>
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void downloadExport(`${exportUrl}${exportQs}`, "xlsx")}>
              <Download className="h-3.5 w-3.5" /> Excel
            </Button>
          </div>
        )}
      </header>

      <div className="flex shrink-0 flex-wrap gap-2 items-center">
        <div className="relative w-64">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input className="pl-8" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Select value={result} onValueChange={setResult}>
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All {kind === "error" ? "severities" : "results"}</SelectItem>
            {kind === "audit" ? (
              <>
                <SelectItem value="success">Success</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
              </>
            ) : (
              <>
                <SelectItem value="error">Error</SelectItem>
                <SelectItem value="fatal">Fatal</SelectItem>
                <SelectItem value="warn">Warn</SelectItem>
              </>
            )}
          </SelectContent>
        </Select>
        {extraFilters}
      </div>

      {listQ.isLoading && rows.length === 0 && (
        <div className="flex flex-1 min-h-0 items-center justify-center text-sm text-muted-foreground">Loading…</div>
      )}
      {listQ.isError && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700 flex items-start gap-2">
          <AlertCircle className="h-4 w-4 mt-0.5" />
          {(listQ.error as Error).message === "not_found" ? "Not found." : "Failed to load logs."}
        </div>
      )}
      {listQ.data && rows.length === 0 && !listQ.isLoading && (
        <div className="flex-1 min-h-0 rounded-md border border-dashed border-border bg-muted/30 p-10 text-center text-sm text-muted-foreground">
          <Shield className="h-8 w-8 mx-auto mb-2 opacity-50" />
          {kind === "error"
            ? "No errors yet. Failed logins, 4xx/5xx responses, and crashes appear here. Opening this page is recorded in the Audit Log."
            : "No events recorded yet."}
        </div>
      )}
      {rows.length > 0 && (
        <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-md border border-border bg-card">
          <table className="w-full min-w-max caption-bottom text-sm">
            <TableHeader>
              <TableRow>
                {visibleCols.map((c) => (
                  <TableHead key={c.key} className="sticky top-0 z-10 bg-card shadow-[inset_0_-1px_0_hsl(var(--border))]">
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow
                  key={String(r.id)}
                  className="cursor-pointer"
                  onClick={() => setSelected(r)}
                >
                  {visibleCols.map((c) => (
                    <TableCell key={c.key} className={cn("text-sm align-top", cellClass(c.key))}>
                      {c.key === "result" || c.key === "severity"
                        ? resultBadge(r[c.key])
                        : c.key === "action"
                          ? friendlyAction(r[c.key])
                          : fmt(r[c.key], kind === "audit" ? c.key : undefined)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      )}

      <nav
        className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2.5"
        aria-label={`${kind === "error" ? "Error" : "Audit"} log pagination`}
      >
        <p className="text-xs text-muted-foreground">
          {rows.length === 0
            ? "No rows"
            : <>Page <span className="font-medium text-foreground">{page}</span> · {rows.length} {rows.length === 1 ? "row" : "rows"}</>}
        </p>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Per page
            <select
              className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
            >
              {PAGE_SIZE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <div className="flex items-center gap-1">
            <Button
              size="sm" variant="outline" className="h-7 px-2 text-xs"
              disabled={!canPrev || listQ.isFetching}
              onClick={() => setCursors((c) => c.slice(0, -1))}
            >
              Previous
            </Button>
            <Button
              size="sm" variant="outline" className="h-7 px-2 text-xs"
              disabled={!hasNext || listQ.isFetching}
              onClick={() => {
                const next = listQ.data?.next_before_id;
                if (next == null) return;
                setCursors((c) => [...c, next]);
              }}
            >
              Next
            </Button>
          </div>
        </div>
      </nav>

      <Dialog open={!!selected} onOpenChange={(o) => { if (!o) setSelected(null); }}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{friendlyAction(selected?.action) !== "—" ? friendlyAction(selected?.action) : String(selected?.action ?? selected?.error_code ?? "Event")}</DialogTitle>
            <DialogDescription>{fmt(selected?.occurred_at ?? selected?.created_at, kind === "audit" ? "occurred_at" : undefined)}</DialogDescription>
          </DialogHeader>
          {selected && (
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              {Object.entries(selected)
                .filter(([k, v]) =>
                  k !== "before_json" && k !== "after_json" && k !== "field_changes" && k !== "stack"
                  && v != null && v !== "")
                .map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                      {k === "mime_type" ? "File Type" : k.replace(/_/g, " ")}
                    </dt>
                    <dd className="mt-0.5 break-all">{fmt(v, kind === "audit" ? k : undefined)}</dd>
                  </div>
                ))}
            </dl>
          )}
          {Array.isArray(selected?.field_changes) && (selected.field_changes as unknown[]).length > 0 && (
            <div className="mt-4">
              <h3 className="text-sm font-semibold mb-2">Changes</h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Field</TableHead>
                    <TableHead>Old</TableHead>
                    <TableHead>New</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(selected.field_changes as Array<{ field: string; old: unknown; new: unknown }>).map((c) => (
                    <TableRow key={c.field}>
                      <TableCell className="font-mono text-xs">{c.field}</TableCell>
                      <TableCell className="text-rose-700 text-xs">{fmt(c.old)}</TableCell>
                      <TableCell className="text-emerald-700 text-xs">{fmt(c.new)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {typeof selected?.stack === "string" && selected.stack && (
            <pre className="mt-4 text-xs bg-muted p-3 rounded-md overflow-x-auto whitespace-pre-wrap">{selected.stack}</pre>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export const AUDIT_COLUMNS = [
  { key: "occurred_at", label: "Time" },
  { key: "actor_display_name", label: "User" },
  { key: "action", label: "Action" },
  { key: "module", label: "Module" },
  { key: "entity_label", label: "Entity" },
  { key: "change_summary", label: "Change" },
  { key: "reason", label: "Comment" },
  { key: "result", label: "Result" },
];

export const ERROR_COLUMNS = [
  { key: "occurred_at", label: "Time" },
  { key: "severity", label: "Severity" },
  { key: "error_code", label: "Code" },
  { key: "message", label: "Message" },
  { key: "http_path", label: "Path" },
];
