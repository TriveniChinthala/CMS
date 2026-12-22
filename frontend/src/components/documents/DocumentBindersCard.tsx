import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderInput, Library, Loader2, X } from "lucide-react";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/hooks/use-toast";
import type { BinderRow } from "./DocumentBinderTree";

/**
 * Single-document binder membership — Roadmap #15.
 *
 * The counterpart to the bulk "Add to Binder" action in DocumentBulkToolbar:
 * on the document itself, you want to SEE where it is filed and adjust that
 * one document, which is a different question from "file these forty".
 *
 * GET /api/document-binders/for-document/:id is gated by the caller's own read
 * access to the document, so this component never has to reason about
 * visibility — if it can render the document at all, the server has already
 * decided the caller may see where it is filed.
 */
export function DocumentBindersCard({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);

  const memberOf = useQuery({
    queryKey: ["document-binders", "for-document", documentId],
    queryFn: () =>
      apiFetch<{ binders: Array<BinderRow & { can_remove?: boolean }> }>(`/api/document-binders/for-document/${documentId}`),
  });

  const allBinders = useQuery({
    queryKey: ["document-binders"],
    queryFn: () => apiFetch<{ binders: BinderRow[] }>("/api/document-binders"),
    enabled: open,
  });

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["document-binders"] });
  }

  function onError(e: Error) {
    toast({ title: "Binder action failed", description: e.message, variant: "destructive" });
  }

  const addMut = useMutation({
    mutationFn: (binderId: number) =>
      apiPost(`/api/document-binders/${binderId}/documents`, { document_id: documentId }),
    onSuccess: refresh,
    onError,
  });

  const removeMut = useMutation({
    mutationFn: (binderId: number) =>
      apiDelete(`/api/document-binders/${binderId}/documents/${documentId}`),
    onSuccess: refresh,
    onError,
  });

  const current = memberOf.data?.binders ?? [];
  const currentIds = useMemo(() => new Set(current.map((b) => b.id)), [current]);
  const available = (allBinders.data?.binders ?? []).filter((b) => !currentIds.has(b.id));

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="document-binders">
      <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
        <Library className="h-3.5 w-3.5" /> Binders
      </span>

      {current.length === 0 && !memberOf.isLoading && (
        <span className="text-xs text-muted-foreground">Not filed in any binder</span>
      )}

      {current.map((b) => (
        <span
          key={b.id}
          className="inline-flex items-center gap-1 rounded border bg-muted/60 px-1.5 py-0.5 text-xs"
          data-testid={`document-binder-chip-${b.id}`}
        >
          <Link to={`/app/binders/${b.id}`} className="hover:underline" title="Open binder page">{b.name}</Link>
          {/* -my-1 px-1: the hit area grows to 28px without the chip growing
              with it, so a thumb can hit the X without the row getting taller. */}
          <button
            type="button"
            aria-label={`Remove from ${b.name}`}
            className="-my-1 inline-flex h-7 w-6 items-center justify-center text-muted-foreground hover:text-destructive"
            // can_remove (server): a binder manager or whoever filed it.
            disabled={removeMut.isPending || b.can_remove === false}
            title={b.can_remove === false ? "Only the binder's owner, an admin or whoever filed it can remove it" : undefined}
            onClick={() => removeMut.mutate(b.id)}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </span>
      ))}

      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          {/* 44px tall below sm — a real tap target on a phone; the compact
              6-unit height is a desktop-only affordance. */}
          <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-0 h-auto sm:h-6 gap-1 px-1.5 text-xs">
            {addMut.isPending
              ? <Loader2 className="h-3 w-3 animate-spin" />
              : <FolderInput className="h-3 w-3" />}
            Add to binder
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-72 w-60 overflow-y-auto">
          <DropdownMenuLabel>File this document in…</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {allBinders.isLoading && <DropdownMenuItem disabled>Loading…</DropdownMenuItem>}
          {!allBinders.isLoading && available.length === 0 && (
            <DropdownMenuItem disabled>
              {currentIds.size > 0 ? "Already in every binder" : "No binders yet"}
            </DropdownMenuItem>
          )}
          {available.map((b) => (
            <DropdownMenuItem key={b.id} onSelect={() => addMut.mutate(b.id)}>
              {b.name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
