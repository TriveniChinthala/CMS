import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { HUB_API, HUB_KEY, localTime, timeAgo, type ChangeRow, type LastImport } from "@/lib/master-data-hub";

// The last 20 changes to master data, from the audit log, newest first, filterable by type. Read-only.

interface ChangesResponse {
  rows: ChangeRow[];
  last_import: LastImport | null;
  types: Array<{ key: string; label: string }>;
}

const ACTION_STYLE: Record<string, string> = {
  Created: "bg-emerald-50 text-emerald-700 border-emerald-200",
  Updated: "bg-sky-50 text-sky-700 border-sky-200",
  Deleted: "bg-red-50 text-red-700 border-red-200",
  Activated: "bg-emerald-50 text-emerald-700 border-emerald-200",
  Deactivated: "bg-amber-50 text-amber-700 border-amber-200",
  Imported: "bg-violet-50 text-violet-700 border-violet-200",
};

/** The query of the changes list; the last import shown beside it comes from the same answer. */
export function useChanges(type: string) {
  return useQuery({
    queryKey: [HUB_KEY, "changes", type],
    queryFn: () => apiFetch<ChangesResponse>(`${HUB_API}/changes${type ? `?type=${encodeURIComponent(type)}` : ""}`),
  });
}

export function RecentChanges() {
  const [type, setType] = useState("");
  const q = useChanges(type);
  const rows = q.data?.rows ?? [];
  return (
    <section className="rounded-md border border-border bg-card" data-testid="recent-changes" aria-labelledby="changes-title">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <h2 id="changes-title" className="text-sm font-semibold">Recent changes</h2>
        <Select value={type || "all"} onValueChange={(v) => setType(v === "all" ? "" : v)}>
          <SelectTrigger className="h-8 w-52 text-xs" aria-label="Filter changes by type"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {(q.data?.types ?? []).map((t) => <SelectItem key={t.key} value={t.key}>{t.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {q.isLoading && <div className="p-6 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>}
      {q.error && <p className="p-4 text-sm text-destructive">Could not load the changes: {(q.error as Error).message}</p>}
      {q.data && rows.length === 0 && (
        <p className="p-6 text-center text-sm text-muted-foreground">No changes recorded{type ? " for this type" : ""} yet.</p>
      )}
      {rows.length > 0 && (
        <div className="max-h-[28rem] overflow-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Change</TableHead>
                <TableHead>Record</TableHead>
                <TableHead>By</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground" title={localTime(r.at)}>{timeAgo(r.at)}</TableCell>
                  <TableCell className="text-xs">{r.type_label}</TableCell>
                  <TableCell><span className={`rounded border px-1.5 py-0 text-[10px] font-medium leading-4 ${ACTION_STYLE[r.action] ?? ""}`}>{r.action}</span></TableCell>
                  <TableCell className="text-sm">
                    {r.label ?? <span className="text-muted-foreground">{r.record_id != null ? `#${r.record_id}` : "-"}</span>}
                    {r.label && r.record_id != null && <span className="ml-1.5 text-xs text-muted-foreground">#{r.record_id}</span>}
                  </TableCell>
                  <TableCell className="text-xs">{r.actor}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
        The last 20 changes, from the audit log. <Badge variant="outline" className="ml-1 text-[10px]">read-only</Badge>
      </p>
    </section>
  );
}
