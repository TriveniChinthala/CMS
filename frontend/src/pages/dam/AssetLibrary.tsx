import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Grid3x3, Images, List, Loader2, Search, Upload, Download, Bookmark, X,
} from "lucide-react";
import { apiFetch, apiDelete, apiPost } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { AssetDetailPanel } from "./AssetDetailPanel";
import { ExportProgressDialog } from "./ExportJobs";
import {
  ASSET_STATUS_STYLE, RIGHTS_STYLE, humanBytes, assetThumbUrl,
  type DamAsset, type DamSearchResponse, type FacetBucket,
} from "./types";

/**
 * The ZIP flavours offered on the bulk toolbar. `rendition_code` picks a named
 * rendition in place of the original; `include_all_renditions` ships the
 * original plus every rendition in a per-asset subfolder.
 */
const ZIP_PRESETS: Array<{
  key: string;
  label: string;
  description: string;
  body: Record<string, unknown>;
}> = [
  {
    key: "originals",
    label: "Download originals",
    description: "The uploaded files, as-is.",
    body: { include_metadata: false },
  },
  {
    key: "web",
    label: "Web optimized",
    description: "The 1200px web rendition of each asset.",
    body: { rendition_code: "web", include_metadata: false },
  },
  {
    key: "all",
    label: "All renditions",
    description: "Originals plus every generated size, foldered per asset.",
    body: { include_all_renditions: true, include_metadata: false },
  },
  {
    key: "metadata",
    label: "Originals + metadata.csv",
    description: "The originals with a spreadsheet of their DAM metadata.",
    body: { include_metadata: true },
  },
];

type FilterKey =
  | "asset_type" | "status" | "brand_id" | "therapy_id"
  | "country_code" | "channel" | "format" | "color";

interface Filters extends Partial<Record<FilterKey, string[]>> {
  rights_status?: string;
  uploaded_after?: string;
  uploaded_before?: string;
}

interface SavedSearch {
  id: number;
  name: string;
  filters: Record<string, unknown>;
}

const FACET_SECTIONS: Array<{ key: FilterKey; label: string; facet: keyof DamSearchResponse["facets"] }> = [
  { key: "asset_type", label: "Asset Type", facet: "asset_type" },
  { key: "status", label: "Status", facet: "status" },
  { key: "brand_id", label: "Brand", facet: "brand" },
  { key: "therapy_id", label: "Therapy", facet: "therapy" },
  { key: "country_code", label: "Country", facet: "country" },
  { key: "channel", label: "Channel", facet: "channel" },
  { key: "format", label: "Format", facet: "format" },
];

function buildQuery(filters: Filters, q: string, sort: string, page: number): string {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  for (const [key, value] of Object.entries(filters)) {
    if (Array.isArray(value)) {
      for (const v of value) params.append(key, v);
    } else if (value) {
      params.set(key, String(value));
    }
  }
  const [sortBy, sortOrder] = sort.split(":");
  params.set("sort_by", sortBy);
  params.set("sort_order", sortOrder ?? "desc");
  params.set("page", String(page));
  return params.toString();
}

function FacetSection({
  label,
  buckets,
  selected,
  onToggle,
}: {
  label: string;
  buckets: FacetBucket[];
  selected: string[];
  onToggle: (value: string) => void;
}) {
  if (buckets.length === 0) return null;
  return (
    <div className="space-y-1">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</h3>
      {buckets.map((b) => (
        <label key={b.value} className="flex items-center gap-2 text-sm cursor-pointer py-0.5">
          <Checkbox checked={selected.includes(b.value)} onCheckedChange={() => onToggle(b.value)} />
          <span className="flex-1 truncate">{b.label ?? b.value}</span>
          <span className="text-xs text-muted-foreground">{b.count}</span>
        </label>
      ))}
    </div>
  );
}

