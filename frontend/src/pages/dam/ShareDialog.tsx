import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, Trash2 } from "lucide-react";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

interface ShareRow {
  id: number;
  share_token: string;
  shared_with_email: string | null;
  expires_at: string;
  max_downloads: number | null;
  download_count: number;
  has_password: boolean;
}

export function ShareDialog({
  open,
  onOpenChange,
  assetId,
  collectionId,
  title,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assetId?: number;
  collectionId?: number;
  title: string;
}) {
  const qc = useQueryClient();
  const [expiresInDays, setExpiresInDays] = useState("7");
  const [password, setPassword] = useState("");
  const [maxDownloads, setMaxDownloads] = useState("");
  const [email, setEmail] = useState("");
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);

  const existing = useQuery({
    queryKey: ["dam-shares", assetId],
    queryFn: () => apiFetch<{ shares: ShareRow[] }>(`/api/dam/assets/${assetId}/shares`),
    enabled: open && assetId != null,
  });

  const create = useMutation({
    mutationFn: () =>
      apiPost<{ share_url: string; token: string }>(
        assetId != null ? `/api/dam/assets/${assetId}/share` : `/api/dam/collections/${collectionId}/share`,
        {
          expires_in_days: Number(expiresInDays) || 7,
          password: password || undefined,
          max_downloads: Number(maxDownloads) > 0 ? Number(maxDownloads) : undefined,
          shared_with_email: email || undefined,
        },
      ),
    onSuccess: (data) => {
      setCreatedUrl(`${window.location.origin}${data.share_url}`);
      void qc.invalidateQueries({ queryKey: ["dam-shares", assetId] });
      toast({ title: "Share link created" });
    },
    onError: (e: Error) => toast({ title: "Could not create link", description: e.message, variant: "destructive" }),
  });

  const revoke = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/dam/shares/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-shares", assetId] }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Share “{title}”</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="share-expiry" className="text-xs">Expires in (days)</Label>
              <Input id="share-expiry" type="number" min={1} max={365} value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="share-max" className="text-xs">Max downloads</Label>
              <Input id="share-max" type="number" min={1} placeholder="unlimited" value={maxDownloads}
                onChange={(e) => setMaxDownloads(e.target.value)} />
            </div>
          </div>
          <div>
            <Label htmlFor="share-pass" className="text-xs">Password (optional)</Label>
            <Input id="share-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="share-email" className="text-xs">Restrict to email (optional)</Label>
            <Input id="share-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>

          {createdUrl && (
            <div className="flex items-center gap-2 rounded border bg-muted/40 px-2 py-1.5">
              <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="text-xs truncate flex-1">{createdUrl}</span>
              <Button size="icon" variant="ghost" className="h-7 w-7"
                onClick={() => {
                  void navigator.clipboard.writeText(createdUrl);
                  toast({ title: "Link copied" });
                }}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}

          {(existing.data?.shares.length ?? 0) > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold uppercase text-muted-foreground">Active links</h3>
              {existing.data!.shares.map((s) => (
                <div key={s.id} className="flex items-center gap-2 text-xs border rounded px-2 py-1.5">
                  <span className="flex-1 truncate">…{s.share_token.slice(-8)}</span>
                  {s.has_password && <Badge variant="secondary" className="text-[10px]">password</Badge>}
                  <span className="text-muted-foreground">
                    {s.download_count}{s.max_downloads ? `/${s.max_downloads}` : ""} dl
                  </span>
                  <span className="text-muted-foreground">{s.expires_at.slice(0, 10)}</span>
                  <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => revoke.mutate(s.id)}>
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button onClick={() => create.mutate()} disabled={create.isPending}>Create link</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
