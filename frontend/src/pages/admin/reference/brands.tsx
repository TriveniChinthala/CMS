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
import { BrandDialog, type Brand } from "@/components/master-data/brand-dialog";

export default function Brands() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Brand | null>(null);

  const { data: brands = [], isLoading } = useQuery({
    queryKey: ["brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["brands"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/brands/${id}`),
    onSuccess: invalidate,
  });

  const onDelete = async (b: Brand) => {
    if (await confirm({ title: `Delete brand "${b.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(b.id);
    }
  };

  const table = useReferenceTable({
    rows: brands,
    searchKeys: ["name", "molecule_name", "status", "launch_year", "registered_countries"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No brands yet. Click + New Brand to add one.", "brands",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Brands</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Manage pharma brand master data</p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Brand
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, molecule, status, countries…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Molecule" columnKey="molecule_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Launch Year" columnKey="launch_year" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Registered Countries" columnKey="registered_countries" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={6} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((b) => (
              <TableRow key={b.id}>
                <TableCell className="font-medium">{b.name}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{b.molecule_name ?? "-"}</TableCell>
                <TableCell>
                  <Badge variant={b.status === "active" ? "default" : "secondary"}>{b.status}</Badge>
                </TableCell>
                <TableCell>{b.launch_year ?? "-"}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {b.registered_countries.length ? b.registered_countries.join(", ") : "-"}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(b); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" onClick={() => onDelete(b)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <BrandDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
