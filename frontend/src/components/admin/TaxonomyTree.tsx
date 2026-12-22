import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2, Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch, apiPatch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

/**
 * The content taxonomy as an expandable tree (F9).
 *
 * The top level is the real `category` column, NOT rows in content_taxonomy —
 * see the service and migration 104 for why no synthetic grouping rows were
 * created in a table whose ids documents point at. The consequence visible here
 * is that a category header has no edit affordance: it is a label, not a record.
 *
 * Nesting is restricted to within a category, refused server-side, and the
 * reparent picker only offers same-category candidates so the refusal is rarely
 * reached.
 */

interface TaxonomyNode {
  id: number;
  type_code: string;
  type_label: string;
  category: string | null;
  is_active: number;
  is_standard: number;
  parent_id: number | null;
  hierarchy_level: number;
  taxonomy_path: string | null;
  default_lifecycle_id: number | null;
  default_review_path: string | null;
  routing_rules: Record<string, unknown>;
  document_count?: number;
  children: TaxonomyNode[];
}

interface CategoryNode {
  category: string;
  node_count: number;
  children: TaxonomyNode[];
}

interface LifecycleMini { id: number; name: string; version: number; is_active?: boolean | number }

const CATEGORY_TONE: Record<string, string> = {
  Material: "bg-cyan-50 text-cyan-700 border-cyan-200",
  Reference: "bg-indigo-50 text-indigo-700 border-indigo-200",
  Component: "bg-violet-50 text-violet-700 border-violet-200",
  Template: "bg-teal-50 text-teal-700 border-teal-200",
};

const REVIEW_PATHS = ["none", "layout_only", "marketing_only", "medical_only", "full_mlr"];

function flatten(nodes: TaxonomyNode[], out: TaxonomyNode[] = []): TaxonomyNode[] {
  for (const n of nodes) { out.push(n); flatten(n.children, out); }
  return out;
}

