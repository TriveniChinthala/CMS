import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { HUB_API, HUB_KEY, type MasterDataTypeKey, type QualityCheck, type QualityRecord } from "@/lib/master-data-hub";
import { typeEntry } from "./master-data-dialogs";

// Data quality: what needs a look, computed by the server and read-only. A count opens the list of the records behind
// it; each record opens in the existing edit dialog, where it is fixed.

function Records({ check, openEdit }: { check: QualityCheck; openEdit: (type: MasterDataTypeKey, id: number) => void }) {
  const q = useQuery({
    queryKey: [HUB_KEY, "quality", check.key],
    queryFn: () => apiFetch<{ total: number; records: QualityRecord[] }>(`${HUB_API}/quality/${check.key}`),
  });
  if (q.isLoading) return <div className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…</div>;
  if (q.error) return <p className="text-sm text-destructive">Could not load: {(q.error as Error).message}</p>;
  const { total, records } = q.data!;
  return (
    <div className="space-y-2">
      {total > records.length && (
        <p className="text-xs text-muted-foreground">Showing the first {records.length} of {total}.</p>
      )}
      <div className="max-h-[55vh] overflow-auto rounded-md border border-border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Type</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>Code</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>What to look at</TableHead>
              <TableHead className="w-16" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {records.map((r) => (
              <TableRow key={`${r.type}-${r.id}-${r.detail}`}>
                <TableCell className="text-xs text-muted-foreground">{typeEntry(r.type)?.singular ?? r.type}</TableCell>
                <TableCell className="text-sm font-medium">{r.name}</TableCell>
                <TableCell className="font-mono text-xs">{r.code ?? ""}</TableCell>
                <TableCell><Badge variant={r.status === "active" ? "secondary" : "outline"} className="text-[10px]">{r.status}</Badge></TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.detail}</TableCell>
                <TableCell>
                  <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={() => openEdit(r.type, r.id)} aria-label={`Open ${r.name}`}>
                    <Pencil className="h-3 w-3" /> Open
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

export function QualityPanel({ openEdit }: { openEdit: (type: MasterDataTypeKey, id: number) => void }) {
  const [selected, setSelected] = useState<QualityCheck | null>(null);
  const q = useQuery({
    queryKey: [HUB_KEY, "quality"],
    queryFn: () => apiFetch<{ checks: QualityCheck[] }>(`${HUB_API}/quality`).then((r) => r.checks),
  });
  const checks = q.data ?? [];
  const issues = checks.reduce((n, c) => n + (c.count > 0 ? 1 : 0), 0);
  return (
    <section className="rounded-md border border-border bg-card" data-testid="quality-panel" aria-labelledby="quality-title">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 id="quality-title" className="text-sm font-semibold">Data quality</h2>
        {q.data && (
          <span className={`flex items-center gap-1 text-xs ${issues ? "text-amber-700" : "text-emerald-700"}`}>
            {issues ? <AlertTriangle className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
            {issues ? `${issues} check${issues === 1 ? "" : "s"} to look at` : "Nothing to fix"}
          </span>
        )}
      </div>
      {q.isLoading && <div className="p-6 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Checking…</div>}
      {q.error && <p className="p-4 text-sm text-destructive">Could not run the checks: {(q.error as Error).message}</p>}
      <ul className="divide-y divide-border">
        {checks.map((c) => (
          <li key={c.key}>
            <button
              type="button"
              disabled={c.count === 0}
              onClick={() => setSelected(c)}
              className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-muted/40 disabled:cursor-default disabled:hover:bg-transparent"
              data-testid={`quality-${c.key}`}
              title={c.description}
            >
              <Badge variant={c.count > 0 ? "default" : "secondary"} className={`mt-0.5 min-w-8 justify-center ${c.count > 0 ? "bg-amber-500 text-white hover:bg-amber-500" : ""}`}>{c.count}</Badge>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{c.label}</span>
                <span className="block text-xs text-muted-foreground">{c.description}</span>
              </span>
              {c.count > 0 && <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />}
            </button>
          </li>
        ))}
      </ul>
      <Dialog open={selected !== null} onOpenChange={(o) => { if (!o) setSelected(null); }}>
        <DialogContent className="w-[min(96vw,60rem)] sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>{selected?.label}</DialogTitle>
            <DialogDescription>{selected?.description}</DialogDescription>
          </DialogHeader>
          {selected && <Records check={selected} openEdit={openEdit} />}
        </DialogContent>
      </Dialog>
    </section>
  );
}
