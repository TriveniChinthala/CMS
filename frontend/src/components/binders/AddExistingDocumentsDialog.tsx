import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical, Loader2, Plus, Search } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { DND_LIBRARY_DOC, hasDragType, readDrag, sectionLabel } from "./binderApi";

/** Server cap per filing request (routes/document-binders.ts). */
export const MAX_ADD_PER_REQUEST = 500;

interface LibraryRow {
  id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
  document_state_name: string | null;
  brand_name: string | null;
  document_type_label: string | null;
  target_country: string | null;
}
interface Bucket { value: string; label?: string; count: number }
interface SearchResp {
  documents: LibraryRow[];
  total: number;
  facets: Record<"status" | "content_type" | "brand" | "country" | "therapy", Bucket[]>;
}

const FACETS: Array<{ key: "status" | "content_type" | "brand" | "country"; label: string; param: string }> = [
  { key: "status", label: "Status", param: "status" },
  { key: "content_type", label: "Content type", param: "content_type" },
  { key: "brand", label: "Brand", param: "brand_id" },
  { key: "country", label: "Country", param: "country" },
];

/**
 * Veeva "Add Existing Documents" palette.
 *
 * The Library, inside a dialog: the same server search (GET /api/documents
 * with facets — the full-text + faceted endpoint the Library uses, filtered by
 * the caller's own visibility predicate) with its status / content type /
 * brand / country facets. Add documents with the + button, by ticking several
 * and pressing Add, or by DRAGGING a row onto a section on the right (native
 * HTML5 drag-and-drop). Every add goes through POST
 * /api/document-binders/:id/documents, which re-checks canRead per document —
 * the palette cannot file anything its user could not file one at a time — and
 * is capped at MAX_ADD_PER_REQUEST per request.
 */
