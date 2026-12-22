import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ClipboardCheck, Search, Plus, Trash2, Pencil, X } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";

interface ContentTaxonomyRow { id: number; type_code: string; type_label: string; }
interface MlrItem {
  id: number; item_number: number; review_area: string; section: string; sub_section: string;
  checklist_item: string; priority: string; validation_type: string; is_active?: number;
}
interface Profile { id: number; subtype_code: string; checklist_item_ids: number[]; item_count: number; }

const REVIEW_AREAS = ["Medical", "Legal", "Marketing", "Regulatory"];
const VALIDATION_TYPES = ["GROUND TRUTH-DEPENDENT", "RULE-BASED"];
const PRIORITIES = ["HIGH", "MEDIUM", "LOW"];

// Section C — MLR checklist admin. Two concerns:
//   Profiles tab — which items apply to each content subtype.
//   Items tab   — the item bank itself. The 484-item baseline (migration
//     039) is only the initial seed; add a tenant-specific check, edit
//     wording, or deactivate one here, all without a migration/deploy.
export default function MLRChecklistsPage() {
  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><ClipboardCheck className="h-5 w-5" /> MLR Checklists</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Manage the checklist item bank and which items apply to each content subtype.
        </p>
      </div>
      <Tabs defaultValue="profiles">
        <TabsList>
          <TabsTrigger value="profiles">Subtype Profiles</TabsTrigger>
          <TabsTrigger value="items">Item Bank</TabsTrigger>
        </TabsList>
        <TabsContent value="profiles"><ProfilesTab /></TabsContent>
        <TabsContent value="items"><ItemsTab /></TabsContent>
      </Tabs>
    </div>
  );
}

