import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  HoverCard, HoverCardContent, HoverCardTrigger,
} from "@/components/ui/hover-card";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { DivisionDialog, type Division } from "@/components/master-data/division-dialog";

function BrandCountCell({ division }: { division: Division }) {
  const count = division.brand_count ?? division.brands?.length ?? 0;
  if (count === 0) {
    return <span className="text-muted-foreground">0</span>;
  }
  const names = (division.brands ?? []).map((b) => b.name);
  return (
    <HoverCard openDelay={120} closeDelay={80}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border bg-muted/40 px-2 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          data-testid={`division-brand-count-${division.id}`}
        >
          {count}
        </button>
      </HoverCardTrigger>
      <HoverCardContent align="start" className="z-[60] w-64 p-3">
        <p className="text-xs font-semibold text-foreground mb-2">
          Brands linked to {division.name}
        </p>
        <ul className="cms-scrollbar max-h-48 space-y-1 overflow-y-auto text-sm">
          {names.map((name) => (
            <li key={name} className="rounded px-1.5 py-1 text-muted-foreground hover:bg-muted/50">
              {name}
            </li>
          ))}
        </ul>
      </HoverCardContent>
    </HoverCard>
  );
}

export default function Divisions() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Division | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: divisions = [], isLoading } = useQuery({
    queryKey: ["admin", "divisions"],
    queryFn: () => apiFetch<Division[]>("/api/admin/reference/divisions"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "divisions"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/divisions/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const onDelete = async (d: Division) => {
    setDeleteError(null);
    if (d.usage > 0) {
      setDeleteError(`"${d.name}" is assigned to ${d.doc_count} document(s) and ${d.user_count} user(s) - unassign first.`);
      return;
    }
    if (await confirm({ title: `Delete division "${d.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(d.id);
    }
  };

  const usageLabel = (d: Division) => {
    if (d.usage === 0) return "";
    const parts: string[] = [];
    if (d.doc_count > 0) parts.push(`${d.doc_count} doc${d.doc_count !== 1 ? "s" : ""}`);
    if (d.user_count > 0) parts.push(`${d.user_count} user${d.user_count !== 1 ? "s" : ""}`);
    return parts.join(" ");
  };

  const brandNamesLabel = (d: Division) =>
    (d.brands ?? []).map((b) => b.name).join(" ");

  const table = useReferenceTable({
    rows: divisions,
    searchKeys: ["name", "business_unit_name", "slug", "status", usageLabel, brandNamesLabel, "doc_count", "user_count", "brand_count"],
    defaultSortKey: "name",
    sortAccessors: {
      usage: (d) => d.usage,
      brand_count: (d) => d.brand_count ?? 0,
    },
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No divisions yet. Click + Add Division to create one.", "divisions",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Divisions</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Manage the organizational divisions available for document classification and user assignment.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Division
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, business unit, brand, slug, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Business Unit" columnKey="business_unit_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Slug" columnKey="slug" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Usage" columnKey="usage" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Brand" columnKey="brand_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((d) => (
              <TableRow key={d.id} className={d.status === "inactive" ? "opacity-60" : ""}>
                <TableCell className="font-medium">{d.name}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{d.business_unit_name ?? "-"}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{d.slug}</TableCell>
                <TableCell>
                  <Badge variant={d.status === "active" ? "default" : "secondary"}>
                    {d.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {d.usage === 0 ? (
                    <span>{"-"}</span>
                  ) : (
                    <span title={`${d.doc_count} doc(s), ${d.user_count} user(s)`}>
                      {d.doc_count > 0 && `${d.doc_count} doc${d.doc_count !== 1 ? "s" : ""}`}
                      {d.doc_count > 0 && d.user_count > 0 && "  |  "}
                      {d.user_count > 0 && `${d.user_count} user${d.user_count !== 1 ? "s" : ""}`}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <BrandCountCell division={d} />
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(d); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => onDelete(d)}
                      disabled={d.usage > 0}
                      title={d.usage > 0 ? "Unassign from all documents and users first" : "Delete"}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <DivisionDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
