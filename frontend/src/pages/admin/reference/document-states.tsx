import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, Loader2, ArrowUp, ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiPost, apiDelete, apiPatch, apiPut } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";

interface DocState {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  color: string;
  sort_order: number;
  status: string;
  stage_count: number;
  usage: number;
}

export default function DocumentStatesPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<DocState | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState("#64748B");
  const [status, setStatus] = useState("active");
  const [serverError, setServerError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const { data: states = [], isLoading } = useQuery({
    queryKey: ["admin", "document-states"],
    queryFn: () => apiFetch<DocState[]>("/api/document-states"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "document-states"] });

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setDescription(editing?.description ?? "");
      setColor(editing?.color ?? "#64748B");
      setStatus(editing?.status ?? "active");
      setServerError(null);
    }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (payload: { name: string; description: string | null; color: string; status: string }) =>
      editing
        ? apiPatch(`/api/document-states/${editing.id}`, payload)
        : apiPost("/api/document-states", payload),
    onSuccess: () => { invalidate(); setOpen(false); },
    onError: (e: Error) => setServerError(e.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/document-states/${id}`),
    onSuccess: () => { invalidate(); setDeleteError(null); },
    onError: (e: Error) => setDeleteError(e.message),
  });

  const reorderMutation = useMutation({
    mutationFn: (items: Array<{ id: number; sort_order: number }>) =>
      apiPut("/api/document-states/reorder", items),
    onSuccess: invalidate,
  });

  const move = (id: number, dir: -1 | 1) => {
    const idx = states.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const target = idx + dir;
    if (target < 0 || target >= states.length) return;
    const order = states.map((s) => s.id);
    [order[idx], order[target]] = [order[target]!, order[idx]!];
    reorderMutation.mutate(order.map((oid, i) => ({ id: oid!, sort_order: i })));
  };

  const onDelete = async (s: DocState) => {
    setDeleteError(null);
    if (s.stage_count > 0) {
      setDeleteError(`"${s.name}" is mapped to ${s.stage_count} workflow stage(s) - unmap those stages first.`);
      return;
    }
    if (await confirm({ title: `Delete document state "${s.name}"?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(s.id);
    }
  };

  const isValid = name.trim().length > 0 && /^#[0-9a-fA-F]{6}$/.test(color);

  const table = useReferenceTable({
    rows: states,
    searchKeys: ["name", "description", "color", "status", "stage_count", "slug"],
    defaultSortKey: "name",
    sortAccessors: {
      sort_order: (s) => s.sort_order,
    },
  });
  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No document states yet. Click + Add State to create one.", "document states",
  );

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Document States</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Business-level states (e.g. Draft, In Review, Approved) mapped to workflow stages and shown across the app.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5" data-testid="button-add-state">
          <Plus className="h-4 w-4" /> Add State
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {deleteError}
        </div>
      )}

      <div className="mb-3">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, description, status…" />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Order" columnKey="sort_order" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-16" />
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Description" columnKey="description" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Color" columnKey="color" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-28" />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-24" />
              <SortableHead label="Stages" columnKey="stage_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-28" />
              <TableHead className="w-28">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((s) => {
              const origIdx = states.findIndex((x) => x.id === s.id);
              return (
              <TableRow key={s.id} className={s.status === "inactive" ? "opacity-60" : ""} data-testid={`state-row-${s.slug}`}>
                <TableCell>
                  <div className="flex items-center gap-0.5">
                    <Button size="icon" variant="ghost" className="h-6 w-6" disabled={origIdx <= 0 || reorderMutation.isPending} onClick={() => move(s.id, -1)}>
                      <ArrowUp className="h-3 w-3" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-6 w-6" disabled={origIdx < 0 || origIdx >= states.length - 1 || reorderMutation.isPending} onClick={() => move(s.id, 1)}>
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                  </div>
                </TableCell>
                <TableCell className="font-medium">
                  <span
                    className="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium"
                    style={{ backgroundColor: s.color + "20", borderColor: s.color, color: s.color }}
                  >{s.name}</span>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground max-w-md truncate">{s.description ?? "-"}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1.5">
                    <span className="h-4 w-4 rounded-sm border border-border inline-block" style={{ backgroundColor: s.color }} />
                    <span className="font-mono text-xs text-muted-foreground">{s.color}</span>
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant={s.status === "active" ? "default" : "secondary"}>{s.status}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {s.stage_count === 0 ? "-" : `${s.stage_count} stage${s.stage_count !== 1 ? "s" : ""}`}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(s); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => onDelete(s)}
                      disabled={s.stage_count > 0}
                      title={s.stage_count > 0 ? "Unmap from all workflow stages first" : "Delete"}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Document State" : "Add Document State"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
              <Input className="mt-1" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Approved" autoFocus />
            </div>
            <div>
              <label className="text-xs font-medium">Description</label>
              <Input className="mt-1" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this state means for the business" />
            </div>
            <div>
              <label className="text-xs font-medium">Color</label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  type="color"
                  value={/^#[0-9a-fA-F]{6}$/.test(color) ? color : "#64748B"}
                  onChange={(e) => setColor(e.target.value)}
                  className="h-9 w-12 cursor-pointer rounded-md border border-border bg-transparent p-1"
                />
                <Input value={color} onChange={(e) => setColor(e.target.value)} placeholder="#16A34A" className="font-mono" />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium">Status</label>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">Active</SelectItem>
                  <SelectItem value="inactive">Inactive</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {serverError && <p className="text-xs text-destructive">{serverError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              onClick={() => saveMutation.mutate({ name: name.trim(), description: description.trim() || null, color, status })}
              disabled={!isValid || saveMutation.isPending}
            >
              {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
