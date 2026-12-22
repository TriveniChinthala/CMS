import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Megaphone, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";

/**
 * Campaigns (F4) — the list screen. The membership view and its progress
 * rollup live on the detail page (campaigns/detail.tsx), matching how review
 * meetings are split.
 */

export const CAMPAIGNS_BASE = "/api/campaigns";

export interface Campaign {
  id: number;
  name: string;
  description: string | null;
  brand_id: number | null;
  brand_name: string | null;
  therapy_id: number | null;
  objective: string | null;
  target_audience: string | null;
  start_date: string | null;
  end_date: string | null;
  status: string;
  created_by: number;
  created_at: string;
  updated_at: string;
  document_count?: number | string;
  approved_count?: number | string;
}

interface Brand { id: number; name: string }

export const CAMPAIGN_STATUS_TONE: Record<string, string> = {
  planning: "bg-slate-50 text-slate-700 border-slate-200",
  in_development: "bg-sky-50 text-sky-700 border-sky-200",
  in_review: "bg-amber-50 text-amber-700 border-amber-200",
  active: "bg-emerald-50 text-emerald-700 border-emerald-200",
  completed: "bg-indigo-50 text-indigo-700 border-indigo-200",
  cancelled: "bg-rose-50 text-rose-700 border-rose-200",
};

export function CampaignStatusChip({ status }: { status: string }) {
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-xs whitespace-nowrap ${
        CAMPAIGN_STATUS_TONE[status] ?? CAMPAIGN_STATUS_TONE.planning
      }`}
    >
      {status.replace(/_/g, " ")}
    </span>
  );
}

/** "2 of 4 materials approved", plus a bar. */
export function CampaignProgress({ approved, total }: { approved: number; total: number }) {
  const pct = total > 0 ? Math.round((approved / total) * 100) : 0;
  return (
    <div className="min-w-[8rem]">
      <div className="text-xs">
        {total === 0
          ? "No materials yet"
          : `${approved} of ${total} material${total === 1 ? "" : "s"} approved`}
      </div>
      {total > 0 && (
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-muted">
          <div className="h-full rounded bg-emerald-500" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

export function formatDateRange(start: string | null, end: string | null): string {
  if (!start && !end) return "No dates set";
  const f = (s: string | null) => (s ? new Date(s).toLocaleDateString() : "—");
  return `${f(start)} → ${f(end)}`;
}

export default function CampaignsPage() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [creating, setCreating] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");

  const campaignsQ = useQuery({
    queryKey: ["campaigns", statusFilter],
    queryFn: () =>
      apiFetch<{ campaigns: Campaign[] }>(
        `${CAMPAIGNS_BASE}${statusFilter === "all" ? "" : `?status=${statusFilter}`}`,
      ),
  });
  const statusesQ = useQuery({
    queryKey: ["campaign-statuses"],
    queryFn: () => apiFetch<{ statuses: string[] }>(`${CAMPAIGNS_BASE}/statuses`),
    staleTime: Infinity,
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ["campaigns"] });

  const delMut = useMutation({
    mutationFn: (id: number) => apiDelete(`${CAMPAIGNS_BASE}/${id}`),
    onSuccess: () => { toast({ title: "Campaign deleted" }); refresh(); },
    onError: (e: Error) =>
      toast({ title: "Could not delete campaign", description: e.message, variant: "destructive" }),
  });

  const campaigns = campaignsQ.data?.campaigns ?? [];

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-6 lg:p-8">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <Megaphone className="h-6 w-6" /> Campaigns
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            One objective, one audience, several pieces of material across several channels — and
            one place to see how much of it is approved.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-40" data-testid="select-campaign-status-filter">
              <SelectValue placeholder="All statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              {(statusesQ.data?.statuses ?? []).map((s) => (
                <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={() => setCreating(true)} data-testid="button-new-campaign">
            <Plus className="mr-1.5 h-3.5 w-3.5" /> New Campaign
          </Button>
        </div>
      </div>

      <Card className="overflow-hidden p-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Campaign</TableHead>
                <TableHead className="w-32">Brand</TableHead>
                <TableHead className="w-28">Status</TableHead>
                <TableHead className="w-48">Progress</TableHead>
                <TableHead className="w-44">Dates</TableHead>
                <TableHead className="w-16" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaignsQ.isLoading && (
                <TableRow><TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                  <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!campaignsQ.isLoading && campaigns.length === 0 && (
                <TableRow><TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                  No campaigns yet. Create one, or generate a set of variants from a brief.
                </TableCell></TableRow>
              )}
              {campaigns.map((c) => (
                <TableRow key={c.id} data-testid={`campaign-row-${c.id}`}>
                  <TableCell>
                    <Link to={`/app/campaigns/${c.id}`} className="text-sm font-medium hover:underline">
                      {c.name}
                    </Link>
                    {c.objective && (
                      <div className="line-clamp-1 text-xs text-muted-foreground">{c.objective}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-sm">{c.brand_name ?? "—"}</TableCell>
                  <TableCell><CampaignStatusChip status={c.status} /></TableCell>
                  <TableCell>
                    <CampaignProgress
                      approved={Number(c.approved_count ?? 0)}
                      total={Number(c.document_count ?? 0)}
                    />
                  </TableCell>
                  <TableCell className="text-xs">{formatDateRange(c.start_date, c.end_date)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      aria-label={`Delete ${c.name}`}
                      onClick={() => {
                        void (async () => {
                          if (await confirm({
                            title: `Delete campaign "${c.name}"?`,
                            description:
                              "The campaign is removed. Its documents are released, not deleted — they keep their approvals and stay in the library.",
                            confirmLabel: "Delete",
                          })) delMut.mutate(c.id);
                        })();
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      {creating && (
        <CreateCampaignDialog onClose={() => setCreating(false)} onDone={() => { setCreating(false); refresh(); }} />
      )}
      {dialog}
    </div>
  );
}

function CreateCampaignDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [objective, setObjective] = useState("");
  const [brandId, setBrandId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [error, setError] = useState<string | null>(null);

  const brandsQ = useQuery({
    queryKey: ["brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });

  const mut = useMutation({
    mutationFn: () =>
      apiPost<{ campaign: Campaign }>(CAMPAIGNS_BASE, {
        name,
        objective: objective || null,
        brand_id: brandId ? Number(brandId) : null,
        start_date: startDate || null,
        end_date: endDate || null,
      }),
    onSuccess: () => { toast({ title: "Campaign created" }); onDone(); },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>New Campaign</DialogTitle>
          <DialogDescription>
            Group the material for one objective so its readiness can be tracked in one place.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="campaign-name">Name <span className="text-destructive">*</span></Label>
            <Input
              id="campaign-name"
              value={name}
              onChange={(e) => { setName(e.target.value); setError(null); }}
              placeholder="e.g. Q3 cardiology launch"
              data-testid="input-campaign-name"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="campaign-brand">Brand</Label>
            <Select value={brandId} onValueChange={setBrandId}>
              <SelectTrigger id="campaign-brand"><SelectValue placeholder="None" /></SelectTrigger>
              <SelectContent>
                {activeOnly(brandsQ.data, brandId).map((b) => (
                  <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="campaign-objective">Objective</Label>
            <Textarea
              id="campaign-objective"
              rows={2}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="What this campaign has to achieve."
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="campaign-start">Start date</Label>
              <Input id="campaign-start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="campaign-end">End date</Label>
              <Input id="campaign-end" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!name.trim() || mut.isPending}
            data-testid="button-confirm-create-campaign"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
