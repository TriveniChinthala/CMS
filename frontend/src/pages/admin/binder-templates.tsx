import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, ClipboardList, Copy, FolderPlus, LayoutTemplate, Loader2, Pencil, Plus, Trash2, Wand2, X,
} from "lucide-react";
import { apiDelete, apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { EMPTY_RULE, FilingRuleEditor, type FilingRuleValue } from "@/components/binders/FilingRuleDialog";

interface TemplateSummary {
  id: number;
  label: string;
  name: string;
  status: "active" | "disabled";
  section_count: number;
  rule_count: number;
  planned_count: number;
  updated_at: string;
}

interface PlannedDraft { title: string; object_type_id: number | null; document_type_id: number | null }
interface ServerRule { allow_auto_filing: boolean; document_type_id: number | null; criteria: FilingRuleValue["criteria"]; propagate_to_subsections: boolean }
interface ServerSection { name: string; section_number: string | null; filing_rule: ServerRule | null; planned_documents: PlannedDraft[]; sections: ServerSection[] }
interface ServerStructure { filing_rule: ServerRule | null; planned_documents: PlannedDraft[]; sections: ServerSection[] }
interface TemplateFull {
  id: number; label: string; name: string; status: "active" | "disabled"; structure_json: ServerStructure;
  brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null; target_country: string | null;
}

/** Client-side node with a stable key for React. */
interface Node {
  key: string;
  name: string;
  section_number: string;
  filing_rule: FilingRuleValue | null;
  planned_documents: PlannedDraft[];
  sections: Node[];
}
interface Draft {
  id: number | null;
  label: string;
  name: string;
  status: "active" | "disabled";
  target_country: string;
  brand_id: number | null;
  root: Node;
}

let keySeq = 0;
const newKey = () => `n${++keySeq}`;
const toNode = (s: ServerSection | ServerStructure, name = "", num = ""): Node => ({
  key: newKey(),
  name: "name" in s ? s.name : name,
  section_number: "section_number" in s ? s.section_number ?? "" : num,
  filing_rule: s.filing_rule ? { ...s.filing_rule } : null,
  planned_documents: [...(s.planned_documents ?? [])],
  sections: (s.sections ?? []).map((c) => toNode(c)),
});
const fromNode = (n: Node): ServerSection => ({
  name: n.name.trim(),
  section_number: n.section_number.trim() || null,
  filing_rule: n.filing_rule,
  planned_documents: n.planned_documents.filter((p) => p.title.trim()),
  sections: n.sections.map(fromNode),
});

/** Immutable update of the node with `key` anywhere in the tree. */
function updateNode(root: Node, key: string, fn: (n: Node) => Node | null): Node {
  const walk = (n: Node): Node | null => {
    if (n.key === key) return fn(n);
    const kids = n.sections.map(walk).filter((c): c is Node => c !== null);
    return { ...n, sections: kids };
  };
  return walk(root) ?? root;
}
function moveInParent(root: Node, key: string, delta: -1 | 1): Node {
  const walk = (n: Node): Node => {
    const i = n.sections.findIndex((c) => c.key === key);
    if (i >= 0) {
      const j = i + delta;
      if (j < 0 || j >= n.sections.length) return n;
      const next = [...n.sections];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return { ...n, sections: next };
    }
    return { ...n, sections: n.sections.map(walk) };
  };
  return walk(root);
}

/**
 * Admin → Binder Templates (Veeva "Managing Binder Templates").
 *
 * A template is a reusable binder structure: sections (names, numbers, order),
 * a filing rule per section and planned-document slots, plus context defaults.
 * "New binder → Start from a template" copies it into real binders; the copy
 * and the template are independent afterwards. Disabled templates are hidden
 * from the new-binder dialog.
 */
export default function BinderTemplatesPage() {
  const qc = useQueryClient();
  const listQ = useQuery({
    queryKey: ["admin", "binder-templates"],
    queryFn: () => apiFetch<{ templates: TemplateSummary[] }>("/api/admin/binder-templates"),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [ruleFor, setRuleFor] = useState<{ key: string; value: FilingRuleValue } | null>(null);
  const [plannedFor, setPlannedFor] = useState<{ key: string; list: PlannedDraft[] } | null>(null);
  const [saveAs, setSaveAs] = useState<TemplateSummary | null>(null);
  const [saveAsLabel, setSaveAsLabel] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<TemplateSummary | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin", "binder-templates"] });
  const onError = (e: Error) => toast({ title: "Template action failed", description: e.message, variant: "destructive" });

  const statusMut = useMutation({
    mutationFn: (t: TemplateSummary) => apiPut(`/api/admin/binder-templates/${t.id}`, { status: t.status === "active" ? "disabled" : "active" }),
    onSuccess: refresh, onError,
  });
  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/binder-templates/${id}`),
    onSuccess: () => { refresh(); setConfirmDelete(null); toast({ title: "Template deleted" }); }, onError,
  });
  const copyMut = useMutation({
    mutationFn: (v: { id: number; label: string }) => apiPost(`/api/admin/binder-templates/${v.id}/copy`, { label: v.label }),
    onSuccess: () => { refresh(); setSaveAs(null); toast({ title: "Template saved as a copy" }); }, onError,
  });
  const saveMut = useMutation({
    mutationFn: (d: Draft) => {
      const root = fromNode(d.root);
      const body = {
        label: d.label, name: d.name || undefined, status: d.status,
        target_country: d.target_country.trim() || null, brand_id: d.brand_id,
        structure: { filing_rule: root.filing_rule, planned_documents: root.planned_documents, sections: root.sections },
      };
      return d.id ? apiPut(`/api/admin/binder-templates/${d.id}`, body) : apiPost("/api/admin/binder-templates", body);
    },
    onSuccess: () => { refresh(); setDraft(null); toast({ title: "Template saved" }); }, onError,
  });

  async function edit(id: number) {
    const { template } = await apiFetch<{ template: TemplateFull }>(`/api/admin/binder-templates/${id}`);
    setDraft({
      id: template.id, label: template.label, name: template.name, status: template.status,
      target_country: template.target_country ?? "", brand_id: template.brand_id,
      root: toNode(template.structure_json, "(binder)"),
    });
  }

  const brandsQ = useQuery({ queryKey: ["ref", "brands"], queryFn: () => apiFetch<Array<{ id: number; name: string }>>("/api/admin/reference/brands"), enabled: !!draft });
  const nodeCount = useMemo(() => {
    if (!draft) return 0;
    let n = 0;
    const walk = (x: Node) => { n += x.planned_documents.length; for (const c of x.sections) { n++; walk(c); } };
    walk(draft.root);
    return n;
  }, [draft]);

  // A render function, not a component: an inline component would remount
  // (and drop input focus) on every keystroke.
  function renderNode(node: Node, depth: number, isRoot: boolean): React.ReactNode {
    const set = (fn: (n: Node) => Node | null) => setDraft((d) => (d ? { ...d, root: updateNode(d.root, node.key, fn) } : d));
    return (
      <div>
        <div className="flex items-center gap-1.5 py-1 border-b" style={{ paddingLeft: depth * 18 }} data-testid={`tpl-node-${node.key}`}>
          {isRoot ? (
            <span className="text-sm font-medium flex-1">Binder root (the new binder itself)</span>
          ) : (
            <>
              <Input className="h-7 w-16 text-xs" value={node.section_number} placeholder="No." aria-label="Section number"
                onChange={(e) => set((n) => ({ ...n, section_number: e.target.value }))} />
              <Input className="h-7 flex-1 text-sm" value={node.name} placeholder="Section name" aria-label="Section name"
                onChange={(e) => set((n) => ({ ...n, name: e.target.value }))} />
              <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Move up" onClick={() => setDraft((d) => (d ? { ...d, root: moveInParent(d.root, node.key, -1) } : d))}><ArrowUp className="h-3.5 w-3.5" /></Button>
              <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Move down" onClick={() => setDraft((d) => (d ? { ...d, root: moveInParent(d.root, node.key, 1) } : d))}><ArrowDown className="h-3.5 w-3.5" /></Button>
            </>
          )}
          <Button size="sm" variant={node.filing_rule ? "secondary" : "ghost"} className="h-7 text-xs" onClick={() => setRuleFor({ key: node.key, value: node.filing_rule ?? EMPTY_RULE })}>
            <Wand2 className="h-3.5 w-3.5 mr-1" />{node.filing_rule ? "Rule ✓" : "Rule"}
          </Button>
          <Button size="sm" variant={node.planned_documents.length ? "secondary" : "ghost"} className="h-7 text-xs" onClick={() => setPlannedFor({ key: node.key, list: node.planned_documents })}>
            <ClipboardList className="h-3.5 w-3.5 mr-1" />Planned{node.planned_documents.length ? ` (${node.planned_documents.length})` : ""}
          </Button>
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Add subsection" onClick={() => set((n) => ({ ...n, sections: [...n.sections, { key: newKey(), name: "", section_number: "", filing_rule: null, planned_documents: [], sections: [] }] }))}>
            <FolderPlus className="h-3.5 w-3.5" />
          </Button>
          {!isRoot && (
            <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive" aria-label="Delete section" onClick={() => set(() => null)}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
        {node.sections.map((c) => <div key={c.key}>{renderNode(c, depth + 1, false)}</div>)}
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2"><LayoutTemplate className="h-6 w-6 text-primary" /> Binder Templates</h1>
          <p className="text-sm text-muted-foreground">Reusable binder structures — sections, filing rules and planned documents — offered when someone creates a binder.</p>
        </div>
        <Button onClick={() => setDraft({ id: null, label: "", name: "", status: "active", target_country: "", brand_id: null, root: { key: newKey(), name: "(binder)", section_number: "", filing_rule: null, planned_documents: [], sections: [] } })} data-testid="button-new-template">
          <Plus className="h-4 w-4 mr-1" /> New template
        </Button>
      </div>

      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr><th className="text-left p-2">Label</th><th className="text-left p-2">Name</th><th className="text-left p-2">Structure</th><th className="text-left p-2">Active</th><th className="p-2" /></tr>
          </thead>
          <tbody>
            {(listQ.data?.templates ?? []).map((t) => (
              <tr key={t.id} className="border-t" data-testid={`template-row-${t.id}`}>
                <td className="p-2 font-medium">{t.label}</td>
                <td className="p-2 font-mono text-xs">{t.name}</td>
                <td className="p-2 text-xs text-muted-foreground">{t.section_count} sections · {t.rule_count} filing rules · {t.planned_count} planned</td>
                <td className="p-2"><Switch checked={t.status === "active"} onCheckedChange={() => statusMut.mutate(t)} aria-label={`Active: ${t.label}`} /></td>
                <td className="p-2 text-right whitespace-nowrap">
                  <Button size="sm" variant="ghost" onClick={() => void edit(t.id)}><Pencil className="h-3.5 w-3.5 mr-1" /> Edit</Button>
                  <Button size="sm" variant="ghost" onClick={() => { setSaveAs(t); setSaveAsLabel(`Copy of ${t.label}`.slice(0, 100)); }}><Copy className="h-3.5 w-3.5 mr-1" /> Save as</Button>
                  <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setConfirmDelete(t)}><Trash2 className="h-3.5 w-3.5" /></Button>
                </td>
              </tr>
            ))}
            {!listQ.isLoading && (listQ.data?.templates ?? []).length === 0 && (
              <tr><td colSpan={5} className="p-4 text-sm text-muted-foreground">No binder templates yet.</td></tr>
            )}
          </tbody>
        </table>
      </Card>

      {/* Editor */}
      <Dialog open={!!draft} onOpenChange={(o) => { if (!o) setDraft(null); }}>
        <DialogContent className="sm:max-w-4xl max-h-[90vh]" data-testid="template-editor">
          <DialogHeader>
            <DialogTitle>{draft?.id ? "Edit binder template" : "New binder template"}</DialogTitle>
            <DialogDescription>Up to 75 filing rules and 50,000 sections + planned documents. Section names must be unique among siblings.</DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="tpl-label">Label</Label>
                  <Input id="tpl-label" maxLength={100} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="tpl-name">Name (API)</Label>
                  <Input id="tpl-name" value={draft.name} placeholder="from label" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </div>
                <label className="flex items-end gap-2 text-sm pb-2">
                  <Switch checked={draft.status === "active"} onCheckedChange={(c) => setDraft({ ...draft, status: c ? "active" : "disabled" })} /> Active
                </label>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="tpl-brand">Default brand</Label>
                  <select id="tpl-brand" className="w-full rounded-md border bg-background px-2 py-1.5 text-sm" value={draft.brand_id ?? ""} onChange={(e) => setDraft({ ...draft, brand_id: e.target.value ? Number(e.target.value) : null })}>
                    <option value="">—</option>
                    {activeOnly(brandsQ.data, draft.brand_id).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="tpl-country">Default country</Label>
                  <Input id="tpl-country" maxLength={3} value={draft.target_country} placeholder="e.g. IN" onChange={(e) => setDraft({ ...draft, target_country: e.target.value.toUpperCase() })} />
                </div>
              </div>
              <div className="rounded-md border max-h-[45vh] overflow-y-auto px-2">
                {renderNode(draft.root, 0, true)}
              </div>
              <p className="text-xs text-muted-foreground">{nodeCount} sections and planned documents.</p>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            <Button disabled={!draft?.label.trim() || saveMut.isPending} onClick={() => draft && saveMut.mutate(draft)} data-testid="template-save">
              {saveMut.isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save template
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Filing rule for a node */}
      <Dialog open={!!ruleFor} onOpenChange={(o) => { if (!o) setRuleFor(null); }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Filing rule</DialogTitle>
            <DialogDescription>Copied into each binder created from this template.</DialogDescription>
          </DialogHeader>
          {ruleFor && <FilingRuleEditor value={ruleFor.value} onChange={(v) => setRuleFor({ ...ruleFor, value: v })} />}
          <DialogFooter className="gap-2">
            <Button variant="ghost" className="mr-auto text-destructive" onClick={() => {
              if (ruleFor) setDraft((d) => (d ? { ...d, root: updateNode(d.root, ruleFor.key, (n) => ({ ...n, filing_rule: null })) } : d));
              setRuleFor(null);
            }}>No rule</Button>
            <Button onClick={() => {
              if (ruleFor) setDraft((d) => (d ? { ...d, root: updateNode(d.root, ruleFor.key, (n) => ({ ...n, filing_rule: ruleFor.value })) } : d));
              setRuleFor(null);
            }}>Apply</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Planned documents for a node */}
      <Dialog open={!!plannedFor} onOpenChange={(o) => { if (!o) setPlannedFor(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Planned documents</DialogTitle>
            <DialogDescription>Placeholders shown in new binders; an author creates each document when ready. No empty documents are created.</DialogDescription>
          </DialogHeader>
          {plannedFor && (
            <div className="space-y-2">
              {plannedFor.list.map((p, i) => (
                <div key={i} className="flex gap-2">
                  <Input value={p.title} placeholder="Title" onChange={(e) => {
                    const list = [...plannedFor.list]; list[i] = { ...p, title: e.target.value }; setPlannedFor({ ...plannedFor, list });
                  }} />
                  <Button size="icon" variant="ghost" aria-label="Remove" onClick={() => setPlannedFor({ ...plannedFor, list: plannedFor.list.filter((_, j) => j !== i) })}><X className="h-4 w-4" /></Button>
                </div>
              ))}
              <Button size="sm" variant="outline" onClick={() => setPlannedFor({ ...plannedFor, list: [...plannedFor.list, { title: "", object_type_id: null, document_type_id: null }] })}>
                <Plus className="h-3.5 w-3.5 mr-1" /> Add planned document
              </Button>
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => {
              if (plannedFor) setDraft((d) => (d ? { ...d, root: updateNode(d.root, plannedFor.key, (n) => ({ ...n, planned_documents: plannedFor.list })) } : d));
              setPlannedFor(null);
            }}>Apply</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Save As */}
      <Dialog open={!!saveAs} onOpenChange={(o) => { if (!o) setSaveAs(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Save “{saveAs?.label}” as…</DialogTitle></DialogHeader>
          <Input value={saveAsLabel} maxLength={100} onChange={(e) => setSaveAsLabel(e.target.value)} aria-label="New label" />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSaveAs(null)}>Cancel</Button>
            <Button disabled={!saveAsLabel.trim() || copyMut.isPending} onClick={() => saveAs && copyMut.mutate({ id: saveAs.id, label: saveAsLabel.trim() })}>Save copy</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete */}
      <Dialog open={!!confirmDelete} onOpenChange={(o) => { if (!o) setConfirmDelete(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete “{confirmDelete?.label}”?</DialogTitle>
            <DialogDescription>Binders already created from it are not affected. Consider disabling it instead.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button variant="destructive" disabled={deleteMut.isPending} onClick={() => confirmDelete && deleteMut.mutate(confirmDelete.id)}>Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
