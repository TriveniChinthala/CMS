import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Images, Package, Search } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface PickedAsset {
  id: number;
  file_name: string;
  mime_type: string;
  asset_type: string | null;
  asset_status: string | null;
  brand_name: string | null;
  rights_status?: string;
}

interface SearchResponse {
  assets: PickedAsset[];
  total: number;
}

interface PackShotRow {
  id: number;
  asset_id: number;
  brand_name: string | null;
  country_code: string;
  version: number;
  file_name: string | null;
  mime_type: string | null;
  approval_status: string;
}

/**
 * Shared "insert an existing asset" picker — used by the document Assets tab
 * and by the design/template editor's image palette. Selection is by asset id,
 * so the caller decides what the pick means (usage record, canvas image, …).
 */
export function LibraryPickerDialog({
  open,
  onOpenChange,
  onPick,
  title = "Browse Library",
  approvedOnly = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (asset: PickedAsset) => void | Promise<void>;
  title?: string;
  approvedOnly?: boolean;
}) {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [selected, setSelected] = useState<PickedAsset | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q), 250);
    return () => clearTimeout(timer);
  }, [q]);

  const library = useQuery({
    queryKey: ["library-picker", debouncedQ, approvedOnly],
    queryFn: () => {
      const params = new URLSearchParams({ page_size: "40" });
      if (debouncedQ.trim()) params.set("q", debouncedQ.trim());
      if (approvedOnly) { params.append("status", "approved"); params.append("status", "active"); }
      return apiFetch<SearchResponse>(`/api/dam/assets?${params.toString()}`);
    },
    enabled: open,
  });

  const packShots = useQuery({
    queryKey: ["library-picker-packshots"],
    queryFn: () => apiFetch<{ packShots: PackShotRow[] }>("/api/packshots?is_current=true"),
    enabled: open,
  });

  function Tile({ asset, label }: { asset: PickedAsset; label?: string }) {
    const isSelected = selected?.id === asset.id;
    return (
      <button
        onClick={() => setSelected(asset)}
        className={cn(
          "rounded border overflow-hidden text-left hover:border-primary/50 transition-colors",
          isSelected && "ring-2 ring-primary",
        )}
      >
        <div className="h-24 bg-muted/40 flex items-center justify-center overflow-hidden">
          {asset.mime_type?.startsWith("image/") ? (
            <img src={`/api/assets/${asset.id}/file?thumb=1`} alt="" className="h-full w-full object-contain bg-white" loading="lazy" />
          ) : (
            <Images className="h-6 w-6 text-muted-foreground" />
          )}
        </div>
        <div className="p-1.5">
          <div className="text-xs truncate" title={asset.file_name}>{asset.file_name}</div>
          <div className="flex gap-1 mt-0.5 flex-wrap">
            {label && <Badge variant="secondary" className="text-[9px]">{label}</Badge>}
            {asset.brand_name && <Badge variant="outline" className="text-[9px]">{asset.brand_name}</Badge>}
            {asset.rights_status && asset.rights_status !== "clear" && (
              <Badge variant="outline" className="text-[9px] bg-amber-100 text-amber-800 border-amber-200">
                {asset.rights_status}
              </Badge>
            )}
          </div>
        </div>
      </button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <Tabs defaultValue="library">
          <TabsList>
            <TabsTrigger value="library"><Images className="h-3.5 w-3.5 mr-1" /> From Library</TabsTrigger>
            <TabsTrigger value="packshots"><Package className="h-3.5 w-3.5 mr-1" /> From Pack Shots</TabsTrigger>
          </TabsList>

          <TabsContent value="library" className="space-y-3 mt-3">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input placeholder="Search the asset library…" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-[45vh] overflow-y-auto">
              {library.data?.assets.map((a) => <Tile key={a.id} asset={a} />)}
            </div>
            {!library.isLoading && (library.data?.assets.length ?? 0) === 0 && (
              <p className="text-sm text-muted-foreground text-center py-6">
                No {approvedOnly ? "approved " : ""}assets match.
              </p>
            )}
          </TabsContent>

          <TabsContent value="packshots" className="space-y-3 mt-3">
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-[45vh] overflow-y-auto">
              {packShots.data?.packShots.map((p) => (
                <Tile
                  key={p.id}
                  label={`${p.country_code} v${p.version}`}
                  asset={{
                    id: p.asset_id,
                    file_name: p.file_name ?? `Pack shot #${p.id}`,
                    mime_type: p.mime_type ?? "",
                    asset_type: "packshot",
                    asset_status: p.approval_status === "approved" ? "approved" : "draft",
                    brand_name: p.brand_name,
                  }}
                />
              ))}
            </div>
            {!packShots.isLoading && (packShots.data?.packShots.length ?? 0) === 0 && (
              <p className="text-sm text-muted-foreground text-center py-6">No current pack shots.</p>
            )}
          </TabsContent>
        </Tabs>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={!selected}
            onClick={async () => {
              if (!selected) return;
              await onPick(selected);
              setSelected(null);
              onOpenChange(false);
            }}
          >
            Use this asset
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
