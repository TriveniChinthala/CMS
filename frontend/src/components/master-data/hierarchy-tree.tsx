import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2, Pencil, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { HUB_API, HUB_KEY, type MasterDataTypeKey, type TreeNode, type TreeNodeType } from "@/lib/master-data-hub";
import type { DialogRequest } from "./master-data-dialogs";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

// Therapy Area > Molecule > Brand > Product > SKU, loaded one level at a time: a node's children are fetched when it is
// opened. "Add child" opens the SAME create dialog as the Reference Data screen with the parent filled in and locked.
// A brand sits under its own molecule. While the tenant's product master is on, a brand also appears under the molecule
// of each of its products, and its children are its products (then their SKUs); off, its children are its SKUs.

const TYPE_LABEL: Record<TreeNodeType, string> = {
  therapy_area: "Therapy area", molecule: "Molecule", brand: "Brand", product: "Product", sku: "SKU",
};
const TYPE_STYLE: Record<TreeNodeType, string> = {
  therapy_area: "bg-sky-50 text-sky-700 border-sky-200",
  molecule: "bg-violet-50 text-violet-700 border-violet-200",
  brand: "bg-emerald-50 text-emerald-700 border-emerald-200",
  product: "bg-amber-50 text-amber-700 border-amber-200",
  sku: "bg-slate-50 text-slate-700 border-slate-200",
};
const EDIT_TYPE: Record<TreeNodeType, MasterDataTypeKey> = {
  therapy_area: "therapy_areas", molecule: "molecules", brand: "brands", product: "products", sku: "skus",
};

interface ChildAction { label: string; request: DialogRequest }

/** What can be added under a node, each with the parent given and locked. */
export function childActions(n: TreeNode, productsOn: boolean): ChildAction[] {
  const c = n.context;
  switch (n.type) {
    case "therapy_area":
      return [
        { label: "Add molecule", request: { type: "molecules", defaults: { therapy_area_id: n.id }, lock: { therapyArea: true } } },
        { label: "Add sub-area", request: { type: "therapy_areas", defaults: { parent_id: n.id }, lock: { parent: true } } },
      ];
    case "molecule":
      return [
        {
          label: "Add brand",
          request: { type: "brands", defaults: { therapy_area_id: c.therapy_area_id, molecule_id: n.id }, lock: { therapyArea: true, molecule: true } },
        },
        ...(productsOn
          ? [{
              label: "Add product",
              request: { type: "products" as const, defaults: { therapy_area_id: c.therapy_area_id, molecule_id: n.id }, lock: { therapyArea: true, molecule: true } },
            }]
          : []),
      ];
    case "brand":
      return productsOn
        ? [{
            label: "Add product",
            request: {
              type: "products",
              defaults: { brand_id: n.id, therapy_area_id: c.therapy_area_id, molecule_id: c.molecule_id },
              lock: { brand: true, therapyArea: c.therapy_area_id != null, molecule: c.molecule_id != null },
            },
          }]
        : [{ label: "Add SKU", request: { type: "skus", defaults: { brand_id: n.id }, lock: { brand: true } } }];
    case "product":
      return [{
        label: "Add SKU",
        request: { type: "skus", defaults: { brand_id: c.brand_id, product_id: n.id, product_name: n.name }, lock: { brand: true, product: true } },
      }];
    default:
      return [];
  }
}

interface TreeProps {
  openChild: (r: DialogRequest) => void;
  openEdit: (type: MasterDataTypeKey, id: number) => void;
}

function useChildren(parent: TreeNode | null, enabled: boolean) {
  const params = parent
    ? `?parent_type=${parent.type}&parent_id=${parent.id}${parent.type === "brand" && parent.context.molecule_id ? `&molecule_id=${parent.context.molecule_id}` : ""}`
    : "";
  return useQuery({
    queryKey: [HUB_KEY, "tree", parent?.key ?? "root"],
    queryFn: () => apiFetch<{ nodes: TreeNode[] }>(`${HUB_API}/tree${params}`).then((r) => r.nodes),
    enabled,
  });
}

