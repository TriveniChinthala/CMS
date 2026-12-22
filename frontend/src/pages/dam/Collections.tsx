import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FolderOpen, Plus, Share2, Sparkles, Trash2, X } from "lucide-react";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { ShareDialog } from "./ShareDialog";
import { AssetDetailPanel } from "./AssetDetailPanel";
import { assetThumbUrl, humanBytes, type DamAsset } from "./types";

interface Collection {
  id: number;
  name: string;
  description: string | null;
  collection_type: string;
  is_public: boolean;
  asset_count: number;
  created_by_name: string | null;
  cover_asset_id: number | null;
}

export default function CollectionsPage() {
  const qc = useQueryClient();
  const [openId, setOpenId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [shareTarget, setShareTarget] = useState<Collection | null>(null);
  const [openAssetId, setOpenAssetId] = useState<number | null>(null);
  const [form, setForm] = useState({ name: "", description: "", smart: false, rules: "" });

  const list = useQuery({
    queryKey: ["dam-collections"],
    queryFn: () => apiFetch<{ collections: Collection[] }>("/api/dam/collections"),
  });

  const detail = useQuery({
    queryKey: ["dam-collection", openId],
    queryFn: () => apiFetch<{ collection: Collection; assets: DamAsset[] }>(`/api/dam/collections/${openId}/assets`),
    enabled: openId != null,
  });

  const create = useMutation({
    mutationFn: () => {
      let smartRules: unknown;
      if (form.smart && form.rules.trim()) {
        try { smartRules = JSON.parse(form.rules); }
        catch { throw new Error("Smart rules must be valid JSON, e.g. {\"status\":[\"approved\"]}"); }
      }
      return apiPost("/api/dam/collections", {
        name: form.name,
        description: form.description || undefined,
        collection_type: form.smart ? "smart" : "manual",
        smart_rules: smartRules,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-collections"] });
      setCreating(false);
      setForm({ name: "", description: "", smart: false, rules: "" });
      toast({ title: "Collection created" });
    },
    onError: (e: Error) => toast({ title: "Could not create", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/dam/collections/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-collections"] });
      setOpenId(null);
      toast({ title: "Collection deleted (assets kept)" });
    },
  });

  const removeAsset = useMutation({
    mutationFn: (assetId: number) => apiDelete(`/api/dam/collections/${openId}/assets/${assetId}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-collection", openId] }),
  });

  if (openId != null) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setOpenId(null)}>
            <ArrowLeft className="h-4 w-4 mr-1" /> All collections
          </Button>
          <h1 className="text-lg font-semibold flex-1">{detail.data?.collection.name ?? "Loading…"}</h1>
          {detail.data?.collection && (
            <>
              <Button size="sm" variant="outline" onClick={() => setShareTarget(detail.data!.collection)}>
                <Share2 className="h-3.5 w-3.5 mr-1" /> Share
              </Button>
              <Button size="sm" variant="outline" onClick={() => remove.mutate(openId)}>
                <Trash2 className="h-3.5 w-3.5 mr-1" /> Delete
              </Button>
            </>
          )}
        </div>
        {detail.data?.collection.collection_type === "smart" && (
          <p className="text-sm text-muted-foreground flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5" /> Smart collection — membership is evaluated live from its rules.
          </p>
        )}
        <div className="flex gap-4 items-start">
          <div className="flex-1 grid gap-3 grid-cols-2 sm:grid-cols-3 xl:grid-cols-4">
            {detail.data?.assets.map((a) => (
              <Card key={a.id} className="overflow-hidden cursor-pointer group relative" onClick={() => setOpenAssetId(a.id)}>
                {detail.data!.collection.collection_type !== "smart" && (
                  <button
                    className="absolute top-1.5 right-1.5 z-10 rounded bg-background/80 p-1 opacity-0 group-hover:opacity-100"
                    onClick={(e) => { e.stopPropagation(); removeAsset.mutate(a.id); }}
                    aria-label="Remove from collection"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                <div className="h-28 bg-muted/40 flex items-center justify-center overflow-hidden">
                  {assetThumbUrl(a) ? (
                    <img src={assetThumbUrl(a)!} alt="" className="h-full w-full object-contain bg-white" loading="lazy" />
                  ) : (
                    <FolderOpen className="h-7 w-7 text-muted-foreground" />
                  )}
                </div>
                <div className="p-2">
                  <div className="text-sm truncate">{a.file_name}</div>
                  <div className="text-xs text-muted-foreground">{humanBytes(a.file_size)}</div>
                </div>
              </Card>
            ))}
            {detail.data?.assets.length === 0 && (
              <Card className="p-8 col-span-full text-center text-sm text-muted-foreground">
                No assets in this collection yet.
              </Card>
            )}
          </div>
          {openAssetId != null && (
            <AssetDetailPanel assetId={openAssetId} onClose={() => setOpenAssetId(null)} />
          )}
        </div>
        {shareTarget && (
          <ShareDialog
            open
            onOpenChange={(o) => !o && setShareTarget(null)}
            collectionId={shareTarget.id}
            title={shareTarget.name}
          />
        )}
      </div>
    );
  }

  return (
    <div className="p-8 space-y-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <FolderOpen className="h-5 w-5" /> Collections
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Curated sets of assets — manual, or smart sets that stay in sync with a saved rule.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4 mr-1" /> New collection
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {list.data?.collections.map((c) => (
          <Card key={c.id} className="p-4 cursor-pointer hover:shadow-md transition-shadow" onClick={() => setOpenId(c.id)}>
            <div className="flex items-start justify-between gap-2">
              <h2 className="font-medium">{c.name}</h2>
              {c.collection_type === "smart" && (
                <Badge variant="secondary" className="shrink-0"><Sparkles className="h-3 w-3 mr-1" />smart</Badge>
              )}
            </div>
            {c.description && <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{c.description}</p>}
            <div className="text-xs text-muted-foreground mt-3">
              {c.collection_type === "smart" ? "Rule-based" : `${c.asset_count} assets`}
              {c.created_by_name ? ` · ${c.created_by_name}` : ""}
              {!c.is_public ? " · private" : ""}
            </div>
          </Card>
        ))}
        {list.data?.collections.length === 0 && (
          <Card className="p-8 col-span-full text-center text-sm text-muted-foreground">
            No collections yet.
          </Card>
        )}
      </div>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader><DialogTitle>New collection</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="coll-name" className="text-xs">Name</Label>
              <Input id="coll-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="coll-desc" className="text-xs">Description</Label>
              <Textarea id="coll-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.smart} onChange={(e) => setForm({ ...form, smart: e.target.checked })} />
              Smart collection (membership from a rule)
            </label>
            {form.smart && (
              <div>
                <Label htmlFor="coll-rules" className="text-xs">Rules (JSON)</Label>
                <Textarea
                  id="coll-rules"
                  placeholder={'{"status":["approved"],"asset_type":["packshot"]}'}
                  value={form.rules}
                  onChange={(e) => setForm({ ...form, rules: e.target.value })}
                />
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreating(false)}>Cancel</Button>
            <Button disabled={!form.name.trim()} onClick={() => create.mutate()}>Create</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