export function AddExistingDocumentsDialog({
  open, onOpenChange, sections, initialSectionId, showNumbers,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  sections: Array<{ id: number; name: string; section_number: string | null; depth: number }>;
  initialSectionId: number;
  showNumbers: boolean;
}) {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [page, setPage] = useState(1);
  const [facetSel, setFacetSel] = useState<Record<string, string[]>>({});
  const [checked, setChecked] = useState<number[]>([]);
  const [target, setTarget] = useState(initialSectionId);
  const [busy, setBusy] = useState(false);
  const [dropOver, setDropOver] = useState<number | null>(null);

  useEffect(() => { if (open) { setTarget(initialSectionId); setChecked([]); } }, [open, initialSectionId]);
  useEffect(() => {
    const t = setTimeout(() => { setDebounced(q.trim()); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const qs = useMemo(() => {
    const p = new URLSearchParams({ facets: "1", page: String(page), per_page: "25" });
    if (debounced) p.set("q", debounced);
    for (const f of FACETS) for (const v of facetSel[f.key] ?? []) p.append(f.param, v);
    return p.toString();
  }, [debounced, page, facetSel]);

  const lib = useQuery({
    queryKey: ["binder-palette", qs],
    queryFn: () => apiFetch<SearchResp>(`/api/documents?${qs}`),
    enabled: open,
    placeholderData: (prev) => prev,
  });
  const rows = lib.data?.documents ?? [];
  const totalPages = Math.max(1, Math.ceil((lib.data?.total ?? 0) / 25));

  async function add(ids: number[], sectionId: number) {
    if (ids.length === 0) return;
    if (ids.length > MAX_ADD_PER_REQUEST) {
      toast({ title: `At most ${MAX_ADD_PER_REQUEST} documents per add`, variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const res = await apiPost<{ added: number; alreadyPresent: number; skipped: number }>(
        `/api/document-binders/${sectionId}/documents`,
        ids.length === 1 ? { document_id: ids[0] } : { document_ids: ids },
      );
      const name = sections.find((s) => s.id === sectionId);
      const where = name ? sectionLabel(name, showNumbers) : "the section";
      toast({
        title: res.added === 0 && res.alreadyPresent > 0
          ? `Already in ${where} — nothing added`
          : `${res.added} added to ${where}`,
        description: [
          res.alreadyPresent ? `${res.alreadyPresent} already there` : null,
          res.skipped ? `${res.skipped} skipped (no access)` : null,
        ].filter(Boolean).join(" · ") || undefined,
      });
      setChecked((prev) => prev.filter((id) => !ids.includes(id)));
      void qc.invalidateQueries({ queryKey: ["document-binders"] });
      void qc.invalidateQueries({ queryKey: ["documents"] });
    } catch (e) {
      toast({ title: "Could not add", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  function toggleFacet(key: string, value: string) {
    setPage(1);
    setFacetSel((prev) => {
      const cur = prev[key] ?? [];
      return { ...prev, [key]: cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value] };
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-5xl max-h-[90vh] overflow-hidden" data-testid="binder-add-existing-dialog">
        <DialogHeader>
          <DialogTitle>Add existing documents</DialogTitle>
          <DialogDescription>
            Search the Library and add documents with +, by ticking several, or by dragging a row onto a
            section. Only documents you can open are listed; filing never changes who can see a document.
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-4 min-h-0 min-w-0 flex-1">
          {/* Facets */}
          <div className="hidden md:block w-40 shrink-0 overflow-y-auto space-y-3 text-sm">
            {FACETS.map((f) => {
              const buckets = lib.data?.facets?.[f.key] ?? [];
              if (buckets.length === 0) return null;
              return (
                <div key={f.key}>
                  <div className="text-xs font-semibold uppercase text-muted-foreground mb-1">{f.label}</div>
                  {buckets.slice(0, 12).map((b) => (
                    <label key={b.value} className="flex items-center gap-1.5 py-0.5 cursor-pointer">
                      <Checkbox checked={(facetSel[f.key] ?? []).includes(b.value)} onCheckedChange={() => toggleFacet(f.key, b.value)} />
                      <span className="truncate flex-1">{b.label ?? b.value}</span>
                      <span className="text-xs text-muted-foreground">{b.count}</span>
                    </label>
                  ))}
                </div>
              );
            })}
          </div>

          {/* Library list */}
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input className="pl-8" placeholder="Search the Library…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
            </div>
            <div className="border rounded-md overflow-y-auto flex-1 min-h-[240px]">
              {lib.isLoading && <p className="p-3 text-sm text-muted-foreground">Loading…</p>}
              {!lib.isLoading && rows.length === 0 && <p className="p-3 text-sm text-muted-foreground">No documents match.</p>}
              <ul>
                {rows.map((d) => (
                  <li
                    key={d.id}
                    draggable
                    onDragStart={(e) => {
                      const ids = checked.includes(d.id) ? checked : [d.id];
                      e.dataTransfer.setData(DND_LIBRARY_DOC, JSON.stringify(ids));
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    className="flex items-center gap-2 px-2 py-1.5 border-b last:border-b-0 text-sm hover:bg-muted/40"
                    data-testid={`palette-doc-${d.id}`}
                  >
                    <GripVertical className="h-3.5 w-3.5 text-muted-foreground cursor-grab" aria-hidden />
                    <Checkbox
                      checked={checked.includes(d.id)}
                      aria-label={`Select ${d.document_number}`}
                      onCheckedChange={() => setChecked((prev) => prev.includes(d.id) ? prev.filter((x) => x !== d.id) : [...prev, d.id])}
                    />
                    <span className="font-mono text-xs w-32 shrink-0 truncate">{d.document_number}</span>
                    <span className="flex-1 truncate">{d.title}</span>
                    <span className="text-xs text-muted-foreground truncate max-w-[120px]">{d.document_state_name ?? d.current_stage_name ?? ""}</span>
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Add ${d.document_number}`} disabled={busy} onClick={() => void add([d.id], target)}>
                      <Plus className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{lib.data ? `${lib.data.total} document${lib.data.total === 1 ? "" : "s"}` : ""}</span>
              <div className="flex-1" />
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
              <span>Page {page} of {totalPages}</span>
              <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          </div>

          {/* Drop targets */}
          <div className="w-44 lg:w-56 shrink-0 overflow-y-auto">
            <div className="text-xs font-semibold uppercase text-muted-foreground mb-1">Add to section</div>
            <ul className="space-y-1">
              {sections.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => setTarget(s.id)}
                    onDragOver={(e) => { if (hasDragType(e, DND_LIBRARY_DOC)) { e.preventDefault(); setDropOver(s.id); } }}
                    onDragLeave={() => setDropOver(null)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDropOver(null);
                      const ids = readDrag<number[]>(e, DND_LIBRARY_DOC);
                      if (ids) void add(ids, s.id);
                    }}
                    className={cn(
                      "w-full text-left rounded border px-2 py-1.5 text-sm truncate",
                      target === s.id ? "border-primary bg-primary/5 font-medium" : "hover:bg-muted/50",
                      dropOver === s.id && "ring-2 ring-primary",
                    )}
                    style={{ paddingLeft: `${8 + s.depth * 10}px` }}
                    aria-pressed={target === s.id}
                    data-testid={`palette-target-${s.id}`}
                  >
                    {sectionLabel(s, showNumbers)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <DialogFooter className="gap-2">
          <span className="text-xs text-muted-foreground mr-auto self-center">
            {checked.length > 0 ? `${checked.length} selected` : "Tip: drag a row onto a section"}
          </span>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
          <Button disabled={busy || checked.length === 0} onClick={() => void add(checked, target)} data-testid="palette-add-selected">
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
            Add {checked.length || ""} to {(() => { const s = sections.find((x) => x.id === target); return s ? sectionLabel(s, showNumbers) : "section"; })()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
