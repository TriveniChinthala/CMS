import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { Badge } from "@/components/ui/badge";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { MoleculeDialog, type Molecule } from "@/components/master-data/molecule-dialog";

export default function Molecules() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Molecule | null>(null);

  const { data: molecules = [], isLoading } = useQuery({
    queryKey: ["molecules"],
    queryFn: () => apiFetch<Molecule[]>("/api/admin/reference/molecules"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["molecules"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/molecules/${id}`),
    onSuccess: invalidate,
  });

  const table = useReferenceTable({
    rows: molecules,
    searchKeys: [
      "inn_name", "atc_code", "therapy_area_name", "status",
      "therapeutic_class", "route_of_administration", "is_combination",
    ],
    defaultSortKey: "inn_name",
    sortAccessors: {
      is_combination: (m) => m.is_combination,
    },
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No molecules yet.", "molecules");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Molecules</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Manage active pharmaceutical ingredients</p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Molecule
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search INN, ATC, therapy area, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="INN Name" columnKey="inn_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="ATC Code" columnKey="atc_code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Therapeutic Area" columnKey="therapy_area_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Therapeutic Class" columnKey="therapeutic_class" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Route" columnKey="route_of_administration" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Combination" columnKey="is_combination" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((m) => (
              <TableRow key={m.id}>
                <TableCell className="font-medium">{m.inn_name}</TableCell>
                <TableCell className="font-mono text-xs">{m.atc_code ?? "-"}</TableCell>
                <TableCell>{m.therapy_area_name ?? "-"}</TableCell>
                <TableCell><Badge variant={m.status === "active" ? "default" : "secondary"}>{m.status}</Badge></TableCell>
                <TableCell>{m.therapeutic_class ?? "-"}</TableCell>
                <TableCell>{m.route_of_administration ?? "-"}</TableCell>
                <TableCell>{m.is_combination ? "Yes" : "No"}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(m); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={async () => {
                        if (await confirm({ title: `Delete molecule "${m.inn_name}"?`, confirmLabel: "Delete" })) {
                          deleteMutation.mutate(m.id);
                        }
                      }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <MoleculeDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
