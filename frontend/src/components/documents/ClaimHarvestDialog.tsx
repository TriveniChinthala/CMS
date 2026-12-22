import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, Sparkles, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiPost } from "@/lib/api";

// ---------------------------------------------------------------------------
// AI claims harvesting (Roadmap #29) + Harvest extension.
//
// The copy in this dialog is doing real work and is not decoration. Things a
// reviewer must not be able to misread:
//
//   1. Creating produces DRAFT claims. Nothing is approved and nothing is
//      attached to this document. Each claim still goes through the Claims
//      Library's normal review and approval.
//
//   2. The model's confidence is advisory only. There is no auditable basis for
//      it, so it is shown but gates nothing.
//
//   3. The PI-section and safety-claim suggestions are NOT from the model. They
//      are ranked from real PI sections and approved claims, and each says why.
//
//   4. Nothing is pre-ticked. "Select all" is an explicit action, and the
//      Create button states the count and asks for confirmation. This is the
//      same safeguard bulk document actions use, not an "accept all" shortcut.
// ---------------------------------------------------------------------------

interface PiSuggestion { pi_section_id: number; section_name: string; score: number; reason: string }
interface PairingSuggestion { claim_id: number; claim_text: string; reason: string }
interface PiOption {
  pi_section_id: number; pi_document_id: number; section_name: string;
  section_code: string | null; pi_version: string; has_content: boolean;
}
interface Proposal {
  claim_text: string;
  claim_type: string;
  source_excerpt: string | null;
  confidence: number | null;
  already_in_library: boolean;
  existing_claim_id: number | null;
  source_page: number | null;
  source_location: string | null;
  pi_suggestions: PiSuggestion[];
  pairing_suggestions: PairingSuggestion[];
  batch_pair_candidates: number[];
}
interface HarvestResult {
  document_id: number;
  proposals: Proposal[];
  assets_scanned: string[];
  assets_skipped: { asset_id: number; file_name: string; reason: string }[];
  model_unparseable: boolean;
  pi_options: PiOption[];
  chunks_read: number;
  truncated: boolean;
}
interface BatchItemResult {
  client_id: string; ok: boolean; claim_id?: number; submitted?: boolean;
  error?: string; submit_error?: string;
}
interface BatchResponse {
  requested: number; created: number; failed: number; submitted: number; results: BatchItemResult[];
}

const CLAIM_TYPES = ["efficacy", "safety", "mechanism", "patient_population", "comparative", "economic"];

const TYPE_CLASSES: Record<string, string> = {
  efficacy: "bg-indigo-100 text-indigo-800 border-indigo-200",
  safety: "bg-rose-100 text-rose-800 border-rose-200",
  patient_population: "bg-teal-100 text-teal-800 border-teal-200",
  mechanism: "bg-purple-100 text-purple-800 border-purple-200",
  comparative: "bg-slate-100 text-slate-700 border-slate-200",
  economic: "bg-amber-100 text-amber-900 border-amber-200",
};

/** PI suggestions at or above this score are applied up front (still visible,
 *  still removable). Lower ones, and name-only guesses, need a click. */
const PREFILL_PI_SCORE = 0.6;

interface Row {
  selected: boolean;
  text: string;
  type: string;
  piIds: number[];
  libraryPairIds: number[];
  batchPairIdx: number[];
  done: boolean;
}

function initialRows(r: HarvestResult): Row[] {
  return r.proposals.map((p) => ({
    selected: false,
    text: p.claim_text,
    type: p.claim_type,
    piIds: p.pi_suggestions.filter((s) => s.score >= PREFILL_PI_SCORE).slice(0, 1).map((s) => s.pi_section_id),
    libraryPairIds: [],
    batchPairIdx: [],
    done: false,
  }));
}

function Chip({ children, onRemove, tone = "default" }: { children: React.ReactNode; onRemove?: () => void; tone?: "default" | "warn" }) {
  return (
    <span className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
      tone === "warn" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-border bg-muted/50"}`}>
      <span className="truncate">{children}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} className="shrink-0 text-muted-foreground hover:text-foreground" aria-label="Remove">
          <X className="h-3 w-3" />
        </button>
      )}
    </span>
  );
}