export default function TaxonomyTree() {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<TaxonomyNode | null>(null);

  const treeQ = useQuery({
    queryKey: ["admin", "content-types", "tree"],
    queryFn: () => apiFetch<{ tree: CategoryNode[] }>("/api/admin/reference/content-types/tree"),
  });

  const tree = treeQ.data?.tree ?? [];
  const allNodes = useMemo(() => tree.flatMap((c) => flatten(c.children)), [tree]);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });

  if (treeQ.isLoading) {
    return (
      <Card className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading hierarchy…
      </Card>
    );
  }
  if (treeQ.error) {
    return (
      <Card className="p-4 text-sm text-destructive">
        Could not load the hierarchy: {(treeQ.error as Error).message}
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2">
        <Network className="mt-0.5 h-4 w-4 text-muted-foreground" />
        <p className="text-xs text-muted-foreground">
          The four categories are the top level. Nest a type under another type in the SAME category
          to record a sub-type relationship, and set the workflow a type should default to. A
          default is a starting point — the workflow's own applies-to conditions still decide
          whether it can be used for a given document.
        </p>
      </div>

      {tree.map((cat) => {
        const key = `cat:${cat.category}`;
        const open = expanded.has(key) || expanded.size === 0;
        return (
          <Card key={cat.category} className="overflow-hidden">
            <button
              type="button"
              className="flex w-full items-center gap-2 border-b bg-muted/40 px-3 py-2 text-left"
              onClick={() => toggle(key)}
              aria-expanded={open}
              data-testid={`taxonomy-category-${cat.category}`}
            >
              {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span
                className={cn(
                  "inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium",
                  CATEGORY_TONE[cat.category] ?? "border-border bg-muted",
                )}
              >
                {cat.category}
              </span>
              <span className="text-xs text-muted-foreground">
                {cat.node_count} type{cat.node_count === 1 ? "" : "s"}
              </span>
            </button>
            {open && (
              <ul className="divide-y">
                {cat.children.map((node) => (
                  <TreeRow
                    key={node.id}
                    node={node}
                    depth={0}
                    expanded={expanded}
                    onToggle={toggle}
                    onEdit={setEditing}
                  />
                ))}
              </ul>
            )}
          </Card>
        );
      })}

      {editing && (
        <HierarchyDialog
          node={editing}
          candidates={allNodes}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function TreeRow({
  node, depth, expanded, onToggle, onEdit,
}: {
  node: TaxonomyNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (key: string) => void;
  onEdit: (n: TaxonomyNode) => void;
}) {
  const key = `node:${node.id}`;
  const open = expanded.has(key);
  const hasChildren = node.children.length > 0;

  return (
    <>
      <li
        className={cn("flex items-center gap-2 px-3 py-2", node.is_active === 0 && "opacity-60")}
        style={{ paddingLeft: `${12 + depth * 20}px` }}
        data-testid={`taxonomy-node-${node.type_code}`}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => onToggle(key)}
            aria-expanded={open}
            aria-label={open ? `Collapse ${node.type_label}` : `Expand ${node.type_label}`}
            className="shrink-0"
          >
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
        ) : (
          <span className="w-3.5 shrink-0" />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{node.type_label}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{node.type_code}</span>
            {node.is_active === 0 && (
              <span className="inline-flex items-center rounded border border-slate-200 bg-slate-100 px-1 py-0.5 text-[10px] text-slate-600">
                inactive
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {node.taxonomy_path && <span>{node.taxonomy_path}</span>}
            {node.default_review_path && (
              <span className="inline-flex items-center rounded border border-sky-200 bg-sky-50 px-1 py-0.5 text-sky-700">
                {node.default_review_path.replace(/_/g, " ")}
              </span>
            )}
            {node.document_count != null && node.document_count > 0 && (
              <span>{node.document_count} document{node.document_count === 1 ? "" : "s"}</span>
            )}
          </div>
        </div>

        <Button
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 px-2 text-[11px]"
          onClick={() => onEdit(node)}
          data-testid={`button-edit-hierarchy-${node.type_code}`}
        >
          Hierarchy
        </Button>
      </li>
      {open && node.children.map((child) => (
        <TreeRow
          key={child.id}
          node={child}
          depth={depth + 1}
          expanded={expanded}
          onToggle={onToggle}
          onEdit={onEdit}
        />
      ))}
    </>
  );
}

function HierarchyDialog({
  node, candidates, onClose,
}: {
  node: TaxonomyNode;
  candidates: TaxonomyNode[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [parentId, setParentId] = useState(node.parent_id == null ? "none" : String(node.parent_id));
  const [reviewPath, setReviewPath] = useState(node.default_review_path ?? "none");
  const [lifecycleId, setLifecycleId] = useState(
    node.default_lifecycle_id == null ? "none" : String(node.default_lifecycle_id),
  );
  const [routingRules, setRoutingRules] = useState(
    JSON.stringify(node.routing_rules ?? {}, null, 2),
  );
  const [error, setError] = useState<string | null>(null);

  const lifecyclesQ = useQuery({
    queryKey: ["admin", "lifecycles", "for-taxonomy"],
    queryFn: () => apiFetch<LifecycleMini[] | { lifecycles: LifecycleMini[] }>("/api/admin/lifecycles"),
  });
  const lifecycles: LifecycleMini[] = Array.isArray(lifecyclesQ.data)
    ? lifecyclesQ.data
    : (lifecyclesQ.data?.lifecycles ?? []);

  // Only same-category candidates, excluding the node itself and its own
  // descendants — the two things the server refuses.
  const descendantIds = new Set<number>();
  const walk = (n: TaxonomyNode) => { descendantIds.add(n.id); n.children.forEach(walk); };
  walk(node);

  const parentOptions = candidates.filter(
    (c) => (c.category ?? null) === (node.category ?? null) && !descendantIds.has(c.id),
  );

  const mut = useMutation({
    mutationFn: () =>
      apiPatch(`/api/admin/reference/content-types/${node.id}/hierarchy`, {
        parent_id: parentId === "none" ? null : Number(parentId),
        default_review_path: reviewPath === "none" ? null : reviewPath,
        default_lifecycle_id: lifecycleId === "none" ? null : Number(lifecycleId),
        routing_rules: routingRules,
      }),
    onSuccess: () => {
      toast({ title: "Hierarchy updated" });
      void qc.invalidateQueries({ queryKey: ["admin", "content-types"] });
      void qc.invalidateQueries({ queryKey: ["content-types"] });
      onClose();
    },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "cycle"
          ? "That would make this type a descendant of itself."
          : e.code === "cross_category_parent"
            ? "A type can only be nested under another type in the same category."
            : e.message,
      ),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{node.type_label}</DialogTitle>
          <DialogDescription>
            Position in the taxonomy, and the workflow this type should default to.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Parent type</Label>
            <Select value={parentId} onValueChange={(v) => { setParentId(v); setError(null); }}>
              <SelectTrigger data-testid="select-taxonomy-parent"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">
                  None — a top-level type under {node.category ?? "Uncategorised"}
                </SelectItem>
                {parentOptions.map((c) => (
                  <SelectItem key={c.id} value={String(c.id)}>{c.type_label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground">
              Only types in the {node.category ?? "same"} category are offered — the category is the
              top level of this tree, so nesting across categories would make it meaningless.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label>Default review path</Label>
            <Select value={reviewPath} onValueChange={setReviewPath}>
              <SelectTrigger data-testid="select-taxonomy-review-path"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {REVIEW_PATHS.map((p) => (
                  <SelectItem key={p} value={p}>{p.replace(/_/g, " ")}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>Default workflow</Label>
            <Select value={lifecycleId} onValueChange={setLifecycleId}>
              <SelectTrigger data-testid="select-taxonomy-lifecycle"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {lifecycles.map((l) => (
                  <SelectItem key={l.id} value={String(l.id)}>
                    {l.name} (v{l.version})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground">
              A starting point only. A document still gets the workflow whose own applies-to
              conditions it satisfies.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="taxonomy-routing">Routing rules (JSON)</Label>
            <Textarea
              id="taxonomy-routing"
              rows={4}
              value={routingRules}
              onChange={(e) => { setRoutingRules(e.target.value); setError(null); }}
              className="font-mono text-xs"
              data-testid="textarea-taxonomy-routing"
            />
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={mut.isPending}
            data-testid="button-save-hierarchy"
          >
            {mut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
