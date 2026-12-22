import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { AlertTriangle, Loader2 } from "lucide-react";

const MIN_REASON = 20;

interface PublicationRow {
  id: number;
  channel_name: string;
  status: string;
  recipient_count: number;
  scheduled_at: string | null;
}

interface ChannelAction {
  channel_code: string;
  channel_name: string;
  action: string;
  performed_by: "system" | "manual_action_required";
}

interface RecallResult {
  publications_recalled: number;
  recipients_notified: number;
  channels_affected: string[];
  actions_taken: ChannelAction[];
  translations_flagged: number;
  stakeholders_notified: number;
  withdrawn_stage: { id: number; name: string } | null;
}

const URGENCIES: Array<{ value: string; label: string; help: string }> = [
  {
    value: "immediate",
    label: "Immediate",
    help: "Stop use now. Use for safety issues and anything a regulator would act on.",
  },
  {
    value: "end_of_day",
    label: "End of day",
    help: "Withdraw by close of business today.",
  },
  {
    value: "end_of_week",
    label: "End of week",
    help: "Planned withdrawal — a superseded version is taking its place.",
  },
];

/**
 * The recall dialog.
 *
 * Shows WHAT IS ACTUALLY IN MARKET before asking for confirmation — channels
 * and recipient counts — because "recall this document" means nothing until you
 * know it went to 1,400 prescribers on three channels.
 *
 * Afterwards it shows a CHECKLIST, not a success message. Every channel action
 * this system cannot perform itself comes back as manual_action_required, and
 * rendering those as "done" would tell a compliance officer the material is out
 * of market when it is still on a website.
 */
