import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Send, AlertTriangle, ChevronDown, ChevronRight, CalendarClock, CalendarPlus,
  Ban, ExternalLink,
} from "lucide-react";
import { PublishDialog } from "@/components/publishing/PublishDialog";
import { RecallDialog } from "@/components/publishing/RecallDialog";

interface Recipient {
  id: number;
  recipient_type: string;
  recipient_name: string | null;
  recipient_email: string | null;
  country_code: string | null;
  delivery_status: string;
  delivered_at: string | null;
  opened_at: string | null;
  failed_reason: string | null;
}

export interface Publication {
  id: number;
  document_id: number;
  channel_id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  approval_code: string;
  published_format: string;
  published_file_size: number | null;
  published_url: string | null;
  published_at: string | null;
  scheduled_at: string | null;
  expires_at: string | null;
  status: string;
  recall_reason: string | null;
  recalled_at: string | null;
  target_countries: string[];
  target_audiences: string[];
  publication_notes: string | null;
  published_by_name: string | null;
  recipient_count: number;
  version_published: number;
}

interface PublicationEngagement {
  publication_id: number;
  deliveries: number;
  opens: number;
  clicks: number;
  views: number;
  downloads: number;
  open_rate: number;
}

interface Summary {
  total_publications: number;
  active_channels: number;
  total_recipients: number;
  first_published_at: string | null;
  publications: Publication[];
}

const STATUS_STYLE: Record<string, string> = {
  active: "border-emerald-600/50 text-emerald-700 dark:text-emerald-400",
  scheduled: "border-sky-600/50 text-sky-700 dark:text-sky-400",
  expired: "border-muted-foreground/40 text-muted-foreground",
  recalled: "border-destructive/50 text-destructive",
  failed: "border-destructive/50 text-destructive",
  draft: "border-muted-foreground/40 text-muted-foreground",
};