function NodeRow({
  node, depth, expanded, onToggle, openChild, openEdit,
}: TreeProps & { node: TreeNode; depth: number; expanded: boolean; onToggle: (key: string) => void }) {
  const productsOn = useProductsEnabled();
  const actions = childActions(node, productsOn);
  return (
    <div
      role="treeitem"
      aria-expanded={node.has_children ? expanded : undefined}
      className={cn("group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50", !node.active && "opacity-60")}
      style={{ paddingLeft: 8 + depth * 22 }}
      data-testid={`tree-node-${node.key}`}
    >
      {node.has_children ? (
        <button
          type="button"
          onClick={() => onToggle(node.key)}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-muted"
          aria-label={expanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
        >
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      ) : <span className="h-5 w-5 shrink-0" />}
      <span className={cn("shrink-0 rounded border px-1.5 py-0 text-[10px] font-medium leading-4", TYPE_STYLE[node.type])}>{TYPE_LABEL[node.type]}</span>
      <button type="button" className="min-w-0 truncate text-left text-sm font-medium hover:underline" onClick={() => node.has_children && onToggle(node.key)}>
        {node.name}
      </button>
      {node.code && <span className="shrink-0 font-mono text-xs text-muted-foreground">{node.code}</span>}
      {node.detail && <span className="shrink-0 text-xs text-muted-foreground">{node.detail}</span>}
      <Badge variant={node.active ? "secondary" : "outline"} className="shrink-0 text-[10px]">{node.status}</Badge>
      <span className="ml-auto flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        {actions.length === 1 && (
          <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={() => { openChild(actions[0]!.request); onToggle(`+${node.key}`); }}>
            <Plus className="h-3.5 w-3.5" /> {actions[0]!.label}
          </Button>
        )}
        {actions.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs"><Plus className="h-3.5 w-3.5" /> Add child</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {actions.map((a) => (
                <DropdownMenuItem key={a.label} onSelect={() => { openChild(a.request); onToggle(`+${node.key}`); }}>{a.label}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${node.name}`} onClick={() => openEdit(EDIT_TYPE[node.type], node.id)}>
          <Pencil className="h-3.5 w-3.5" />
        </Button>
      </span>
    </div>
  );
}

function Branch({
  parent, depth, open, onToggle, openChild, openEdit,
}: TreeProps & { parent: TreeNode | null; depth: number; open: Set<string>; onToggle: (key: string) => void }) {
  const q = useChildren(parent, true);
  if (q.isLoading) {
    return <div className="py-1.5 text-xs text-muted-foreground" style={{ paddingLeft: 8 + depth * 22 + 28 }}><Loader2 className="mr-1.5 inline h-3 w-3 animate-spin" />Loading…</div>;
  }
  if (q.error) {
    return <div className="py-1.5 text-xs text-destructive" style={{ paddingLeft: 8 + depth * 22 + 28 }}>Could not load: {(q.error as Error).message}</div>;
  }
  const nodes = q.data ?? [];
  if (nodes.length === 0 && parent) {
    return <div className="py-1.5 text-xs text-muted-foreground" style={{ paddingLeft: 8 + depth * 22 + 28 }}>Nothing here yet.</div>;
  }
  return (
    <>
      {nodes.map((n) => {
        const expanded = open.has(n.key);
        return (
          <div key={n.key}>
            <NodeRow node={n} depth={depth} expanded={expanded} onToggle={onToggle} openChild={openChild} openEdit={openEdit} />
            {expanded && n.has_children && (
              <div role="group">
                <Branch parent={n} depth={depth + 1} open={open} onToggle={onToggle} openChild={openChild} openEdit={openEdit} />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

export function HierarchyTree({ openChild, openEdit }: TreeProps) {
  const productsOn = useProductsEnabled();
  // Opened nodes, by key. A key starting with "+" means "the child of this node was just requested: open it".
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (key.startsWith("+")) next.add(key.slice(1));
      else if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const root = useChildren(null, true);
  return (
    <div className="rounded-md border border-border bg-card" role="tree" aria-label="Master data hierarchy" data-testid="hierarchy-tree">
      {root.data && root.data.length === 0 ? (
        <div className="p-6 text-center text-sm text-muted-foreground">
          No therapy areas yet. Create one with <strong>+ New</strong> to start the hierarchy.
        </div>
      ) : (
        <div className="p-1.5">
          <Branch parent={null} depth={0} open={open} onToggle={toggle} openChild={openChild} openEdit={openEdit} />
        </div>
      )}
      <p className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
        {productsOn
          ? "A brand appears under its own molecule and under the molecule of each of its products. Brands and SKUs that no product connects are listed under Data quality."
          : "A brand appears under its molecule; its SKUs are under the brand. Brands without a molecule are listed under Data quality."}
      </p>
    </div>
  );
}
