import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, Ban, Check, ChevronDown, ChevronRight, Info, Loader2, Play, Sparkles, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { cn } from "@/lib/utils";
import SafetyCompletenessTab from "@/components/ai/SafetyCompletenessTab";

// ---------------------------------------------------------------------------
// AI Features 2 and 3 — the AI Pre-Review panel on the document detail page.
//
// Three tabs over two agents: "Spelling & Terms" (Feature 2) and
// "Promotional Language" + "Safety Completeness" (Feature 3).
//
// Two things it must never do, and the reason each guard is here:
//   * present itself as a compliance gate. Every finding is a SUGGESTION. The
//     real gates are the MLR checklist, the regulatory checklist and the
//     enforced Fair Balance validator, all of which live elsewhere and none of
//     which this panel can satisfy or bypass. The Safety Completeness tab
//     renders the enforced Fair Balance check's live state in its own block,
//     visually separate from the AI's estimate, for exactly this reason.
//   * fail loudly when AI is unconfigured. With no API key the deterministic
//     terminology scan still runs and still produces findings; only the model
//     passes are missing, and the banner says so.
// ---------------------------------------------------------------------------

export type FindingSeverity = "error" | "warning" | "info";
export type FindingStatus = "open" | "accepted" | "rejected" | "fixed";

export interface PrecheckFinding {
  id: number;
  run_id: number;
  finding_type: string;
  severity: FindingSeverity;
  original_text: string;
  suggested_text: string | null;
  explanation: string | null;
  location: string | null;
  context_snippet: string | null;
  terminology_rule_id: number | null;
  status: FindingStatus;
}

export interface PrecheckRun {
  id: number;
  run_type: "spelling_grammar" | "phrase_safety";
  status: string;
  model_used: string | null;
  duration_ms: number | null;
  summary: Record<string, unknown>;
  results: Record<string, unknown>;
  triggered_by: string;
  created_at: string;
}

const FINDING_TYPE_LABEL: Record<string, string> = {
  spelling: "Spelling",
  grammar: "Grammar",
  punctuation: "Punctuation",
  capitalization: "Capitalization",
  prohibited_term: "Prohibited term",
  missing_preferred_term: "Non-preferred term",
  promotional_language: "Promotional language",
  risk_minimization: "Risk minimization",
  off_label: "Off-label suggestion",
  unsubstantiated_superiority: "Unsubstantiated superiority",
  emotional_manipulation: "Emotional appeal",
  urgency: "Urgency language",
  testimonial_as_evidence: "Testimonial as evidence",
  missing_safety_element: "Missing safety element",
  indication_accuracy: "Indication accuracy",
};

export function findingTypeLabel(t: string): string {
  return FINDING_TYPE_LABEL[t] ?? t.replace(/_/g, " ");
}

const SEVERITY_ORDER: FindingSeverity[] = ["error", "warning", "info"];

const SEVERITY_META: Record<FindingSeverity, { label: string; icon: typeof Ban; cls: string }> = {
  error: { label: "Errors", icon: Ban, cls: "text-destructive" },
  warning: { label: "Warnings", icon: AlertTriangle, cls: "text-amber-600" },
  info: { label: "Suggestions", icon: Info, cls: "text-sky-600" },
};

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function AiDisclaimer({ className }: { className?: string }) {
  return (
    <p className={cn("text-[11px] text-muted-foreground leading-relaxed", className)}>
      AI-generated suggestions to speed up your review. They are not a compliance determination and
      do not replace Medical/Legal/Regulatory review, the MLR checklist, or the enforced Fair Balance check.
    </p>
  );
}

export function AiUnavailableBanner() {
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      AI features require API key configuration. The deterministic terminology scan still runs and its
      findings are shown below; the spelling and grammar pass is unavailable until an Anthropic API key is set.
    </div>
  );
}

// ---------------------------------------------------------------------------

