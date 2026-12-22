import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown, ChevronRight, Folder, FolderOpen, FolderPlus, Loader2,
  MoreHorizontal, Pencil, Trash2, FolderInput, Library, ArrowUp, ArrowDown, ExternalLink,
} from "lucide-react";
import { apiDelete, apiFetch, apiPatch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  DND_SECTION, hasDragType, nudgeIds, readDrag, reorderIds, sectionLabel,
  type BinderRow as FullBinderRow, type DragSection,
} from "@/components/binders/binderApi";
import { NewBinderDialog } from "@/components/binders/NewBinderDialog";

/**
 * Binder (folder) navigation panel for the documents list — Roadmap #15.
 *
 * Built as a plain recursive component rather than pulled from a library:
 * there is no existing tree or nested-list primitive in this codebase, and a
 * binder tree is a handful of <ul>s. Bringing in a tree package, its virtual
 * scroller and its drag-and-drop model to render at most ten levels of
 * folders would be a large dependency for a small job.
 *
 * The whole tree arrives in ONE request (GET /api/document-binders returns the
 * flat list) and is assembled here. Binder names and structure are shared
 * across the tenant; what differs per user is what the binders are shown to
 * CONTAIN, and that filtering happens server-side against the same visibility
 * predicate the documents list uses. Nothing in this component decides who may
 * see a document.
 */

export type BinderRow = FullBinderRow;

interface BinderNode extends BinderRow {
  children: BinderNode[];
}