function ProfilesTab() {
  const qc = useQueryClient();
  const [subtypeCode, setSubtypeCode] = useState<string>("");
  const [areaFilter, setAreaFilter] = useState("All");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const subtypesQ = useQuery({ queryKey: ["content-taxonomy"], queryFn: () => apiFetch<ContentTaxonomyRow[]>("/api/content-types?active=1") });
  const itemsQ = useQuery({ queryKey: ["all-mlr-items"], queryFn: () => apiFetch<{ items: MlrItem[] }>("/api/mlr/items") });
  const profilesQ = useQuery({ queryKey: ["mlr-profiles"], queryFn: () => apiFetch<{ profiles: Profile[] }>("/api/admin/mlr-profiles") });

  useEffect(() => {
    if (!subtypeCode && subtypesQ.data?.length) setSubtypeCode(subtypesQ.data[0].type_code);
  }, [subtypesQ.data, subtypeCode]);

  useEffect(() => {
    const profile = profilesQ.data?.profiles.find((p) => p.subtype_code === subtypeCode);
    setSelected(new Set(profile?.checklist_item_ids ?? []));
  }, [subtypeCode, profilesQ.data]);

  const saveMut = useMutation({
    mutationFn: () => apiPut(`/api/admin/mlr-profiles/${subtypeCode}`, { checklistItemIds: Array.from(selected) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mlr-profiles"] }),
  });

  const items = itemsQ.data?.items ?? [];
  const filtered = useMemo(() => items.filter((i) => {
    if (areaFilter !== "All" && i.review_area !== areaFilter) return false;
    if (search && !i.checklist_item.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [items, areaFilter, search]);

  function toggle(id: number) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className="space-y-4 pt-4">
      <Card className="p-4 flex flex-wrap gap-3 items-center">
        <Select value={subtypeCode} onValueChange={setSubtypeCode}>
          <SelectTrigger className="w-64"><SelectValue placeholder="Select a content subtype" /></SelectTrigger>
          <SelectContent>
            {(subtypesQ.data ?? []).map((s) => <SelectItem key={s.type_code} value={s.type_code}>{s.type_label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={areaFilter} onValueChange={setAreaFilter}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="All">All areas</SelectItem>
            {REVIEW_AREAS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search…" className="pl-8" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Badge variant="secondary">{selected.size} selected</Badge>
        <Button onClick={() => saveMut.mutate()} disabled={!subtypeCode || saveMut.isPending}>
          {saveMut.isPending ? "Saving…" : "Save"}
        </Button>
      </Card>

      <Card className="p-0 overflow-hidden max-h-[560px] overflow-y-auto">
        {filtered.map((item) => (
          <label key={item.id} className="flex items-start gap-3 px-4 py-2 border-b last:border-0 hover:bg-muted/50 cursor-pointer">
            <Checkbox checked={selected.has(item.id)} onCheckedChange={() => toggle(item.id)} className="mt-0.5" />
            <Badge variant="outline" className="shrink-0">#{item.item_number}</Badge>
            <Badge variant="secondary" className="shrink-0">{item.review_area}</Badge>
            <span className="text-sm">{item.checklist_item}</span>
          </label>
        ))}
        {filtered.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">No items match this filter.</p>}
      </Card>
    </div>
  );
}

function emptyForm() {
  return { reviewArea: "Medical", section: "", subSection: "", checklistItem: "", validationType: "RULE-BASED", priority: "MEDIUM" };
}

function ItemsTab() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [areaFilter, setAreaFilter] = useState("All");
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [editing, setEditing] = useState<MlrItem | null>(null);

  const itemsQ = useQuery({ queryKey: ["admin-mlr-items"], queryFn: () => apiFetch<{ items: MlrItem[] }>("/api/admin/mlr-items") });

  const createMut = useMutation({
    mutationFn: () => apiPost("/api/admin/mlr-items", form),
    onSuccess: () => { setCreating(false); setForm(emptyForm()); qc.invalidateQueries({ queryKey: ["admin-mlr-items"] }); qc.invalidateQueries({ queryKey: ["all-mlr-items"] }); },
  });
  const updateMut = useMutation({
    mutationFn: (patch: { checklistItem?: string; priority?: string }) => apiPut(`/api/admin/mlr-items/${editing!.id}`, patch),
    onSuccess: () => { setEditing(null); qc.invalidateQueries({ queryKey: ["admin-mlr-items"] }); qc.invalidateQueries({ queryKey: ["all-mlr-items"] }); },
  });
  const toggleActiveMut = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) => apiPut(`/api/admin/mlr-items/${id}`, { isActive }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-mlr-items"] }),
  });
  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/mlr-items/${id}`),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["admin-mlr-items"] }); qc.invalidateQueries({ queryKey: ["all-mlr-items"] }); },
  });

  const items = itemsQ.data?.items ?? [];
  const filtered = useMemo(() => items.filter((i) => {
    if (areaFilter !== "All" && i.review_area !== areaFilter) return false;
    if (search && !i.checklist_item.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [items, areaFilter, search]);

  return (
    <div className="space-y-4 pt-4">
      {dialog}
      <Card className="p-4 flex flex-wrap gap-3 items-center">
        <Select value={areaFilter} onValueChange={setAreaFilter}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="All">All areas</SelectItem>
            {REVIEW_AREAS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search…" className="pl-8" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4 mr-1" /> Add item</Button>
      </Card>

      {creating && (
        <Card className="p-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Review area</Label>
              <Select value={form.reviewArea} onValueChange={(v) => setForm((f) => ({ ...f, reviewArea: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{REVIEW_AREAS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label>Priority</Label>
              <Select value={form.priority} onValueChange={(v) => setForm((f) => ({ ...f, priority: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>{PRIORITIES.map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label>Section</Label>
              <Input value={form.section} onChange={(e) => setForm((f) => ({ ...f, section: e.target.value }))} placeholder="e.g. 18. Local Market Requirements" />
            </div>
            <div>
              <Label>Sub-section</Label>
              <Input value={form.subSection} onChange={(e) => setForm((f) => ({ ...f, subSection: e.target.value }))} placeholder="e.g. 18.1 Language" />
            </div>
          </div>
          <div>
            <Label>Validation type</Label>
            <Select value={form.validationType} onValueChange={(v) => setForm((f) => ({ ...f, validationType: v }))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>{VALIDATION_TYPES.map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div>
            <Label>Checklist question</Label>
            <Textarea rows={2} value={form.checklistItem} onChange={(e) => setForm((f) => ({ ...f, checklistItem: e.target.value }))} />
          </div>
          <div className="flex gap-2">
            <Button onClick={() => createMut.mutate()} disabled={createMut.isPending}>Save</Button>
            <Button variant="outline" onClick={() => { setCreating(false); setForm(emptyForm()); }}>Cancel</Button>
          </div>
        </Card>
      )}

      <Card className="p-0 overflow-hidden max-h-[560px] overflow-y-auto divide-y">
        {filtered.map((item) => (
          <div key={item.id} className="p-3 space-y-2">
            {editing?.id === item.id ? (
              <div className="space-y-2">
                <Textarea rows={2} value={editing.checklist_item} onChange={(e) => setEditing({ ...editing, checklist_item: e.target.value })} />
                <div className="flex items-center gap-2">
                  <Select value={editing.priority} onValueChange={(v) => setEditing({ ...editing, priority: v })}>
                    <SelectTrigger className="w-28 h-8"><SelectValue /></SelectTrigger>
                    <SelectContent>{PRIORITIES.map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}</SelectContent>
                  </Select>
                  <Button size="sm" onClick={() => updateMut.mutate({ checklistItem: editing.checklist_item, priority: editing.priority })}>Save</Button>
                  <Button size="sm" variant="outline" onClick={() => setEditing(null)}><X className="h-4 w-4" /></Button>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-2">
                <Badge variant="outline" className="shrink-0">#{item.item_number}</Badge>
                <Badge variant="secondary" className="shrink-0">{item.review_area}</Badge>
                <span className={`text-sm flex-1 ${item.is_active === 0 ? "line-through text-muted-foreground" : ""}`}>{item.checklist_item}</span>
                <Switch checked={item.is_active !== 0} onCheckedChange={(v) => toggleActiveMut.mutate({ id: item.id, isActive: v })} />
                <Button size="icon" variant="ghost" onClick={() => setEditing(item)}><Pencil className="h-4 w-4" /></Button>
                <Button
                  size="icon" variant="ghost"
                  onClick={() =>
                    confirm({ title: "Delete checklist item", description: `Item #${item.item_number} will be permanently removed, including any recorded check results.`, confirmLabel: "Delete" })
                      .then((ok) => { if (ok) deleteMut.mutate(item.id); })
                  }
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        ))}
        {filtered.length === 0 && <p className="text-center text-sm text-muted-foreground py-8">No items match this filter.</p>}
      </Card>
    </div>
  );
}
