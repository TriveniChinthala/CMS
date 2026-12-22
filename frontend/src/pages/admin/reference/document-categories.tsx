// Roadmap #12 — document security categories.
//
// Modelled on reference/business-units.tsx, the simplest CRUD screen in this
// folder, because the entity is just as simple: a category is a name.
//
// What it is NOT is ordinary reference data, and the copy on the page says so.
// Putting a document in a category can take it away from people who could read
// it a moment ago, so both counts are shown on every row: how many documents
// are in it, and how many role assignments depend on it. Either being non-zero
// blocks deletion server-side.

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { DocumentCategoryDialog, type DocumentCategory } from "@/components/master-data/document-category-dialog";

export default function DocumentCategories() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<DocumentCategory | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: categories = [], isLoading } = useQuery({
    queryKey: ["admin", "document-categories"],
    queryFn: () => apiFetch<DocumentCategory[]>("/api/admin/reference/document-categories"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "document-categories"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/document-categories/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const onDelete = async (c: DocumentCategory) => {
    setDeleteError(null);
    // Both of these are refused by the server too; checking here just avoids a
    // pointless round trip and lets the message name the blocker precisely.
    if (c.document_count > 0) {
      setDeleteError(`"${c.name}" still has ${c.document_count} document(s) — reassign them first.`);
      return;
    }
    if (c.scoped_role_count > 0) {
      setDeleteError(
        `"${c.name}" is still used by ${c.scoped_role_count} role assignment(s) — remove the scope first.`,
      );
      return;
    }
    if (await confirm({ title: `Delete category "${c.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(c.id);
    }
  };

  const table = useReferenceTable({
    rows: categories,
    searchKeys: ["name", "document_count", "scoped_role_count"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched, "No categories yet.", "categories",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" /> Document Categories
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5 max-w-2xl">
            Categories are access-control labels, not filing labels. A user whose role is scoped to
            particular categories can only read documents in those categories — and cannot read a
            document that is in no category at all. Users with no category scope are unaffected.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} data-testid="button-new-document-category">
          <Plus className="h-4 w-4 mr-1.5" /> New Category
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-2.5 text-sm text-destructive" data-testid="text-delete-error">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search categories…" />
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Documents" columnKey="document_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="text-right" />
              <SortableHead label="Scoped roles" columnKey="scoped_role_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="text-right" />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-sm text-muted-foreground py-8">
                  {emptyMsg}
                </TableCell>
              </TableRow>
            ) : table.rows.map((c) => (
              <TableRow key={c.id} data-testid={`row-document-category-${c.id}`}>
                <TableCell className="font-medium">{c.name}</TableCell>
                <TableCell className="text-right tabular-nums">{c.document_count}</TableCell>
                <TableCell className="text-right tabular-nums">{c.scoped_role_count}</TableCell>
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => { setEditing(c); setOpen(true); }} data-testid={`button-edit-category-${c.id}`}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => onDelete(c)} data-testid={`button-delete-category-${c.id}`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <DocumentCategoryDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
