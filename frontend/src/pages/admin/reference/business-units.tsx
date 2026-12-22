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
import { BusinessUnitDialog, type BusinessUnit } from "@/components/master-data/business-unit-dialog";

export default function BusinessUnits() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<BusinessUnit | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: units = [], isLoading } = useQuery({
    queryKey: ["admin", "business-units"],
    queryFn: () => apiFetch<BusinessUnit[]>("/api/admin/reference/business-units"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "business-units"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/business-units/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const onDelete = async (bu: BusinessUnit) => {
    setDeleteError(null);
    if (bu.division_count > 0) {
      setDeleteError(`"${bu.name}" has ${bu.division_count} division(s) - reassign them first.`);
      return;
    }
    if (await confirm({ title: `Delete business unit "${bu.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(bu.id);
    }
  };

  const table = useReferenceTable({
    rows: units,
    searchKeys: ["name", "status", "division_count"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No business units yet.", "business units");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Business Units</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Business units sit between the company and its divisions. Every division belongs to a business unit.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} data-testid="button-new-business-unit">
          <Plus className="h-4 w-4 mr-1.5" /> New Business Unit
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-2.5 text-sm text-destructive" data-testid="text-delete-error">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, status…" />
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Divisions" columnKey="division_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="text-right" />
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
            ) : table.rows.map((bu) => (
              <TableRow key={bu.id} data-testid={`row-business-unit-${bu.id}`}>
                <TableCell className="font-medium">{bu.name}</TableCell>
                <TableCell>
                  <Badge variant={bu.status === "active" ? "default" : "secondary"}>{bu.status}</Badge>
                </TableCell>
                <TableCell className="text-right tabular-nums">{bu.division_count}</TableCell>
                <TableCell>
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => { setEditing(bu); setOpen(true); }} data-testid={`button-edit-bu-${bu.id}`}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => onDelete(bu)} data-testid={`button-delete-bu-${bu.id}`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <BusinessUnitDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
