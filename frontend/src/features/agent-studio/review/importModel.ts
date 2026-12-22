import {
  completed,
  type AgentCapabilities,
  type Job,
  type Result,
} from "../types";
export type JsonObject = Record<string, unknown>;
export const object = (v: unknown): JsonObject =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : {};
export interface Proposal {
  path: string[];
  kind: "claims" | "pi-sections";
  value: JsonObject;
}
/** Discover result shapes, never workflow or tool names. Bounds also protect previews. */
export function findProposals(
  value: unknown,
  path: string[] = [],
  depth = 0,
): Proposal[] {
  if (depth > 8) return [];
  if (Array.isArray(value))
    return value
      .slice(0, 200)
      .flatMap((item, i) =>
        findProposals(item, [...path, String(i)], depth + 1),
      );
  const obj = object(value);
  const found: Proposal[] = [];
  if (Array.isArray(obj.drafts) && obj.status === "draft_payload_only")
    found.push({ path, kind: "claims", value: obj });
  if (
    Array.isArray(obj.sections) &&
    obj.sections.some(
      (s) =>
        typeof object(s).section_id === "string" &&
        typeof object(s).title === "string" &&
        typeof object(s).content === "string",
    )
  )
    found.push({ path, kind: "pi-sections", value: obj });
  for (const [k, v] of Object.entries(obj).slice(0, 200))
    if (
      !["__proto__", "constructor", "prototype", "drafts", "sections"].includes(
        k,
      )
    )
      found.push(...findProposals(v, [...path, k], depth + 1));
  return found;
}
export function claimEligible(source: JsonObject, all: unknown[]) {
  return (
    typeof source.claim_id === "string" &&
    all.filter((s) => object(s).claim_id === source.claim_id).length === 1 &&
    source.import_eligibility === "eligible" &&
    Array.isArray(source.blocking_reasons) &&
    source.blocking_reasons.length === 0 &&
    Array.isArray(source.pending_reasons) &&
    source.pending_reasons.length === 0
  );
}
/**
 * Policy C7 (mirrors the server): a PI proposal the Worker validated may be
 * reviewed and imported section by section while it remains `pending`.
 */
export function piProposalReviewable(value: JsonObject) {
  if (value.overall_eligibility === "eligible") return true;
  const validation = object(value.pi_validation);
  return (
    value.overall_eligibility === "pending" &&
    validation.validated === true &&
    validation.review_required === true
  );
}
export function claimsProposalImportable(value: JsonObject) {
  if (value.overall_eligibility === "eligible") return true;
  if (
    typeof value.eligible_count !== "number" ||
    value.eligible_count <= 0 ||
    !Array.isArray(value.drafts)
  ) {
    return false;
  }
  return value.drafts.some((d) => claimEligible(object(d), value.drafts as unknown[]));
}
/**
 * One-line summary of a confirmed import response: PI imports report created
 * and skipped sections (existing names are never overwritten), claim imports
 * report the drafts created.
 */