function fmt(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function fmtDay(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

function fmtSize(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * The Publications tab.
 *
 * Shows the HISTORY, not just what is live: publication_records is an event log
 * and a recalled or expired publication stays on this list with its reason and
 * its date. "What was in market in March" is asked far more often than "what is
 * in market today", and a tab that only showed the latter could not answer it.
 */
export function PublicationsTab({
  documentId,
  documentNumber,
  isApproved,
  canRecall,
  canPublish,
}: {
  documentId: number;
  documentNumber: string;
  isApproved: boolean;
  canRecall: boolean;
  canPublish: boolean;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [expanded, setExpanded] = useState<number | null>(null);
  const [showPublish, setShowPublish] = useState(false);
  const [showRecall, setShowRecall] = useState(false);
  const [extending, setExtending] = useState<Publication | null>(null);
  const [newExpiry, setNewExpiry] = useState("");
  const [extendReason, setExtendReason] = useState("");

  const q = useQuery({
    queryKey: ["publication-summary", documentId],
    queryFn: () => apiFetch<Summary>(`/api/documents/${documentId}/publication-summary`),
  });

  /**
   * Engagement per publication, for the whole document in one request.
   *
   * Fetched alongside the summary rather than per expanded row: a document has
   * a handful of publications, and one query beats N lazy ones the moment
   * somebody expands two rows.
   */
  const engagementQ = useQuery({
    queryKey: ["publication-engagement", documentId],
    queryFn: () => apiFetch<{ by_publication: PublicationEngagement[] }>(
      `/api/analytics/publishing/document/${documentId}/engagement`,
    ),
  });

  const recipientsQ = useQuery({
    queryKey: ["publication-recipients", expanded],
    queryFn: () => apiFetch<{ recipients: Recipient[] }>(`/api/publications/${expanded}/recipients`),
    enabled: expanded !== null,
  });

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["publication-summary", documentId] });
    void qc.invalidateQueries({ queryKey: ["publications", documentId] });
  }

  const unpublish = useMutation({
    mutationFn: (id: number) => apiPost(`/api/publications/${id}/unpublish`, {}),
    onSuccess: refresh,
    onError: (e: Error) => toast({ title: "Could not unpublish", description: e.message, variant: "destructive" }),
  });

  const cancelSchedule = useMutation({
    mutationFn: (id: number) => apiPost(`/api/publications/${id}/unpublish`, {}),
    onSuccess: refresh,
    onError: (e: Error) => toast({ title: "Could not cancel", description: e.message, variant: "destructive" }),
  });

  const extend = useMutation({
    mutationFn: () => apiPost(`/api/publications/${extending!.id}/extend`, {
      new_expiry_date: new Date(newExpiry).toISOString(),
      reason: extendReason.trim(),
    }),
    onSuccess: () => {
      refresh();
      setExtending(null); setNewExpiry(""); setExtendReason("");
    },
    onError: (e: Error) => toast({ title: "Could not extend", description: e.message, variant: "destructive" }),
  });

  const publications = q.data?.publications ?? [];
  const engagementById = new Map(
    (engagementQ.data?.by_publication ?? []).map((e) => [e.publication_id, e]),
  );
  const hasAny = publications.length > 0;

  if (!isApproved && !hasAny) {
    return (
      <Card className="p-6 text-sm text-muted-foreground">
        This document has not been approved, so it cannot be published yet. Publishing becomes
        available once it reaches a stage that issues an approval code.
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {q.data && (
        <Card className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm">
              {hasAny ? (
                <>
                  <strong>{q.data.total_publications}</strong> publication
                  {q.data.total_publications === 1 ? "" : "s"} ·{" "}
                  <strong>{q.data.active_channels}</strong> channel
                  {q.data.active_channels === 1 ? "" : "s"} live
                  {q.data.total_recipients > 0 && (
                    <> · <strong>{q.data.total_recipients}</strong> recipient
                      {q.data.total_recipients === 1 ? "" : "s"}</>
                  )}
                  {q.data.first_published_at && (
                    <> · first published {fmtDay(q.data.first_published_at)}</>
                  )}
                </>
              ) : (
                <span className="text-muted-foreground">
                  Approved, and not yet published to any channel.
                </span>
              )}
            </div>
            <div className="flex gap-2">
              {canPublish && (
                <Button size="sm" onClick={() => setShowPublish(true)} data-testid="publications-publish">
                  <Send className="h-3.5 w-3.5 mr-1.5" /> Publish
                </Button>
              )}
              {canRecall && q.data.active_channels > 0 && (
                <Button
                  size="sm" variant="destructive"
                  onClick={() => setShowRecall(true)}
                  data-testid="publications-recall"
                >
                  <AlertTriangle className="h-3.5 w-3.5 mr-1.5" /> Recall all
                </Button>
              )}
            </div>
          </div>
        </Card>
      )}

      {q.isLoading && <Card className="p-4 text-sm text-muted-foreground">Loading…</Card>}

      {hasAny && (
        <Card className="divide-y">
          {publications.map((p) => {
            const isOpen = expanded === p.id;
            return (
              <div key={p.id} className="p-3" data-testid={`publication-${p.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    className="flex items-start gap-2 min-w-0 text-left"
                    onClick={() => setExpanded(isOpen ? null : p.id)}
                  >
                    {isOpen
                      ? <ChevronDown className="h-4 w-4 mt-0.5 flex-shrink-0 text-muted-foreground" />
                      : <ChevronRight className="h-4 w-4 mt-0.5 flex-shrink-0 text-muted-foreground" />}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{p.channel_name}</span>
                        <Badge variant="outline" className={`text-[10px] ${STATUS_STYLE[p.status] ?? ""}`}>
                          {p.status === "scheduled" ? "📅 Scheduled" : p.status}
                        </Badge>
                        {p.status === "scheduled" && p.scheduled_at && (
                          <span className="text-xs text-muted-foreground">{fmt(p.scheduled_at)}</span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {p.status === "scheduled"
                          ? `Booked by ${p.published_by_name ?? "—"}`
                          : `Published ${fmt(p.published_at)} by ${p.published_by_name ?? "—"}`}
                        {p.recipient_count > 0 && ` · ${p.recipient_count} recipient${p.recipient_count === 1 ? "" : "s"}`}
                        {p.expires_at && ` · expires ${fmtDay(p.expires_at)}`}
                      </div>
                      {(() => {
                        const e = engagementById.get(p.id);
                        if (!e || (e.deliveries + e.opens + e.views + e.clicks) === 0) return null;
                        return (
                          <div className="text-xs text-muted-foreground mt-0.5">
                            {e.deliveries > 0 && `${e.deliveries} delivered · `}
                            {e.opens > 0 && `${e.opens} opened (${(e.open_rate * 100).toFixed(0)}%) · `}
                            {e.views > 0 && `${e.views} viewed · `}
                            {e.clicks > 0 && `${e.clicks} clicked · `}
                            {e.downloads > 0 && `${e.downloads} downloaded`}
                          </div>
                        );
                      })()}
                      {p.status === "recalled" && p.recall_reason && (
                        <div className="text-xs text-destructive mt-1">
                          Recalled {fmtDay(p.recalled_at)}: {p.recall_reason}
                        </div>
                      )}
                    </div>
                  </button>

                  <div className="flex flex-wrap gap-1.5 flex-shrink-0">
                    {p.published_url && (
                      <Button variant="ghost" size="sm" asChild>
                        <a href={p.published_url} target="_blank" rel="noreferrer" aria-label="Open published file">
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      </Button>
                    )}
                    {p.status === "active" && (
                      <>
                        <Button
                          variant="outline" size="sm"
                          onClick={() => {
                            setExtending(p);
                            setNewExpiry("");
                            setExtendReason("");
                          }}
                        >
                          <CalendarPlus className="h-3.5 w-3.5 mr-1" /> Extend
                        </Button>
                        <Button
                          variant="outline" size="sm"
                          onClick={() => unpublish.mutate(p.id)}
                          disabled={unpublish.isPending}
                        >
                          <Ban className="h-3.5 w-3.5 mr-1" /> Unpublish
                        </Button>
                      </>
                    )}
                    {p.status === "scheduled" && (
                      <Button
                        variant="outline" size="sm"
                        onClick={() => cancelSchedule.mutate(p.id)}
                        disabled={cancelSchedule.isPending}
                      >
                        <CalendarClock className="h-3.5 w-3.5 mr-1" /> Cancel schedule
                      </Button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div className="mt-3 ml-6 grid gap-2 sm:grid-cols-2 text-xs">
                    <Detail label="Approval code at publish" value={p.approval_code} mono />
                    <Detail label="Document version" value={`v${p.version_published}`} />
                    <Detail label="Format" value={`${p.published_format} · ${fmtSize(p.published_file_size)}`} />
                    <Detail
                      label="Target markets"
                      value={p.target_countries.length > 0 ? p.target_countries.join(", ") : "not specified"}
                    />
                    <Detail
                      label="Target audiences"
                      value={p.target_audiences.length > 0 ? p.target_audiences.join(", ") : "not specified"}
                    />
                    <Detail label="Expires" value={fmtDay(p.expires_at)} />
                    {p.publication_notes && (
                      <div className="sm:col-span-2">
                        <Detail label="Notes" value={p.publication_notes} />
                      </div>
                    )}

                    {p.recipient_count > 0 && (
                      <div className="sm:col-span-2 mt-1">
                        <div className="text-muted-foreground mb-1">Recipients</div>
                        {recipientsQ.isLoading && <div className="text-muted-foreground">Loading…</div>}
                        <div className="rounded border divide-y">
                          {(recipientsQ.data?.recipients ?? []).map((r) => (
                            <div key={r.id} className="p-1.5 flex items-center justify-between gap-2">
                              <span className="truncate">
                                {r.recipient_name ?? r.recipient_email ?? r.country_code ?? "—"}
                                {r.recipient_email && r.recipient_name && (
                                  <span className="text-muted-foreground"> · {r.recipient_email}</span>
                                )}
                              </span>
                              <span className="flex items-center gap-1.5 flex-shrink-0">
                                {r.opened_at && (
                                  <Badge variant="outline" className="text-[10px]">opened</Badge>
                                )}
                                <Badge
                                  variant="outline"
                                  className={r.delivery_status === "failed"
                                    ? "text-[10px] border-destructive text-destructive"
                                    : "text-[10px]"}
                                  title={r.failed_reason ?? undefined}
                                >
                                  {r.delivery_status}
                                </Badge>
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </Card>
      )}

      <PublishDialog
        open={showPublish}
        onOpenChange={(o) => { setShowPublish(o); if (!o) refresh(); }}
        documentId={documentId}
        documentNumber={documentNumber}
      />
      <RecallDialog
        open={showRecall}
        onOpenChange={(o) => { setShowRecall(o); if (!o) refresh(); }}
        documentId={documentId}
        documentNumber={documentNumber}
      />

      <Dialog open={extending !== null} onOpenChange={(o) => { if (!o) setExtending(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Extend {extending?.channel_name} publication</DialogTitle>
            <DialogDescription>
              A publication cannot outlive its approval. The new date must fall on or before the
              approval code's own expiry — re-approve the document to go beyond that.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="extend-date">New expiry date</Label>
              <Input
                id="extend-date"
                type="date"
                value={newExpiry}
                onChange={(e) => setNewExpiry(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Currently {fmtDay(extending?.expires_at ?? null)}.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="extend-reason">Reason</Label>
              <Textarea
                id="extend-reason"
                rows={3}
                value={extendReason}
                onChange={(e) => setExtendReason(e.target.value)}
                placeholder="Recorded in the audit trail."
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setExtending(null)}>Cancel</Button>
            <Button
              disabled={!newExpiry || extendReason.trim().length === 0 || extend.isPending}
              onClick={() => extend.mutate()}
            >
              {extend.isPending ? "Extending…" : "Extend"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Detail({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <div className="text-muted-foreground">{label}</div>
      <div className={mono ? "font-mono" : ""}>{value}</div>
    </div>
  );
}

export default PublicationsTab;