function AssetGridCard({
  asset,
  selected,
  onSelect,
  onOpen,
}: {
  asset: DamAsset;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
}) {
  const thumb = assetThumbUrl(asset);
  return (
    <Card
      className={cn(
        "overflow-hidden cursor-pointer group relative transition-shadow hover:shadow-md",
        selected && "ring-2 ring-primary",
      )}
      onClick={onOpen}
    >
      <div className="absolute top-2 left-2 z-10" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
        <Checkbox checked={selected} />
      </div>
      <div className="h-32 bg-muted/40 flex items-center justify-center overflow-hidden">
        {thumb ? (
          <img src={thumb} alt={asset.alt_text ?? ""} className="h-full w-full object-contain bg-white" loading="lazy" />
        ) : (
          <Images className="h-8 w-8 text-muted-foreground" />
        )}
      </div>
      <div className="p-2 space-y-1">
        <div className="text-sm font-medium truncate" title={asset.file_name}>{asset.file_name}</div>
        <div className="flex items-center gap-1 flex-wrap">
          <Badge variant="outline" className={cn("text-[10px]", ASSET_STATUS_STYLE[asset.asset_status ?? "draft"])}>
            {asset.asset_status}
          </Badge>
          {asset.brand_name && <Badge variant="secondary" className="text-[10px]">{asset.brand_name}</Badge>}
          {asset.rights_status !== "clear" && (
            <Badge variant="outline" className={cn("text-[10px]", RIGHTS_STYLE[asset.rights_status])}>
              {asset.rights_status}
            </Badge>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          {asset.width_px && asset.height_px ? `${asset.width_px}×${asset.height_px} · ` : ""}
          {asset.format?.toUpperCase()} · {humanBytes(asset.file_size)}
        </div>
      </div>
    </Card>
  );
}

export default function AssetLibraryPage() {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const [view, setView] = useState<"grid" | "list">("grid");
  const [sort, setSort] = useState("uploaded_at:desc");
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [openAssetId, setOpenAssetId] = useState<number | null>(null);
  const [pendingPreset, setPendingPreset] = useState<typeof ZIP_PRESETS[number] | null>(null);
  const [zipJobId, setZipJobId] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => { setDebouncedQ(q); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [q]);

  const queryString = useMemo(
    () => buildQuery(filters, debouncedQ, sort, page),
    [filters, debouncedQ, sort, page],
  );

  const search = useQuery({
    queryKey: ["dam-search", queryString],
    queryFn: () => apiFetch<DamSearchResponse>(`/api/dam/assets?${queryString}`),
  });

  const savedSearches = useQuery({
    queryKey: ["dam-saved-searches"],
    queryFn: () => apiFetch<{ savedSearches: SavedSearch[] }>("/api/dam/saved-searches"),
  });

  const saveSearch = useMutation({
    mutationFn: (name: string) => apiPost("/api/dam/saved-searches", { name, filters: { ...filters, q: debouncedQ } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-saved-searches"] });
      toast({ title: "Filter set saved" });
    },
  });

  const removeSearch = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/dam/saved-searches/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-saved-searches"] }),
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/dam/assets", { method: "POST", credentials: "include", body: form });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "upload_failed" }));
        throw new Error(err.error ?? "upload_failed");
      }
      return res.json();
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-search"] });
      toast({ title: "Asset uploaded to library" });
    },
    onError: (e: Error) => toast({ title: "Upload failed", description: e.message, variant: "destructive" }),
  });

  // Exports are queued server-side and polled: the POST returns a job id, not a
  // file, so a 500-asset bundle never has to be built inside a request.
  const startZipExport = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiPost<{ job_id: number }>("/api/dam/export/zip", { asset_ids: selectedIds, ...body }),
    onSuccess: (data) => {
      setPendingPreset(null);
      setZipJobId(data.job_id);
      void qc.invalidateQueries({ queryKey: ["dam-export-history"] });
    },
    onError: (e: Error) => {
      setPendingPreset(null);
      toast({ title: "Export failed", description: e.message, variant: "destructive" });
    },
  });

  function toggleFacet(key: FilterKey, value: string) {
    setPage(1);
    setFilters((prev) => {
      const current = prev[key] ?? [];
      const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
      return { ...prev, [key]: next.length > 0 ? next : undefined };
    });
  }

  function toggleSelected(id: number) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  const activeFilterCount = Object.values(filters).filter((v) =>
    Array.isArray(v) ? v.length > 0 : Boolean(v),
  ).length;
  const assets = search.data?.assets ?? [];
  const totalPages = Math.max(1, Math.ceil((search.data?.total ?? 0) / (search.data?.page_size ?? 48)));

  return (
    <div className="p-8 space-y-8">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search assets by name, description, tags…"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div className="flex rounded-md border">
          <Button
            size="sm"
            variant={view === "grid" ? "secondary" : "ghost"}
            className="rounded-r-none"
            onClick={() => setView("grid")}
            aria-label="Grid view"
          >
            <Grid3x3 className="h-4 w-4" />
          </Button>
          <Button
            size="sm"
            variant={view === "list" ? "secondary" : "ghost"}
            className="rounded-l-none"
            onClick={() => setView("list")}
            aria-label="List view"
          >
            <List className="h-4 w-4" />
          </Button>
        </div>
        <select
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
        >
          <option value="uploaded_at:desc">Newest first</option>
          <option value="uploaded_at:asc">Oldest first</option>
          <option value="file_name:asc">Name A–Z</option>
          <option value="file_size:desc">Largest first</option>
          <option value="expiry_date:asc">Expiring soonest</option>
        </select>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload.mutate(file);
            e.target.value = "";
          }}
        />
        <Button size="sm" onClick={() => fileInput.current?.click()} disabled={upload.isPending}>
          {upload.isPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
          Upload
        </Button>
      </div>

      <div className="flex gap-4 items-start">
        <div className="w-52 shrink-0 space-y-4 hidden lg:block">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Filters</h2>
            {activeFilterCount > 0 && (
              <Button size="sm" variant="ghost" onClick={() => { setFilters({}); setPage(1); }}>
                Clear
              </Button>
            )}
          </div>

          {FACET_SECTIONS.map((section) => (
            <FacetSection
              key={section.key}
              label={section.label}
              buckets={search.data?.facets[section.facet] ?? []}
              selected={filters[section.key] ?? []}
              onToggle={(v) => toggleFacet(section.key, v)}
            />
          ))}

          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Rights Status</h3>
            {(search.data?.facets.rights_status ?? []).map((b) => (
              <label key={b.value} className="flex items-center gap-2 text-sm cursor-pointer py-0.5">
                <Checkbox
                  checked={filters.rights_status === b.value}
                  onCheckedChange={() =>
                    setFilters((p) => ({ ...p, rights_status: p.rights_status === b.value ? undefined : b.value }))
                  }
                />
                <span className="flex-1 capitalize">{b.value}</span>
                <span className="text-xs text-muted-foreground">{b.count}</span>
              </label>
            ))}
          </div>

          {(search.data?.facets.color.length ?? 0) > 0 && (
            <div className="space-y-1">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Colour</h3>
              <div className="flex flex-wrap gap-1.5">
                {search.data!.facets.color.slice(0, 18).map((c) => (
                  <button
                    key={c.value}
                    title={`${c.value} (${c.count})`}
                    onClick={() => toggleFacet("color", c.value)}
                    className={cn(
                      "h-6 w-6 rounded border",
                      (filters.color ?? []).includes(c.value) && "ring-2 ring-primary",
                    )}
                    style={{ backgroundColor: c.value }}
                  />
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Uploaded</h3>
            <Input
              type="date"
              className="h-8"
              value={filters.uploaded_after ?? ""}
              onChange={(e) => setFilters((p) => ({ ...p, uploaded_after: e.target.value || undefined }))}
            />
            <Input
              type="date"
              className="h-8"
              value={filters.uploaded_before ?? ""}
              onChange={(e) => setFilters((p) => ({ ...p, uploaded_before: e.target.value || undefined }))}
            />
          </div>

          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Saved Filters</h3>
            {savedSearches.data?.savedSearches.map((s) => (
              <div key={s.id} className="flex items-center gap-1 text-sm">
                <button
                  className="flex-1 text-left truncate hover:underline"
                  onClick={() => {
                    const { q: savedQ, ...rest } = s.filters as Filters & { q?: string };
                    setFilters(rest as Filters);
                    setQ(savedQ ?? "");
                    setPage(1);
                  }}
                >
                  {s.name}
                </button>
                <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => removeSearch.mutate(s.id)}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              variant="ghost"
              className="w-full justify-start px-0"
              onClick={() => {
                const name = window.prompt("Name this filter set");
                if (name?.trim()) saveSearch.mutate(name.trim());
              }}
            >
              <Bookmark className="h-3.5 w-3.5 mr-1" /> Save current
            </Button>
          </div>
        </div>

        <div className="flex-1 min-w-0 space-y-3">
          {/* min-h-8 = the Export button's height, so the selection controls
              appearing don't push the grid down (M4). */}
          <div className="flex min-h-8 items-center justify-between text-sm text-muted-foreground">
            <span>
              {search.isLoading ? "Searching…" : `${search.data?.total ?? 0} assets`}
              {activeFilterCount > 0 ? ` · ${activeFilterCount} filters` : ""}
            </span>
            {selectedIds.length > 0 && (
              <div className="flex items-center gap-2">
                <span>{selectedIds.length} selected</span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="outline">
                      <Download className="h-3.5 w-3.5 mr-1" /> Export as ZIP
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64">
                    <DropdownMenuLabel>Export {selectedIds.length} asset(s)</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    {ZIP_PRESETS.map((preset) => (
                      <DropdownMenuItem
                        key={preset.key}
                        className="flex-col items-start gap-0.5"
                        onSelect={() => setPendingPreset(preset)}
                      >
                        <span>{preset.label}</span>
                        <span className="text-xs text-muted-foreground">{preset.description}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button size="sm" variant="ghost" onClick={() => setSelectedIds([])}>Clear</Button>
              </div>
            )}
          </div>

          {view === "grid" ? (
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-4">
              {assets.map((a) => (
                <AssetGridCard
                  key={a.id}
                  asset={a}
                  selected={selectedIds.includes(a.id)}
                  onSelect={() => toggleSelected(a.id)}
                  onOpen={() => setOpenAssetId(a.id)}
                />
              ))}
            </div>
          ) : (
            <Card className="p-0 overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted/50">
                  <tr>
                    <th className="w-8 px-2 py-2" />
                    <th className="text-left px-3 py-2 font-medium">Name</th>
                    <th className="text-left px-3 py-2 font-medium">Type</th>
                    <th className="text-left px-3 py-2 font-medium">Status</th>
                    <th className="text-left px-3 py-2 font-medium">Brand</th>
                    <th className="text-left px-3 py-2 font-medium">Size</th>
                    <th className="text-left px-3 py-2 font-medium">Uploaded</th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((a) => (
                    <tr key={a.id} className="border-t hover:bg-muted/40 cursor-pointer" onClick={() => setOpenAssetId(a.id)}>
                      <td className="px-2 py-1.5" onClick={(e) => { e.stopPropagation(); toggleSelected(a.id); }}>
                        <Checkbox checked={selectedIds.includes(a.id)} />
                      </td>
                      <td className="px-3 py-1.5 font-medium truncate max-w-[220px]">{a.file_name}</td>
                      <td className="px-3 py-1.5">{a.asset_type}</td>
                      <td className="px-3 py-1.5">
                        <Badge variant="outline" className={ASSET_STATUS_STYLE[a.asset_status ?? "draft"]}>
                          {a.asset_status}
                        </Badge>
                      </td>
                      <td className="px-3 py-1.5">{a.brand_name ?? "—"}</td>
                      <td className="px-3 py-1.5">{humanBytes(a.file_size)}</td>
                      <td className="px-3 py-1.5">{a.uploaded_at?.slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          {!search.isLoading && assets.length === 0 && (
            <Card className="p-10 text-center text-sm text-muted-foreground">
              No assets match these filters.
            </Card>
          )}

          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2">
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                Previous
              </Button>
              <span className="text-sm text-muted-foreground">Page {page} of {totalPages}</span>
              <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          )}
        </div>

        {openAssetId != null && (
          <AssetDetailPanel assetId={openAssetId} onClose={() => setOpenAssetId(null)} />
        )}
      </div>

      <Dialog
        open={pendingPreset != null}
        onOpenChange={(open) => { if (!open) setPendingPreset(null); }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{pendingPreset?.label}</DialogTitle>
            <DialogDescription>
              {pendingPreset?.description} Assets you are not entitled to download — expired,
              withdrawn, or rights-restricted — are skipped and listed on the finished export.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm">
            {selectedIds.length} asset(s) will be bundled. The export is built in the background
            and stays available for 24 hours.
          </p>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingPreset(null)}>Cancel</Button>
            <Button
              disabled={startZipExport.isPending}
              onClick={() => { if (pendingPreset) startZipExport.mutate(pendingPreset.body); }}
            >
              {startZipExport.isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              Start export
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ExportProgressDialog
        jobId={zipJobId}
        title="ZIP export"
        onOpenChange={(open) => { if (!open) setZipJobId(null); }}
      />
    </div>
  );
}
