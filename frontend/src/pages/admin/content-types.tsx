// Step 27: admin page for the standardized document-type taxonomy.
//
// Standard rows (is_standard=1) - platform-shipped baseline of industry-standard
// life-sciences content types - can be deactivated/reordered/relabelled but
// their `type_code` is immutable and they cannot be deleted (deactivate
// instead - protects historical FK references on documents.content_type_id).
//
// Custom rows (is_standard=0) - tenant-added - are fully editable and
// deletable (when no document references them).

import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, BookMarked, ShieldCheck } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import TaxonomyTree from "@/components/admin/TaxonomyTree";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

interface ContentTypeRow {
  id: number;
  type_code: string;
  type_label: string;
  description: string | null;
  category: string | null;
  content_type_flag: "promotional" | "non_promotional" | null;
  display_order: number;
  is_active: number;
  is_standard: number;
  usage_count: number;
}

const CATEGORY_TONE: Record<string, string> = {
  "Material":                  "bg-sky-50 text-sky-700 border-sky-200",
  "Reference":                 "bg-violet-50 text-violet-700 border-violet-200",
  "Component":                 "bg-amber-50 text-amber-700 border-amber-200",
  "Promotional Content":       "bg-sky-50 text-sky-700 border-sky-200",
  "Educational & Scientific":  "bg-violet-50 text-violet-700 border-violet-200",
  "Sales Force Materials":     "bg-amber-50 text-amber-700 border-amber-200",
  "Digital & Web":             "bg-emerald-50 text-emerald-700 border-emerald-200",
  "Patient-Facing Materials":  "bg-rose-50 text-rose-700 border-rose-200",
};

const CATEGORY_OPTIONS = [
  "Material",
  "Reference",
  "Component",
  "Promotional Content",
  "Educational & Scientific",
  "Sales Force Materials",
  "Digital & Web",
  "Patient-Facing Materials",
];

