import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, FolderOpen, Globe, Images, Layers, Search, Sparkles, Tag, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { assetThumbUrl, humanBytes, type DamAsset, type DamSearchResponse } from "./types";

interface PortalConfig {
  is_enabled: boolean;
  portal_title: string;
  welcome_message: string | null;
  custom_css: string | null;
}

interface Categories {
  brands: Array<{ id: number; name: string; asset_count: number }>;
  content_types: Array<{ value: string; count: number }>;
  countries: Array<{ value: string; count: number }>;
  collections: Array<{ id: number; name: string; asset_count: number }>;
  latest_count: number;
}

type Selection =
  | { kind: "latest" }
  | { kind: "brand"; id: number; label: string }
  | { kind: "type"; value: string }
  | { kind: "country"; value: string }
  | { kind: "collection"; id: number; label: string };

function selectionQuery(sel: Selection, q: string): string {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (sel.kind === "brand") params.set("brand_id", String(sel.id));
  if (sel.kind === "type") params.set("asset_type", sel.value);
  if (sel.kind === "country") params.set("country_code", sel.value);
  if (sel.kind === "collection") params.set("collection_id", String(sel.id));
  return params.toString();
}

function selectionLabel(sel: Selection): string {
  switch (sel.kind) {
    case "latest": return "Latest approved";
    case "brand": return sel.label;
    case "type": return sel.value;
    case "country": return sel.value;
    case "collection": return sel.label;
  }
}

function CategoryTile({
  icon,
  label,
  count,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="rounded-lg border bg-card p-4 text-left hover:shadow-md hover:border-primary/40 transition-all"
    >
      <div className="flex items-center gap-2 text-muted-foreground">{icon}</div>
      <div className="mt-2 font-medium capitalize">{label}</div>
      {count != null && <div className="text-xs text-muted-foreground">{count} assets</div>}
    </button>
  );
}