export function importOutcome(data: unknown): string {
  const d = object(data);
  if (Array.isArray(d.created)) {
    const skipped = Array.isArray(d.skipped) ? d.skipped.map(object) : [];
    const existing = skipped.filter((s) => s.reason === "already_exists").length;
    const repeated = skipped.length - existing;
    const parts = [`${d.created.length} section${d.created.length === 1 ? "" : "s"} created`];
    if (existing) parts.push(`${existing} skipped because a section with that name already exists`);
    if (repeated) parts.push(`${repeated} skipped as repeated in this import`);
    return parts.join("; ") + ".";
  }
  if (Array.isArray(d.results)) {
    const created = d.results.map(object).filter((r) => r.ok === true).length;
    return `${created} claim draft${created === 1 ? "" : "s"} created.`;
  }
  return "Import recorded.";
}
export function importAllowed(
  job: Job,
  result: Result,
  c: AgentCapabilities,
  kind: Proposal["kind"],
) {
  return (
    (c.run || c.manage) &&
    completed(job.status) &&
    result.outcome === "COMPLETED" &&
    result.import_status === "pending" &&
    !!result.result_sha256 &&
    /^[a-f0-9]{64}$/.test(result.result_sha256) &&
    (kind === "claims" ? c.import_claims : c.import_pi_sections)
  );
}
export const claimTypes = [
  "efficacy",
  "safety",
  "mechanism",
  "patient_population",
  "comparative",
  "economic",
];
export interface ReviewRow {
  index: number;
  selected: boolean;
  text: string;
  title: string;
  code: string;
  type: string;
  links: Array<{ pi_section_id: number; page_reference?: string | null }>;
  pairs: number[];
  batch: string[];
}
export function initialRows(p: Proposal): ReviewRow[] {
  const values = (
    p.kind === "claims" ? p.value.drafts : p.value.sections
  ) as unknown[];
  return values.map((v, index) => {
    const s = object(v),
      d = object(s.draft);
    return {
      index,
      selected: false,
      text: String(
        p.kind === "claims" ? (d.claimText ?? "") : (s.content ?? ""),
      ),
      title: String(s.title ?? ""),
      code: String(s.taxonomy_code ?? ""),
      type: String(d.claimType ?? "efficacy"),
      links: Array.isArray(d.piLinks)
        ? (d.piLinks.filter(
            (l) =>
              Number.isInteger(object(l).pi_section_id) &&
              Number(object(l).pi_section_id) > 0,
          ) as ReviewRow["links"])
        : [],
      pairs: Array.isArray(d.pairedClaimIds)
        ? (d.pairedClaimIds.filter(
            (n) => Number.isInteger(n) && Number(n) > 0,
          ) as number[])
        : [],
      batch: [],
    };
  });
}
export function importBody(
  proposal: Proposal,
  rows: ReviewRow[],
  checksum: string,
  piId?: number,
) {
  const chosen = rows.filter((r) => r.selected);
  if (!chosen.length) throw new Error("Select at least one record.");
  if (chosen.length > (proposal.kind === "claims" ? 100 : 60))
    throw new Error("Selection exceeds the API batch limit.");
  const base = {
    result_sha256: checksum,
    result_path: proposal.path,
    confirm_count: chosen.length,
  };
  if (
    proposal.kind === "pi-sections"
      ? !piProposalReviewable(proposal.value)
      : !claimsProposalImportable(proposal.value)
  )
    throw new Error("Proposal is blocked or pending.");
  if (proposal.kind === "pi-sections") {
    if (!piId || !Number.isSafeInteger(piId) || piId < 1)
      throw new Error("Choose the source PI document.");
    const sources = proposal.value.sections as unknown[];
    return {
      ...base,
      pi_document_id: piId,
      source_indices: chosen.map((r) => r.index),
      sections: chosen.map((r) => {
        const s = object(sources[r.index]);
        if (
          typeof s.section_id !== "string" ||
          typeof s.title !== "string" ||
          typeof s.content !== "string"
        )
          throw new Error("Unsupported source section.");
        if (
          !r.title.trim() ||
          r.title.trim().length > 200 ||
          r.code.length > 40 ||
          r.text.length > 500000
        )
          throw new Error("Check section name, code and content limits.");
        // C3: exactly the extracted section; the server rejects any change.
        return {
          section_name: s.title.trim(),
          section_code: r.code || null,
          content: s.content,
        };
      }),
    };
  }
  if (
    proposal.value.status !== "draft_payload_only" ||
    proposal.value.import_executed !== false ||
    !claimsProposalImportable(proposal.value)
  )
    throw new Error("This is not an eligible draft-only proposal.");
  const sources = proposal.value.drafts as unknown[];
  const selectedIds = new Set(
    chosen.map((r) => String(object(sources[r.index]).claim_id)),
  );
  return {
    ...base,
    items: chosen.map((r) => {
      const s = object(sources[r.index]);
      if (!claimEligible(s, sources))
        throw new Error("An ineligible claim was selected.");
      if (
        !r.text.trim() ||
        r.text.length > 100000 ||
        !claimTypes.includes(r.type)
      )
        throw new Error("Check reviewed claim text and type.");
      if (r.batch.some((id) => !selectedIds.has(id) || id === s.claim_id))
        throw new Error("Pair only with another selected claim.");
      // C3: exactly the draft as proposed (text, type, PI links, pairings).
      const d = object(s.draft);
      return {
        client_id: s.claim_id as string,
        claim_text: String(d.claimText ?? r.text).trim(),
        claim_type: String(d.claimType ?? r.type),
        pi_section_links: r.links.map((l) => ({
          pi_section_id: l.pi_section_id,
          page_reference: l.page_reference ?? null,
        })),
        paired_claim_ids: r.pairs,
        paired_with_client_ids: [],
      };
    }),
  };
}
