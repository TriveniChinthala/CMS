import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Package, CheckCircle2, Clock, AlertTriangle, History, Upload, XCircle } from "lucide-react";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

export interface PackShot {
  id: number;
  brand_id: number;
  brand_name: string | null;
  sku_id: number | null;
  sku_code: string | null;
  country_code: string;
  asset_id: number;
  version: number;
  artwork_reference: string | null;
  is_current: boolean;
  approval_status: string;
  review_notes: string | null;
  file_name: string | null;
  mime_type: string | null;
  usage_count: number;
  created_at: string;
}

const STATUS_STYLE: Record<string, string> = {
  approved: "bg-emerald-100 text-emerald-800 border-emerald-200",
  submitted: "bg-amber-100 text-amber-800 border-amber-200",
  pending: "bg-muted text-muted-foreground",
};

export function PackShotStatusBadge({ status }: { status: string }) {
  return (
    <Badge variant="outline" className={STATUS_STYLE[status] ?? STATUS_STYLE.pending}>
      {status.replace(/_/g, " ")}
    </Badge>
  );
}

function PackShotCard({
  packShot,
  onSupersede,
  onSubmit,
  onApprove,
  onReject,
  onHistory,
}: {
  packShot: PackShot;
  onSupersede: (p: PackShot) => void;
  onSubmit: (p: PackShot) => void;
  onApprove: (p: PackShot) => void;
  onReject: (p: PackShot) => void;
  onHistory: (p: PackShot) => void;
}) {
  return (
    <Card className="overflow-hidden flex flex-col">
      <div className="h-36 bg-muted/40 flex items-center justify-center overflow-hidden">
        {packShot.mime_type?.startsWith("image/") ? (
          <img
            src={`/api/assets/${packShot.asset_id}/file?thumb=1`}
            alt={packShot.file_name ?? ""}
            className="h-full w-full object-contain bg-white"
          />
        ) : (
          <Package className="h-10 w-10 text-muted-foreground" />
        )}
      </div>
      <div className="p-3 space-y-2 flex-1 flex flex-col">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-medium text-sm truncate">{packShot.brand_name ?? `Brand #${packShot.brand_id}`}</div>
            <div className="text-xs text-muted-foreground truncate">
              {packShot.country_code}
              {packShot.sku_code ? ` · ${packShot.sku_code}` : ""}
            </div>
          </div>
          <Badge variant="secondary" className="shrink-0">v{packShot.version}</Badge>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <PackShotStatusBadge status={packShot.approval_status} />
          {packShot.is_current && <Badge variant="outline" className="text-xs">current</Badge>}
          <span className="text-xs text-muted-foreground">used in {packShot.usage_count}</span>
        </div>
        {packShot.review_notes && (
          <p className="text-xs text-muted-foreground line-clamp-2">{packShot.review_notes}</p>
        )}
        <div className="flex flex-wrap gap-1.5 pt-1 mt-auto">
          <Button size="sm" variant="outline" onClick={() => onHistory(packShot)}>
            <History className="h-3.5 w-3.5 mr-1" /> History
          </Button>
          <Button size="sm" variant="outline" onClick={() => onSupersede(packShot)}>
            <Upload className="h-3.5 w-3.5 mr-1" /> Supersede
          </Button>
          {packShot.approval_status === "pending" && (
            <Button size="sm" variant="outline" onClick={() => onSubmit(packShot)}>Submit</Button>
          )}
          {packShot.approval_status === "submitted" && (
            <>
              <Button size="sm" onClick={() => onApprove(packShot)}>
                <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Approve
              </Button>
              <Button size="sm" variant="outline" onClick={() => onReject(packShot)}>
                <XCircle className="h-3.5 w-3.5 mr-1" /> Reject
              </Button>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

export default function PackShotsPage() {
  const qc = useQueryClient();
  const [supersedeTarget, setSupersedeTarget] = useState<PackShot | null>(null);
  const [rejectTarget, setRejectTarget] = useState<PackShot | null>(null);
  const [historyTarget, setHistoryTarget] = useState<PackShot | null>(null);
  const [supersedeAssetId, setSupersedeAssetId] = useState("");
  const [rejectNotes, setRejectNotes] = useState("");

  const list = useQuery({
    queryKey: ["packshots"],
    queryFn: () => apiFetch<{ packShots: PackShot[] }>("/api/packshots"),
  });
  const pending = useQuery({
    queryKey: ["packshots", "pending"],
    queryFn: () => apiFetch<{ packShots: PackShot[] }>("/api/packshots/pending-approval"),
  });
  const outdated = useQuery({
    queryKey: ["packshots", "outdated"],
    queryFn: () =>
      apiFetch<{ outdated: Array<{ document_id: number; document_number: string; title: string; brand_name: string | null; country_code: string; superseded_version: number; current_version: number | null }> }>(
        "/api/packshots/outdated-usage",
      ),
  });
  const history = useQuery({
    queryKey: ["packshots", historyTarget?.id],
    queryFn: () => apiFetch<{ versions: PackShot[] }>(`/api/packshots/${historyTarget!.id}`),
    enabled: historyTarget != null,
  });

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["packshots"] });
  }

  const act = useMutation({
    mutationFn: ({ id, action, body }: { id: number; action: string; body?: unknown }) =>
      apiPost(`/api/packshots/${id}/${action}`, body ?? {}),
    onSuccess: () => { refresh(); toast({ title: "Pack shot updated" }); },
    onError: (e: Error) => toast({ title: "Action failed", description: e.message, variant: "destructive" }),
  });

  const supersede = useMutation({
    mutationFn: ({ id, assetId }: { id: number; assetId: number }) =>
      apiPut(`/api/packshots/${id}/supersede`, { asset_id: assetId }),
    onSuccess: () => {
      refresh();
      setSupersedeTarget(null);
      setSupersedeAssetId("");
      toast({ title: "New pack shot version created" });
    },
    onError: (e: Error) => toast({ title: "Supersede failed", description: e.message, variant: "destructive" }),
  });

  const grouped = useMemo(() => {
    const byBrand = new Map<string, PackShot[]>();
    for (const p of list.data?.packShots ?? []) {
      const key = p.brand_name ?? `Brand #${p.brand_id}`;
      const bucket = byBrand.get(key);
      if (bucket) bucket.push(p);
      else byBrand.set(key, [p]);
    }
    return [...byBrand.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [list.data]);

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Package className="h-5 w-5" /> Pack Shots
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Approved product artwork per brand, SKU and market — versioned, with dependency tracking.
        </p>
      </div>

      {(pending.data?.packShots.length ?? 0) > 0 && (
        <Card className="p-4">
          <h2 className="text-sm font-medium flex items-center gap-2 mb-3">
            <Clock className="h-4 w-4 text-amber-600" /> Pending Approval
            <Badge variant="secondary">{pending.data!.packShots.length}</Badge>
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {pending.data!.packShots.map((p) => (
              <PackShotCard
                key={p.id}
                packShot={p}
                onHistory={setHistoryTarget}
                onSupersede={setSupersedeTarget}
                onSubmit={(x) => act.mutate({ id: x.id, action: "submit" })}
                onApprove={(x) => act.mutate({ id: x.id, action: "approve" })}
                onReject={setRejectTarget}
              />
            ))}
          </div>
        </Card>
      )}

      {(outdated.data?.outdated.length ?? 0) > 0 && (
        <Card className="p-4 border-amber-200">
          <h2 className="text-sm font-medium flex items-center gap-2 mb-3">
            <AlertTriangle className="h-4 w-4 text-amber-600" /> Documents using superseded pack shots
          </h2>
          <div className="space-y-1.5">
            {outdated.data!.outdated.map((o) => (
              <div key={`${o.document_id}-${o.superseded_version}`} className="text-sm flex flex-wrap gap-x-2">
                <a href={`/app/documents/${o.document_id}`} className="font-medium text-primary hover:underline">
                  {o.document_number}
                </a>
                <span className="text-muted-foreground truncate">{o.title}</span>
                <span className="text-xs text-muted-foreground">
                  {o.brand_name ?? ""} {o.country_code} · v{o.superseded_version}
                  {o.current_version ? ` → v${o.current_version}` : ""}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {list.isLoading && <p className="text-sm text-muted-foreground">Loading pack shots…</p>}
      {!list.isLoading && grouped.length === 0 && (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          No pack shots yet. Create one from an approved product artwork asset.
        </Card>
      )}

      {grouped.map(([brand, shots]) => (
        <div key={brand} className="space-y-2">
          <h2 className="text-sm font-medium">{brand}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {shots.map((p) => (
              <PackShotCard
                key={p.id}
                packShot={p}
                onHistory={setHistoryTarget}
                onSupersede={setSupersedeTarget}
                onSubmit={(x) => act.mutate({ id: x.id, action: "submit" })}
                onApprove={(x) => act.mutate({ id: x.id, action: "approve" })}
                onReject={setRejectTarget}
              />
            ))}
          </div>
        </div>
      ))}

      <Dialog open={supersedeTarget != null} onOpenChange={(o) => !o && setSupersedeTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Supersede pack shot</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            Creates the next version for {supersedeTarget?.brand_name} / {supersedeTarget?.country_code} and flags
            every document using the current artwork for review.
          </p>
          <Input
            placeholder="New asset ID"
            value={supersedeAssetId}
            onChange={(e) => setSupersedeAssetId(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setSupersedeTarget(null)}>Cancel</Button>
            <Button
              disabled={!Number(supersedeAssetId)}
              onClick={() =>
                supersede.mutate({ id: supersedeTarget!.id, assetId: Number(supersedeAssetId) })
              }
            >
              Create version
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rejectTarget != null} onOpenChange={(o) => !o && setRejectTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Reject pack shot</DialogTitle></DialogHeader>
          <Textarea
            placeholder="Why is this being sent back?"
            value={rejectNotes}
            onChange={(e) => setRejectNotes(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectTarget(null)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={!rejectNotes.trim()}
              onClick={() => {
                act.mutate({ id: rejectTarget!.id, action: "reject", body: { review_notes: rejectNotes } });
                setRejectTarget(null);
                setRejectNotes("");
              }}
            >
              Reject
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={historyTarget != null} onOpenChange={(o) => !o && setHistoryTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Version history</DialogTitle></DialogHeader>
          <div className="space-y-2 max-h-80 overflow-y-auto">
            {history.data?.versions.map((v) => (
              <div key={v.id} className="flex items-center justify-between text-sm border-b pb-1.5">
                <span>v{v.version} · {v.file_name ?? `asset #${v.asset_id}`}</span>
                <span className="flex items-center gap-2">
                  <PackShotStatusBadge status={v.approval_status} />
                  {v.is_current && <Badge variant="outline" className="text-xs">current</Badge>}
                </span>
              </div>
            ))}
            {history.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
