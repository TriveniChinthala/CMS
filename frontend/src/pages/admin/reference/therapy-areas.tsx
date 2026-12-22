import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { Badge } from "@/components/ui/badge";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { TherapyAreaDialog, type TherapyArea } from "@/components/master-data/therapy-area-dialog";

const DELETE_BLOCKED_MESSAGE = "Cannot delete this Therapy Area because it is used by molecules or child therapy areas or else it used in document .";

export default function TherapyAreas() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TherapyArea | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteErrorOpen, setDeleteErrorOpen] = useState(false);

  const { data: areas = [], isLoading } = useQuery({
    queryKey: ["therapy-areas"],
    queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["therapy-areas"] });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/therapy-areas/${id}`),
    onSuccess: () => { setDeleteError(null); setDeleteErrorOpen(false); invalidate(); },
    onError: (e: Error) => {
      setDeleteError(e.message === "server_error" ? DELETE_BLOCKED_MESSAGE : e.message);
      setDeleteErrorOpen(true);
    },
  });

  const nameById = (id: number | null) => areas.find((a) => a.id === id)?.name ?? "-";
  const table = useReferenceTable({
    rows: areas,
    searchKeys: ["name", "status", (a) => nameById(a.parent_id)],
    defaultSortKey: "name",
    sortAccessors: {
      name: (a) => a.name,
      parent: (a) => nameById(a.parent_id),
      status: (a) => a.status,
    },
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No therapy areas yet.", "therapy areas");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Therapy Areas</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Hierarchical therapeutic category definitions</p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Therapy Area
        </Button>
      </div>

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, parent, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Parent" columnKey="parent" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={4} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="font-medium">{a.name}</TableCell>
                <TableCell className="text-muted-foreground text-sm">{nameById(a.parent_id)}</TableCell>
                <TableCell><Badge variant={a.status === "active" ? "default" : "secondary"}>{a.status}</Badge></TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(a); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={async () => {
                        setDeleteError(null);
                        setDeleteErrorOpen(false);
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

      <TherapyAreaDialog open={open} onOpenChange={setOpen} editing={editing} />

      <Dialog open={deleteErrorOpen} onOpenChange={setDeleteErrorOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Unable to Delete Therapy Area</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {deleteError ?? DELETE_BLOCKED_MESSAGE}
          </p>
          <DialogFooter>
            <Button type="button" onClick={() => setDeleteErrorOpen(false)}>OK</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
