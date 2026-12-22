import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "@/components/ui/accordion";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Search, Sparkles, Download, FileText, Bot, Check, Loader2, AlertTriangle } from "lucide-react";

type Status = "not_checked" | "pass" | "fail" | "na" | "waived";
type ReviewArea = "Medical" | "Legal" | "Marketing" | "Regulatory";

interface ChecklistEntry {
  id: number;
  item_number: number;
  review_area: ReviewArea;
  section: string;
  sub_section: string;
  checklist_item: string;
  validation_type: "GROUND TRUTH-DEPENDENT" | "RULE-BASED";
  priority: string;
  result: {
    status: Status;
    checked_by_name?: string | null;
    checked_at: string | null;
    notes: string | null;
    ai_suggestion: string | null;
    ai_status?: AiStatus | null;
    ai_evidence?: {
      reason: string | null;
      recommendation: string | null;
      supporting_evidence: unknown[];
    } | null;
  };
}

type AiStatus = "pass" | "fail" | "needs_review" | "na";
const AI_LABEL: Record<AiStatus, string> = {
  pass: "AI: Pass", fail: "AI: Fail", needs_review: "AI: Needs review", na: "AI: N/A",
};
const AI_VARIANT: Record<AiStatus, "secondary" | "default" | "destructive" | "outline"> = {
  pass: "default", fail: "destructive", needs_review: "secondary", na: "outline",
};
/** The reviewer status an AI verdict maps to ("needs review" has none). */
const AI_TO_STATUS: Partial<Record<AiStatus, Status>> = { pass: "pass", fail: "fail", na: "na" };

function evidenceText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    const text = String(o.quote ?? o.text ?? o.content ?? "");
    const where = [o.document, o.doc_name, o.section].filter(Boolean).join(" · ");
    return where ? `${text} (${where})` : text;
  }
  return String(e ?? "");
}

const STATUS_LABEL: Record<Status, string> = {
  not_checked: "Not Checked", pass: "Pass", fail: "Fail", na: "N/A", waived: "Waived",
};
const STATUS_VARIANT: Record<Status, "secondary" | "default" | "destructive" | "outline"> = {
  not_checked: "secondary", pass: "default", fail: "destructive", na: "outline", waived: "outline",
};

const OVERALL_LABEL: Record<string, string> = {
  PASS: "No issues found",
  FAIL: "Issues found",
  NEEDS_REVIEW: "Needs review",
  ERROR: "Some checks failed",
};

function when(iso: string | null) {
  return iso ? new Date(iso).toLocaleString() : "";
}

interface AiReviewRun {
  id: number;
  status: "queued" | "running" | "completed" | "failed";
  progress_done: number;
  progress_total: number;
  error: string | null;
  overall_status: string | null;
  items_suggested: number;
  initiated_by_name?: string | null;
  created_at: string;
  completed_at: string | null;
}

interface AiReviewState {
  configured: boolean;
  blockers: string[];
  run: AiReviewRun | null;
}

