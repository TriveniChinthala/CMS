import {
  assertClaimScope,
  replaceClaimTextVariations,
  ClaimLibraryValidationError,
} from "../claimLibrary.js";
import { createHash } from "node:crypto";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import {
  withAgentTx,
  writeRequiredAgentAudit as writeAudit,
} from "./agentDb.js";
import { getAuthorizedJob, type ExecutionResultRow } from "./jobs.js";
import { AgentStudioError } from "./agents.js";
import { canonicalResultSha256, RESULT_CHECKSUM_ALGORITHM } from "./canonicalResultHash.js";
import { config } from "../../config/env.js";
import { regularHarvestJobAllowed, regularValidatedPiAllowed } from "./catalog.js";
import { importPiSections, type ReviewedPiSection } from "../piDocuments.js";
import {
  createHarvestBatch,
  parseBatchItems,
} from "../ai/claims-harvest-batch.js";
import {
  parsePiSectionContentBlocks,
  type PiSectionContentBlocks,
} from "../piSectionContent.js";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Policy C7: a rich PI result that the Worker validated may enter review while it
 * stays `pending`; each selected section is imported only after the reviewer
 * confirms it here. Blocked results, and pending results without a passing
 * validator outcome, are never imported. Claims always require `eligible`.
 */
export function piProposalReviewable(output: Json): boolean {
  if (output.overall_eligibility === "eligible") return true;
  if (output.overall_eligibility !== "pending") return false;
  const validation = output.pi_validation;
  return (
    isObject(validation) &&
    validation.validated === true &&
    validation.review_required === true
  );
}

/**
 * A claims result is importable when `overall_eligibility === "eligible"`, or
 * when a multi-claim run has at least one affirmatively eligible draft
 * (`eligible_count > 0` and zero blocking/pending reasons on that draft).
 * Document-level blocks (coverage, safety, approval) mark every draft so
 * `eligible_count` remains `0`.
 */
export function claimsProposalImportable(output: Json): boolean {
  if (output.overall_eligibility === "eligible") return true;
  if (
    typeof output.eligible_count !== "number" ||
    output.eligible_count <= 0 ||
    !Array.isArray(output.drafts)
  ) {
    return false;
  }
  return output.drafts.some(
    (d) =>
      isObject(d) &&
      d.import_eligibility === "eligible" &&
      Array.isArray(d.blocking_reasons) &&
      d.blocking_reasons.length === 0 &&
      Array.isArray(d.pending_reasons) &&
      d.pending_reasons.length === 0,
  );
}

/**
 * Build the structured section body (owner contract, migration 195) from the
 * verified result's own normalized document: the section's source blocks in
 * their recorded order. Text blocks become text; table blocks with normalized
 * rows become a plain grid (no header or span semantics are inferred).
 */
export function buildPiContentBlocks(
  output: Json,
  section: Json,
): PiSectionContentBlocks {
  const source = isObject(output.source) ? output.source : {};
  const document = isObject(source.document) ? source.document : {};
  const blocks = new Map<string, Json>();
  for (const page of Array.isArray(document.pages) ? document.pages : [])
    for (const block of isObject(page) && Array.isArray(page.blocks) ? page.blocks : [])
      if (isObject(block) && typeof block.block_id === "string")
        blocks.set(block.block_id, block);
  const out: PiSectionContentBlocks = [];
  const seenTableBboxes = new Set<string>();
  const ids = Array.isArray(section.source_block_ids) ? section.source_block_ids : [];
  for (const id of ids) {
    const block = typeof id === "string" ? blocks.get(id) : undefined;
    if (!block) continue;
    const rows = Array.isArray(block.table_rows)
      ? (block.table_rows as unknown[]).filter(Array.isArray) as unknown[][]
      : [];
    const columns = rows.reduce((n, r) => Math.max(n, r.length), 0);
    if (rows.length && columns) {
      const pageNum = Number(block.page_number) || 1;
      const bb = Array.isArray(block.bbox) && block.bbox.length === 4 && block.bbox.every((v) => typeof v === "number")
        ? block.bbox as number[]
        : null;
      const physKey = bb ? `${pageNum}:${bb.map((n) => Math.round(n * 2) / 2).join(",")}` : null;
      if (physKey && seenTableBboxes.has(physKey)) continue;
      if (physKey) seenTableBboxes.add(physKey);
      out.push({
        kind: "table",
        table: {
          page: pageNum,
          ...(bb ? { bbox: { x0: bb[0]!, y0: bb[1]!, x1: bb[2]!, y1: bb[3]! } } : {}),
          columns: Array(columns).fill(""),
          row_count: rows.length,
          column_count: columns,
          header_row_count: 1,
          cells: rows.flatMap((r, row) =>
            r.map((text, column) => ({
              row,
              column,
              rowspan: 1,
              colspan: 1,
              text: String(text ?? ""),
              is_header: row === 0,
            })),
          ),
        },
      });
    } else if (typeof block.text === "string" && block.text.trim()) {
      out.push({ kind: "text", content: block.text });
    }
  }
  // Validated against the owner's schema; an invalid table fails the import.
  return parsePiSectionContentBlocks(out) ?? [];
}