function FindingRow({
  finding, documentId, onChanged,
}: { finding: PrecheckFinding; documentId: number; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const setStatus = async (status: FindingStatus) => {
    setBusy(status); setError(null);
    try {
      await apiPatch(`/api/documents/${documentId}/ai-precheck/findings/${finding.id}`, { status });
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  // "Mark as Correct Term" teaches the tenant's terminology rulebook that this
  // word is fine, so no future run flags it again — the inverse teaching loop.
  const markCorrect = async () => {
    setBusy("rule"); setError(null);
    try {
      await apiPost(`/api/documents/${documentId}/ai-precheck/findings/${finding.id}/create-rule`, {
        term: finding.original_text,
        term_type: "allowed",
        severity: "info",
        reason: "Marked as a correct term by a reviewer from an AI pre-review finding.",
      });
      await apiPatch(`/api/documents/${documentId}/ai-precheck/findings/${finding.id}`, { status: "rejected" });
      onChanged();
    } catch (e) {
      setError((e as Error).message === "term_exists"
        ? "That term is already in the terminology list."
        : (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const resolved = finding.status !== "open";

  return (
    <div className={cn("rounded-md border border-border p-3", resolved && "opacity-60")} data-testid={`finding-${finding.id}`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <Badge variant="outline" className="text-[10px]">{findingTypeLabel(finding.finding_type)}</Badge>
            {finding.location && <span className="text-[11px] text-muted-foreground">{finding.location}</span>}
            {resolved && <Badge variant="secondary" className="text-[10px]">{finding.status}</Badge>}
          </div>
          <p className="text-sm">
            <span className="font-mono bg-destructive/10 text-destructive px-1 rounded">{finding.original_text}</span>
            {finding.suggested_text && (
              <>
                {" → "}
                <span className="font-mono bg-emerald-500/10 text-emerald-700 px-1 rounded">{finding.suggested_text}</span>
              </>
            )}
          </p>
          {finding.explanation && <p className="text-xs text-muted-foreground mt-1">{finding.explanation}</p>}
          {finding.context_snippet && (
            <p className="text-[11px] text-muted-foreground mt-1 italic">{finding.context_snippet}</p>
          )}
          {error && <p className="text-xs text-destructive mt-1">{error}</p>}
        </div>
        {!resolved && (
          <div className="flex items-center gap-1 shrink-0">
            <Button size="sm" variant="ghost" className="h-7 text-xs gap-1"
              disabled={busy !== null} onClick={() => setStatus("accepted")}>
              {busy === "accepted" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
              Accept Fix
            </Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs gap-1"
              disabled={busy !== null} onClick={() => setStatus("rejected")}>
              <X className="h-3 w-3" /> Ignore
            </Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs gap-1"
              disabled={busy !== null} onClick={markCorrect}
              title="Add this to the terminology list as an approved term so it is never flagged again">
              {busy === "rule" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
              Mark as Correct Term
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

export function SeverityGroup({
  severity, findings, documentId, onChanged,
}: { severity: FindingSeverity; findings: PrecheckFinding[]; documentId: number; onChanged: () => void }) {
  const [open, setOpen] = useState(severity !== "info");
  if (findings.length === 0) return null;
  const meta = SEVERITY_META[severity];
  const Icon = meta.icon;
  return (
    <div>
      <button type="button" onClick={() => setOpen(!open)} className="flex items-center gap-1.5 w-full text-left py-1.5">
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Icon className={cn("h-3.5 w-3.5", meta.cls)} />
        <span className="text-sm font-medium">{meta.label}</span>
        <span className="text-xs text-muted-foreground">({findings.length})</span>
      </button>
      {open && (
        <div className="space-y-2 pl-1">
          {findings.map((f) => (
            <FindingRow key={f.id} finding={f} documentId={documentId} onChanged={onChanged} />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

const PROMO_FINDING_TYPES = new Set([
  "promotional_language", "risk_minimization", "off_label", "unsubstantiated_superiority",
  "emotional_manipulation", "urgency", "testimonial_as_evidence",
]);

function FindingsBySeverity({
  findings, documentId, onChanged, emptyLabel,
}: { findings: PrecheckFinding[]; documentId: number; onChanged: () => void; emptyLabel: string }) {
  if (findings.length === 0) {
    return <p className="text-sm text-muted-foreground py-4">{emptyLabel}</p>;
  }
  return (
    <div className="space-y-2">
      {SEVERITY_ORDER.map((sev) => (
        <SeverityGroup
          key={sev}
          severity={sev}
          findings={findings.filter((f) => f.severity === sev)}
          documentId={documentId}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

function RunMeta({ run }: { run: PrecheckRun }) {
  const s = (run.summary ?? {}) as Record<string, number | boolean>;
  return (
    <div className="flex items-center gap-3 flex-wrap text-xs text-muted-foreground">
      <span>Last run {formatWhen(run.created_at)}</span>
      {run.triggered_by === "stage_entry" && <Badge variant="secondary" className="text-[10px]">automatic</Badge>}
      {s.ai_unavailable === true && <Badge variant="outline" className="text-[10px]">AI pass unavailable</Badge>}
      {s.ai_response_unparseable === true && (
        <Badge variant="outline" className="text-[10px]">model reply unreadable</Badge>
      )}
      <span>· {Number(s.total_findings ?? 0)} finding(s)</span>
      {Number(s.prohibited_terms ?? 0) > 0 && <span>· {Number(s.prohibited_terms)} prohibited term(s)</span>}
      {Number(s.spelling_errors ?? 0) > 0 && <span>· {Number(s.spelling_errors)} spelling</span>}
      {Number(s.grammar_errors ?? 0) > 0 && <span>· {Number(s.grammar_errors)} grammar</span>}
    </div>
  );
}

export default function PreReviewPanel({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [tab, setTab] = useState("language");
  const [selectedRunId, setSelectedRunId] = useState<string>("latest");
  const [runError, setRunError] = useState<string | null>(null);

  const statusQ = useQuery({
    queryKey: ["ai-precheck", documentId, "status"],
    queryFn: () => apiFetch<{
      ai_available: boolean;
      latest: { spelling_grammar: PrecheckRun | null; phrase_safety: PrecheckRun | null };
    }>(`/api/documents/${documentId}/ai-precheck/status`),
  });

  const runsQ = useQuery({
    queryKey: ["ai-precheck", documentId, "runs"],
    queryFn: () => apiFetch<{ runs: PrecheckRun[] }>(`/api/documents/${documentId}/ai-precheck/runs?limit=50`),
  });
  const allRuns = runsQ.data?.runs ?? [];
  const sgRuns = allRuns.filter((r) => r.run_type === "spelling_grammar");
  const psRuns = allRuns.filter((r) => r.run_type === "phrase_safety");

  const activeSgRunId = selectedRunId === "latest" ? sgRuns[0]?.id : Number(selectedRunId);
  const activePsRunId = psRuns[0]?.id;

  const sgFindingsQ = useQuery({
    queryKey: ["ai-precheck", documentId, "findings", activeSgRunId],
    queryFn: () => apiFetch<{ findings: PrecheckFinding[] }>(
      `/api/documents/${documentId}/ai-precheck/findings?run_id=${activeSgRunId}`,
    ),
    enabled: activeSgRunId != null,
  });
  const psFindingsQ = useQuery({
    queryKey: ["ai-precheck", documentId, "findings", activePsRunId],
    queryFn: () => apiFetch<{ findings: PrecheckFinding[] }>(
      `/api/documents/${documentId}/ai-precheck/findings?run_id=${activePsRunId}`,
    ),
    enabled: activePsRunId != null,
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["ai-precheck", documentId] });

  const run = (path: string) => async () => {
    setRunError(null);
    await apiPost(`/api/documents/${documentId}/ai-precheck/${path}`, {});
  };
  const sgMut = useMutation({
    mutationFn: run("spelling-grammar"),
    onSuccess: () => { setSelectedRunId("latest"); invalidate(); },
    onError: (e: Error) => setRunError(e.message),
  });
  const psMut = useMutation({
    mutationFn: run("phrase-safety"),
    onSuccess: invalidate,
    onError: (e: Error) => setRunError(e.message),
  });
  const fullMut = useMutation({
    mutationFn: run("full"),
    onSuccess: () => { setSelectedRunId("latest"); invalidate(); },
    onError: (e: Error) => setRunError(e.message),
  });

  const busy = sgMut.isPending || psMut.isPending || fullMut.isPending;
  const aiOff = statusQ.data ? !statusQ.data.ai_available : false;
  const activeSgRun = sgRuns.find((r) => r.id === activeSgRunId);
  const activePsRun = psRuns[0];
  const sgFindings = sgFindingsQ.data?.findings ?? [];
  const psFindings = psFindingsQ.data?.findings ?? [];
  const promoFindings = psFindings.filter((f) => PROMO_FINDING_TYPES.has(f.finding_type));

  return (
    <Card className="p-4 space-y-3" data-testid="pre-review-panel">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-1.5">
            <Sparkles className="h-4 w-4 text-violet-600" /> AI Pre-Review
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Advisory checks that speed a reviewer up: language mechanics, this tenant&apos;s terminology rules,
            promotional-language patterns, and safety completeness against the linked Prescribing Information.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {sgRuns.length > 1 && tab === "language" && (
            <Select value={selectedRunId} onValueChange={setSelectedRunId}>
              <SelectTrigger className="w-[210px] h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="latest">Latest run</SelectItem>
                {sgRuns.map((r) => (
                  <SelectItem key={r.id} value={String(r.id)}>
                    {formatWhen(r.created_at)}{r.triggered_by === "stage_entry" ? " (automatic)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button size="sm" variant="outline" className="gap-1.5" disabled={busy} onClick={() => fullMut.mutate()}>
            {fullMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            Run All Checks
          </Button>
        </div>
      </div>

      {aiOff && <AiUnavailableBanner />}
      {runError && <p className="text-xs text-destructive">{runError}</p>}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="language" data-testid="tab-ai-language">Spelling &amp; Terms</TabsTrigger>
          <TabsTrigger value="promotional" data-testid="tab-ai-promotional">Promotional Language</TabsTrigger>
          <TabsTrigger value="safety" data-testid="tab-ai-safety">Safety Completeness</TabsTrigger>
        </TabsList>

        <TabsContent value="language" className="space-y-3 pt-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {activeSgRun ? <RunMeta run={activeSgRun} /> : <span className="text-xs text-muted-foreground">Not run yet.</span>}
            <Button size="sm" className="gap-1.5" disabled={busy} onClick={() => sgMut.mutate()}>
              {sgMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Run Check
            </Button>
          </div>
          {sgFindingsQ.isLoading ? (
            <p className="text-xs text-muted-foreground py-4">Loading findings…</p>
          ) : (
            <FindingsBySeverity
              findings={sgFindings}
              documentId={documentId}
              onChanged={invalidate}
              emptyLabel={activeSgRun
                ? "No spelling, grammar or terminology issues found in this run."
                : "No check has been run yet. Click Run Check to start one."}
            />
          )}
        </TabsContent>

        <TabsContent value="promotional" className="space-y-3 pt-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {activePsRun ? <RunMeta run={activePsRun} /> : <span className="text-xs text-muted-foreground">Not run yet.</span>}
            <Button size="sm" className="gap-1.5" disabled={busy} onClick={() => psMut.mutate()}>
              {psMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Run Assessment
            </Button>
          </div>
          {psFindingsQ.isLoading ? (
            <p className="text-xs text-muted-foreground py-4">Loading findings…</p>
          ) : (
            <FindingsBySeverity
              findings={promoFindings}
              documentId={documentId}
              onChanged={invalidate}
              emptyLabel={activePsRun
                ? "No promotional-language patterns were flagged in this run."
                : "No assessment has been run yet. Click Run Assessment to start one."}
            />
          )}
        </TabsContent>

        <TabsContent value="safety" className="space-y-3 pt-3">
          <div className="flex items-center justify-end gap-2 flex-wrap">
            <Button size="sm" className="gap-1.5" disabled={busy} onClick={() => psMut.mutate()}>
              {psMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Run Assessment
            </Button>
          </div>
          <SafetyCompletenessTab documentId={documentId} />
        </TabsContent>
      </Tabs>

      <AiDisclaimer className="pt-1 border-t border-border" />
    </Card>
  );
}
