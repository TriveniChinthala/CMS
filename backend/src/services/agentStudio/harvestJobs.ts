import { config } from "../../config/env.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { canRead, getUserRoleIds, isViewOnlyRole, type DocumentRow } from "../document.js";
import { resolveEffectiveRoles } from "../delegation.js";
import { getDesignerContext } from "../designer.js";
import { resolveScanPdfPath, type ScannableAssetRow } from "../claimScan.js";
import { piBrandMismatch } from "../isiPiLinkage.js";
import { AgentStudioError } from "./agents.js";
import { createAgentJob, localSourceStagingAccount } from "./jobs.js";
import { assertFeatureRunActive } from "./featureBridge.js";
import { regularHarvestAllowed } from "./catalog.js";

/** Bound on the frozen Claims Library comparison set held inside one job. */
const MAX_SNAPSHOT_CLAIMS = 2000;
/** The Worker refuses snapshots above this size (shared job API limit). */
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export interface HarvestAgentJobInput {
  document_id: number;
  document_version_id?: number;
  asset_ids?: number[];
  selected_pi?: { reference_id: number; revision: string; section_ids?: number[] };
  idempotency_key?: string;
  /** Manager test run of a chosen published version (route-checked); never importable. */
  agent_version_id?: string;
  test_run?: true;
}

/**
 * Submit Harvest Claims through the shared Worker (INT-009).
 *
 * The CMS binds the business scope server-side and freezes an authorized
 * snapshot of the applicable approved PI sections and the approved Claims Library
 * rows for the material's brand and molecule (decision 2, option A). When the
 * caller omits `document_version_id`, `asset_ids`, or `selected_pi` (or
 * `selected_pi.section_ids`), CMS resolves them automatically from the material's
 * current revision and its matching active approved PI document so business users
 * never have to pick technical IDs or individual PI sections.
 *
 * The Worker receives no business-table access. Claims Library rows are always a
 * list: an empty library is an empty list, while an unreadable library fails the
 * submission so it is never reported as a clean duplicate check (policy C2).
 */