/** Flat rows -> a tree, children already sorted by the server's ORDER BY position, name. */
export function buildBinderTree(rows: BinderRow[]): BinderNode[] {
  const byId = new Map<number, BinderNode>();
  for (const r of rows) byId.set(r.id, { ...r, children: [] });
  const roots: BinderNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parent_binder_id === null ? null : byId.get(node.parent_binder_id);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** Ids of a binder and everything beneath it — the invalid destinations for a move. */
function subtreeIds(node: BinderNode, out: Set<number> = new Set()): Set<number> {
  out.add(node.id);
  for (const c of node.children) subtreeIds(c, out);
  return out;
}

function flatten(nodes: BinderNode[], depth = 0, out: Array<{ node: BinderNode; depth: number }> = []) {
  for (const n of nodes) {
    out.push({ node: n, depth });
    flatten(n.children, depth + 1, out);
  }
  return out;
}

type PendingDialog =
  | { kind: "create"; parentId: number | null; parentName: string | null }
  | { kind: "rename"; binder: BinderNode }
  | { kind: "move"; binder: BinderNode }
  | { kind: "delete"; binder: BinderNode };

export function DocumentBinderTree({
  selectedBinderId,
  onSelect,
  className,
}: {
  selectedBinderId: number | null;
  onSelect: (binderId: number | null) => void;
  className?: string;
}) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [dialog, setDialog] = useState<PendingDialog | null>(null);
  const [name, setName] = useState("");
  const [moveTarget, setMoveTarget] = useState<string>("root");

  // counts=1: caller-visible direct and RECURSIVE document counts per binder
  // (a parent's number includes every section beneath it). Its own cache key
  // because other screens read the plain list.
  // "Show archived" (migration 113): archived binders are left out by default.
  const [showArchived, setShowArchived] = useState(false);
  const q = useQuery({
    queryKey: ["document-binders", "tree-counts", showArchived],
    queryFn: () => apiFetch<{ binders: BinderRow[]; can_manage_all?: boolean }>(`/api/document-binders?counts=1${showArchived ? "&include_archived=1" : ""}`),
  });
  // Manage rights come from the server per row (owner, tenant admin or the
  // binders.manage permission); top-level ordering needs can_manage_all.
  const manages = (id: number | null): boolean => {
    if (id === null) return q.data?.can_manage_all === true;
    return (q.data?.binders ?? []).find((b) => b.id === id)?.can_manage === true;
  };
  const [dropOn, setDropOn] = useState<number | null>(null);
  const rootFlag = useMemo(() => {
    // The ROOT's show_section_numbers governs its whole tree.
    const rows = q.data?.binders ?? [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out = new Map<number, boolean>();
    for (const r of rows) {
      let cur: BinderRow | undefined = r;
      for (let i = 0; cur && cur.parent_binder_id !== null && i < 12; i++) cur = byId.get(cur.parent_binder_id);
      out.set(r.id, cur?.show_section_numbers ?? true);
    }
    return out;
  }, [q.data]);
  const siblingIds = (parentId: number | null) =>
    (q.data?.binders ?? []).filter((b) => b.parent_binder_id === parentId).map((b) => b.id);

  const tree = useMemo(() => buildBinderTree(q.data?.binders ?? []), [q.data]);
  const flat = useMemo(() => flatten(tree), [tree]);

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["document-binders"] });
    void qc.invalidateQueries({ queryKey: ["documents"] });
  }

  function closeDialog() {
    setDialog(null);
    setName("");
    setMoveTarget("root");
  }

  function onError(e: Error) {
    toast({ title: "Binder action failed", description: e.message, variant: "destructive" });
  }

  /** After NewBinderDialog creates a binder (plain or from a template). */
  function onCreated(binder: BinderRow) {
    refresh();
    // Reveal the new binder rather than leaving it hidden inside a collapsed
    // parent — otherwise "create" looks like it did nothing.
    if (binder.parent_binder_id !== null) {
      setExpanded((prev) => new Set(prev).add(binder.parent_binder_id!));
    }
    onSelect(binder.id);
    closeDialog();
  }

  const renameMut = useMutation({
    mutationFn: (v: { id: number; name: string }) =>
      apiPatch<{ binder: BinderRow }>(`/api/document-binders/${v.id}`, { name: v.name }),
    onSuccess: () => { refresh(); closeDialog(); },
    onError,
  });

  const moveMut = useMutation({
    mutationFn: (v: { id: number; parent_binder_id: number | null }) =>
      apiPatch<{ binder: BinderRow }>(`/api/document-binders/${v.id}`, {
        parent_binder_id: v.parent_binder_id,
      }),
    onSuccess: () => { refresh(); closeDialog(); },
    onError,
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/document-binders/${id}`),
    onSuccess: (_d, id) => {
      refresh();
      if (selectedBinderId === id) onSelect(null);
      closeDialog();
    },
    onError,
  });

  const reorderMut = useMutation({
    mutationFn: (v: { parent_binder_id: number | null; binder_ids: number[] }) =>
      apiPatch("/api/document-binders/order", v),
    onSuccess: refresh,
    onError,
  });

  /** Native HTML5 drop: onto a sibling = reorder (lands before it); elsewhere = nest inside. */
  function dropOnNode(e: React.DragEvent, target: BinderNode) {
    e.preventDefault();
    setDropOn(null);
    const src = readDrag<DragSection>(e, DND_SECTION);
    if (!src || src.binderId === target.id) return;
    const allowed = src.parentId === target.parent_binder_id
      ? manages(target.parent_binder_id)
      : manages(src.binderId) && manages(target.id);
    if (!allowed) {
      toast({ title: "You can't rearrange this binder", description: "Only its owner, a tenant admin or a user with the Manage Binders permission can.", variant: "destructive" });
      return;
    }
    if (src.parentId === target.parent_binder_id) {
      reorderMut.mutate({
        parent_binder_id: target.parent_binder_id,
        binder_ids: reorderIds(siblingIds(target.parent_binder_id), src.binderId, target.id),
      });
      return;
    }
    const srcNode = flat.find((f) => f.node.id === src.binderId)?.node;
    if (srcNode && subtreeIds(srcNode).has(target.id)) {
      toast({ title: "A binder cannot be moved inside itself", variant: "destructive" });
      return;
    }
    moveMut.mutate({ id: src.binderId, parent_binder_id: target.id });
  }

  function toggle(id: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // --------------------------------------------------------------------------
  // One row. Recursion lives here: a node renders its own children.
  // --------------------------------------------------------------------------
  function Node({ node, depth }: { node: BinderNode; depth: number }) {
    const isOpen = expanded.has(node.id);
    const isSelected = selectedBinderId === node.id;
    const hasChildren = node.children.length > 0;

    return (
      <li>
        <div
          className={cn(
            "group flex items-center gap-1 rounded-md pr-1 text-sm",
            isSelected ? "bg-accent text-accent-foreground font-medium" : "hover:bg-muted/60",
            dropOn === node.id && "ring-2 ring-primary",
          )}
          style={{ paddingLeft: `${depth * 14}px` }}
          draggable={node.can_manage === true}
          onDragStart={(e) => {
            e.dataTransfer.setData(DND_SECTION, JSON.stringify({ binderId: node.id, parentId: node.parent_binder_id } satisfies DragSection));
            e.dataTransfer.effectAllowed = "move";
          }}
          onDragOver={(e) => { if (hasDragType(e, DND_SECTION)) { e.preventDefault(); setDropOn(node.id); } }}
          onDragLeave={() => setDropOn((d) => (d === node.id ? null : d))}
          onDrop={(e) => dropOnNode(e, node)}
          title="Drag onto a sibling to reorder, or onto another binder to nest it there"
        >
          <button
            type="button"
            aria-label={hasChildren ? (isOpen ? "Collapse" : "Expand") : undefined}
            className="flex h-7 w-5 shrink-0 items-center justify-center text-muted-foreground"
            onClick={() => hasChildren && toggle(node.id)}
            tabIndex={hasChildren ? 0 : -1}
          >
            {hasChildren
              ? (isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />)
              : null}
          </button>

          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left"
            onClick={() => onSelect(isSelected ? null : node.id)}
            data-testid={`binder-node-${node.id}`}
            aria-current={isSelected ? "true" : undefined}
          >
            {isOpen
              ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              : <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            <span className={cn("truncate", node.lifecycle_status === "archived" && "text-muted-foreground line-through")}>{sectionLabel(node, rootFlag.get(node.id) ?? true)}</span>
            {node.lifecycle_status === "draft" && (
              <span className="shrink-0 rounded border px-1 text-[9px] uppercase text-muted-foreground" title="Draft: only you and tenant admins see it until a document is filed">draft</span>
            )}
            {node.lifecycle_status === "archived" && (
              <span className="shrink-0 rounded border px-1 text-[9px] uppercase text-muted-foreground" title="Archived: read-only until restored">archived</span>
            )}
            {typeof node.document_count_recursive === "number" && (
              <span className="ml-auto pl-1 text-[10px] text-muted-foreground" title={`${node.document_count ?? 0} directly in this binder`}>
                ({node.document_count_recursive})
              </span>
            )}
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
                aria-label={`Actions for ${node.name}`}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="truncate">{node.name}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <Link to={`/app/binders/${node.id}`} data-testid={`binder-open-page-${node.id}`}>
                  <ExternalLink className="mr-2 h-3.5 w-3.5" /> Open binder page
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!manages(node.parent_binder_id) || siblingIds(node.parent_binder_id).indexOf(node.id) <= 0}
                onSelect={() => {
                  const next = nudgeIds(siblingIds(node.parent_binder_id), node.id, -1);
                  if (next) reorderMut.mutate({ parent_binder_id: node.parent_binder_id, binder_ids: next });
                }}
              >
                <ArrowUp className="mr-2 h-3.5 w-3.5" /> Move up
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!manages(node.parent_binder_id) || (() => { const sib = siblingIds(node.parent_binder_id); return sib.indexOf(node.id) >= sib.length - 1; })()}
                onSelect={() => {
                  const next = nudgeIds(siblingIds(node.parent_binder_id), node.id, 1);
                  if (next) reorderMut.mutate({ parent_binder_id: node.parent_binder_id, binder_ids: next });
                }}
              >
                <ArrowDown className="mr-2 h-3.5 w-3.5" /> Move down
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={node.can_manage !== true}
                onSelect={() => setDialog({ kind: "create", parentId: node.id, parentName: node.name })}
              >
                <FolderPlus className="mr-2 h-3.5 w-3.5" /> New sub-binder
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={node.can_manage !== true}
                onSelect={() => { setName(node.name); setDialog({ kind: "rename", binder: node }); }}
              >
                <Pencil className="mr-2 h-3.5 w-3.5" /> Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={node.can_manage !== true}
                onSelect={() => {
                  setMoveTarget(node.parent_binder_id === null ? "root" : String(node.parent_binder_id));
                  setDialog({ kind: "move", binder: node });
                }}
              >
                <FolderInput className="mr-2 h-3.5 w-3.5" /> Move…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={node.can_manage !== true}
                className="text-destructive focus:text-destructive"
                onSelect={() => setDialog({ kind: "delete", binder: node })}
              >
                <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {hasChildren && isOpen && (
          <ul>
            {node.children.map((c) => (
              <Node key={c.id} node={c} depth={depth + 1} />
            ))}
          </ul>
        )}
      </li>
    );
  }

  // Destinations offered by the Move dialog: everything EXCEPT the binder being
  // moved and its own descendants. The server refuses those with a 409
  // binder_cycle regardless — this just avoids offering a choice that cannot work.
  const moveOptions = useMemo(() => {
    if (dialog?.kind !== "move") return [];
    const banned = subtreeIds(dialog.binder);
    return flat.filter(({ node }) => !banned.has(node.id));
  }, [dialog, flat]);

  return (
    <div className={cn("space-y-1.5", className)} data-testid="document-binder-tree">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <Library className="h-3.5 w-3.5" /> Binders
        </h2>
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7"
          aria-label="New binder"
          onClick={() => setDialog({ kind: "create", parentId: null, parentName: null })}
        >
          <FolderPlus className="h-3.5 w-3.5" />
        </Button>
      </div>

      <ul className="space-y-0.5">
        <li>
          <button
            type="button"
            className={cn(
              "flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-sm",
              selectedBinderId === null ? "bg-accent text-accent-foreground font-medium" : "hover:bg-muted/60",
            )}
            onClick={() => onSelect(null)}
            data-testid="binder-node-all"
          >
            <Library className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            All documents
          </button>
        </li>
        {tree.map((n) => (
          <Node key={n.id} node={n} depth={0} />
        ))}
      </ul>

      <label className="flex items-center gap-1.5 px-1.5 text-[11px] text-muted-foreground">
        <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} data-testid="toggle-tree-show-archived" />
        Show archived
      </label>
      {q.isLoading && (
        <p className="px-1.5 py-1 text-xs text-muted-foreground">Loading binders…</p>
      )}
      {!q.isLoading && tree.length === 0 && (
        <p className="px-1.5 py-1 text-xs text-muted-foreground">
          No binders yet. Create one to start filing documents.
        </p>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Create — the shared dialog (also used by the binder list page)       */}
      {/* ------------------------------------------------------------------ */}
      <NewBinderDialog
        open={dialog?.kind === "create"}
        parentId={dialog?.kind === "create" ? dialog.parentId : null}
        parentName={dialog?.kind === "create" ? dialog.parentName : null}
        onOpenChange={(o) => { if (!o) closeDialog(); }}
        onCreated={onCreated}
        onError={onError}
      />

      {/* ------------------------------------------------------------------ */}
      {/* Rename                                                              */}
      {/* ------------------------------------------------------------------ */}
      <Dialog
        open={dialog?.kind === "rename"}
        onOpenChange={(o) => { if (!o) closeDialog(); }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename binder</DialogTitle>
            <DialogDescription>Binder names must be unique among their siblings.</DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !name.trim()) return;
              if (dialog?.kind === "rename") renameMut.mutate({ id: dialog.binder.id, name: name.trim() });
            }}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={closeDialog}>Cancel</Button>
            <Button
              disabled={!name.trim() || renameMut.isPending}
              onClick={() => { if (dialog?.kind === "rename") renameMut.mutate({ id: dialog.binder.id, name: name.trim() }); }}
            >
              {renameMut.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Rename
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------------------------ */}
      {/* Move                                                                */}
      {/* ------------------------------------------------------------------ */}
      <Dialog open={dialog?.kind === "move"} onOpenChange={(o) => { if (!o) closeDialog(); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Move "{dialog?.kind === "move" ? dialog.binder.name : ""}"</DialogTitle>
            <DialogDescription>
              Its sub-binders and documents move with it. A binder cannot be moved inside itself
              or into one of its own sub-binders, so those are not offered.
            </DialogDescription>
          </DialogHeader>
          <select
            className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
            value={moveTarget}
            onChange={(e) => setMoveTarget(e.target.value)}
            aria-label="Destination binder"
          >
            <option value="root">Top level</option>
            {moveOptions.map(({ node, depth }) => (
              <option key={node.id} value={String(node.id)}>
                {" ".repeat(depth * 2)}{node.name}
              </option>
            ))}
          </select>
          <DialogFooter>
            <Button variant="ghost" onClick={closeDialog}>Cancel</Button>
            <Button
              disabled={moveMut.isPending}
              onClick={() => {
                if (dialog?.kind !== "move") return;
                moveMut.mutate({
                  id: dialog.binder.id,
                  parent_binder_id: moveTarget === "root" ? null : Number(moveTarget),
                });
              }}
            >
              {moveMut.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Move
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------------------------ */}
      {/* Delete — refused server-side when the binder is not empty           */}
      {/* ------------------------------------------------------------------ */}
      <Dialog open={dialog?.kind === "delete"} onOpenChange={(o) => { if (!o) closeDialog(); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete "{dialog?.kind === "delete" ? dialog.binder.name : ""}"?</DialogTitle>
            <DialogDescription>
              Only an empty binder can be deleted. If it still holds sub-binders or documents the
              server will refuse — move or remove them first. Deleting a binder never deletes a
              document.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={closeDialog}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={deleteMut.isPending}
              onClick={() => { if (dialog?.kind === "delete") deleteMut.mutate(dialog.binder.id); }}
            >
              {deleteMut.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
