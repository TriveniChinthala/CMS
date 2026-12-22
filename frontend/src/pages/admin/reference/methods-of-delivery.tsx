import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { MethodOfDeliveryDialog, type Method } from "@/components/master-data/method-of-delivery-dialog";

export default function MethodsOfDelivery() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Method | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: methods = [], isLoading } = useQuery({
    queryKey: ["admin", "methods-of-delivery"],
    queryFn: () => apiFetch<Method[]>("/api/admin/reference/methods-of-delivery"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "methods-of-delivery"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/methods-of-delivery/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const onDelete = async (m: Method) => {
    setDeleteError(null);
    if (m.usage > 0) {
      setDeleteError(`"${m.name}" is used by ${m.doc_count} document(s) - unassign first.`);
      return;
    }
    if (await confirm({ title: `Delete method "${m.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(m.id);
    }
  };

  const table = useReferenceTable({
    rows: methods,
    searchKeys: ["name", "slug", "status", "doc_count"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No methods yet. Click + Add Method to create one.", "methods",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Methods of Delivery</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Manage the delivery channels available for document classification (e.g. Face-to-Face, Email, Website).
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Method
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, slug, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Slug" columnKey="slug" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Documents" columnKey="doc_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={5} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((m) => (
              <TableRow key={m.id} className={m.status === "inactive" ? "opacity-60" : ""}>
                <TableCell className="font-medium">{m.name}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{m.slug}</TableCell>
                <TableCell>
                  <Badge variant={m.status === "active" ? "default" : "secondary"}>
                    {m.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {m.doc_count === 0 ? <span>{"-"}</span> : <span>{m.doc_count} doc{m.doc_count !== 1 ? "s" : ""}</span>}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(m); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => onDelete(m)}
                      disabled={m.usage > 0}
                      title={m.usage > 0 ? "Unassign from all documents first" : "Delete"}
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

      <MethodOfDeliveryDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