export async function createHarvestAgentJob(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  input: HarvestAgentJobInput,
) {
  if (!config.agentStudio.localActivation && !regularHarvestAllowed(tenantId))
    throw new AgentStudioError(
      409,
      "harvest_agent_not_activated",
      "Agent-based Harvest Claims is not activated in this environment.",
    );
  // Business submissions use the active mapping; manager test runs name a published version.
  if (!input.test_run) await assertFeatureRunActive(tenantId, "harvest_claims");
  if (!config.agentStudio.pinS3Versions)
    throw new AgentStudioError(409, "s3_versions_required", "Harvest requires immutable source versions.");
  const tenant = await tdb.get<{ harvest_claims_enabled: boolean }>(
    "SELECT harvest_claims_enabled FROM tenants WHERE id = ?",
    [tenantId],
  );
  if (tenant?.harvest_claims_enabled !== true)
    throw new AgentStudioError(403, "harvest_claims_disabled", "Harvest Claims is disabled for this tenant.");

  if (!Number.isSafeInteger(input.document_id) || input.document_id <= 0)
    throw new AgentStudioError(400, "invalid_document_id", "Select a valid document.");

  // Same entry restrictions as the synchronous Harvest route.
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [input.document_id]);
  if (!doc) throw new AgentStudioError(404, "document_not_found", "Document not found.");
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId)))
    throw new AgentStudioError(403, "forbidden", "Document read access is required.");
  if ((await getDesignerContext(tdb, userId)).isExternalDesigner)
    throw new AgentStudioError(403, "forbidden", "External designers cannot run Harvest.");
  if (await isViewOnlyRole(tdb, await getUserRoleIds(tdb, userId)))
    throw new AgentStudioError(403, "view_only_role", "View-only roles cannot run Harvest.");
  if (doc.brand_id == null || doc.molecule_id == null)
    throw new AgentStudioError(409, "harvest_scope_incomplete", "The material needs a brand and a molecule.");

  const documentVersionId = input.document_version_id ?? doc.current_version_id ?? 0;
  if (!Number.isSafeInteger(documentVersionId) || documentVersionId <= 0)
    throw new AgentStudioError(409, "document_version_missing", "The material has no active document revision.");

  let assetIds: number[];
  if (input.asset_ids && input.asset_ids.length > 0) {
    assetIds = input.asset_ids;
    if (
      assetIds.length > 8 ||
      new Set(assetIds).size !== assetIds.length ||
      !assetIds.every((v) => Number.isSafeInteger(v) && v > 0)
    )
      throw new AgentStudioError(400, "invalid_harvest_attachments", "Select one to eight distinct PDF attachments.");
  } else {
    // Latest version of each asset lineage on the current revision, resolved via
    // the established CMS PDF rendition rules (locked -> watermarked; Office ->
    // converted PDF; regular PDFs -> original).
    const revisionAssets = await tdb.all<ScannableAssetRow>(
      `SELECT a.id, a.file_name, a.file_path, a.watermarked_file_path,
              a.converted_pdf_path, a.conversion_status, a.is_locked, a.storage_provider
         FROM assets a
        WHERE a.document_id = ? AND a.document_version_id = ? AND a.deleted_at IS NULL
          AND a.asset_version = (
            SELECT MAX(v.asset_version) FROM assets v
             WHERE v.document_id = a.document_id
               AND v.document_version_id = a.document_version_id
               AND v.deleted_at IS NULL
               AND COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
        ORDER BY a.id`,
      [doc.id, documentVersionId],
    );
    const currentPdfs = revisionAssets.filter((a) => resolveScanPdfPath(a) !== null);
    if (currentPdfs.length === 0)
      throw new AgentStudioError(
        409,
        "no_pdf_attachments",
        "No readable PDF rendition is available on the current revision of this document.",
      );
    if (currentPdfs.length > 8)
      throw new AgentStudioError(
        409,
        "too_many_pdf_attachments",
        "This document revision has more than 8 PDF attachments. Select up to 8 PDFs to harvest.",
      );
    const nonS3 = localSourceStagingAccount(tenantId)
      ? []
      : currentPdfs.filter((a) => a.storage_provider !== "s3");
    if (nonS3.length > 0) {
      throw new AgentStudioError(
        409,
        "worker_requires_s3",
        `Attachment(s) not stored in versioned S3 storage cannot be processed automatically: ${nonS3.map((a) => a.file_name).join(", ")}.`,
      );
    }
    assetIds = currentPdfs.map((a) => a.id);
  }

  let pi: { id: number; brand_id: number | null; version: string; status: string; country_code: string | null };
  let sections: { id: number; section_name: string; section_code: string | null; content: string | null }[];
  const selected = input.selected_pi;
  if (selected) {
    if (!Number.isSafeInteger(selected.reference_id) || selected.reference_id <= 0 || !selected.revision)
      throw new AgentStudioError(400, "invalid_pi_selection", "Select an approved PI revision.");
    const found = await tdb.get<typeof pi>(
      "SELECT id, brand_id, version, status, country_code FROM pi_documents WHERE id = ?",
      [selected.reference_id],
    );
    if (!found || found.brand_id !== doc.brand_id || found.status !== "active" || found.version !== selected.revision)
      throw new AgentStudioError(409, "pi_selection_invalid", "The selected PI revision is not the approved PI for this brand.");
    if (
      doc.target_country &&
      (!found.country_code || found.country_code.trim().toUpperCase() !== doc.target_country.trim().toUpperCase())
    )
      throw new AgentStudioError(409, "pi_market_mismatch", "The selected PI does not match the material's market.");
    pi = found;
    if (selected.section_ids && selected.section_ids.length > 0) {
      const sectionIds = selected.section_ids;
      if (
        sectionIds.length > 100 ||
        new Set(sectionIds).size !== sectionIds.length ||
        !sectionIds.every((v) => Number.isSafeInteger(v) && v > 0)
      )
        throw new AgentStudioError(400, "invalid_pi_selection", "Select between 1 and 100 distinct PI sections.");
      sections = await tdb.all<typeof sections[number]>(
        `SELECT id, section_name, section_code, content FROM pi_sections
          WHERE pi_document_id = ? AND id IN (${sectionIds.map(() => "?").join(",")}) ORDER BY id`,
        [pi.id, ...sectionIds],
      );
      if (sections.length !== sectionIds.length || sections.some((s) => !s.content || !s.content.trim()))
        throw new AgentStudioError(409, "pi_sections_unavailable", "Every selected PI section must exist and have content.");
    } else {
      sections = await tdb.all<typeof sections[number]>(
        `SELECT id, section_name, section_code, content FROM pi_sections
          WHERE pi_document_id = ? AND COALESCE(TRIM(content), '') <> ''
          ORDER BY id LIMIT 101`,
        [pi.id],
      );
      if (sections.length === 0)
        throw new AgentStudioError(409, "pi_sections_unavailable", "The approved PI document has no sections with evidence text.");
      if (sections.length > 100)
        throw new AgentStudioError(409, "pi_sections_limit_exceeded", "The approved PI document exceeds the 100-section evidence limit for one Harvest job.");
    }
  } else {
    // Tier A (matching established CMS fetchPiDocumentContext / piPropagation /
    // validateIsiPiLinkage): honor the document's explicit pi_document_id first.
    const declaredPiId = (doc as DocumentRow & { pi_document_id?: number | null }).pi_document_id ?? null;
    const market = doc.target_country?.trim().toUpperCase() || null;
    if (declaredPiId != null) {
      const linked = await tdb.get<{
        id: number;
        brand_id: number | null;
        version: string;
        status: string;
        country_code: string | null;
        effective_date: string | null;
        file_name: string | null;
      }>(
        `SELECT id, brand_id, version, status, country_code, effective_date, file_name
           FROM pi_documents WHERE id = ?`,
        [declaredPiId],
      );
      if (!linked || linked.status !== "active" || piBrandMismatch(doc.brand_id, linked.brand_id))
        throw new AgentStudioError(
          409,
          "linked_pi_invalid",
          "The PI document linked to this material is missing, inactive, or belongs to a different brand.",
        );
      if (market && (!linked.country_code || linked.country_code.trim().toUpperCase() !== market))
        throw new AgentStudioError(
          409,
          "pi_market_mismatch",
          "The PI document linked to this material does not match the material's market.",
        );
      pi = linked;
    } else {
      const candidates = await tdb.all<{
        id: number;
        brand_id: number | null;
        version: string;
        status: string;
        country_code: string | null;
        effective_date: string | null;
        file_name: string | null;
      }>(
        `SELECT id, brand_id, version, status, country_code, effective_date, file_name
           FROM pi_documents
          WHERE brand_id = ? AND status = 'active'
            ${market ? "AND UPPER(TRIM(COALESCE(country_code, ''))) = ?" : ""}
          ORDER BY effective_date DESC NULLS LAST, id DESC`,
        market ? [doc.brand_id, market] : [doc.brand_id],
      );
      if (candidates.length === 0)
        throw new AgentStudioError(
          409,
          "no_applicable_pi",
          market
            ? `No active approved PI document matches this document's brand and market (${market}).`
            : "No active approved PI document matches this document's brand.",
        );
      // Ambiguous only when multiple active PIs share the top effective date (or all lack one).
      const topDate = candidates[0].effective_date ? String(candidates[0].effective_date).slice(0, 10) : null;
      const tied = candidates.filter((c) => (c.effective_date ? String(c.effective_date).slice(0, 10) : null) === topDate);
      if (tied.length > 1) {
        const labels = tied.map((c) => `${c.country_code || "unspecified"} v${c.version}${c.file_name ? ` (${c.file_name})` : ""}`).join(", ");
        throw new AgentStudioError(
          409,
          "ambiguous_pi",
          `Multiple active approved PI documents apply to this document: ${labels}. Select the applicable PI revision before harvesting.`,
        );
      }
      pi = candidates[0];
    }
    sections = await tdb.all<typeof sections[number]>(
      `SELECT id, section_name, section_code, content FROM pi_sections
        WHERE pi_document_id = ? AND COALESCE(TRIM(content), '') <> ''
        ORDER BY id LIMIT 101`,
      [pi.id],
    );
    if (sections.length === 0)
      throw new AgentStudioError(409, "pi_sections_unavailable", "The matching approved PI document has no sections with evidence text.");
    if (sections.length > 100)
      throw new AgentStudioError(409, "pi_sections_limit_exceeded", "The matching approved PI document exceeds the 100-section evidence limit for one Harvest job.");
  }
  const sectionIds = sections.map((s) => s.id);

  const claims = await tdb.all<{ id: number; claim_text: string; claim_type: string }>(
    `SELECT id, claim_text, claim_type FROM claims
      WHERE brand_id = ? AND molecule_id = ? AND approval_status = 'approved'
      ORDER BY id LIMIT ?`,
    [doc.brand_id, doc.molecule_id, MAX_SNAPSHOT_CLAIMS + 1],
  );
  if (claims.length > MAX_SNAPSHOT_CLAIMS)
    throw new AgentStudioError(409, "claims_library_too_large", "The Claims Library exceeds the snapshot bound for one job.");

  const piRecord = (s: (typeof sections)[number]) => ({
    pi_section_id: s.id,
    pi_document_id: pi.id,
    section_name: s.section_name,
    section_code: s.section_code,
    pi_version: pi.version,
    pi_country_code: pi.country_code,
    market_verified: true,
    has_content: true,
    content: s.content,
  });
  const evidenceSnapshot = {
    tenant_id: tenantId,
    brand_id: doc.brand_id,
    molecule_id: doc.molecule_id,
    claims: claims.map((c) => ({
      id: c.id,
      claim_text: c.claim_text,
      claim_type: c.claim_type,
      approval_status: "approved",
      tenant_id: tenantId,
      brand_id: doc.brand_id,
      molecule_id: doc.molecule_id,
      product_name: null,
      similarity_score: null,
    })),
    evidence: {
      sections: sections.map(piRecord),
      scope: {
        status: "resolved",
        pi_document_id: pi.id,
        pi_version: pi.version,
        pi_country_code: pi.country_code,
        market_verified: true,
        message: "",
      },
      product_names: [],
    },
  };
  if (Buffer.byteLength(JSON.stringify(evidenceSnapshot), "utf8") > MAX_SNAPSHOT_BYTES)
    throw new AgentStudioError(409, "evidence_snapshot_too_large", "The evidence snapshot exceeds 8 MB.");

  // Restore original CMS Harvest source metadata coverage (matching
  // services/ai/document-content.ts): document_versions.data_json field names
  // and linked document_claims IDs.
  const versionData = await tdb.get<{ data_json: string | null }>(
    "SELECT data_json FROM document_versions WHERE id = ? AND document_id = ?",
    [documentVersionId, doc.id],
  );
  let metadataFieldNames: string[] = [];
  if (versionData?.data_json) {
    try {
      const parsed = JSON.parse(versionData.data_json) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        metadataFieldNames = Object.entries(parsed)
          .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
          .map(([key]) => key);
      }
    } catch {
      /* malformed data_json contributes no field names */
    }
  }
  const linkedClaimRows = await tdb.all<{ claim_id: number }>(
    "SELECT claim_id FROM document_claims WHERE document_id = ? ORDER BY claim_id",
    [doc.id],
  );

  // The normalized Harvest scope, exactly as the Worker's HarvestScope serializes it.
  const context = {
    tenant_id: tenantId,
    cms_material_id: doc.id,
    cms_material_revision_id: documentVersionId,
    brand_id: doc.brand_id,
    molecule_id: doc.molecule_id,
    indication_id: null,
    selected_pi: { reference_id: pi.id, revision: pi.version, section_ids: sectionIds },
    material_title: doc.title ?? null,
    metadata_field_names: metadataFieldNames,
    linked_claim_ids: linkedClaimRows.map((r) => r.claim_id),
    known_product_names: [],
  };
  return createAgentJob(
    tdb,
    tenantId,
    userId,
    {
      ...(input.test_run && input.agent_version_id
        ? { agent_version_id: input.agent_version_id, trigger_type: "test" as const }
        : { feature_key: "harvest_claims" }),
      idempotency_key: input.idempotency_key,
      document_id: doc.id,
      document_version_id: documentVersionId,
      brand_id: doc.brand_id,
      inputs: { documents: assetIds.map((asset_id) => ({ asset_id })), context },
    },
    { evidenceSnapshot },
  );
}
