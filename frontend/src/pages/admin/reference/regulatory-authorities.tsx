import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import {
  RegulatoryAuthorityDialog, type RegAuth,
} from "@/components/master-data/regulatory-authority-dialog";

export default function RegulatoryAuthorities() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<RegAuth | null>(null);

  const { data: authorities = [], isLoading } = useQuery({
    queryKey: ["regulatory-authorities"],
    queryFn: () => apiFetch<RegAuth[]>("/api/admin/reference/regulatory-authorities"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["regulatory-authorities"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/regulatory-authorities/${id}`),
    onSuccess: invalidate,
  });

  const table = useReferenceTable({
    rows: authorities,
    searchKeys: ["name", "country_code", "framework", "region"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No authorities yet.", "authorities");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Regulatory Authorities</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Health agencies and regulatory bodies</p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Authority
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, country, framework, region…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Country" columnKey="country_code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Framework" columnKey="framework" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Region" columnKey="region" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={5} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="font-medium">{a.name}</TableCell>
                <TableCell className="font-mono text-xs">{a.country_code ?? "-"}</TableCell>
                <TableCell>{a.framework ?? "-"}</TableCell>
                <TableCell>{a.region ?? "-"}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(a); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={async () => {
                        if (await confirm({ title: `Delete "${a.name}"?`, confirmLabel: "Delete" })) {
                          deleteMutation.mutate(a.id);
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

      <RegulatoryAuthorityDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
