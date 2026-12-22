import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  Gavel, RefreshCw, CheckCheck, Download, ChevronDown, ChevronRight,
  CheckCircle2, XCircle, CircleDashed, MinusCircle, Eye, Bot, Hand,
} from "lucide-react";

// Innovation Feature 4 — country regulatory checklist panel.

type CheckStatus = "not_checked" | "pass" | "fail" | "not_applicable" | "reviewed";
type CheckMethod = "manual" | "automated_text" | "automated_metadata";

interface AutoCheckResult {
  method: CheckMethod;
  passed: boolean | null;
  looked_for: string[];
  matched: string[];
  missing: string[];
  detail: string;
}

interface ChecklistItem {
  /** document_regulatory_checks.id — what the PATCH endpoint keys on. */
  check_id: number;
  rule_id: number;
  rule_code: string | null;
  rule_name: string;
  rule_description: string;
  rule_type: string;
  check_method: CheckMethod;
  severity: "must" | "should" | "info";
  severity_label: "required" | "recommended" | "informational";
  country_code: string;
  regulation_reference: string | null;
  guidance_text: string | null;
  status: CheckStatus;
  checked_method: CheckMethod | null;
  checked_by: number | null;
  checked_by_name: string | null;
  checked_at: string | null;
  notes: string | null;
  auto_check_result: AutoCheckResult | null;
  sort_order: number;
}

interface Checklist {
  document_id: number;
  countries: string[];
  items: ChecklistItem[];
  summary: {
    total: number; passed: number; failed: number; not_checked: number;
    not_applicable: number; reviewed: number; required_failures: number; completion_pct: number;
  };
}