// Section C — MLR 484-item compliance checklist. Right-panel tab on the
// document detail page (see pages/documents/detail.tsx's "MLR Checklist" tab).
export default function MLRChecklistPanel({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [areaFilter, setAreaFilter] = useState<ReviewArea | "All">("All");
  const [search, setSearch] = useState("");
  const [notesDraft, setNotesDraft] = useState<Record<number, string>>({});
  const [aiFilter, setAiFilter] = useState<AiStatus | "All">("All");

  const checklistQ = useQuery({
    queryKey: ["mlr-checklist", documentId],
    queryFn: () => apiFetch<{ items: ChecklistEntry[] }>(`/api/documents/${documentId}/mlr-checklist`),
  });

  const aiReviewQ = useQuery({
    queryKey: ["mlr-ai-review", documentId],
    queryFn: () => apiFetch<AiReviewState>(`/api/documents/${documentId}/mlr-ai-review`),
    refetchInterval: (q) => {
      const status = q.state.data?.run?.status;
      return status === "queued" || status === "running" ? 4000 : false;
    },
  });

  const startAiReviewMut = useMutation({
    mutationFn: () => apiPost<{ run: AiReviewRun }>(`/api/documents/${documentId}/mlr-ai-review`, {}),
    onSettled: () => qc.invalidateQueries({ queryKey: ["mlr-ai-review", documentId] }),
  });

  const run = aiReviewQ.data?.run ?? null;
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    const status = run?.status ?? null;
    if (lastStatus.current && lastStatus.current !== status && status === "completed") {
      qc.invalidateQueries({ queryKey: ["mlr-checklist", documentId] });
    }
    lastStatus.current = status;
  }, [run?.status, documentId, qc]);

  const active = run?.status === "queued" || run?.status === "running";
  const startError = startAiReviewMut.error instanceof Error ? startAiReviewMut.error.message : null;
  const pct = run && run.progress_total > 0 ? Math.round((run.progress_done / run.progress_total) * 100) : 0;
  const aiConfigured = aiReviewQ.data?.configured ?? false;
  const blockers = aiReviewQ.data?.blockers ?? [];

  const updateMut = useMutation({
    mutationFn: ({ itemId, status, notes }: { itemId: number; status: Status; notes?: string }) =>
      apiPatch(`/api/documents/${documentId}/mlr-checks/${itemId}`, { status, notes }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mlr-checklist", documentId] }),
  });

  const bulkPassSectionMut = useMutation({
    mutationFn: (itemIds: number[]) =>
      apiPost(`/api/documents/${documentId}/mlr-checks/bulk`, { checks: itemIds.map((item_id) => ({ item_id, status: "pass" })) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mlr-checklist", documentId] }),
  });

  const preCheckMut = useMutation({
    mutationFn: () => apiPost<{ suggested: number }>(`/api/documents/${documentId}/mlr-checks/pre-check`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mlr-checklist", documentId] }),
  });

  const items = checklistQ.data?.items ?? [];
  const filtered = useMemo(() => {
    return items.filter((i) => {
      if (areaFilter !== "All" && i.review_area !== areaFilter) return false;
      if (aiFilter !== "All" && i.result.ai_status !== aiFilter) return false;
      if (search && !i.checklist_item.toLowerCase().includes(search.toLowerCase())) return false;
      return true;
    });
  }, [items, areaFilter, aiFilter, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, ChecklistEntry[]>();
    for (const item of filtered) {
      const key = `${item.section}|||${item.sub_section}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    return Array.from(map.entries()).map(([key, entries]) => {
      const [section, subSection] = key.split("|||");
      return { section, subSection, entries };
    });
  }, [filtered]);

  const summary = useMemo(() => {
    const checked = items.filter((i) => i.result.status !== "not_checked").length;
    const passed = items.filter((i) => i.result.status === "pass").length;
    const failed = items.filter((i) => i.result.status === "fail").length;
    return { total: items.length, checked, passed, failed };
  }, [items]);

  const aiCounts = useMemo(() => {
    const counts = { fail: 0, needs_review: 0, pass: 0, na: 0 };
    for (const i of items) if (i.result.ai_status) counts[i.result.ai_status]++;
    return counts;
  }, [items]);

  if (checklistQ.isLoading) return <p className="text-sm text-muted-foreground p-4">Loading checklist…</p>;

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3" data-testid="card-mlr-summary">
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium text-foreground">
              Checked: {summary.checked}/{summary.total} · Pass: {summary.passed} · Fail: {summary.failed}
            </span>
            {run?.status === "completed" && (
              <div className="flex items-center gap-1.5 pl-3 border-l border-border text-xs" data-testid="status-ai-review-completed">
                <span className="text-muted-foreground font-medium">AI:</span>
                <Badge variant="destructive" className="px-1.5 py-0 text-[11px]">Fail {aiCounts.fail}</Badge>
                <Badge variant="secondary" className="px-1.5 py-0 text-[11px]">Needs review {aiCounts.needs_review}</Badge>
                <Badge variant="default" className="px-1.5 py-0 text-[11px]">Pass {aiCounts.pass}</Badge>
                <Badge variant="outline" className="px-1.5 py-0 text-[11px]">N/A {aiCounts.na}</Badge>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {aiConfigured && (
              <Button
                size="sm"
                onClick={() => startAiReviewMut.mutate()}
                disabled={active || startAiReviewMut.isPending || blockers.length > 0}
                data-testid="button-run-ai-mlr-review"
              >
                {active || startAiReviewMut.isPending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> Reviewing…
                  </>
                ) : (
                  <>
                    <Bot className="h-3.5 w-3.5 mr-1" />
                    {run ? "Run again" : "Run AI MLR review"}
                  </>
                )}
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => preCheckMut.mutate()} disabled={preCheckMut.isPending}>
              <Sparkles className="h-3.5 w-3.5 mr-1" /> Run AI Pre-Check
            </Button>
            {/* Roadmap #57 — the compliance report. Both formats come from the
                server endpoint, which is what an auditor is shown: it carries
                the document's own identity, the reviewer NAMES and timestamps,
                and the items nobody checked. The client-side CSV this replaced
                could only serialise what this panel had already fetched, so it
                silently omitted all of that. Plain anchors rather than fetch
                calls: both responses are files served with their own
                Content-Disposition, and the session cookie goes with the
                request — same shape as the brief document export. */}
            <a href={`/api/documents/${documentId}/mlr-export?format=csv`}>
              <Button size="sm" variant="outline">
                <Download className="h-3.5 w-3.5 mr-1" /> CSV
              </Button>
            </a>
            <a href={`/api/documents/${documentId}/mlr-export?format=pdf`}>
              <Button size="sm" variant="outline">
                <FileText className="h-3.5 w-3.5 mr-1" /> PDF report
              </Button>
            </a>
          </div>
        </div>

        <Progress value={summary.total ? (summary.checked / summary.total) * 100 : 0} />

        {run && active && (
          <div className="space-y-1 pt-1 border-t text-xs" data-testid="status-ai-review-running">
            <div className="flex items-center justify-between text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                <span>AI MLR review in progress…</span>
              </span>
              <span>
                {run.status === "queued" || run.progress_total === 0
                  ? "Waiting for the review to start…"
                  : `${run.progress_done} of ${run.progress_total} checks done`}
              </span>
            </div>
            <Progress value={pct} className="h-1.5" />
          </div>
        )}

        {run?.status === "completed" && (
          <div className="flex flex-wrap items-center justify-between text-xs text-muted-foreground pt-0.5">
            <span>
              Last AI review: {run.overall_status ? `${OVERALL_LABEL[run.overall_status.toUpperCase()] ?? run.overall_status} · ` : ""}
              {when(run.completed_at)}
              {run.initiated_by_name ? ` · run by ${run.initiated_by_name}` : ""}
            </span>
          </div>
        )}

        {run?.status === "failed" && (
          <p className="flex items-start gap-1.5 text-xs text-destructive pt-1 border-t" data-testid="status-ai-review-failed">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span>The last review failed{run.error ? `: ${run.error}` : "."}</span>
          </p>
        )}

        {blockers.length > 0 && !active && (
          <ul className="text-xs text-muted-foreground list-disc pl-5 pt-1 border-t" data-testid="text-ai-review-blockers">
            {blockers.map((b) => <li key={b}>{b}</li>)}
          </ul>
        )}
        {startError && <p className="text-xs text-destructive pt-1 border-t">{startError}</p>}
      </Card>

      <div className="flex flex-wrap gap-2">
        <Select value={areaFilter} onValueChange={(v) => setAreaFilter(v as ReviewArea | "All")}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="All">All areas</SelectItem>
            <SelectItem value="Medical">Medical</SelectItem>
            <SelectItem value="Legal">Legal</SelectItem>
            <SelectItem value="Marketing">Marketing</SelectItem>
            <SelectItem value="Regulatory">Regulatory</SelectItem>
          </SelectContent>
        </Select>
        <Select value={aiFilter} onValueChange={(v) => setAiFilter(v as AiStatus | "All")}>
          <SelectTrigger className="w-40" data-testid="select-ai-verdict-filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="All">Any AI verdict</SelectItem>
            <SelectItem value="fail">AI: Fail</SelectItem>
            <SelectItem value="needs_review">AI: Needs review</SelectItem>
            <SelectItem value="pass">AI: Pass</SelectItem>
            <SelectItem value="na">AI: N/A</SelectItem>
          </SelectContent>
        </Select>
        <div className="relative flex-1 min-w-[10rem]">
          <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Search checklist…" className="pl-8" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
      </div>

      <Accordion type="multiple" className="space-y-2">
        {grouped.map(({ section, subSection, entries }) => (
          <AccordionItem key={`${section}|${subSection}`} value={`${section}|${subSection}`} className="border rounded-md px-3">
            <AccordionTrigger className="text-sm">
              <div className="flex items-center gap-2 text-left">
                <span>{section} — {subSection}</span>
                <Badge variant="secondary">{entries.filter((e) => e.result.status !== "not_checked").length}/{entries.length}</Badge>
              </div>
            </AccordionTrigger>
            <AccordionContent className="space-y-3">
              <Button
                size="sm" variant="ghost"
                onClick={() => bulkPassSectionMut.mutate(entries.map((e) => e.id))}
              >
                Check all as Pass
              </Button>
              {entries.map((entry) => (
                <div key={entry.id} className="border-t pt-3 space-y-2">
                  <div className="flex items-start gap-2">
                    <Badge variant="outline" className="shrink-0">#{entry.item_number}</Badge>
                    <p className="text-sm flex-1">{entry.checklist_item}</p>
                    <Badge variant={entry.validation_type === "RULE-BASED" ? "default" : "secondary"} className="shrink-0 text-[10px]">
                      {entry.validation_type === "RULE-BASED" ? "Rule-Based" : "Ground Truth"}
                    </Badge>
                  </div>
                  {entry.result.ai_status ? (
                    <div className="pl-8 space-y-1" data-testid={`ai-verdict-${entry.item_number}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={AI_VARIANT[entry.result.ai_status]} className="gap-1">
                          <Bot className="h-3 w-3" /> {AI_LABEL[entry.result.ai_status]}
                        </Badge>
                        {AI_TO_STATUS[entry.result.ai_status] && AI_TO_STATUS[entry.result.ai_status] !== entry.result.status && (
                          <Button
                            size="sm" variant="ghost" className="h-6 px-2 text-xs"
                            disabled={updateMut.isPending}
                            onClick={() => updateMut.mutate({
                              itemId: entry.id, status: AI_TO_STATUS[entry.result.ai_status!]!,
                              notes: notesDraft[entry.id] ?? entry.result.notes ?? undefined,
                            })}
                            data-testid={`button-accept-ai-${entry.item_number}`}
                          >
                            <Check className="h-3 w-3 mr-1" /> Accept as {STATUS_LABEL[AI_TO_STATUS[entry.result.ai_status]!]}
                          </Button>
                        )}
                      </div>
                      {entry.result.ai_evidence?.reason && (
                        <p className="text-xs text-muted-foreground">{entry.result.ai_evidence.reason}</p>
                      )}
                      {entry.result.ai_evidence?.recommendation && (
                        <p className="text-xs"><span className="font-medium">Recommendation:</span> {entry.result.ai_evidence.recommendation}</p>
                      )}
                      {(entry.result.ai_evidence?.supporting_evidence?.length ?? 0) > 0 && (
                        <details className="text-xs text-muted-foreground">
                          <summary className="cursor-pointer">Evidence ({entry.result.ai_evidence!.supporting_evidence.length})</summary>
                          <ul className="list-disc pl-5 mt-1 space-y-1">
                            {entry.result.ai_evidence!.supporting_evidence.map((e, n) => (
                              <li key={n} className="break-words">{evidenceText(e)}</li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  ) : entry.result.ai_suggestion ? (
                    <p className="text-xs text-muted-foreground italic pl-8">AI suggests: {entry.result.ai_suggestion}</p>
                  ) : null}
                  <div className="flex items-center gap-2 pl-8">
                    <Select
                      value={entry.result.status}
                      onValueChange={(v) => updateMut.mutate({ itemId: entry.id, status: v as Status, notes: notesDraft[entry.id] })}
                    >
                      <SelectTrigger className="w-36 h-8"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {(Object.keys(STATUS_LABEL) as Status[]).map((s) => (
                          <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Badge variant={STATUS_VARIANT[entry.result.status]}>{STATUS_LABEL[entry.result.status]}</Badge>
                    {entry.result.checked_by_name && (
                      <span className="text-xs text-muted-foreground">
                        by {entry.result.checked_by_name}{entry.result.checked_at ? ` · ${new Date(entry.result.checked_at).toLocaleDateString()}` : ""}
                      </span>
                    )}
                  </div>
                  <Textarea
                    className="ml-8 w-[calc(100%-2rem)]"
                    rows={1}
                    placeholder="Notes…"
                    defaultValue={entry.result.notes ?? ""}
                    onChange={(e) => setNotesDraft((d) => ({ ...d, [entry.id]: e.target.value }))}
                    onBlur={(e) => {
                      if (e.target.value !== (entry.result.notes ?? "")) {
                        updateMut.mutate({ itemId: entry.id, status: entry.result.status, notes: e.target.value });
                      }
                    }}
                  />
                </div>
              ))}
            </AccordionContent>
          </AccordionItem>
        ))}
        {grouped.length === 0 && <p className="text-sm text-muted-foreground py-6 text-center">No checklist items match this filter.</p>}
      </Accordion>
    </div>
  );
}