export function RecallDialog({
  documentId,
  documentNumber,
  open,
  onOpenChange,
}: {
  documentId: number;
  documentNumber: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const [urgency, setUrgency] = useState("immediate");
  const [replacement, setReplacement] = useState("");
  const [result, setResult] = useState<RecallResult | null>(null);

  useEffect(() => {
    if (!open) { setReason(""); setUrgency("immediate"); setReplacement(""); setResult(null); }
  }, [open]);

  const publicationsQ = useQuery({
    queryKey: ["publications", documentId],
    queryFn: () => apiFetch<{ publications: PublicationRow[] }>(
      `/api/documents/${documentId}/publications`,
    ),
    enabled: open,
  });

  const live = (publicationsQ.data?.publications ?? []).filter(
    (p) => p.status === "active" || p.status === "scheduled",
  );
  const totalRecipients = live.reduce((n, p) => n + p.recipient_count, 0);

  const recall = useMutation({
    mutationFn: () => apiPost<RecallResult>(`/api/documents/${documentId}/recall`, {
      reason: reason.trim(),
      urgency,
      replacement_document_id: replacement.trim() ? Number(replacement.trim()) : null,
    }),
    onSuccess: (data) => {
      setResult(data);
      void qc.invalidateQueries({ queryKey: ["publications", documentId] });
      void qc.invalidateQueries({ queryKey: ["publication-summary", documentId] });
      void qc.invalidateQueries({ queryKey: ["document", documentId] });
      void qc.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  const reasonOk = reason.trim().length >= MIN_REASON;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-4 w-4" /> Recall {documentNumber}
          </DialogTitle>
          <DialogDescription>
            {result
              ? "Recall recorded. The actions below still need a person."
              : "This withdraws the material from every channel it is on and sends an urgent "
                + "notice to everyone who received it."}
          </DialogDescription>
        </DialogHeader>

        {!result && (
          <div className="space-y-4">
            <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
              {publicationsQ.isLoading && (
                <span className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading publications…
                </span>
              )}
              {!publicationsQ.isLoading && live.length === 0 && (
                <span className="text-muted-foreground">
                  Nothing is currently published or scheduled for this document.
                </span>
              )}
              {live.length > 0 && (
                <>
                  <div className="font-medium mb-1.5">
                    Currently in market on {live.length} channel{live.length === 1 ? "" : "s"}
                    {totalRecipients > 0 && `, ${totalRecipients} recipient${totalRecipients === 1 ? "" : "s"}`}
                  </div>
                  <ul className="space-y-1">
                    {live.map((p) => (
                      <li key={p.id} className="flex items-center gap-2 text-xs">
                        <Badge variant="outline" className="text-[10px]">{p.status}</Badge>
                        <span>{p.channel_name}</span>
                        {p.recipient_count > 0 && (
                          <span className="text-muted-foreground">
                            — {p.recipient_count} recipient{p.recipient_count === 1 ? "" : "s"}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {live.some((p) => p.status === "scheduled") && (
                    <p className="text-xs mt-2 text-muted-foreground">
                      Scheduled publications are cancelled too — otherwise this material would
                      publish itself after the recall.
                    </p>
                  )}
                </>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="recall-reason">Reason</Label>
              <Textarea
                id="recall-reason"
                rows={4}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why is this being withdrawn? Read by every recipient and recorded in the audit trail."
                data-testid="recall-reason"
              />
              <p className={`text-xs ${reasonOk ? "text-muted-foreground" : "text-destructive"}`}>
                {reason.trim().length}/{MIN_REASON} characters minimum.
              </p>
            </div>

            <div className="space-y-2">
              <Label>Urgency</Label>
              <RadioGroup value={urgency} onValueChange={setUrgency}>
                {URGENCIES.map((u) => (
                  <label key={u.value} className="flex items-start gap-2 cursor-pointer">
                    <RadioGroupItem value={u.value} id={`urgency-${u.value}`} className="mt-0.5" />
                    <span>
                      <span className="text-sm font-medium">{u.label}</span>
                      <span className="block text-xs text-muted-foreground">{u.help}</span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="recall-replacement">Replacement document ID (optional)</Label>
              <Input
                id="recall-replacement"
                value={replacement}
                onChange={(e) => setReplacement(e.target.value.replace(/\D/g, ""))}
                placeholder="e.g. 142"
              />
              <p className="text-xs text-muted-foreground">
                Linked in the recall notice so recipients know what to use instead.
              </p>
            </div>

            {recall.isError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                {(recall.error as Error).message}
              </div>
            )}
          </div>
        )}

        {result && (
          <div className="space-y-3 text-sm">
            <div className="rounded-md border p-3 space-y-1">
              <div>{result.publications_recalled} publication
                {result.publications_recalled === 1 ? "" : "s"} recalled across{" "}
                {result.channels_affected.length} channel
                {result.channels_affected.length === 1 ? "" : "s"}.</div>
              <div>{result.recipients_notified} recipient
                {result.recipients_notified === 1 ? "" : "s"} and{" "}
                {result.stakeholders_notified} stakeholder
                {result.stakeholders_notified === 1 ? "" : "s"} notified.</div>
              {result.translations_flagged > 0 && (
                <div>{result.translations_flagged} translation
                  {result.translations_flagged === 1 ? "" : "s"} flagged for update.</div>
              )}
            </div>

            <div className="space-y-2">
              <div className="font-medium flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 text-amber-600" /> Still to do
              </div>
              {result.actions_taken.map((a) => (
                <div
                  key={a.channel_code}
                  className={`rounded-md border p-2.5 ${
                    a.performed_by === "system"
                      ? "border-emerald-600/40 bg-emerald-600/5"
                      : "border-amber-500/40 bg-amber-500/5"
                  }`}
                >
                  <div className="text-xs font-medium">{a.channel_name}</div>
                  <div className="text-xs text-muted-foreground mt-0.5">{a.action}</div>
                  {a.performed_by === "manual_action_required" && (
                    <Badge variant="outline" className="text-[10px] mt-1">
                      Manual action required
                    </Badge>
                  )}
                </div>
              ))}
            </div>

            {result.withdrawn_stage && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
                This document's workflow has a <strong>{result.withdrawn_stage.name}</strong> stage.
                The recall has NOT moved it there — a stage change needs your e-signature and is
                recorded in the transition chain, so take that transition yourself from the
                document's action rail.
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button
                variant="destructive"
                disabled={!reasonOk || live.length === 0 || recall.isPending}
                onClick={() => recall.mutate()}
                data-testid="confirm-recall"
              >
                {recall.isPending ? "Recalling…" : "Recall from all channels"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default RecallDialog;
