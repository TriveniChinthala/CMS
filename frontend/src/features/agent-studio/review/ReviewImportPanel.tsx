import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { PanelState, JsonPreview } from "../PanelState";
import { formatTime, type AgentCapabilities, type Job, type Result } from "../types";
import {
  claimEligible,
  claimsProposalImportable,
  findProposals,
  importAllowed,
  importBody,
  importOutcome,
  initialRows,
  object,
  piProposalReviewable,
  type Proposal,
  type ReviewRow,
} from "./importModel";
import { piSourceTables } from "./piTables";
interface PiOption {
  id: number;
  brand_id: number | null;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  status: string;
  file_name: string | null;
  sections: Array<{
    id: number;
    section_name: string;
    section_code: string | null;
  }>;
}
interface ClaimOption {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  brand_id: number | null;
}
export function ReviewImportPanel({
  readOnly = false,
  job,
  result,
  capabilities,
  scope,
}: {
  readOnly?: boolean;
  job: Job;
  result: Result;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const proposals = useMemo(
    () => findProposals(result.result_payload),
    [result.result_payload],
  );
  const [choice, setChoice] = useState(0);
  if (!proposals.length)
    return (
      <p className="text-sm text-muted-foreground">
        This output can be reviewed without business import. No supported inline
        import proposal is available.
      </p>
    );
  return (
    <div className="space-y-3 rounded border p-3">
      <h3 className="font-medium">Review and confirmed import</h3>
      <label className="text-sm">
        Proposal
        <select
          className="ml-2 max-w-full rounded border bg-background p-2"
          aria-label="Import proposal"
          value={choice}
          onChange={(e) => setChoice(Number(e.target.value))}
        >
          {proposals.map((p, i) => (
            <option value={i} key={JSON.stringify(p.path)}>
              {p.kind} | {p.path.join(".") || "Result root"}
            </option>
          ))}
        </select>
      </label>
      <ProposalEditor
        scope={scope}
        key={`${scope.tenantId}:${scope.userId}:${result.id}:${choice}`}
        job={job}
        result={result}
        capabilities={capabilities}
        proposal={proposals[choice]!}
        readOnly={readOnly}
      />
    </div>
  );
}
function ProposalEditor({
  readOnly,
  job,
  result,
  capabilities,
  scope,
  proposal,
}: {
  job: Job;
  result: Result;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  proposal: Proposal;
  readOnly: boolean;
}) {
  const client = useQueryClient();
  const [rows, setRows] = useState(() => initialRows(proposal));
  const [chosenPiId, setChosenPiId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [validation, setValidation] = useState<Error | null>(null);
  const guard = useRef(false);
  const [done, setDone] = useState(false);
  const eligibility = proposal.value.overall_eligibility;
  // C7: a validated pending PI result may be imported section by section after
  // reviewer confirmation; anything else must be affirmatively eligible.
  const reviewable =
    proposal.kind === "pi-sections"
      ? piProposalReviewable(proposal.value)
      : claimsProposalImportable(proposal.value);
  const blocked = eligibility !== "eligible" && !reviewable;
  const sectionReasons = useMemo(() => {
    const out = new Map<number, string[]>();
    const review = object(proposal.value.pi_validation).section_review;
    for (const item of Array.isArray(review) ? review : []) {
      const row = object(item);
      if (typeof row.source_index === "number" && Array.isArray(row.reasons))
        out.set(row.source_index, row.reasons.map(String));
    }
    return out;
  }, [proposal.value]);
  const allowed =
    !readOnly && !blocked && importAllowed(job, result, capabilities, proposal.kind) && !done;
  const provenance = object(proposal.value.source);
  const sourceTables = useMemo(() => piSourceTables(provenance), [provenance]);
  const pis = useQuery({
    queryKey: [...agentKeys.scope(scope), "review-pi-options"],
    queryFn: () => apiFetch<PiOption[]>("/api/admin/reference/pi-documents"),
    enabled: allowed && proposal.kind === "pi-sections",
    retry: false,
  });
  const pairs = useQuery({
    queryKey: [...agentKeys.scope(scope), "review-claim-options", job.brand_id],
    queryFn: () =>
      apiFetch<ClaimOption[]>(
        `/api/admin/claims?status=approved${job.brand_id ? `&brand_id=${job.brand_id}` : ""}`,
      ),
    enabled: allowed && proposal.kind === "claims",
    retry: false,
  });
  const piPins = new Map((job.input_manifest?.references ?? []).flatMap((r) =>
    typeof r.pi_document_id === "number" ? [[r.pi_document_id, r] as const] : [],
  ));
  const options = (pis.data ?? []).filter(
    (p) =>
      (job.brand_id == null || p.brand_id === job.brand_id) &&
      (!piPins.size || (piPins.has(p.id) && (!piPins.get(p.id)?.pi_version || piPins.get(p.id)?.pi_version === p.version))),
  );
  const pinnedTarget = piPins.size && options.length === 1 ? options[0] : undefined;
  const chosenTarget = pinnedTarget ?? options.find((p) => String(p.id) === chosenPiId);
  const piId = chosenTarget?.id;
  const targetLabel = (p: PiOption) => {
    const pin = piPins.get(p.id);
    return [
      [p.brand_name, p.country_code].filter(Boolean).join(" · ") || "Prescribing Information",
      pin?.pi_file_name || p.file_name,
      `Revision ${pin?.pi_version ?? p.version}`,
    ].filter(Boolean).join(" · ");
  };
  const chosen = rows.filter((r) => r.selected);
  const change = (index: number, patch: Partial<ReviewRow>) => {
    setConfirm(false);
    setRows((v) => v.map((r) => (r.index === index ? { ...r, ...patch } : r)));
  };
  const mutation = useMutation({
    mutationFn: () =>
      agentApi.import(
        job.id,
        proposal.kind,
        importBody(proposal, rows, result.result_sha256!, piId),
      ),
    retry: false,
    onSuccess: () => {
      setDone(true);
      setRows((v) => v.map((r) => ({ ...r, selected: false })));
    },
    onSettled: () => {
      guard.current = false;
      setConfirm(false);
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
      void client.invalidateQueries({ queryKey: ["claims"] });
      void client.invalidateQueries({ queryKey: ["pi-documents"] });
    },
  });
  const sources = (
    proposal.kind === "claims" ? proposal.value.drafts : proposal.value.sections
  ) as unknown[];
  return (
    <div className="space-y-4">
      <p className="text-sm">
        {proposal.kind === "claims"
          ? "Imports create drafts only, exactly as proposed. Review grounding, evidence, duplicates and safety; edit drafts afterwards in the Claims Library."
          : "PI sections append only, exactly as extracted, with their tables. Existing names are reported as duplicates and their text is preserved; edit sections afterwards in PI Documents."}
      </p>
      {!readOnly && reviewable && eligibility === "pending" && (
        <p role="status" className="text-sm">
          The Worker validated this extraction and it is pending your review.
          Each section you select is imported only after you confirm it.
        </p>
      )}
      {readOnly && <p role="status">This result is available for review only.</p>}
      {result.import_status === "imported" && !mutation.data && (
        <p role="status">
          This result was imported
          {result.imported_at ? ` on ${formatTime(result.imported_at)}` : ""}. Replay is
          disabled; edit the imported records in{" "}
          {proposal.kind === "claims" ? "the Claims Library" : "PI Documents"}.
        </p>
      )}
      {!readOnly && !allowed && result.import_status !== "imported" && !mutation.data && (
        <p role="status">
          Import unavailable: a completed, unimported result, matching checksum
          and business permission are required.
        </p>
      )}
      {blocked && (
        <p role="alert">
          Proposal is {String(proposal.value.overall_eligibility ?? "unmarked")}.
          Import is blocked.
        </p>
      )}
      <PanelState error={pis.error} />
      <PanelState error={pairs.error} />
      <PanelState error={validation} />
      <PanelState error={mutation.error} />
      {mutation.data && (
        <div role="status">
          <p>Import confirmed: {importOutcome(mutation.data)} Replay is disabled.</p>
          <JsonPreview value={mutation.data} />
        </div>
      )}
      {proposal.kind === "pi-sections" && typeof provenance.revision === "string" && (
        <p className="break-all text-sm">
          Source revision {provenance.revision}
          {typeof provenance.sha256 === "string" && <> | SHA-256 {provenance.sha256}</>}
        </p>
      )}
      {proposal.kind === "pi-sections" && (pinnedTarget ? (
        <p className="text-sm">Source PI document <strong>{targetLabel(pinnedTarget)}</strong></p>
      ) : (
        <label className="block text-sm">
          Source PI document
          <select
            aria-label="Source PI document"
            className="ml-2 max-w-full rounded border bg-background p-2"
            value={piId ?? ""}
            disabled={!allowed || mutation.isPending}
            onChange={(e) => {
              setChosenPiId(e.target.value);
              setConfirm(false);
            }}
          >
            <option value="">Choose document</option>
            {options.map((p) => (
              <option key={p.id} value={p.id}>
                {targetLabel(p)}
              </option>
            ))}
          </select>
        </label>
      ))}
      {rows.map((row) => {
        const source = object(sources[row.index]);
        const blockIds = Array.isArray(source.source_block_ids)
          ? source.source_block_ids.filter((id): id is string => typeof id === "string")
          : [];
        const eligible =
          proposal.kind === "claims"
            ? claimEligible(source, sources)
            : typeof source.section_id === "string" &&
              typeof source.title === "string" &&
              typeof source.content === "string";
        const duplicate =
          proposal.kind === "pi-sections" &&
          (chosenTarget?.sections ?? []).some(
            (s) =>
              s.section_name.toLowerCase() === row.title.trim().toLowerCase(),
          );
        return (
          <fieldset
            key={row.index}
            disabled={!allowed || mutation.isPending || blocked}
            className="min-w-0 space-y-2 rounded border p-3"
          >
            <legend className="max-w-full break-all px-1 text-sm">
              {proposal.kind === "claims"
                ? String(source.claim_id)
                : `Source index ${row.index} | ${String(source.section_id)}`}
            </legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                aria-label={`Select record ${row.index + 1}`}
                type="checkbox"
                checked={row.selected}
                disabled={!eligible}
                onChange={(e) =>
                  change(row.index, { selected: e.target.checked })
                }
              />
              Select for import
            </label>
            {!eligible && <p role="alert">Ineligible source record.</p>}
            {duplicate && (
              <p className="text-sm">
                Duplicate existing section name; server will skip without
                overwriting.
              </p>
            )}
            {proposal.kind === "claims" ? (
              <>
                {/* Policy C3: no edits before import. The draft is confirmed exactly
                    as produced; edit it afterwards in the Claims Library. */}
                <p className="whitespace-pre-wrap break-words text-sm">
                  <span className="font-medium">Claim text: </span>
                  {row.text}
                </p>
                <p className="text-sm">
                  <span className="font-medium">Claim type: </span>
                  {row.type}
                </p>
                <p className="text-sm">
                  Blocking reasons:{" "}
                  {JSON.stringify(source.blocking_reasons ?? [])} | Pending
                  reasons: {JSON.stringify(source.pending_reasons ?? [])}
                </p>
                <p className="text-sm">
                  <span className="font-medium">PI evidence links: </span>
                  {row.links.length
                    ? row.links
                        .map(
                          (l) =>
                            `section ${l.pi_section_id}` +
                            (l.page_reference ? ` (${l.page_reference})` : ""),
                        )
                        .join(", ")
                    : "none"}
                </p>
                <p className="text-sm">
                  <span className="font-medium">Approved library pairings: </span>
                  {row.pairs.length ? row.pairs.join(", ") : "none"}
                </p>
                <details>
                  <summary className="cursor-pointer text-sm">
                    Grounding, evidence, duplicate, safety and source provenance
                  </summary>
                  <JsonPreview
                    value={{
                      evidence: source.evidence_assessment,
                      duplicates: source.duplicate_info,
                      safety: source.safety_flags,
                      provenance: source.source_provenance,
                      flags: source.verification_flags,
                      approval: source.approval_decision,
                    }}
                  />
                </details>
              </>
            ) : (
              <>
                {/* Policy C3: sections are confirmed as extracted; edit them
                    afterwards in PI Documents. */}
                <label className="block text-sm">
                  Section name
                  <Input
                    aria-label={`Section name ${row.index + 1}`}
                    readOnly
                    value={row.title}
                  />
                </label>
                <label className="block text-sm">
                  Section code
                  <Input
                    aria-label={`Section code ${row.index + 1}`}
                    readOnly
                    value={row.code}
                  />
                </label>
                {(sectionReasons.get(row.index) ?? []).length > 0 && (
                  <p className="text-sm" role="note">
                    Review reasons:{" "}
                    {(sectionReasons.get(row.index) ?? []).join(", ")}
                  </p>
                )}
                {typeof source.section_number === "string" && (
                  <p className="text-sm">Physical section {source.section_number}</p>
                )}
                {typeof source.page_start === "number" && typeof source.page_end === "number" && (
                  <p className="text-sm">
                    Pages {source.page_start}&ndash;{source.page_end}
                    {blockIds.length > 0 && <> | Source blocks {blockIds.join(", ")}</>}
                  </p>
                )}
                {blockIds.map((id) => {
                  const table = sourceTables.get(id);
                  return table && (
                    <div className="overflow-x-auto" key={id}>
                      <table className="text-left text-sm">
                        <caption>Source table {id}</caption>
                        <tbody>
                          {table.rows.map((cells, index) => (
                            <tr key={index}>
                              {cells.map((cell, cellIndex) => (
                                <td className="border px-2 py-1" key={cellIndex}>{cell}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })}
                <label className="block text-sm">
                  Section content
                  <Textarea
                    aria-label={`Section content ${row.index + 1}`}
                    readOnly
                    value={row.text}
                  />
                </label>
              </>
            )}
          </fieldset>
        );
      })}
      <Button
        disabled={
          !allowed ||
          blocked ||
          !chosen.length ||
          mutation.isPending ||
          (proposal.kind === "pi-sections" && !piId)
        }
        onClick={() => {
          try {
            importBody(proposal, rows, result.result_sha256!, piId);
            setValidation(null);
            setConfirm(true);
          } catch (e) {
            setValidation(e as Error);
          }
        }}
      >
        Review import of {chosen.length} selected{" "}
        {proposal.kind === "claims" ? "drafts" : "sections"}
      </Button>
      <Dialog
        open={confirm}
        onOpenChange={(v) => {
          if (!mutation.isPending) setConfirm(v);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Confirm import of {chosen.length}{" "}
              {proposal.kind === "claims" ? "claim drafts" : "PI sections"}
            </DialogTitle>
            <DialogDescription>
              {proposal.kind === "claims"
                ? "Create exactly the selected draft claims. No submission or approval will occur."
                : "Append the selected sections with their text and tables. Existing section text will never be overwritten; duplicates are skipped."}
            </DialogDescription>
          </DialogHeader>
          {proposal.kind === "pi-sections" && chosenTarget && (
            <p className="text-sm">{targetLabel(chosenTarget)}</p>
          )}
          <Button
            disabled={mutation.isPending || !allowed || blocked || (proposal.kind === "pi-sections" && !piId)}
            onClick={() => {
              if (guard.current) return;
              guard.current = true;
              mutation.mutate();
            }}
          >
            Confirm {chosen.length} selected
          </Button>
          <Button
            variant="outline"
            disabled={mutation.isPending}
            onClick={() => setConfirm(false)}
          >
            Keep reviewing
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
