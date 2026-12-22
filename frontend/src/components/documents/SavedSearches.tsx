import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, Loader2, X } from "lucide-react";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/hooks/use-toast";
import type { SavedDocumentSearch, SavedSearchFilters } from "./document-filters";

/**
 * Saved filter sets for the document full-text / faceted search.
 *
 * Mirrors the Asset Library's saved-filters panel (pages/dam/AssetLibrary.tsx)
 * in behaviour — name it, click it to apply, X to remove — because it is the
 * same idea applied to a different search surface and there is no reason for a
 * user to learn it twice. It differs in one deliberate way: naming happens in
 * an inline field rather than window.prompt, so a name can be corrected and the
 * server's validation errors (duplicate handling, length) have somewhere to
 * land.
 *
 * Applying is purely local: it hands the stored filters back to the filter
 * hook, which re-populates the search box and facet checkboxes and lets the
 * existing search query re-fire. No second search endpoint is involved.
 */
export function SavedSearches({
  currentFilters,
  onApply,
}: {
  currentFilters: SavedSearchFilters;
  onApply: (filters: SavedSearchFilters) => void;
}) {
  const qc = useQueryClient();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");

  const saved = useQuery({
    queryKey: ["document-saved-searches"],
    queryFn: () => apiFetch<{ savedSearches: SavedDocumentSearch[] }>("/api/search/saved"),
  });

  const create = useMutation({
    mutationFn: (searchName: string) =>
      apiPost("/api/search/saved", { name: searchName, filters: currentFilters }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["document-saved-searches"] });
      setNaming(false);
      setName("");
      toast({ title: "Search saved" });
    },
    onError: (e: Error) =>
      toast({ title: "Could not save this search", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/search/saved/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["document-saved-searches"] }),
    onError: (e: Error) =>
      toast({ title: "Could not delete this search", description: e.message, variant: "destructive" }),
  });

  const rows = saved.data?.savedSearches ?? [];
  // Saving an empty search would store "show me everything" under a name.
  const hasSomethingToSave =
    currentFilters.q.trim() !== ""
    || currentFilters.statuses.length > 0
    || currentFilters.contentTypes.length > 0
    || currentFilters.brandIds.length > 0
    || currentFilters.therapyIds.length > 0
    || currentFilters.countries.length > 0;

  return (
    <div className="space-y-1" data-testid="document-saved-searches">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Saved Searches
      </h3>

      {rows.length === 0 && !naming && (
        <p className="text-xs text-muted-foreground">None saved yet.</p>
      )}

      {rows.map((s) => (
        <div key={s.id} className="flex items-center gap-1 text-sm">
          <button
            type="button"
            className="flex-1 text-left truncate hover:underline"
            title={s.filters.q ? `Search: ${s.filters.q}` : "Saved filter set"}
            onClick={() => onApply(s.filters)}
          >
            {s.name}
          </button>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6 shrink-0"
            aria-label={`Delete saved search ${s.name}`}
            disabled={remove.isPending}
            onClick={() => remove.mutate(s.id)}
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      ))}

      {naming ? (
        <form
          className="flex items-center gap-1 pt-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate(name.trim());
          }}
        >
          <Input
            autoFocus
            className="h-7 text-sm"
            placeholder="Name this search"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setNaming(false); setName(""); } }}
          />
          <Button type="submit" size="sm" className="h-7" disabled={!name.trim() || create.isPending}>
            {create.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : "Save"}
          </Button>
        </form>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          className="w-full justify-start px-0"
          disabled={!hasSomethingToSave}
          title={hasSomethingToSave ? undefined : "Run a search or pick a facet first"}
          onClick={() => setNaming(true)}
        >
          <Bookmark className="h-3.5 w-3.5 mr-1" /> Save current search
        </Button>
      )}
    </div>
  );
}