export default function ContentTypesPage() {
  const qc = useQueryClient();
  const { toast } = useToast();

  const listQ = useQuery({
    queryKey: ["admin", "content-types"],
    queryFn: () => apiFetch<ContentTypeRow[]>("/api/admin/reference/content-types"),
  });

  const [editing, setEditing] = useState<ContentTypeRow | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ContentTypeRow | null>(null);
  const [view, setView] = useState("list");

  const rows = listQ.data ?? [];
  const grouped = useMemo(() => {
    const m = new Map<string, ContentTypeRow[]>();
    for (const r of rows) {
      const key = r.category ?? "Uncategorised";
      const arr = m.get(key) ?? [];
      arr.push(r);
      m.set(key, arr);
    }
    return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [rows]);

  const deleteM = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ ok: true }>(`/api/admin/reference/content-types/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast({ title: "Content type deleted" });
      qc.invalidateQueries({ queryKey: ["admin", "content-types"] });
      qc.invalidateQueries({ queryKey: ["content-types"] });
      setConfirmDelete(null);
    },
    onError: (e) => {
      const msg = (e as Error).message;
      toast({
        variant: "destructive",
        title: "Cannot delete",
        description: msg.includes("in_use") || msg.includes("standard_type_protected")
          ? "Deactivate the type instead of deleting it."
          : msg,
      });
    },
  });

  return (
    <div className="p-8 max-w-5xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <BookMarked className="h-6 w-6 text-primary" /> Document Types
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Standardized vocabulary classifying every document by its content type.
            <span className="text-xs ml-1">
              17 industry-standard baseline types are shipped; you may add your own.
            </span>
          </p>
        </div>
        <Button onClick={() => setCreating(true)} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Custom Type
        </Button>
      </div>

      <Tabs value={view} onValueChange={setView} className="mb-4">
        <TabsList>
          <TabsTrigger value="list" data-testid="tab-taxonomy-list">List</TabsTrigger>
          <TabsTrigger value="hierarchy" data-testid="tab-taxonomy-hierarchy">Hierarchy</TabsTrigger>
        </TabsList>
      </Tabs>

      {/* F9 — the hierarchy view is a SECOND view of the same rows, not a
          replacement: the list is what admins already know, and the tree is
          where nesting and workflow defaults are managed. */}
      {view === "hierarchy" && <TaxonomyTree />}

      {view === "list" && listQ.isLoading && <div className="text-muted-foreground">Loading…</div>}
      {listQ.error && (
        <Card className="p-6 text-sm text-red-600">
          Failed to load: {(listQ.error as Error).message}
        </Card>
      )}

      {view === "list" && !listQ.isLoading && grouped.length === 0 && (
        <Card className="p-6 text-sm text-muted-foreground">
          No content types yet.
        </Card>
      )}

      <div className="space-y-6">
        {view === "list" && grouped.map(([category, group]) => (
          <Card key={category} className="overflow-hidden">
            <div className="px-4 py-2.5 border-b bg-muted/40 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium border",
                    CATEGORY_TONE[category] ?? "bg-muted text-foreground border-border",
                  )}
                >{category}</span>
                <span className="text-xs text-muted-foreground">{group.length} type{group.length === 1 ? "" : "s"}</span>
              </div>
            </div>
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[200px]">Code</TableHead>
                  <TableHead>Label</TableHead>
                  <TableHead className="w-[100px] text-right">Usage</TableHead>
                  <TableHead className="w-[120px]">Status</TableHead>
                  <TableHead className="w-[120px]">Origin</TableHead>
                  <TableHead className="w-[140px] text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {group.map((r) => (
                  <TableRow key={r.id} className={cn(r.is_active === 0 && "opacity-60")}>
                    <TableCell className="font-mono text-xs">{r.type_code}</TableCell>
                    <TableCell className="min-w-0 max-w-0">
                      <p
                        className="truncate text-sm"
                        title={
                          r.description
                            ? `${r.type_label} - ${r.description}`
                            : r.type_label
                        }
                      >
                        <span className="font-medium">{r.type_label}</span>
                        {r.description ? (
                          <span className="text-xs font-normal text-muted-foreground">
                            {" - "}{r.description}
                          </span>
                        ) : null}
                      </p>
                    </TableCell>
                    <TableCell className="text-right text-sm">{r.usage_count}</TableCell>
                    <TableCell>
                      {r.is_active === 1 ? (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border bg-emerald-50 text-emerald-700 border-emerald-200">Active</span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border bg-slate-100 text-slate-600 border-slate-200">Inactive</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {r.is_standard === 1 ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border bg-indigo-50 text-indigo-700 border-indigo-200">
                          <ShieldCheck className="h-2.5 w-2.5" />
                          Standard
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border bg-amber-50 text-amber-700 border-amber-200">Custom</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2"
                        onClick={() => setEditing(r)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      {r.is_standard === 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-red-600 hover:text-red-700"
                          onClick={() => setConfirmDelete(r)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        ))}
      </div>

      {(editing || creating) && (
        <EditDialog
          row={editing}
          isCreate={creating}
          onClose={() => { setEditing(null); setCreating(false); }}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ["admin", "content-types"] });
            qc.invalidateQueries({ queryKey: ["content-types"] });
            setEditing(null);
            setCreating(false);
          }}
        />
      )}

      {confirmDelete && (
        <Dialog open onOpenChange={() => setConfirmDelete(null)}>
          <DialogContent>
            <DialogHeader><DialogTitle>Delete content type?</DialogTitle></DialogHeader>
            <div className="text-sm">
              Permanently delete <span className="font-mono text-xs px-1 rounded bg-muted">{confirmDelete.type_code}</span>{" "}
              <span className="font-medium">{confirmDelete.type_label}</span>?
              {confirmDelete.usage_count > 0 && (
                <div className="mt-2 text-red-600 text-xs">
                  {confirmDelete.usage_count} document{confirmDelete.usage_count === 1 ? "" : "s"} reference this type - delete will fail; deactivate instead.
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => deleteM.mutate(confirmDelete.id)}
                disabled={deleteM.isPending}
              >Delete</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function EditDialog({ row, isCreate, onClose, onSaved }: {
  row: ContentTypeRow | null;
  isCreate: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const isStandard = row?.is_standard === 1;
  const [typeCode, setTypeCode] = useState(row?.type_code ?? "");
  const [typeLabel, setTypeLabel] = useState(row?.type_label ?? "");
  const [description, setDescription] = useState(row?.description ?? "");
  const [category, setCategory] = useState(row?.category ?? CATEGORY_OPTIONS[0]);
  const [displayOrder, setDisplayOrder] = useState(String(row?.display_order ?? 999));
  const [isActive, setIsActive] = useState(row ? row.is_active === 1 : true);
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    setSubmitting(true);
    try {
      const body = {
        type_code: typeCode.trim().toLowerCase(),
        type_label: typeLabel.trim(),
        description: description.trim() || null,
        category,
        // No content type is stamped on a document type: a document's content type is the one of the material
        // type it is created under, so a document type carries no promotional / non-promotional value of its own.
        display_order: Number(displayOrder) || 999,
        is_active: isActive,
      };
      if (isCreate) {
        await apiFetch("/api/admin/reference/content-types", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        toast({ title: "Content type created" });
      } else {
        await apiFetch(`/api/admin/reference/content-types/${row!.id}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        toast({ title: "Content type updated" });
      }
      onSaved();
    } catch (e) {
      toast({ variant: "destructive", title: "Save failed", description: (e as Error).message });
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{isCreate ? "Add custom content type" : "Edit content type"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="ct-code">
              Type code <span className="text-destructive">*</span>{" "}
              {!isCreate && isStandard && <span className="text-xs text-muted-foreground">(immutable for standard types)</span>}
            </Label>
            <Input
              id="ct-code"
              value={typeCode}
              onChange={(e) => setTypeCode(e.target.value)}
              disabled={isStandard && !isCreate}
              placeholder="snake_case, e.g. patient_brochure"
              className="font-mono"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ct-label">Label <span className="text-destructive">*</span></Label>
            <Input id="ct-label" value={typeLabel} onChange={(e) => setTypeLabel(e.target.value)} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ct-cat">Category</Label>
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger id="ct-cat"><SelectValue /></SelectTrigger>
              <SelectContent>
                {CATEGORY_OPTIONS.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ct-desc">Description</Label>
            <Textarea id="ct-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="ct-order">Display order</Label>
              <Input id="ct-order" type="number" value={displayOrder} onChange={(e) => setDisplayOrder(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>Active</Label>
              <div className="flex items-center gap-2 pt-2">
                <Switch checked={isActive} onCheckedChange={setIsActive} />
                <span className="text-sm text-muted-foreground">{isActive ? "Available for new documents" : "Hidden from pickers"}</span>
              </div>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={submit} disabled={submitting}>{submitting ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
