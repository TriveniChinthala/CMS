import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useCrmFunctions } from "@/lib/crm-email-feature";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  CheckCircle2, XCircle, AlertTriangle, Loader2, Send, ArrowLeft, ArrowRight,
} from "lucide-react";
import { PublishValidationPanel, type ValidationResult } from "./PublishValidationPanel";

export interface AvailableChannel {
  id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  description: string | null;
  output_format: string | null;
  supported_content_types: string[];
  sort_order: number;
  can_publish: boolean;
  blockers: ValidationResult[];
  warnings: ValidationResult[];
}

interface DistributionListOption {
  id: number;
  name: string;
  member_count: number;
}

interface CountryOption { country_code: string; country_name: string | null }

interface MultiResult {
  results: Array<{
    channel_id: number;
    channel_code: string;
    channel_name: string;
    ok: boolean;
    result?: { publication_id: number; status: string; note?: string };
    error?: { code: string; message: string };
  }>;
  published: number;
  failed: number;
}

const STEPS = ["Channels", "Audience", "Schedule", "Checks", "Confirm"] as const;

/**
 * The publish dialog.
 *
 * FIVE STEPS, and the compliance checks are step FOUR rather than step one.
 * That ordering is deliberate: the ten checks are per-channel AND per-market,
 * so running them before the author has chosen either would produce a verdict
 * about a question nobody asked. The channel grid still shows a per-channel
 * verdict up front (the server runs the gate for the grid too), so an author
 * never gets to step five and is then surprised.
 *
 * WARNINGS ARE ACKNOWLEDGED INDIVIDUALLY, by check key, matching what the
 * server enforces. A single "I understand" checkbox would accept a warning that
 * appeared after it was ticked — which is exactly what happens when a PI is
 * superseded while the dialog is open.
 */