const STATUS_META: Record<CheckStatus, { label: string; cls: string; icon: React.ReactNode }> = {
  pass: { label: "Pass", cls: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30", icon: <CheckCircle2 className="h-3.5 w-3.5" /> },
  fail: { label: "Fail", cls: "bg-red-500/10 text-red-700 border-red-500/30", icon: <XCircle className="h-3.5 w-3.5" /> },
  not_checked: { label: "Not checked", cls: "bg-muted text-muted-foreground border-border", icon: <CircleDashed className="h-3.5 w-3.5" /> },
  not_applicable: { label: "N/A", cls: "bg-slate-500/10 text-slate-700 border-slate-500/30", icon: <MinusCircle className="h-3.5 w-3.5" /> },
  reviewed: { label: "Reviewed", cls: "bg-sky-500/10 text-sky-700 border-sky-500/30", icon: <Eye className="h-3.5 w-3.5" /> },
};

const SEVERITY_CLS: Record<string, string> = {
  required: "bg-red-500/10 text-red-700 border-red-500/30",
  recommended: "bg-amber-500/10 text-amber-700 border-amber-500/30",
  informational: "bg-slate-500/10 text-slate-700 border-slate-500/30",
};

const RULE_TYPE_LABELS: Record<string, string> = {
  required_element: "Required element",
  prohibited_element: "Prohibited element",
  disclosure_rule: "Disclosure",
  format_rule: "Format",
  filing_rule: "Filing",
  language_rule: "Language",
};

const DECIDABLE: CheckStatus[] = ["pass", "fail", "not_applicable", "reviewed", "not_checked"];

export default function RegulatoryChecklist({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [notesDraft, setNotesDraft] = useState<Record<number, string>>({});

  const q = useQuery({
    queryKey: ["regulatory-checks", documentId],
    queryFn: () => apiFetch<Checklist>(`/api/documents/${documentId}/regulatory-checks`),
  });

  const runChecks = useMutation({
    mutationFn: (mode: "automated" | "full") =>
      apiPost<Checklist>(`/api/documents/${documentId}/regulatory-checks/run`, { mode }),
    onSuccess: (data) => qc.setQueryData(["regulatory-checks", documentId], data),
  });
  const markAll = useMutation({
    mutationFn: () =>
      apiPost<Checklist & { updated: number }>(
        `/api/documents/${documentId}/regulatory-checks/mark-all-reviewed`, {},
      ),
    onSuccess: (data) => qc.setQueryData(["regulatory-checks", documentId], data),
  });
  const decide = useMutation({
    mutationFn: (args: { checkId: number; status?: CheckStatus; notes?: string | null }) =>
      apiPatch<ChecklistItem>(
        `/api/documents/${documentId}/regulatory-checks/${args.checkId}`,
        { status: args.status, notes: args.notes },
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["regulatory-checks", documentId] }),
  });

  if (q.isLoading) return <Skeleton className="h-64 w-full" />;
  const data = q.data;
  if (!data) return null;

  if (data.items.length === 0) {
    return (
      <Card className="p-6 text-sm text-muted-foreground">
        <div className="flex items-center gap-2 font-medium text-foreground mb-2">
          <Gavel className="h-4 w-4" /> Regulatory Checklist
        </div>
        No country is assigned to this document, so no market rules apply yet. Set the target
        country and the checklist will build itself.
      </Card>
    );
  }

  const toggle = (ruleId: number) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(ruleId)) next.delete(ruleId); else next.add(ruleId);
      return next;
    });

  // Grouped by market so a multi-country piece reads as two distinct checklists
  // rather than one interleaved list.
  const byCountry = new Map<string, ChecklistItem[]>();
  for (const i of data.items) {
    const list = byCountry.get(i.country_code);
    if (list) list.push(i); else byCountry.set(i.country_code, [i]);
  }

  const s = data.summary;

  return (
    <Card className="p-4" data-testid="panel-regulatory-checklist">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="font-medium text-sm flex items-center gap-2">
            <Gavel className="h-4 w-4" /> Regulatory Checklist
            <span className="text-xs font-normal text-muted-foreground">
              {data.countries.join(", ")}
            </span>
          </h2>
          <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
            Market rules configured for this document's target countries. Baseline content an
            administrator maintains under Admin → Regulatory Rules — a compliance checklist, not
            regulatory or legal advice.
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          <Button
            size="sm" variant="outline" className="h-8 text-xs"
            onClick={() => runChecks.mutate("automated")} disabled={runChecks.isPending}
          >
            <RefreshCw className={cn("h-3.5 w-3.5 mr-1", runChecks.isPending && "animate-spin")} />
            Run Auto-Checks
          </Button>
          <Button
            size="sm" variant="outline" className="h-8 text-xs"
            onClick={() => markAll.mutate()} disabled={markAll.isPending}
          >
            <CheckCheck className="h-3.5 w-3.5 mr-1" /> Mark All Reviewed
          </Button>
          <Button
            size="sm" variant="ghost" className="h-8 text-xs"
            onClick={() => exportChecklistPdf(data)}
          >
            <Download className="h-3.5 w-3.5 mr-1" /> Export
          </Button>
        </div>
      </div>

      {/* Summary bar */}
      <div className="mt-3 space-y-1.5">
        <div className="flex h-2 rounded overflow-hidden bg-muted">
          {s.passed > 0 && <div className="bg-emerald-500" style={{ width: `${(s.passed / s.total) * 100}%` }} />}
          {s.reviewed > 0 && <div className="bg-sky-500" style={{ width: `${(s.reviewed / s.total) * 100}%` }} />}
          {s.not_applicable > 0 && <div className="bg-slate-400" style={{ width: `${(s.not_applicable / s.total) * 100}%` }} />}
          {s.failed > 0 && <div className="bg-red-500" style={{ width: `${(s.failed / s.total) * 100}%` }} />}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span><strong className="text-foreground">{s.completion_pct}%</strong> complete</span>
          <span className="text-emerald-700">{s.passed} pass</span>
          <span className="text-red-700">{s.failed} fail</span>
          <span className="text-sky-700">{s.reviewed} reviewed</span>
          <span>{s.not_applicable} N/A</span>
          <span>{s.not_checked} outstanding</span>
          {s.required_failures > 0 && (
            <Badge variant="destructive" className="text-[10px]">
              {s.required_failures} required rule{s.required_failures === 1 ? "" : "s"} failing
            </Badge>
          )}
        </div>
      </div>

      {/* Items */}
      <div className="mt-4 space-y-4">
        {[...byCountry.entries()].map(([country, items]) => (
          <div key={country}>
            <div className="text-xs font-semibold text-muted-foreground mb-1.5">{country}</div>
            <div className="border rounded divide-y">
              {items.map((item) => {
                const isOpen = expanded.has(item.rule_id);
                const meta = STATUS_META[item.status];
                const isManual = item.check_method === "manual";
                return (
                  <div key={item.rule_id} className="p-2.5" data-testid={`reg-check-${item.rule_code}`}>
                    <div className="flex items-start gap-2">
                      {isManual ? (
                        <Checkbox
                          className="mt-0.5"
                          checked={item.status === "reviewed" || item.status === "pass"}
                          onCheckedChange={(v) =>
                            decide.mutate({
                              checkId: item.check_id,
                              status: v ? "reviewed" : "not_checked",
                            })
                          }
                          aria-label={`Mark ${item.rule_name} reviewed`}
                        />
                      ) : (
                        <span className={cn("mt-0.5", meta.cls.split(" ")[1])}>{meta.icon}</span>
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            className="text-xs font-medium hover:underline text-left"
                            onClick={() => toggle(item.rule_id)}
                          >
                            {isOpen ? <ChevronDown className="h-3 w-3 inline mr-0.5" /> : <ChevronRight className="h-3 w-3 inline mr-0.5" />}
                            {item.rule_name}
                          </button>
                          <span className={cn("px-1.5 py-0.5 rounded border text-[9px] uppercase tracking-wide font-medium", SEVERITY_CLS[item.severity_label])}>
                            {item.severity_label}
                          </span>
                          <span className="px-1.5 py-0.5 rounded border border-border text-[9px] text-muted-foreground inline-flex items-center gap-1">
                            {isManual ? <Hand className="h-2.5 w-2.5" /> : <Bot className="h-2.5 w-2.5" />}
                            {isManual ? "Manual" : "Auto"}
                          </span>
                          <span className={cn("px-1.5 py-0.5 rounded border text-[9px] font-medium", meta.cls)}>
                            {meta.label}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-0.5">{item.rule_description}</p>
                        {item.auto_check_result && (
                          <p className={cn(
                            "text-[11px] mt-0.5",
                            item.auto_check_result.passed === false ? "text-red-700"
                              : item.auto_check_result.passed === true ? "text-emerald-700"
                              : "text-amber-700",
                          )}>
                            {item.auto_check_result.detail}
                          </p>
                        )}
                        {item.checked_by_name && (
                          <p className="text-[10px] text-muted-foreground mt-0.5">
                            {item.status === "not_checked" ? "Last touched" : "Decided"} by {item.checked_by_name}
                            {item.checked_at && ` · ${new Date(item.checked_at).toLocaleString()}`}
                          </p>
                        )}
                      </div>

                      <Select
                        value={item.status}
                        onValueChange={(v) => decide.mutate({ checkId: item.check_id, status: v as CheckStatus })}
                      >
                        <SelectTrigger className="h-7 w-[130px] text-[11px] flex-shrink-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {DECIDABLE.map((st) => (
                            <SelectItem key={st} value={st}>{STATUS_META[st].label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    {isOpen && (
                      <div className="mt-2 ml-6 space-y-2 text-[11px]">
                        <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground">
                          <span>Type: {RULE_TYPE_LABELS[item.rule_type] ?? item.rule_type}</span>
                          {item.rule_code && <span>Code: <span className="font-mono">{item.rule_code}</span></span>}
                          {item.regulation_reference && (
                            <span>Reference: <strong className="text-foreground">{item.regulation_reference}</strong></span>
                          )}
                        </div>
                        {item.guidance_text && (
                          <div className="rounded bg-muted/50 p-2 text-muted-foreground">{item.guidance_text}</div>
                        )}
                        {item.auto_check_result && item.auto_check_result.looked_for.length > 0 && (
                          <div className="text-muted-foreground">
                            Looked for: {item.auto_check_result.looked_for.map((t) => (
                              <span key={t} className="font-mono px-1 rounded bg-muted mr-1">{t}</span>
                            ))}
                          </div>
                        )}
                        <div>
                          <Textarea
                            rows={2}
                            className="text-[11px]"
                            placeholder="Reviewer notes"
                            value={notesDraft[item.rule_id] ?? item.notes ?? ""}
                            onChange={(e) =>
                              setNotesDraft((d) => ({ ...d, [item.rule_id]: e.target.value }))
                            }
                            onBlur={() => {
                              const draft = notesDraft[item.rule_id];
                              if (draft !== undefined && draft !== (item.notes ?? "")) {
                                decide.mutate({ checkId: item.check_id, notes: draft });
                              }
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

/**
 * Export via the browser's own print-to-PDF rather than shipping another PDF
 * renderer to the client. The backend already owns real PDF generation
 * (services/adoptionPdf.ts, documentExport.ts); a checklist print view does
 * not justify a second one, and print-to-PDF keeps the reviewer's decisions,
 * notes and references in a file they can attach to the MLR record.
 */
function exportChecklistPdf(data: Checklist): void {
  const rows = data.items.map((i) => `
    <tr>
      <td>${esc(i.country_code)}</td>
      <td><strong>${esc(i.rule_name)}</strong><br/><span class="muted">${esc(i.rule_description)}</span></td>
      <td>${esc(i.severity_label)}</td>
      <td>${i.check_method === "manual" ? "Manual" : "Automated"}</td>
      <td>${esc(STATUS_META[i.status]?.label ?? i.status)}</td>
      <td>${esc(i.regulation_reference ?? "")}</td>
      <td>${esc(i.notes ?? "")}${i.checked_by_name ? `<br/><span class="muted">${esc(i.checked_by_name)}</span>` : ""}</td>
    </tr>`).join("");

  const html = `<!doctype html><html><head><meta charset="utf-8"/>
    <title>Regulatory Checklist — document ${data.document_id}</title>
    <style>
      body { font: 12px -apple-system, system-ui, sans-serif; padding: 24px; color: #111; }
      h1 { font-size: 16px; margin: 0 0 4px; }
      .sub { color: #666; margin-bottom: 16px; }
      table { border-collapse: collapse; width: 100%; }
      th, td { border: 1px solid #ddd; padding: 6px 8px; text-align: left; vertical-align: top; }
      th { background: #f5f5f5; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
      .muted { color: #666; font-size: 11px; }
      .note { margin-top: 16px; color: #666; font-size: 11px; }
    </style></head><body>
    <h1>Regulatory Checklist</h1>
    <div class="sub">
      Document ${data.document_id} · Markets: ${esc(data.countries.join(", "))} ·
      ${data.summary.completion_pct}% complete ·
      ${data.summary.passed} pass / ${data.summary.failed} fail / ${data.summary.not_checked} outstanding
    </div>
    <table>
      <thead><tr>
        <th>Market</th><th>Rule</th><th>Severity</th><th>Method</th><th>Status</th>
        <th>Regulation</th><th>Notes</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="note">
      Baseline configurable compliance content. Not a substitute for regulatory or legal advice;
      an administrator should review these rules against the regulations currently in force.
    </p>
  </body></html>`;

  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(html);
  w.document.close();
  w.focus();
  w.print();
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}
