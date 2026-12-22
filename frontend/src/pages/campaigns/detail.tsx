import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Plus, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { DocumentPicker } from "@/components/documents/document-picker";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import {
  CAMPAIGNS_BASE, CampaignProgress, CampaignStatusChip, formatDateRange, type Campaign,
} from "../campaigns";

/**
 * Campaign detail (F4) — every piece of material in the campaign, across
 * channels, with its workflow status and the campaign's readiness rollup.
 *
 * The rollup counts documents sitting at a stage that ISSUES AN APPROVAL CODE,
 * computed server-side, rather than matching a stage name — so it stays correct
 * for a tenant that renamed its approval stage.
 */

interface CampaignDocument {
  id: number;
  document_id: number;
  document_number: string;
  title: string;
  content_type: string | null;
  channel: string | null;
  added_at: string;
  current_stage_id: number;
  current_stage_name: string | null;
  is_approved: boolean;
  ai_generated: boolean;
}

export default function CampaignDetail() {
  const { id } = useParams<{ id: string }>();
  const campaignId = Number(id);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);

  const key = ["campaigns", campaignId];
  const q = useQuery({
    queryKey: key,
    queryFn: () =>
      apiFetch<{ campaign: Campaign; documents: CampaignDocument[] }>(
        `${CAMPAIGNS_BASE}/${campaignId}`,
      ),
    enabled: Number.isFinite(campaignId),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ["campaigns"] });
  };

  const statusesQ = useQuery({
    queryKey: ["campaign-statuses"],
    queryFn: () => apiFetch<{ statuses: string[] }>(`${CAMPAIGNS_BASE}/statuses`),
    staleTime: Infinity,
  });

  const statusMut = useMutation({
    mutationFn: (status: string) => apiPatch(`${CAMPAIGNS_BASE}/${campaignId}`, { status }),
    onSuccess: refresh,
    onError: (e: Error) =>
      toast({ title: "Could not change status", description: e.message, variant: "destructive" }),
  });

  const removeMut = useMutation({
    mutationFn: (documentId: number) =>
      apiDelete(`${CAMPAIGNS_BASE}/${campaignId}/documents/${documentId}`),
    onSuccess: refresh,
    onError: (e: Error) =>
      toast({ title: "Could not remove document", description: e.message, variant: "destructive" }),
  });

  if (!Number.isFinite(campaignId)) return <div className="p-8">Invalid campaign.</div>;
  if (q.isLoading) {
    return (
      <div className="p-8 text-sm text-muted-foreground">
        <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading…
      </div>
    );
  }
  if (!q.data) {
    return (
      <div className="p-8">
        <p className="text-sm text-muted-foreground">This campaign could not be found.</p>
        <Button variant="outline" size="sm" className="mt-3" onClick={() => navigate("/app/campaigns")}>
          Back to campaigns
        </Button>
      </div>
    );
  }

  const { campaign, documents } = q.data;
  const approved = documents.filter((d) => d.is_approved).length;

  // Grouped by channel, because "what is ready on each channel?" is the question
  // a campaign owner actually has.
  const byChannel = new Map<string, CampaignDocument[]>();
  for (const d of documents) {
    const channel = d.channel ?? "Unassigned channel";
    if (!byChannel.has(channel)) byChannel.set(channel, []);
    byChannel.get(channel)!.push(d);
  }

  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6 lg:p-8">
      <Link
        to="/app/campaigns"
        className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Campaigns
      </Link>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold">{campaign.name}</h1>
            <CampaignStatusChip status={campaign.status} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {campaign.brand_name ? `${campaign.brand_name} · ` : ""}
            {formatDateRange(campaign.start_date, campaign.end_date)}
          </p>
          {campaign.objective && (
            <p className="mt-2 max-w-2xl text-sm">{campaign.objective}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Select value={campaign.status} onValueChange={(v) => statusMut.mutate(v)}>
            <SelectTrigger className="w-40" data-testid="select-campaign-status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(statusesQ.data?.statuses ?? []).map((s) => (
                <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={() => setAdding(true)} data-testid="button-add-campaign-document">
            <Plus className="mr-1.5 h-3.5 w-3.5" /> Add Material
          </Button>
        </div>
      </div>

      <Card className="mb-4 p-4">
        <CampaignProgress approved={approved} total={documents.length} />
      </Card>

      {documents.length === 0 ? (
        <Card className="p-6 text-sm text-muted-foreground">
          Nothing in this campaign yet. Add existing material, or generate a set of variants from a
          brief — the variant set is filed here automatically.
        </Card>
      ) : (
        [...byChannel.entries()].map(([channel, rows]) => (
          <div key={channel} className="mb-4">
            <h2 className="mb-2 text-sm font-semibold">{channel}</h2>
            <Card className="overflow-hidden p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Material</TableHead>
                    <TableHead className="w-40">Content type</TableHead>
                    <TableHead className="w-40">Status</TableHead>
                    <TableHead className="w-16" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((d) => (
                    <TableRow key={d.id} data-testid={`campaign-doc-${d.document_id}`}>
                      <TableCell>
                        <Link
                          to={`/app/documents/${d.document_id}`}
                          className="text-sm font-medium hover:underline"
                        >
                          {d.title}
                        </Link>
                        <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                          {d.document_number}
                          {d.ai_generated && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded border border-violet-200 bg-violet-50 px-1 py-0.5 text-[10px] font-sans text-violet-700"
                              title="AI-generated"
                            >
                              <Sparkles className="h-2.5 w-2.5" /> AI
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">
                        {d.content_type?.replace(/_/g, " ") ?? "—"}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-xs ${
                            d.is_approved
                              ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                              : "border-slate-200 bg-slate-50 text-slate-700"
                          }`}
                        >
                          {d.current_stage_name ?? "—"}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          aria-label={`Remove ${d.document_number}`}
                          disabled={removeMut.isPending}
                          onClick={() => removeMut.mutate(d.document_id)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </div>
        ))
      )}

      <p className="mt-2 text-xs text-muted-foreground">
        This list shows only material you have access to. Adding a document to a campaign does not
        grant anyone access to it.
      </p>

      {adding && (
        <AddMaterialDialog
          campaignId={campaignId}
          existing={documents.map((d) => d.document_id)}
          onClose={() => setAdding(false)}
          onDone={() => { setAdding(false); refresh(); }}
        />
      )}
    </div>
  );
}

function AddMaterialDialog({
  campaignId, existing, onClose, onDone,
}: {
  campaignId: number; existing: number[]; onClose: () => void; onDone: () => void;
}) {
  const [choice, setChoice] = useState("");
  const [channel, setChannel] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () =>
      apiPost(`${CAMPAIGNS_BASE}/${campaignId}/documents`, {
        document_id: Number(choice),
        ...(channel.trim() ? { channel: channel.trim() } : {}),
      }),
    onSuccess: () => { toast({ title: "Added to campaign" }); onDone(); },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "document_not_readable"
          ? "You do not have access to that document."
          : e.message,
      ),
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Add Material</DialogTitle>
          <DialogDescription>
            Only documents you have access to can be added.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="campaign-doc">Document</Label>
            <DocumentPicker
              value={choice}
              onChange={(v) => { setChoice(v); setError(null); }}
              excludeIds={existing}
              emptyLabel="No documents available."
              id="campaign-doc"
              testId="select-campaign-document"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="campaign-channel">
              Channel <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id="campaign-channel"
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              placeholder="e.g. Email, Field, Congress"
              data-testid="input-campaign-channel"
            />
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!choice || mut.isPending}
            data-testid="button-confirm-add-campaign-document"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