export function ClaimHarvestDialog({
  documentId, onClose,
}: {
  documentId: number;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [result, setResult] = useState<HarvestResult | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [submitAfter, setSubmitAfter] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [outcome, setOutcome] = useState<BatchResponse | null>(null);
  const [bulkPair, setBulkPair] = useState("");

  const patch = (i: number, p: Partial<Row>) =>
    setRows((prev) => prev.map((r, k) => (k === i ? { ...r, ...p } : r)));

  const harvest = useMutation({
    mutationFn: () => apiPost<HarvestResult>(`/api/documents/${documentId}/harvest-claims`, {}),
    onSuccess: (r) => {
      setResult(r);
      setRows(initialRows(r));
      setOutcome(null);
      setUnavailable(false);
    },
    onError: (e: Error & { payload?: { error?: string } }) => {
      if (e.payload?.error === "ai_unavailable") { setUnavailable(true); return; }
      toast({ title: "Harvest failed", description: e.message, variant: "destructive" });
    },
  });

  const proposals = result?.proposals ?? [];
  const piById = useMemo(() => new Map((result?.pi_options ?? []).map((o) => [o.pi_section_id, o])), [result]);

  const selectedIdx = rows.flatMap((r, i) => (r.selected && !r.done ? [i] : []));
  const openIdx = rows.flatMap((r, i) => (r.done ? [] : [i]));

  // Approved safety claims offered across all efficacy proposals, for the bulk pairing helper.
  const libraryPairOptions = useMemo(() => {
    const m = new Map<number, PairingSuggestion>();
    for (const p of proposals) for (const s of p.pairing_suggestions) m.set(s.claim_id, s);
    return [...m.values()];
  }, [proposals]);

  const create = useMutation({
    mutationFn: () => {
      const items = selectedIdx.map((i) => {
        const r = rows[i]!;
        const selectedBatch = r.batchPairIdx.filter((k) => rows[k]?.selected && !rows[k]?.done);
        return {
          client_id: String(i),
          claim_text: r.text,
          claim_type: r.type,
          pi_section_links: r.piIds.map((id) => ({ pi_section_id: id })),
          paired_claim_ids: r.libraryPairIds,
          paired_with_client_ids: selectedBatch.map(String),
          source_page: proposals[i]!.source_page,
          submit: submitAfter,
        };
      });
      return apiPost<BatchResponse>(`/api/documents/${documentId}/harvest-claims/create-batch`, {
        items, confirm_count: items.length,
      });
    },
    onSuccess: (r) => {
      setOutcome(r);
      setRows((prev) => prev.map((row, i) => {
        const res = r.results.find((x) => x.client_id === String(i));
        return res?.ok ? { ...row, done: true, selected: false } : row;
      }));
      qc.invalidateQueries({ queryKey: ["admin", "claims"] });
      toast({
        title: `${r.created} draft claim${r.created === 1 ? "" : "s"} created`,
        description: r.failed ? `${r.failed} could not be created — see the list.` : "Each still needs approval in the Claims Library.",
      });
    },
    onError: (e: Error) =>
      toast({ title: "Could not create the claims", description: e.message, variant: "destructive" }),
  });

  const applyBulkPair = () => {
    const id = Number(bulkPair);
    if (!id) return;
    setRows((prev) => prev.map((r, i) =>
      r.selected && !r.done && r.type === "efficacy" && proposals[i]!.pairing_suggestions.some((s) => s.claim_id === id)
        && !r.libraryPairIds.includes(id)
        ? { ...r, libraryPairIds: [...r.libraryPairIds, id] } : r));
  };

  const efficacyMissingPair = selectedIdx.filter((i) => {
    const r = rows[i]!;
    return r.type === "efficacy" && r.libraryPairIds.length === 0 &&
      !r.batchPairIdx.some((k) => rows[k]?.selected && !rows[k]?.done);
  }).length;
  const missingPi = selectedIdx.filter((i) => rows[i]!.piIds.length === 0).length;

  const resultFor = (i: number) => outcome?.results.find((x) => x.client_id === String(i));

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-5xl" data-testid="dialog-claim-harvest">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" /> Harvest Claims from this Document
          </DialogTitle>
          <DialogDescription>
            Reads this document and proposes the claims it appears to make. Tick the ones you want, check the
            PI sections and safety pairings, then create them together. They are created as <strong>drafts</strong> —
            nothing is approved, and nothing is attached to this document. Medical still approves each one.
          </DialogDescription>
        </DialogHeader>

        {unavailable && (
          <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900"
            data-testid="harvest-ai-unavailable">
            AI features are not configured on this environment, so claims cannot
            be harvested. Claims can still be created by hand in the Claims Library.
          </div>
        )}

        {!result && !unavailable && (
          <div className="flex flex-col items-center gap-3 py-8">
            <Button onClick={() => harvest.mutate()} disabled={harvest.isPending}
              className="gap-1.5" data-testid="btn-run-harvest">
              {harvest.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {harvest.isPending ? "Reading the document…" : "Harvest Claims"}
            </Button>
            <p className="max-w-md text-center text-xs text-muted-foreground">
              Reads the document's fields and the text of its PDF assets, in sections, so long documents are
              covered. Nothing is created until you select claims and confirm.
            </p>
          </div>
        )}

        {result && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span data-testid="harvest-summary">
                {proposals.length} proposal{proposals.length === 1 ? "" : "s"}
                {result.assets_scanned.length > 0 && ` · read ${result.assets_scanned.join(", ")}`}
                {result.chunks_read > 1 && ` · ${result.chunks_read} sections`}
              </span>
              <Button variant="ghost" size="sm" className="h-7 gap-1"
                disabled={harvest.isPending} onClick={() => harvest.mutate()}>
                {harvest.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                Re-run
              </Button>
            </div>

            {result.truncated && (
              <div className="flex gap-2 rounded-md border border-yellow-300 bg-yellow-50 p-2 text-xs text-yellow-900">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                This document is longer than was read in one run, so later claims may be missing. Create these, then
                split the source into parts or re-run to look further.
              </div>
            )}
            {result.model_unparseable && (
              <div className="rounded-md border border-yellow-300 bg-yellow-50 p-2 text-xs text-yellow-900">
                The model's reply could not be read, so no proposals were produced. Re-running often resolves this.
              </div>
            )}
            {result.pi_options.length === 0 && proposals.length > 0 && (
              <div className="rounded-md border border-slate-200 bg-slate-50 p-2 text-xs text-slate-700">
                This document's product has no active PI sections, so none can be suggested. Add the PI under
                Reference Data, or link sections on each claim later; a claim cannot be submitted without one.
              </div>
            )}

            {/* Selection and bulk helpers. */}
            {openIdx.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/30 p-2 text-xs">
                <Button size="sm" variant="outline" className="h-7 text-xs" data-testid="btn-select-all"
                  onClick={() => setRows((prev) => prev.map((r) => (r.done ? r : { ...r, selected: true })))}>
                  Select all {openIdx.length}
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs"
                  onClick={() => setRows((prev) => prev.map((r) => ({ ...r, selected: false })))}>
                  Clear
                </Button>
                <span className="text-muted-foreground">{selectedIdx.length} selected</span>
                {libraryPairOptions.length > 0 && (
                  <span className="ml-auto flex items-center gap-1.5">
                    <span className="text-muted-foreground">Pair selected efficacy claims with</span>
                    <select className="h-7 max-w-xs rounded-md border border-input bg-background px-2 text-xs"
                      value={bulkPair} onChange={(e) => setBulkPair(e.target.value)} data-testid="bulk-pair-select">
                      <option value="">choose a safety claim…</option>
                      {libraryPairOptions.map((o) => (
                        <option key={o.claim_id} value={o.claim_id}>{o.claim_text.slice(0, 70)}</option>
                      ))}
                    </select>
                    <Button size="sm" variant="outline" className="h-7 text-xs" disabled={!bulkPair} onClick={applyBulkPair}>
                      Apply
                    </Button>
                  </span>
                )}
              </div>
            )}

            <div className="max-h-[46vh] space-y-2 overflow-y-auto pr-1">
              {openIdx.length === 0 ? (
                <p className="p-4 text-center text-sm italic text-muted-foreground" data-testid="harvest-empty">
                  {proposals.length === 0
                    // An unreadable model reply already has its own warning above; do not
                    // also claim the document holds no claims.
                    ? (result.model_unparseable ? "No proposals were produced." : "No claims were found in this document's text.")
                    : "Every proposal has been dealt with."}
                </p>
              ) : openIdx.map((i) => {
                const p = proposals[i]!;
                const r = rows[i]!;
                const res = resultFor(i);
                const sections = result.pi_options;
                const unusedSugg = p.pi_suggestions.filter((s) => !r.piIds.includes(s.pi_section_id));
                return (
                  <div key={i} className={`rounded-md border bg-card p-3 ${r.selected ? "border-primary/60" : "border-border"}`}
                    data-testid={`harvest-proposal-${i}`}>
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <Checkbox checked={r.selected} onCheckedChange={(v) => patch(i, { selected: v === true })}
                        aria-label="Select this claim" data-testid={`harvest-select-${i}`} />
                      <select className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                        value={r.type} onChange={(e) => patch(i, { type: e.target.value })} data-testid={`harvest-type-${i}`}>
                        {CLAIM_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                      <Badge variant="outline" className={TYPE_CLASSES[p.claim_type] ?? ""}>model said: {p.claim_type}</Badge>
                      {p.confidence != null && (
                        <span className="text-[11px] text-muted-foreground">model confidence {Math.round(p.confidence * 100)}% (advisory)</span>
                      )}
                      {p.source_page != null && (
                        <Badge variant="outline" className="bg-slate-100 text-slate-700 border-slate-200" title={p.source_location ?? undefined}>
                          found on p.{p.source_page}
                        </Badge>
                      )}
                      {p.already_in_library && (
                        <Badge variant="outline" className="bg-slate-100 text-slate-700 border-slate-200">
                          already in the library
                          {p.existing_claim_id != null && (
                            <Link to={`/app/admin/claims/${p.existing_claim_id}`} className="ml-1 underline">#{p.existing_claim_id}</Link>
                          )}
                        </Badge>
                      )}
                      {res && !res.ok && <Badge variant="outline" className="border-rose-300 bg-rose-50 text-rose-800">not created</Badge>}
                    </div>

                    <Textarea value={r.text} rows={2} className="text-sm" onChange={(e) => patch(i, { text: e.target.value })}
                      data-testid={`harvest-text-${i}`} />
                    {p.source_excerpt && (
                      <div className="mt-1 text-xs italic text-muted-foreground">Found in: "…{p.source_excerpt}…"</div>
                    )}
                    {res && !res.ok && <div className="mt-1 text-xs text-rose-700">{res.error}</div>}

                    {/* PI sections */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-muted-foreground">PI sections:</span>
                      {r.piIds.length === 0 && <span className="italic text-muted-foreground">none yet — required to submit</span>}
                      {r.piIds.map((id) => (
                        <Chip key={id} onRemove={() => patch(i, { piIds: r.piIds.filter((x) => x !== id) })}>
                          {piById.get(id)?.section_name ?? `#${id}`}
                        </Chip>
                      ))}
                      {unusedSugg.map((s) => (
                        <button key={s.pi_section_id} type="button" title={s.reason}
                          onClick={() => patch(i, { piIds: [...r.piIds, s.pi_section_id] })}
                          className="rounded-full border border-dashed border-primary/50 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/5">
                          + {s.section_name} · {s.reason}
                        </button>
                      ))}
                      {sections.length > 0 && (
                        <select className="h-6 rounded-md border border-input bg-background px-1 text-[11px]" value=""
                          onChange={(e) => {
                            const id = Number(e.target.value);
                            if (id && !r.piIds.includes(id)) patch(i, { piIds: [...r.piIds, id] });
                          }} data-testid={`harvest-pi-add-${i}`}>
                          <option value="">add a section…</option>
                          {sections.filter((s) => !r.piIds.includes(s.pi_section_id)).map((s) => (
                            <option key={s.pi_section_id} value={s.pi_section_id}>
                              {s.section_name}{s.pi_version ? ` (v${s.pi_version})` : ""}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    {/* Safety pairing — efficacy claims only */}
                    {r.type === "efficacy" && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="text-muted-foreground">Paired safety:</span>
                        {r.libraryPairIds.length === 0 && r.batchPairIdx.length === 0 && (
                          <span className="italic text-muted-foreground">none yet — required to submit</span>
                        )}
                        {r.libraryPairIds.map((id) => (
                          <Chip key={`l${id}`} onRemove={() => patch(i, { libraryPairIds: r.libraryPairIds.filter((x) => x !== id) })}>
                            {(p.pairing_suggestions.find((s) => s.claim_id === id)?.claim_text ?? `#${id}`).slice(0, 60)}
                          </Chip>
                        ))}
                        {r.batchPairIdx.map((k) => (
                          <Chip key={`b${k}`} tone={rows[k]?.selected && !rows[k]?.done ? "default" : "warn"}
                            onRemove={() => patch(i, { batchPairIdx: r.batchPairIdx.filter((x) => x !== k) })}>
                            this batch: {rows[k]?.text.slice(0, 50)}{rows[k]?.selected && !rows[k]?.done ? "" : " (not selected — skipped)"}
                          </Chip>
                        ))}
                        {p.pairing_suggestions.filter((s) => !r.libraryPairIds.includes(s.claim_id)).map((s) => (
                          <button key={s.claim_id} type="button" title={s.reason}
                            onClick={() => patch(i, { libraryPairIds: [...r.libraryPairIds, s.claim_id] })}
                            className="rounded-full border border-dashed border-primary/50 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/5">
                            + {s.claim_text.slice(0, 48)}
                          </button>
                        ))}
                        {p.batch_pair_candidates.filter((k) => !r.batchPairIdx.includes(k) && !rows[k]?.done).map((k) => (
                          <button key={`c${k}`} type="button" title="A safety claim harvested from this same document"
                            onClick={() => patch(i, { batchPairIdx: [...r.batchPairIdx, k] })}
                            className="rounded-full border border-dashed border-primary/50 px-2 py-0.5 text-[11px] text-primary hover:bg-primary/5">
                            + this batch: {rows[k]?.text.slice(0, 40)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Create bar */}
            {openIdx.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 border-t pt-3">
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox checked={submitAfter} onCheckedChange={(v) => setSubmitAfter(v === true)} data-testid="harvest-submit-after" />
                  Also submit for review (claims missing a PI section or a safety pairing stay as drafts and are listed)
                </label>
                <Button className="ml-auto gap-1.5" disabled={selectedIdx.length === 0 || create.isPending}
                  onClick={() => setConfirmOpen(true)} data-testid="btn-create-batch">
                  {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                  Create {selectedIdx.length} draft claim{selectedIdx.length === 1 ? "" : "s"}
                </Button>
              </div>
            )}

            {outcome && (
              <div className="space-y-1 rounded-md border border-emerald-300 bg-emerald-50 p-2 text-xs text-emerald-900"
                data-testid="harvest-accepted-banner">
                <div>
                  Created {outcome.created} draft claim{outcome.created === 1 ? "" : "s"}
                  {outcome.submitted > 0 && `, ${outcome.submitted} submitted for review`}
                  {outcome.failed > 0 && `; ${outcome.failed} could not be created`}:{" "}
                  {outcome.results.filter((x) => x.ok).map((x, n) => (
                    <span key={x.claim_id}>{n > 0 && ", "}
                      <Link to={`/app/admin/claims/${x.claim_id}`} className="underline">#{x.claim_id}</Link>
                    </span>
                  ))}.
                </div>
                {outcome.results.filter((x) => x.ok && x.submit_error).map((x) => (
                  <div key={x.claim_id} className="text-amber-900">
                    <Link to={`/app/admin/claims/${x.claim_id}`} className="underline">#{x.claim_id}</Link> stays a draft: {x.submit_error}
                  </div>
                ))}
                <div>Each one still needs approval in the Claims Library.</div>
              </div>
            )}
          </div>
        )}

        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          variant="default"
          title={`Create ${selectedIdx.length} draft claim${selectedIdx.length === 1 ? "" : "s"}?`}
          description={
            `They are created as drafts and are not approved.${submitAfter ? " Those that meet the submit rules will also be sent for review." : ""}` +
            (missingPi > 0 ? ` ${missingPi} ${missingPi === 1 ? "has" : "have"} no PI section yet and cannot be submitted.` : "") +
            (efficacyMissingPair > 0 ? ` ${efficacyMissingPair} efficacy claim${efficacyMissingPair === 1 ? " has" : "s have"} no safety pairing yet.` : "")
          }
          confirmLabel={`Create ${selectedIdx.length}`}
          onConfirm={() => create.mutate()}
        />
      </DialogContent>
    </Dialog>
  );
}

export default ClaimHarvestDialog;