function sameIds(a: number[], b: number[]) {
  const x = [...new Set(a)].sort((m, n) => m - n);
  const y = [...new Set(b)].sort((m, n) => m - n);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function harvestClaimKey(type: string, text: string) {
  return JSON.stringify([type, text.trim().replace(/\s+/g, " ").toLowerCase()]);
}
export async function importAgentResult(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  jobId: string,
  kind: "claims" | "pi-sections",
  input: {
    result_sha256: string;
    confirm_count: number;
    items?: unknown;
    sections?: Array<Omit<ReviewedPiSection, "content_blocks"> & { content_blocks?: unknown }>;
    pi_document_id?: number;
    source_indices?: number[];
    result_path?: string[];
    reviewed_edits?: boolean;
  },
) {
  const job = await getAuthorizedJob(tdb, tenantId, userId, jobId);
  const deployment = config.agentStudio.regular;
  if (deployment && (kind === "claims" ? !regularHarvestJobAllowed(tenantId, job) :
      !regularValidatedPiAllowed(tenantId) || job.feature_key !== "pi_extraction" ||
      Date.parse(job.created_at) < Date.parse(deployment.newJobsSince))) {
    throw new AgentStudioError(409, "regular_import_not_released", "This result is outside the approved regular import release.");
  }
  // AI Playground test runs never create business records (enforced here).
  if (job.trigger_type === "test")
    throw new AgentStudioError(
      409,
      "test_run_not_importable",
      "Test executions cannot import business records.",
    );
  return withAgentTx(tenantId, async (tx) => {
    const locked = await tx.get<{ status: string }>(
      "SELECT status FROM agent.execution_jobs WHERE id=? AND tenant_id=? FOR UPDATE",
      [jobId, tenantId],
    );
    const result = await tx.get<ExecutionResultRow>(
      "SELECT * FROM agent.execution_results WHERE job_id=? AND tenant_id=? FOR UPDATE",
      [jobId, tenantId],
    );
    if (
      !locked ||
      !["COMPLETED", "DONE"].includes(locked.status) ||
      result?.outcome !== "COMPLETED" ||
      result.import_status !== "pending"
    )
      throw new AgentStudioError(
        409,
        "result_not_importable",
        "A completed, unimported result is required.",
      );
    if (!result.result_sha256 || input.result_sha256 !== result.result_sha256)
      throw new AgentStudioError(
        409,
        "result_changed",
        "Confirm the current result checksum.",
      );
    // D04 rows carry an algorithm marker: recompute the canonical checksum of the
    // stored payload instead of trusting the stored value. Unmarked legacy rows
    // keep their previous behaviour.
    const algorithm = (result as { result_hash_algorithm?: string | null }).result_hash_algorithm;
    if (
      (deployment && algorithm !== RESULT_CHECKSUM_ALGORITHM) ||
      (algorithm != null &&
      (algorithm !== RESULT_CHECKSUM_ALGORITHM ||
        canonicalResultSha256(result.result_payload) !== result.result_sha256))
    )
      throw new AgentStudioError(
        409,
        "result_integrity_mismatch",
        "The stored result does not match its canonical checksum.",
      );
    let proposal: unknown = result.result_payload;
    for (const key of input.result_path ?? []) {
      if (
        ["__proto__", "constructor", "prototype"].includes(key) ||
        !proposal ||
        typeof proposal !== "object" ||
        !Object.hasOwn(proposal, key)
      )
        throw new AgentStudioError(
          400,
          "invalid_result_path",
          "Proposal path is not present in this result.",
        );
      proposal = (proposal as Record<string, unknown>)[key];
    }
    if (!proposal || typeof proposal !== "object" || Array.isArray(proposal))
      throw new AgentStudioError(
        409,
        "result_contract_mismatch",
        "Result does not contain a supported proposal object.",
      );
    const output = proposal as Record<string, unknown>;
    // Policy C3/C7: eligibility must be affirmatively recorded. A blocked proposal,
    // one with no marker, or a pending one (for example awaiting Human Approval)
    // is never imported; the only pending exception is a validated PI result that
    // a reviewer confirms section by section (C7).
    if (
      kind === "pi-sections"
        ? !piProposalReviewable(output)
        : !claimsProposalImportable(output)
    )
      throw new AgentStudioError(
        409,
        "result_blocked",
        "This execution result is not eligible for import.",
      );
    const scoped = getTenantDb(tx, tenantId);
    let imported: unknown;
    if (kind === "pi-sections") {
      const sections = input.sections ?? [];
      if (!sections.length || input.confirm_count !== sections.length)
        throw new AgentStudioError(
          400,
          "confirm_count_mismatch",
          "Confirm the reviewed section count.",
        );
      const pi = await scoped.get<{ id: number; brand_id: number | null }>(
        "SELECT id,brand_id FROM pi_documents WHERE id=?",
        [input.pi_document_id],
      );
      if (!pi)
        throw new AgentStudioError(
          404,
          "pi_document_not_found",
          "PI document not found.",
        );
      const sourcePi = (
        (job.input_manifest.references ?? []) as Array<Record<string, unknown>>
      )
        .map((v) => v.pi_document_id)
        .filter((v) => typeof v === "number");
      if (
        (sourcePi.length > 0 && !sourcePi.includes(pi.id)) ||
        (job.brand_id != null && job.brand_id !== pi.brand_id)
      )
        throw new AgentStudioError(
          409,
          "import_target_mismatch",
          "Target PI differs from the frozen source scope.",
        );
      const indices = input.source_indices ?? [];
      if (
        !Array.isArray(output.sections) ||
        indices.length !== sections.length ||
        new Set(indices).size !== indices.length ||
        indices.some(
          (i) =>
            !Number.isInteger(i) ||
            i < 0 ||
            i >= (output.sections as unknown[]).length,
        )
      )
        throw new AgentStudioError(
          400,
          "invalid_source_selection",
          "Select distinct section indices from this execution result.",
        );
      const reviewed: ReviewedPiSection[] = [];
      const editedAudit: Array<{
        source_index: number;
        section_id: string;
        original_section_name: string;
        original_content_sha256: string;
        reviewed_section_name: string;
        reviewed_content_sha256: string;
        content_blocks_edited: boolean;
      }> = [];
      for (const [n, index] of indices.entries()) {
        const source = (output.sections as Record<string, unknown>[])[index];
        if (
          !source ||
          typeof source.section_id !== "string" ||
          typeof source.title !== "string" ||
          typeof source.content !== "string"
        )
          throw new AgentStudioError(
            409,
            "result_contract_mismatch",
            "Selected PI section does not match the shared Section contract.",
          );
        const item = sections[n]!;
        const codes = [source.section_number, source.taxonomy_code].filter(
          (v): v is string => typeof v === "string",
        );
        const nameChanged = item.section_name !== source.title.trim();
        const contentChanged = (item.content ?? "") !== source.content;
        const codeChanged = item.section_code != null && !codes.includes(item.section_code);
        const suppliedBlocks = item.content_blocks !== undefined;
        // Policy C3: unless the reviewer explicitly submits reviewed_edits,
        // imported sections must match the verified result byte-for-byte.
        // When reviewed_edits is true, the original Agent Studio result and
        // checksum remain immutable while edits are recorded in the audit trail.
        if (!input.reviewed_edits && (nameChanged || contentChanged || codeChanged || suppliedBlocks))
          throw new AgentStudioError(
            409,
            "reviewed_content_changed",
            "Imported sections must match the verified result; edit them after import.",
          );
        let blocks: PiSectionContentBlocks = [];
        try {
          blocks = suppliedBlocks
            ? (parsePiSectionContentBlocks(item.content_blocks) ?? [])
            : buildPiContentBlocks(output, source);
        } catch {
          throw new AgentStudioError(
            409,
            "invalid_section_content",
            "A selected section contains a table that does not match the PI content contract.",
          );
        }
        if (nameChanged || contentChanged || codeChanged || suppliedBlocks) {
          editedAudit.push({
            source_index: index,
            section_id: source.section_id,
            original_section_name: source.title.trim(),
            original_content_sha256: createHash("sha256").update(source.content, "utf8").digest("hex"),
            reviewed_section_name: item.section_name,
            reviewed_content_sha256: createHash("sha256").update(item.content ?? "", "utf8").digest("hex"),
            content_blocks_edited: suppliedBlocks,
          });
        }
        reviewed.push({
          section_name: item.section_name,
          section_code: item.section_code,
          content: item.content,
          content_blocks: blocks,
        });
      }
      const piImport = await importPiSections(scoped, pi.id, reviewed);
      imported = piImport;
      if (piImport.created.length)
        await writeAudit(tx, {
          tenantId,
          actorId: userId,
          actorType: "user",
          action: "pi_section.imported_from_pdf",
          module: "pi_documents",
          entityType: "pi_document",
          entityId: String(pi.id),
          after: {
            pi_document_id: pi.id,
            created: piImport.created.map((row) => ({
              section_id: row.id,
              name: row.section_name,
            })),
            skipped: piImport.skipped.length,
            agent_job_id: jobId,
            result_sha256: result.result_sha256,
            reviewed_content_edited: editedAudit.length > 0,
            ...(editedAudit.length > 0 ? { reviewed_corrections: editedAudit } : {}),
          },
          reason: "sections created from a reviewed agent proposal",
          source: "ui",
        });
    } else {
      const items = parseBatchItems(input.items);
      if (!Array.isArray(items))
        throw new AgentStudioError(400, "invalid_items", items.error);
      if (input.confirm_count !== items.length)
        throw new AgentStudioError(
          400,
          "confirm_count_mismatch",
          "Confirm the reviewed claim count.",
        );
      if (items.some((i) => i.submit))
        throw new AgentStudioError(
          400,
          "draft_only",
          "Agent imports create drafts only.",
        );
      if (!job.document_id)
        throw new AgentStudioError(
          409,
          "source_document_required",
          "Claims import requires a source CMS document.",
        );
      const mappedHarvest = job.feature_key === "harvest_claims";
      type DocumentScope = {
        id: number;
        brand_id: number | null;
        molecule_id: number | null;
      };
      const document = mappedHarvest
        ? await tx.get<DocumentScope>("SELECT id,brand_id,molecule_id FROM documents WHERE tenant_id=? AND id=? FOR NO KEY UPDATE",
          [tenantId, job.document_id])
        : await scoped.get<DocumentScope>("SELECT id,brand_id,molecule_id FROM documents WHERE id=?", [job.document_id]);
      if (!document)
        throw new AgentStudioError(
          404,
          "document_not_found",
          "Source document not found.",
        );
      if (
        output.status !== "draft_payload_only" ||
        output.import_executed !== false ||
        !claimsProposalImportable(output) ||
        !Array.isArray(output.drafts)
      )
        throw new AgentStudioError(
          409,
          "result_contract_mismatch",
          "Claims import requires an eligible canonical output_formatter result.",
        );
      const selected = new Map<string, Record<string, unknown>>();
      const selectedSources = new Map<string, Record<string, unknown>>();
      for (const item of items) {
        const matches = (
          output.drafts as Array<Record<string, unknown>>
        ).filter((d) => d && d.claim_id === item.client_id);
        const source = matches[0];
        if (
          matches.length !== 1 ||
          !source ||
          source.import_eligibility !== "eligible" ||
          !Array.isArray(source.blocking_reasons) ||
          source.blocking_reasons.length ||
          !Array.isArray(source.pending_reasons) ||
          source.pending_reasons.length
        )
          throw new AgentStudioError(
            409,
            "ineligible_source_claim",
            "Selected claim does not originate from an eligible draft in this result.",
          );
        const draft = source.draft as Record<string, unknown>;
        // Policy C3: no edits before import. Text, type, PI links and pairings must
        // be the draft's own; reviewers edit claims afterwards in the Claims Library.
        const draftLinks = Array.isArray(draft?.piLinks)
          ? (draft.piLinks as Json[])
          : [];
        if (
          !draft ||
          item.claim_text.trim() !== String(draft.claimText ?? "").trim() ||
          item.claim_type !== draft.claimType ||
          !sameIds(
            item.pi_section_links.map((l) => l.pi_section_id),
            draftLinks.map((l) => Number(l.pi_section_id)),
          ) ||
          item.pi_section_links.some(
            (l) =>
              (l.page_reference ?? null) !==
              ((draftLinks.find((d) => Number(d.pi_section_id) === l.pi_section_id)
                ?.page_reference as string | null | undefined) ?? null),
          ) ||
          !sameIds(
            item.paired_claim_ids,
            Array.isArray(draft.pairedClaimIds) ? draft.pairedClaimIds.map(Number) : [],
          ) ||
          item.paired_with_client_ids.length > 0
        )
          throw new AgentStudioError(
            409,
            "reviewed_content_changed",
            "Imported claims must match the verified drafts; edit them after import.",
          );
        if (
          !draft ||
          (draft.brandId ?? null) !== document.brand_id ||
          (draft.moleculeId ?? null) !== document.molecule_id
        )
          throw new AgentStudioError(
            409,
            "import_scope_changed",
            "Current document scope differs from the result draft.",
          );
        try {
          await assertClaimScope(scoped, {
            brandId: document.brand_id,
            moleculeId: document.molecule_id,
            indicationId:
              typeof draft.indicationId === "number"
                ? draft.indicationId
                : null,
          });
        } catch (e) {
          if (e instanceof ClaimLibraryValidationError)
            throw new AgentStudioError(422, "invalid_claim_scope", e.message);
          throw e;
        }
        const sourceProv = isObject(source.source_provenance) ? source.source_provenance : {};
        if (item.source_page == null && typeof sourceProv.page_number === "number" && Number.isInteger(sourceProv.page_number) && sourceProv.page_number > 0) {
          item.source_page = sourceProv.page_number;
        }
        selected.set(item.client_id, draft);
        selectedSources.set(item.client_id, source);
      }
      // Pre-draft Human Approval is enforced whenever the pinned workflow version
      // includes a human_approval step (historical workflows or optional opt-in),
      // or whenever any approval task exists on this job. Default Harvest Claims
      // omits pre-draft approval so extracted claims land directly as drafts for
      // review and follow the existing CMS Medical approval lifecycle.
      const versionRow = await tx.get<{ spec_json: unknown }>(
        "SELECT spec_json FROM agent.agent_versions WHERE id=? AND tenant_id=?",
        [job.agent_version_id, tenantId],
      );
      const specSteps =
        versionRow?.spec_json &&
        typeof versionRow.spec_json === "object" &&
        Array.isArray((versionRow.spec_json as { steps?: unknown }).steps)
          ? (versionRow.spec_json as { steps: unknown[] }).steps
          : [];
      const workflowRequiresApproval = specSteps.some(
        (s) => s && typeof s === "object" && (s as { type?: unknown }).type === "human_approval",
      );
      const approvals = await tx.all<{ status: string }>(
        "SELECT status FROM agent.approval_tasks WHERE job_id=? AND tenant_id=?",
        [jobId, tenantId],
      );
      if (
        (workflowRequiresApproval && !approvals.length) ||
        approvals.some((t) => t.status !== "APPROVED")
      )
        throw new AgentStudioError(
          409,
          "human_approval_required",
          "Claim drafts can be created only after this job's Human Approval is approved.",
        );
      if (mappedHarvest) {
        // The source row lock serializes confirmed imports from distinct jobs.
        const previous = await tx.all<{ claim_text: string; claim_type: string }>(
          `SELECT c.claim_text, c.claim_type FROM claims c JOIN claim_references r ON r.claim_id=c.id
           WHERE c.tenant_id=? AND r.tenant_id=c.tenant_id
           AND r.ref_type='document' AND r.ref_document_id=? AND r.version_label LIKE 'harvested from%'
           AND c.brand_id IS NOT DISTINCT FROM ? AND c.molecule_id IS NOT DISTINCT FROM ?
           AND c.approval_status IN ('draft','under_review','approved')`,
          [tenantId, document.id, document.brand_id, document.molecule_id],
        );
        const seen = new Set(previous.map((c) => harvestClaimKey(c.claim_type, c.claim_text)));
        for (const item of items) {
          const key = harvestClaimKey(item.claim_type, item.claim_text);
          if (seen.has(key)) {
            throw new AgentStudioError(409, "harvest_claim_already_exists", "A selected claim already exists as a harvested claim for this document. Remove it from your selection and confirm again.");
          }
          seen.add(key);
        }
      }
      let n = 0;
      const results = await createHarvestBatch({
        userId,
        document,
        items,
        runInTx: async (fn) => {
          const savepoint = "agent_import_" + ++n;
          await tx.exec("SAVEPOINT " + savepoint);
          try {
            const value = await fn(scoped);
            await tx.exec("RELEASE SAVEPOINT " + savepoint);
            return value;
          } catch (e) {
            await tx.exec("ROLLBACK TO SAVEPOINT " + savepoint);
            throw e;
          }
        },
      });
      if (results.some((r) => !r.ok))
        throw new AgentStudioError(
          422,
          "claim_import_failed",
          "No claims were imported; correct the reviewed items.",
          results,
        );
      const manifestRefs = Array.isArray(job.input_manifest?.references)
        ? (job.input_manifest.references as Array<Record<string, unknown>>)
        : [];
      for (const row of results) {
        const draft = selected.get(row.client_id)!;
        await scoped.run(
          "UPDATE claims SET name=?,indication_id=? WHERE id=?",
          [draft.name ?? null, draft.indicationId ?? null, row.claim_id],
        );
        if (Array.isArray(draft.textVariations))
          await replaceClaimTextVariations(
            scoped,
            row.claim_id!,
            draft.textVariations.map(String),
          );
        if (mappedHarvest && row.claim_id) {
          const sourceObj = selectedSources.get(row.client_id);
          const prov = isObject(sourceObj?.source_provenance) ? sourceObj.source_provenance : {};
          const rawIdx = prov.source_index;
          const matchingByDoc = manifestRefs.filter(
            (r) => String(r.document_id) === String(prov.document_id),
          );
          const ref =
            typeof rawIdx === "number" &&
            Number.isInteger(rawIdx) &&
            rawIdx >= 0 &&
            rawIdx < manifestRefs.length
              ? manifestRefs[rawIdx]
              : manifestRefs.length === 1
                ? manifestRefs[0]
                : matchingByDoc.length === 1
                  ? matchingByDoc[0]
                  : undefined;
          const sourceDocId =
            typeof ref?.document_id === "number" ? ref.document_id : document.id;
          const sourceDocVersionId =
            typeof ref?.document_version_id === "number"
              ? ref.document_version_id
              : job.document_version_id ?? null;
          const sourceAssetId = typeof ref?.asset_id === "number" ? ref.asset_id : null;
          const sourceAssetVersion =
            typeof ref?.asset_version === "number" ? ref.asset_version : null;
          const sourcePage =
            typeof prov.page_number === "number" &&
            Number.isInteger(prov.page_number) &&
            prov.page_number > 0
              ? prov.page_number
              : null;
          const sourceKind =
            typeof prov.source_kind === "string" && prov.source_kind.trim()
              ? prov.source_kind.trim()
              : "verbatim";
          const sourceMarker =
            sourceAssetId != null
              ? sourcePage != null
                ? `[ASSET:${sourceAssetId} p${sourcePage}]`
                : `[ASSET:${sourceAssetId}]`
              : sourcePage != null
                ? `[DOC:${sourceDocId} p${sourcePage}]`
                : `[DOC:${sourceDocId}]`;
          const sourceExcerpt =
            typeof prov.source_quote === "string" ? prov.source_quote : "";
          const reviewedClaimText = String(draft.claimText ?? "").trim();
          const piEvidence =
            sourceObj?.evidence_assessment != null
              ? JSON.stringify(sourceObj.evidence_assessment)
              : null;
          await tx.run(
            `INSERT INTO claim_harvest_sources (
               tenant_id, claim_id, source_document_id, source_document_version_id,
               source_asset_id, source_asset_version, source_page, source_kind,
               source_marker, source_excerpt, reviewed_claim_text, pi_evidence
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
             ON CONFLICT (claim_id) DO NOTHING`,
            [
              tenantId,
              row.claim_id,
              sourceDocId,
              sourceDocVersionId,
              sourceAssetId,
              sourceAssetVersion,
              sourcePage,
              sourceKind,
              sourceMarker,
              sourceExcerpt,
              reviewedClaimText,
              piEvidence,
            ],
          );
        }
      }
      for (const row of results)
        await writeAudit(tx, {
          tenantId,
          actorId: userId,
          actorType: "user",
          action: "claim.harvested",
          module: "claims",
          entityType: "claim",
          entityId: String(row.claim_id),
          targetType: "document",
          targetId: document.id,
          after: {
            claim_id: row.claim_id,
            source_document_id: document.id,
            agent_job_id: jobId,
            source_claim_id: row.client_id,
            submitted: false,
          },
          reason:
            "claim created from an AI-harvested proposal in a reviewed agent batch (draft)",
          source: "ui",
        });
      imported = { requested: items.length, results };
    }
    await tx.run(
      `UPDATE agent.execution_results SET import_status='imported',imported_at=now(),imported_by=? WHERE job_id=? AND tenant_id=?`,
      [userId, jobId, tenantId],
    );
    await tx.run(
      `UPDATE agent.execution_jobs SET import_status='imported',updated_at=now() WHERE id=? AND tenant_id=?`,
      [jobId, tenantId],
    );
    await writeAudit(tx, {
      tenantId,
      actorId: userId,
      actorType: "user",
      action:
        kind === "claims"
          ? "agent.claims_imported"
          : "agent.pi_sections_imported",
      module: "agent_studio",
      entityType: "agent_job",
      entityId: jobId,
      after: {
        result_sha256: result.result_sha256,
        confirm_count: input.confirm_count,
        result_path: input.result_path ?? [],
        source_indices: input.source_indices,
        source_claim_ids: Array.isArray(input.items)
          ? input.items.map((row) => (row as { client_id: string }).client_id)
          : undefined,
        created_ids: (imported as { created?: { id: number }[] }).created?.map(
          (row) => row.id,
        ),
        claim_ids: (
          imported as { results?: { claim_id?: number }[] }
        ).results?.map((row) => row.claim_id),
      },
      source: "ui",
    });
    return imported;
  });
}