export function PublishDialog({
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
  const [step, setStep] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [countries, setCountries] = useState<string[]>([]);
  const [audiences, setAudiences] = useState<string>("");
  const [listId, setListId] = useState<string>("none");
  const [scheduleMode, setScheduleMode] = useState<"now" | "later">("now");
  const [scheduledAt, setScheduledAt] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({});
  const [outcome, setOutcome] = useState<MultiResult | null>(null);

  // Reset on close so reopening never carries a previous session's
  // acknowledgements — which would be the boolean-checkbox bug by another route.
  useEffect(() => {
    if (!open) {
      setStep(0); setSelected([]); setCountries([]); setAudiences("");
      setListId("none"); setScheduleMode("now"); setScheduledAt("");
      setNotes(""); setAcknowledged({}); setOutcome(null);
    }
  }, [open]);

  const countryParam = countries.join(",");

  const channelsQ = useQuery({
    queryKey: ["publish", "available-channels", documentId, countryParam],
    queryFn: () => apiFetch<{ channels: AvailableChannel[] }>(
      `/api/documents/${documentId}/publish/available-channels`
      + (countryParam ? `?countries=${encodeURIComponent(countryParam)}` : ""),
    ),
    enabled: open,
  });

  const listsQ = useQuery({
    queryKey: ["distribution-lists"],
    queryFn: () => apiFetch<{ lists: DistributionListOption[] }>("/api/distribution-lists?active=true"),
    enabled: open,
  });

  const countriesQ = useQuery({
    queryKey: ["admin", "reference", "countries"],
    queryFn: () => apiFetch<CountryOption[]>("/api/admin/reference/countries"),
    enabled: open,
  });

  // With CRM distribution on, Salesforce is reached through CRM Publishing (the real push). The engine's own "clm" and
  // "crm" channels only package a file, so offering them here too gave two different "send to CRM" paths.
  const crmDistribution = useCrmFunctions().distribution;
  const channels = useMemo(
    () => (channelsQ.data?.channels ?? [])
      .filter((c) => !(crmDistribution && (c.channel_code === "clm" || c.channel_code === "crm")))
      // Rep-sent Approved Email goes out only through Publish Content → CRM · Email (the Salesforce push); "email"
      // here is Head Office mass email, which the CMS sends to a distribution list itself.
      .filter((c) => c.channel_code !== "approved_email")
      .slice().sort((a, b) => a.sort_order - b.sort_order),
    [channelsQ.data, crmDistribution],
  );
  const chosen = channels.filter((c) => selected.includes(c.id));

  // Every distinct warning across the chosen channels. Keyed by check so the
  // same warning raised on three channels is acknowledged once.
  const warnings = useMemo(() => {
    const byKey = new Map<string, ValidationResult>();
    for (const c of chosen) for (const w of c.warnings) if (!byKey.has(w.check)) byKey.set(w.check, w);
    return [...byKey.values()];
  }, [chosen]);

  const allAcknowledged = warnings.every((w) => acknowledged[w.check]);
  const anyBlocked = chosen.some((c) => !c.can_publish);

  const publish = useMutation({
    mutationFn: () => apiPost<MultiResult>(`/api/documents/${documentId}/publish/multi`, {
      channels: chosen.map((c) => ({
        channel_id: c.id,
        target_countries: countries,
        target_audiences: audiences.split(",").map((a) => a.trim()).filter((a) => a.length > 0),
        acknowledged_warnings: warnings.filter((w) => acknowledged[w.check]).map((w) => w.check),
      })),
      distribution_list_id: listId === "none" ? null : Number(listId),
      scheduled_at: scheduleMode === "later" && scheduledAt
        // A datetime-local value has no zone. Treated as the browser's local
        // time, which is what the person picking it meant.
        ? new Date(scheduledAt).toISOString()
        : null,
      notes: notes.trim() || null,
    }),
    onSuccess: (data) => {
      setOutcome(data);
      void qc.invalidateQueries({ queryKey: ["publications", documentId] });
      void qc.invalidateQueries({ queryKey: ["publication-summary", documentId] });
      void qc.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  function toggleChannel(id: number) {
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
    // A channel change invalidates the warning set, so previous
    // acknowledgements must not silently carry over to new warnings.
    setAcknowledged({});
  }

  function toggleCountry(code: string) {
    setCountries((c) => (c.includes(code) ? c.filter((x) => x !== code) : [...c, code]));
    setAcknowledged({});
  }

  const canAdvance = (() => {
    if (outcome) return false;
    switch (step) {
      case 0: return selected.length > 0;
      case 1: return true;
      case 2: return scheduleMode === "now" || scheduledAt.length > 0;
      case 3: return !anyBlocked && allAcknowledged;
      default: return false;
    }
  })();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Send className="h-4 w-4" /> Publish {documentNumber}
          </DialogTitle>
          <DialogDescription>
            {outcome
              ? "Publication complete."
              : `Step ${step + 1} of ${STEPS.length} — ${STEPS[step]}`}
          </DialogDescription>
        </DialogHeader>

        {!outcome && (
          <div className="flex items-center gap-1 text-xs text-muted-foreground mb-1">
            {STEPS.map((s, i) => (
              <span
                key={s}
                className={`px-2 py-0.5 rounded ${
                  i === step ? "bg-primary text-primary-foreground"
                    : i < step ? "bg-muted" : ""
                }`}
              >
                {s}
              </span>
            ))}
          </div>
        )}

        {/* ---------------- Step 1: channels ---------------- */}
        {!outcome && step === 0 && (
          <div className="space-y-2">
            {channelsQ.isLoading && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
                <Loader2 className="h-4 w-4 animate-spin" /> Checking channels…
              </div>
            )}
            {crmDistribution && (
              <p className="text-xs text-muted-foreground" data-testid="publish-crm-hint">
                Salesforce (CLM): use{" "}
                <Link to={`/app/publishing/queue?tab=clm&documentId=${documentId}`} className="text-primary hover:underline">
                  Send to CRM
                </Link>
                , which pushes the approved document to reps' iPads.
              </p>
            )}
            {channels.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => c.can_publish && toggleChannel(c.id)}
                disabled={!c.can_publish}
                className={`w-full text-left rounded-md border p-3 transition-colors ${
                  selected.includes(c.id) ? "border-primary bg-primary/5" : "border-border"
                } ${c.can_publish ? "hover:bg-muted/50" : "opacity-60 cursor-not-allowed"}`}
                data-testid={`publish-channel-${c.channel_code}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm">{c.channel_name}</span>
                      <Badge variant="secondary" className="text-[10px]">{c.channel_type}</Badge>
                      {c.output_format && (
                        <Badge variant="outline" className="text-[10px]">{c.output_format}</Badge>
                      )}
                    </div>
                    {c.description && (
                      <p className="text-xs text-muted-foreground mt-0.5">{c.description}</p>
                    )}
                    {/* Say WHY it is unavailable. A greyed-out row with no
                        reason teaches nobody anything. */}
                    {!c.can_publish && c.blockers.length > 0 && (
                      <p className="text-xs text-destructive mt-1">{c.blockers[0].message}</p>
                    )}
                    {c.can_publish && c.warnings.length > 0 && (
                      <p className="text-xs text-amber-600 mt-1">
                        {c.warnings.length} warning{c.warnings.length === 1 ? "" : "s"}
                      </p>
                    )}
                  </div>
                  {c.can_publish
                    ? selected.includes(c.id)
                      ? <CheckCircle2 className="h-4 w-4 text-primary flex-shrink-0" />
                      : <span className="h-4 w-4 rounded-full border flex-shrink-0" />
                    : <XCircle className="h-4 w-4 text-destructive flex-shrink-0" />}
                </div>
              </button>
            ))}
          </div>
        )}

        {/* ---------------- Step 2: audience ---------------- */}
        {!outcome && step === 1 && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>Target markets</Label>
              <div className="flex flex-wrap gap-1.5">
                {(countriesQ.data ?? []).map((c) => (
                  <button
                    key={c.country_code}
                    type="button"
                    onClick={() => toggleCountry(c.country_code)}
                    className={`px-2.5 py-1 rounded-md border text-xs ${
                      countries.includes(c.country_code)
                        ? "border-primary bg-primary/10" : "border-border"
                    }`}
                  >
                    {c.country_name ?? c.country_code}
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Registration, asset licensing and translation are checked per market. With none
                selected the document's own countries are used.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pub-audiences">Target audiences</Label>
              <Input
                id="pub-audiences"
                placeholder="HCP, Patient, Payer"
                value={audiences}
                onChange={(e) => setAudiences(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">Comma-separated. Recorded on the publication.</p>
            </div>

            <div className="space-y-1.5">
              <Label>Distribution list</Label>
              <Select value={listId} onValueChange={setListId}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No list — publish without recipients</SelectItem>
                  {(listsQ.data?.lists ?? []).map((l) => (
                    <SelectItem key={l.id} value={String(l.id)}>
                      {l.name} ({l.member_count})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Roles on a list expand to their current holders at the moment of publishing.
              </p>
            </div>
          </div>
        )}

        {/* ---------------- Step 3: schedule ---------------- */}
        {!outcome && step === 2 && (
          <div className="space-y-4">
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setScheduleMode("now")}
                className={`w-full text-left rounded-md border p-3 ${
                  scheduleMode === "now" ? "border-primary bg-primary/5" : "border-border"
                }`}
              >
                <div className="font-medium text-sm">Publish now</div>
                <p className="text-xs text-muted-foreground">
                  The compliance checks you are about to see are the ones that apply.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setScheduleMode("later")}
                className={`w-full text-left rounded-md border p-3 ${
                  scheduleMode === "later" ? "border-primary bg-primary/5" : "border-border"
                }`}
              >
                <div className="font-medium text-sm">Schedule for later</div>
                <p className="text-xs text-muted-foreground">
                  The checks are re-run at the scheduled moment. If anything has changed by then —
                  a revoked code, a lapsed licence — the publication fails rather than going out.
                </p>
              </button>
            </div>
            {scheduleMode === "later" && (
              <div className="space-y-1.5">
                <Label htmlFor="pub-when">When</Label>
                <Input
                  id="pub-when"
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  In your local time ({Intl.DateTimeFormat().resolvedOptions().timeZone}).
                </p>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="pub-notes">Publication notes</Label>
              <Textarea
                id="pub-notes"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional. Recorded on the publication record."
              />
            </div>
          </div>
        )}

        {/* ---------------- Step 4: checks ---------------- */}
        {!outcome && step === 3 && (
          <div className="space-y-4">
            {chosen.map((c) => (
              <div key={c.id} className="space-y-2">
                <div className="text-sm font-medium">{c.channel_name}</div>
                <PublishValidationPanel
                  report={{
                    can_publish: c.can_publish,
                    blockers: c.blockers,
                    warnings: c.warnings,
                    checks: [...c.blockers, ...c.warnings],
                  }}
                />
              </div>
            ))}

            {warnings.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 space-y-2">
                <div className="text-sm font-medium flex items-center gap-1.5">
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                  Acknowledge each warning to continue
                </div>
                {warnings.map((w) => (
                  <label key={w.check} className="flex items-start gap-2 text-sm cursor-pointer">
                    <Checkbox
                      checked={!!acknowledged[w.check]}
                      onCheckedChange={(v) =>
                        setAcknowledged((a) => ({ ...a, [w.check]: v === true }))}
                      data-testid={`ack-${w.check}`}
                    />
                    <span>{w.message}</span>
                  </label>
                ))}
              </div>
            )}

            {chosen.length === 0 && (
              <p className="text-sm text-muted-foreground">No channels selected.</p>
            )}
          </div>
        )}

        {/* ---------------- Step 5: confirm ---------------- */}
        {!outcome && step === 4 && (
          <div className="space-y-3 text-sm">
            <div className="rounded-md border p-3 space-y-1.5">
              <div><span className="text-muted-foreground">Channels: </span>
                {chosen.map((c) => c.channel_name).join(", ")}</div>
              <div><span className="text-muted-foreground">Markets: </span>
                {countries.length > 0 ? countries.join(", ") : "the document's own countries"}</div>
              <div><span className="text-muted-foreground">Audiences: </span>
                {audiences.trim() || "not specified"}</div>
              <div><span className="text-muted-foreground">Distribution list: </span>
                {listId === "none"
                  ? "none"
                  : (listsQ.data?.lists ?? []).find((l) => String(l.id) === listId)?.name ?? listId}</div>
              <div><span className="text-muted-foreground">Timing: </span>
                {scheduleMode === "now" ? "immediately" : new Date(scheduledAt).toLocaleString()}</div>
              {warnings.length > 0 && (
                <div><span className="text-muted-foreground">Acknowledged warnings: </span>
                  {warnings.length}</div>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Publishing records this material as in market under its current approval code. It can
              be recalled from the Publications tab at any time.
            </p>
            {publish.isError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive">
                {(publish.error as Error).message}
              </div>
            )}
          </div>
        )}

        {/* ---------------- Outcome ---------------- */}
        {outcome && (
          <div className="space-y-2">
            <div className="text-sm">
              {outcome.published} published{outcome.failed > 0 && `, ${outcome.failed} failed`}.
            </div>
            {outcome.results.map((r) => (
              <div
                key={r.channel_id}
                className={`rounded-md border p-2.5 flex items-start gap-2 ${
                  r.ok ? "border-emerald-600/40 bg-emerald-600/5" : "border-destructive/40 bg-destructive/5"
                }`}
              >
                {r.ok
                  ? <CheckCircle2 className="h-4 w-4 text-emerald-600 flex-shrink-0" />
                  : <XCircle className="h-4 w-4 text-destructive flex-shrink-0" />}
                <div className="min-w-0 text-sm">
                  <div className="font-medium">{r.channel_name}</div>
                  {r.ok
                    ? <div className="text-xs text-muted-foreground">
                        {r.result?.status === "scheduled" ? "Scheduled" : "Live"}
                        {r.result?.note ? ` — ${r.result.note}` : ""}
                      </div>
                    : <div className="text-xs text-destructive">{r.error?.message}</div>}
                </div>
              </div>
            ))}
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          {outcome ? (
            <Button onClick={() => onOpenChange(false)} className="w-full sm:w-auto">Done</Button>
          ) : (
            <>
              <Button
                variant="outline"
                disabled={step === 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
              >
                <ArrowLeft className="h-3.5 w-3.5 mr-1.5" /> Back
              </Button>
              {step < STEPS.length - 1 ? (
                <Button disabled={!canAdvance} onClick={() => setStep((s) => s + 1)}>
                  Next <ArrowRight className="h-3.5 w-3.5 ml-1.5" />
                </Button>
              ) : (
                <Button
                  disabled={publish.isPending || chosen.length === 0}
                  onClick={() => publish.mutate()}
                  data-testid="confirm-publish"
                >
                  {publish.isPending ? "Publishing…" : "Confirm Publish"}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default PublishDialog;