export default function BrandPortalPage() {
  const [q, setQ] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [openAsset, setOpenAsset] = useState<DamAsset | null>(null);

  const config = useQuery({
    queryKey: ["portal-config"],
    queryFn: () => apiFetch<{ config: PortalConfig }>("/api/portal/config"),
  });
  const categories = useQuery({
    queryKey: ["portal-categories"],
    queryFn: () => apiFetch<Categories>("/api/portal/categories"),
  });
  const assets = useQuery({
    queryKey: ["portal-assets", selection, q],
    queryFn: () =>
      apiFetch<DamSearchResponse>(`/api/portal/assets?${selectionQuery(selection ?? { kind: "latest" }, q)}`),
    enabled: selection != null || q.trim().length > 0,
  });

  const cfg = config.data?.config;
  const cats = categories.data;
  const browsing = selection != null || q.trim().length > 0;

  return (
    <div className="p-8 space-y-8">
      {cfg?.custom_css && <style>{cfg.custom_css}</style>}

      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Images className="h-5 w-5" /> {cfg?.portal_title ?? "Brand Asset Portal"}
          </h1>
          {cfg?.welcome_message && (
            <p className="text-sm text-muted-foreground mt-1">{cfg.welcome_message}</p>
          )}
        </div>
        <div className="relative flex-1 min-w-[220px] max-w-md ml-auto">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search approved assets…"
            className="pl-8"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>

      {cfg && !cfg.is_enabled && (
        <Card className="p-3 text-sm text-muted-foreground">
          The portal is currently disabled for this tenant. You are seeing it because you have access to the CMS —
          field users will not until an administrator enables it.
        </Card>
      )}

      {!browsing && (
        <div className="space-y-5">
          <section className="space-y-2">
            <h2 className="text-sm font-semibold flex items-center gap-1.5">
              <Sparkles className="h-4 w-4" /> Latest approved
            </h2>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
              <CategoryTile
                icon={<Sparkles className="h-5 w-5" />}
                label="Browse latest"
                count={cats?.latest_count}
                onClick={() => setSelection({ kind: "latest" })}
              />
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold flex items-center gap-1.5"><Tag className="h-4 w-4" /> By brand</h2>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
              {cats?.brands.map((b) => (
                <CategoryTile
                  key={b.id}
                  icon={<Tag className="h-5 w-5" />}
                  label={b.name}
                  count={b.asset_count}
                  onClick={() => setSelection({ kind: "brand", id: b.id, label: b.name })}
                />
              ))}
              {cats?.brands.length === 0 && (
                <p className="text-sm text-muted-foreground col-span-full">No brands available to you.</p>
              )}
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold flex items-center gap-1.5"><Layers className="h-4 w-4" /> By content type</h2>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
              {cats?.content_types.map((t) => (
                <CategoryTile
                  key={t.value}
                  icon={<Layers className="h-5 w-5" />}
                  label={t.value}
                  count={t.count}
                  onClick={() => setSelection({ kind: "type", value: t.value })}
                />
              ))}
            </div>
          </section>

          {(cats?.countries.length ?? 0) > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold flex items-center gap-1.5"><Globe className="h-4 w-4" /> By country</h2>
              <div className="grid gap-3 grid-cols-2 sm:grid-cols-4 lg:grid-cols-6">
                {cats!.countries.map((c) => (
                  <CategoryTile
                    key={c.value}
                    icon={<Globe className="h-5 w-5" />}
                    label={c.value}
                    count={c.count}
                    onClick={() => setSelection({ kind: "country", value: c.value })}
                  />
                ))}
              </div>
            </section>
          )}

          {(cats?.collections.length ?? 0) > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold flex items-center gap-1.5"><FolderOpen className="h-4 w-4" /> Collections</h2>
              <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
                {cats!.collections.map((c) => (
                  <CategoryTile
                    key={c.id}
                    icon={<FolderOpen className="h-5 w-5" />}
                    label={c.name}
                    count={c.asset_count}
                    onClick={() => setSelection({ kind: "collection", id: c.id, label: c.name })}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {browsing && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setSelection(null); setQ(""); }}>
              <X className="h-4 w-4 mr-1" /> Back to categories
            </Button>
            {selection && <Badge variant="secondary">{selectionLabel(selection)}</Badge>}
            <span className="text-sm text-muted-foreground ml-auto">
              {assets.isLoading ? "Loading…" : `${assets.data?.total ?? 0} assets`}
            </span>
          </div>
          <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4">
            {assets.data?.assets.map((a) => (
              <Card
                key={a.id}
                className="overflow-hidden cursor-pointer hover:shadow-md transition-shadow"
                onClick={() => setOpenAsset(a)}
              >
                <div className="h-40 bg-muted/40 flex items-center justify-center overflow-hidden">
                  {assetThumbUrl(a) ? (
                    <img src={assetThumbUrl(a)!} alt={a.alt_text ?? ""} className="h-full w-full object-contain bg-white" loading="lazy" />
                  ) : (
                    <Images className="h-8 w-8 text-muted-foreground" />
                  )}
                </div>
                <div className="p-3 space-y-1.5">
                  <div className="font-medium text-sm truncate" title={a.file_name}>{a.file_name}</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {a.brand_name && <Badge variant="secondary" className="text-[10px]">{a.brand_name}</Badge>}
                    <Badge variant="outline" className="text-[10px] uppercase">{a.format}</Badge>
                  </div>
                  <Button
                    asChild
                    size="sm"
                    variant="outline"
                    className="w-full"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <a href={`/api/portal/assets/${a.id}/download`}>
                      <Download className="h-3.5 w-3.5 mr-1" /> Download
                    </a>
                  </Button>
                </div>
              </Card>
            ))}
          </div>
          {!assets.isLoading && (assets.data?.assets.length ?? 0) === 0 && (
            <Card className="p-10 text-center text-sm text-muted-foreground">
              Nothing approved here yet.
            </Card>
          )}
        </div>
      )}

      <Dialog open={openAsset != null} onOpenChange={(o) => !o && setOpenAsset(null)}>
        <DialogContent className={cn("max-w-3xl")}>
          {openAsset && (
            <div className="space-y-3">
              <h2 className="font-medium">{openAsset.file_name}</h2>
              {assetThumbUrl(openAsset) ? (
                <img
                  src={`/api/assets/${openAsset.id}/file`}
                  alt={openAsset.alt_text ?? openAsset.file_name}
                  className="w-full max-h-[55vh] object-contain rounded border bg-white"
                />
              ) : (
                <div className="rounded border p-10 text-center text-sm text-muted-foreground">
                  No inline preview for {openAsset.format}
                </div>
              )}
              {openAsset.description && <p className="text-sm">{openAsset.description}</p>}
              <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">Brand</span><span>{openAsset.brand_name ?? "—"}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Type</span><span>{openAsset.asset_type}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Format</span><span className="uppercase">{openAsset.format}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Size</span><span>{humanBytes(openAsset.file_size)}</span></div>
                {openAsset.width_px && (
                  <div className="flex justify-between"><span className="text-muted-foreground">Dimensions</span><span>{openAsset.width_px} × {openAsset.height_px}</span></div>
                )}
                <div className="flex justify-between"><span className="text-muted-foreground">Status</span><span>{openAsset.asset_status}</span></div>
              </div>
              <Button asChild className="w-full">
                <a href={`/api/portal/assets/${openAsset.id}/download`}>
                  <Download className="h-4 w-4 mr-1" /> Download original
                </a>
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
