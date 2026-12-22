import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useToast } from "@/hooks/use-toast";
import { agentApi } from "@/features/agent-studio/api";
import {
  claimEligible,
  claimsProposalImportable,
  importBody,
  importOutcome,
  initialRows,
  object,
  type Proposal,
  type ReviewRow,
} from "@/features/agent-studio/review/importModel";

const TYPE_CLASSES: Record<string, string> = {
  efficacy: "bg-indigo-100 text-indigo-800 border-indigo-200",
  safety: "bg-rose-100 text-rose-800 border-rose-200",
  patient_population: "bg-teal-100 text-teal-800 border-teal-200",
  mechanism: "bg-purple-100 text-purple-800 border-purple-200",
  comparative: "bg-slate-100 text-slate-700 border-slate-200",
  economic: "bg-amber-100 text-amber-900 border-amber-200",
};

const ELIGIBILITY_BADGE: Record<string, string> = {
  eligible: "border-emerald-300 bg-emerald-50 text-emerald-800",
  pending: "border-amber-300 bg-amber-50 text-amber-900",
  blocked: "border-destructive/30 bg-destructive/10 text-destructive",
};

function labelReason(r: string): string {
  return r.replaceAll("_", " ");
}

export function HarvestAgentInlinePanel({
  jobId,
  proposal,
  resultSha256,
  canImport,
  onImported,
  onRunNew,
}: Readonly<{
  jobId: string;
  proposal: Proposal;
  resultSha256: string;
  canImport: boolean;
  onImported: () => void;
  onRunNew: () => void;
}>) {
  const { toast } = useToast();
  const [rows, setRows] = useState<ReviewRow[]>(() => initialRows(proposal));
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [doneSummary, setDoneSummary] = useState<string | null>(null);

  // Reuse existing cached PI documents metadata to display human-readable section code + title.
  const piMetaQuery = useQuery({
    queryKey: ["pi-documents-meta"],
    queryFn: ({ signal }) =>
      apiFetch<Array<{
        id: number;
        version: string;
        sections?: Array<{ id: number; section_code: string | null; section_name: string }>;
      }>>("/api/admin/reference/pi-documents", { signal }),
    staleTime: 60_000,
    retry: false,
  });
  const piSectionLookup = useMemo(() => {
    const map = new Map<number, { code: string | null; name: string; version: string }>();
    for (const doc of piMetaQuery.data ?? []) {
      for (const sec of doc.sections ?? []) {
        map.set(sec.id, { code: sec.section_code ?? null, name: sec.section_name, version: doc.version });
      }
    }
    return map;
  }, [piMetaQuery.data]);
  const formatPiSection = (id: number | string, fallbackName?: string | null, fallbackVersion?: string | null) => {
    const meta = piSectionLookup.get(Number(id));
    const code = meta?.code?.trim() || null;
    const name = meta?.name || fallbackName || `Section ${id}`;
    const ver = fallbackVersion || meta?.version || null;
    return `${code ? `${code} · ` : ""}${name}${ver ? ` (v${ver})` : ""}`;
  };

  const sources = useMemo(
    () => (Array.isArray(proposal.value.drafts) ? (proposal.value.drafts as unknown[]) : []),
    [proposal],
  );
  const importable = claimsProposalImportable(proposal.value);

  const eligibleIndices = useMemo(
    () =>
      rows
        .filter((r) => claimEligible(object(sources[r.index]), sources))
        .map((r) => r.index),
    [rows, sources],
  );

  const selectedCount = rows.filter((r) => r.selected).length;
  const counts = {
    eligible: eligibleIndices.length,
    pending: sources.filter((d) => object(d).import_eligibility === "pending").length,
    blocked: sources.filter((d) => object(d).import_eligibility === "blocked").length,
  };

  const toggle = (index: number, checked: boolean) => {
    setRows((prev) =>
      prev.map((r) => (r.index === index ? { ...r, selected: checked } : r)),
    );
  };

  async function confirmImport() {
    setSaving(true);
    setImportError(null);
    try {
      const body = importBody(proposal, rows, resultSha256);
      const res = await agentApi.import(jobId, "claims", body);
      const summary = importOutcome(res);
      setDoneSummary(summary);
      setRows((prev) => prev.map((r) => ({ ...r, selected: false })));
      toast({ title: "Draft claims created", description: summary });
      onImported();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not create selected claim drafts.";
      setImportError(msg);
      toast({ title: "Import failed", description: msg, variant: "destructive" });
    } finally {
      setSaving(false);
      setConfirmOpen(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="harvest-inline-review">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className={ELIGIBILITY_BADGE.eligible}>
            {counts.eligible} eligible
          </Badge>
          {counts.pending > 0 && (
            <Badge variant="outline" className={ELIGIBILITY_BADGE.pending}>
              {counts.pending} pending review
            </Badge>
          )}
          {counts.blocked > 0 && (
            <Badge variant="outline" className={ELIGIBILITY_BADGE.blocked}>
              {counts.blocked} blocked
            </Badge>
          )}
        </div>
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={onRunNew}>
          Start new harvest
        </Button>
      </div>

      {doneSummary && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900" data-testid="harvest-inline-done">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{doneSummary} Saved as drafts in the Claims Library.</span>
        </div>
      )}

      {!importable && counts.eligible === 0 && (
        <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            No claims in this run are currently eligible for draft creation. Review each claim's evidence or blocking reasons below.
          </span>
        </div>
      )}

      {importError && (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive" role="alert">
          {importError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7"
          disabled={!canImport || !importable || eligibleIndices.length === 0 || Boolean(doneSummary)}
          data-testid="harvest-select-all-eligible"
          onClick={() =>
            setRows((prev) =>
              prev.map((r) => ({
                ...r,
                selected: eligibleIndices.includes(r.index),
              })),
            )
          }
        >
          Select all eligible ({eligibleIndices.length})
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7"
          disabled={selectedCount === 0}
          onClick={() => setRows((prev) => prev.map((r) => ({ ...r, selected: false })))}
        >
          Clear
        </Button>
        <span className="text-muted-foreground" data-testid="harvest-selected-count">
          {selectedCount} selected
        </span>
      </div>

      <div className="space-y-2 max-h-[50vh] overflow-y-auto pr-1" data-testid="harvest-inline-list">
        {rows.map((row) => {
          const src = object(sources[row.index]);
          const eligible = claimEligible(src, sources);
          const eligStatus = String(src.import_eligibility ?? "pending");
          const prov = object(src.source_provenance);
          const ev = object(src.evidence_assessment);
          const evItems = Array.isArray(ev.evidence) ? (ev.evidence as unknown[]) : [];
          const dup = object(src.duplicate_info);
          const blocking = Array.isArray(src.blocking_reasons) ? src.blocking_reasons.map(String) : [];
          const pending = Array.isArray(src.pending_reasons) ? src.pending_reasons.map(String) : [];
          const isOpen = Boolean(expanded[row.index]);

          return (
            <div
              key={`${row.index}-${String(src.claim_id ?? "")}`}
              className={`space-y-2 rounded-md border p-3 text-sm ${eligible ? "bg-background" : "bg-muted/30 opacity-85"}`}
              data-testid={`harvest-inline-row-${row.index}`}
            >
              <div className="flex items-start gap-2.5">
                <Checkbox
                  checked={row.selected}
                  disabled={!eligible || !canImport || !importable || Boolean(doneSummary)}
                  onCheckedChange={(v) => toggle(row.index, !!v)}
                  className="mt-0.5"
                  aria-label={`Select claim ${row.index + 1}`}
                  data-testid={`harvest-inline-select-${row.index}`}
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className={`text-[10px] ${TYPE_CLASSES[row.type] ?? ""}`}>
                      {row.type.replaceAll("_", " ")}
                    </Badge>
                    <Badge variant="outline" className={`text-[10px] ${ELIGIBILITY_BADGE[eligStatus] ?? ""}`}>
                      {eligStatus}
                    </Badge>
                    {typeof ev.support_status === "string" && (
                      <Badge variant="secondary" className="text-[10px]">
                        {ev.support_status.replaceAll("_", " ")}
                      </Badge>
                    )}
                    {typeof prov.page_number === "number" && (
                      <Badge variant="outline" className="text-[10px]">
                        p.{prov.page_number}
                      </Badge>
                    )}
                  </div>

                  <p className="font-medium leading-snug">{row.text}</p>

                  {typeof prov.source_quote === "string" && prov.source_quote.trim() && (
                    <p className="text-xs italic text-muted-foreground">
                      Source quote: “{prov.source_quote.trim()}”
                      {typeof prov.document_id === "string" ? ` · Document ${prov.document_id}` : ""}
                    </p>
                  )}

                  {row.links.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      PI evidence:{" "}
                      {row.links
                        .map((l) => {
                          const meta = piSectionLookup.get(l.pi_section_id);
                          const label = meta
                            ? `${meta.code ? `${meta.code} · ` : ""}${meta.name}`
                            : `Section ${l.pi_section_id}`;
                          return `${label}${l.page_reference ? ` (${l.page_reference})` : ""}`;
                        })
                        .join("; ")}
                    </p>
                  )}

                  {row.pairs.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      Safety pairing{row.pairs.length === 1 ? "" : "s"}: {row.pairs.join(", ")}
                    </p>
                  )}

                  {typeof dup.status === "string" && dup.status !== "none" && (
                    <div className="flex items-center gap-1 text-xs text-amber-800">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>Duplicate warning: {labelReason(dup.status)}</span>
                    </div>
                  )}

                  {(blocking.length > 0 || pending.length > 0) && (
                    <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                      {blocking.map((b) => (
                        <span key={b} className="rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">
                          {labelReason(b)}
                        </span>
                      ))}
                      {pending.map((p) => (
                        <span key={p} className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">
                          {labelReason(p)}
                        </span>
                      ))}
                    </div>
                  )}

                  {(evItems.length > 0 || (Array.isArray(ev.qualifier_notes) && ev.qualifier_notes.length > 0)) && (
                    <div>
                      <button
                        type="button"
                        className="text-xs text-primary hover:underline"
                        onClick={() => setExpanded((prev) => ({ ...prev, [row.index]: !isOpen }))}
                      >
                        {isOpen ? "Hide evidence details" : `Show evidence details (${evItems.length})`}
                      </button>
                      {isOpen && (
                        <div className="mt-1.5 space-y-2 rounded border bg-muted/20 p-2 text-xs">
                          {evItems.map((item, idx) => {
                            const e = object(item);
                            return (
                              <div key={idx} className="space-y-0.5">
                                <div className="font-medium">
                                  {formatPiSection(
                                    e.pi_section_id as number | string,
                                    typeof e.section_name === "string" ? e.section_name : null,
                                    typeof e.pi_version === "string" ? e.pi_version : null,
                                  )}
                                </div>
                                {typeof e.quote === "string" && (
                                  <p className="text-muted-foreground">“{e.quote}”</p>
                                )}
                              </div>
                            );
                          })}
                          {Array.isArray(ev.qualifier_notes) && ev.qualifier_notes.length > 0 && (
                            <div className="space-y-0.5 border-t pt-1.5">
                              <div className="font-medium">Evaluation notes</div>
                              {ev.qualifier_notes.map((note, nIdx) => (
                                <p key={nIdx} className="text-muted-foreground">{String(note)}</p>
                              ))}
                            </div>
                          )}
                          {Array.isArray(ev.limitations) &&
                            ev.limitations.filter((l) => l !== "clinical_grading_policy_unresolved").length > 0 && (
                              <div className="flex flex-wrap gap-1 border-t pt-1.5">
                                {ev.limitations
                                  .filter((l) => l !== "clinical_grading_policy_unresolved")
                                  .map((lim) => (
                                    <span key={String(lim)} className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                      {labelReason(String(lim))}
                                    </span>
                                  ))}
                              </div>
                            )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-end gap-2 pt-2">
        <Button
          type="button"
          disabled={!canImport || !importable || selectedCount === 0 || saving || Boolean(doneSummary)}
          data-testid="harvest-confirm-import-btn"
          onClick={() => setConfirmOpen(true)}
        >
          {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
          Create {selectedCount} selected draft{selectedCount === 1 ? "" : "s"}
        </Button>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        variant="default"
        title={`Create ${selectedCount} draft claim${selectedCount === 1 ? "" : "s"} in the Claims Library?`}
        description="Selected claims will be created as drafts only. Medical review and approval remain required."
        confirmLabel={`Create ${selectedCount} draft${selectedCount === 1 ? "" : "s"}`}
        onConfirm={() => { void confirmImport(); }}
      />
    </div>
  );
}
