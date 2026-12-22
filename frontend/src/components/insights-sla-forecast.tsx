import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip as RTooltip } from "recharts";
import { apiFetch, apiPost } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  SLA_RISK_META, SlaRiskChip, slaRiskIcon,
  type SlaRiskLevel,
} from "@/components/documents/SlaPredictionPanel";
import { CalendarClock, ExternalLink, UserCog, ArrowUpCircle } from "lucide-react";

// Innovation Feature 3 — SLA Forecast widget for the Insights dashboard.

interface ForecastRow {
  document_id: number;
  document_number: string;
  title: string;
  current_stage_id: number | null;
  current_stage_name: string | null;
  assigned_user_id: number | null;
  assigned_user_name: string | null;
  priority: string | null;
  predicted_completion_date: string | null;
  predicted_days_remaining: number | null;
  sla_deadline: string | null;
  risk_level: SlaRiskLevel;
  confidence: number | null;
  computed_at: string;
}
interface ForecastResponse {
  counts: Record<SlaRiskLevel, number>;
  total: number;
  predictions: ForecastRow[];
}

const DONUT_ORDER: SlaRiskLevel[] = ["on_track", "at_risk", "likely_miss", "will_miss", "unknown"];

export function SlaForecastCard() {
  const navigate = useNavigate();
  const [reassignFor, setReassignFor] = useState<ForecastRow | null>(null);

  const q = useQuery({
    queryKey: ["analytics", "sla-forecast"],
    queryFn: () => apiFetch<ForecastResponse>("/api/analytics/sla-forecast"),
  });

  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  const data = q.data;
  if (!data || data.total === 0) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <CalendarClock className="h-4 w-4" /> SLA Forecast
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          No in-flight documents have a forecast yet. Predictions are computed nightly, and on demand
          the first time a document's detail page is opened.
        </CardContent>
      </Card>
    );
  }

  const donut = DONUT_ORDER
    .map((level) => ({ level, name: SLA_RISK_META[level].label, value: data.counts[level] ?? 0 }))
    .filter((d) => d.value > 0);
  const atRisk = data.predictions.filter((p) => p.risk_level !== "on_track");

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <CalendarClock className="h-4 w-4" /> SLA Forecast
            <span className="text-xs font-normal text-muted-foreground">
              {data.total} in flight · {atRisk.length} not on track
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-[200px_minmax(0,1fr)] gap-6">
          <div className="h-44">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={donut} dataKey="value" nameKey="name" innerRadius={40} outerRadius={66} paddingAngle={2}>
                  {donut.map((d) => <Cell key={d.level} fill={SLA_RISK_META[d.level].hex} />)}
                </Pie>
                <RTooltip />
              </PieChart>
            </ResponsiveContainer>
            <div className="flex flex-wrap gap-1.5 justify-center -mt-2">
              {donut.map((d) => (
                <span key={d.level} className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: SLA_RISK_META[d.level].hex }} />
                  {d.name} {d.value}
                </span>
              ))}
            </div>
          </div>

          <div className="min-w-0">
            {atRisk.length === 0 ? (
              <p className="text-sm text-muted-foreground">Every in-flight document is forecast to land on time.</p>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {atRisk.slice(0, 12).map((p) => (
                  <div key={p.document_id} className="flex items-start gap-2 text-xs border-b pb-2 last:border-b-0">
                    <div className="mt-0.5">{slaRiskIcon(p.risk_level, "h-3.5 w-3.5")}</div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Link to={`/app/documents/${p.document_id}`} className="font-mono hover:underline">
                          {p.document_number}
                        </Link>
                        <SlaRiskChip level={p.risk_level} />
                      </div>
                      <div className="truncate text-muted-foreground" title={p.title}>{p.title}</div>
                      <div className="text-muted-foreground">
                        {p.current_stage_name ?? "—"}
                        {p.predicted_completion_date && <> · forecast {p.predicted_completion_date}</>}
                        {p.sla_deadline && <> · due {p.sla_deadline}</>}
                        {p.assigned_user_name && <> · {p.assigned_user_name}</>}
                      </div>
                    </div>
                    <div className="flex items-center gap-0.5 flex-shrink-0">
                      <Button
                        size="sm" variant="ghost" className="h-6 w-6 p-0" title="View document"
                        onClick={() => navigate(`/app/documents/${p.document_id}`)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="sm" variant="ghost" className="h-6 w-6 p-0" title="Reassign"
                        onClick={() => setReassignFor(p)}
                      >
                        <UserCog className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="sm" variant="ghost" className="h-6 w-6 p-0" title="Escalate: raise the document's priority"
                        onClick={() => navigate(`/app/documents/${p.document_id}?escalate=1`)}
                      >
                        <ArrowUpCircle className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
                {atRisk.length > 12 && (
                  <p className="text-[11px] text-muted-foreground pt-1">
                    …and {atRisk.length - 12} more.
                  </p>
                )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {reassignFor && (
        <ReassignDialog row={reassignFor} onClose={() => setReassignFor(null)} />
      )}
    </>
  );
}

/**
 * Reuses the existing reassignment endpoint from the workflow build
 * (POST /api/documents/:id/reassign, services/taskPriority.ts) rather than
 * introducing a second assignment path.
 */
function ReassignDialog({ row, onClose }: { row: ForecastRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [toUserId, setToUserId] = useState("");
  const [reason, setReason] = useState("");

  const candidatesQ = useQuery({
    queryKey: ["documents", row.document_id, "reassign-candidates"],
    queryFn: () => apiFetch<{ candidates: Array<{ id: number; name: string | null; email: string }> }>(
      `/api/documents/${row.document_id}/reassign-candidates`,
    ),
  });

  const mut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${row.document_id}/reassign`, {
      to_user_id: Number(toUserId),
      reason: reason.trim() || null,
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["analytics", "sla-forecast"] });
      void qc.invalidateQueries({ queryKey: ["sla-prediction", row.document_id] });
      onClose();
    },
  });

  const candidates = candidatesQ.data?.candidates ?? [];

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reassign {row.document_number}</DialogTitle>
          <DialogDescription>
            Forecast to {SLA_RISK_META[row.risk_level].label.toLowerCase()}
            {row.sla_deadline ? ` its ${row.sla_deadline} deadline` : ""}. Reassigning moves it to
            another reviewer authorised to act at {row.current_stage_name ?? "the current stage"}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Select value={toUserId} onValueChange={setToUserId}>
            <SelectTrigger><SelectValue placeholder="Select a reviewer" /></SelectTrigger>
            <SelectContent>
              {candidates.map((c) => (
                <SelectItem key={c.id} value={String(c.id)}>{c.name ?? c.email}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {candidates.length === 0 && !candidatesQ.isLoading && (
            <p className="text-xs text-muted-foreground">
              No other user is authorised to act at this stage.
            </p>
          )}
          <Textarea
            placeholder="Reason (optional)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
          />
          {mut.isError && <p className="text-xs text-destructive">{(mut.error as Error).message}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!toUserId || mut.isPending} onClick={() => mut.mutate()}>
            {mut.isPending ? "Reassigning…" : "Reassign"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
