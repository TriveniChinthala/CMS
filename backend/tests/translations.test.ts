import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { auditRequestStore } from "../src/services/audit.js";
import { encryptAnthropicApiKey } from "../src/services/tenantAnthropic.js";
import {
  createTranslationLink, createTranslationDocument, getDocumentTranslationsView,
  updateTranslation, deleteTranslationLink, createAllPendingTranslationDocuments,
  propagateSourceDocumentUpdate, acknowledgeTranslationUpdate, getTranslationCompare,
  getTranslationCoverage, TranslationAlreadyCreatedError,
  type SourceDocumentTranslationsView, type TranslationDocumentView,
} from "../src/services/translations.js";

// ---------------------------------------------------------------------------
// Translation Management — service-level tests (this codebase's convention:
// every feature is tested by calling the service function directly, not via
// HTTP/supertest — see briefGenerator.test.ts, designTemplateZoneEditor.test.ts).
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let userId: number;
let brandId: number;
let moleculeId: number;
let objectTypeId: number;
let lifecycleId: number;

function translationTest(name: string, run: () => Promise<void>) {
  it(name, async (t) => {
    const key = "translation-regression-fixture";
    t.mock.method(Anthropic.Messages.prototype, "create", function (this: { _client: { apiKey: string } }, request: {
      messages: { content: string }[];
    }) {
      assert.equal(this._client.apiKey, key);
      const fields = JSON.parse(request.messages[0]!.content) as Record<string, string>;
      const translated = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, `Localized ${value}`]));
      return { content: [{ type: "text", text: JSON.stringify(translated) }], usage: { input_tokens: 10, output_tokens: 5 } };
    });
    await auditRequestStore.run({ tenantId, captured: false }, run);
  });
}

async function makeDocument(targetCountry: string, title = "Source Doc"): Promise<number> {
  const doc = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, target_country, created_at, updated_at, needs_re_review,
        expiry_notified_days, is_expired, version_number)
     VALUES ($1,$2,$3,$4,$5,(SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),$6,$7,$8,$9,now(),now(),0,0,0,1)
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, `TRN-${Math.random().toString(36).slice(2, 8)}`, title, userId, brandId, moleculeId, targetCountry],
  );
  const documentId = doc.rows[0].id;
  const version = await pool.query(
    `INSERT INTO document_versions (tenant_id, document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES ($1,$2,1,0,1,'draft','Initial version','{}',$3) RETURNING id`,
    [tenantId, documentId, userId],
  );
  await pool.query("UPDATE documents SET current_version_id = $1 WHERE id = $2", [version.rows[0].id, documentId]);
  return documentId;
}

async function makeClaim(claimText: string, claimType: string, approved = true): Promise<number> {
  const c = await pool.query(
    "INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, approval_status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [tenantId, claimText, claimType, brandId, moleculeId, approved ? "approved" : "pending", userId],
  );
  return c.rows[0].id;
}
async function linkClaim(documentId: number, claimId: number): Promise<void> {
  await pool.query("INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES ($1,$2,$3,$4)", [tenantId, documentId, claimId, userId]);
}

describe("Translation Management", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('translation-t1','translation-t1') RETURNING id");
    tenantId = t.rows[0].id;
    await pool.query("INSERT INTO tenant_anthropic_settings(tenant_id,api_key_enc,enabled,model) VALUES($1,$2,1,'translation-fixture')",
      [tenantId, encryptAnthropicApiKey("translation-regression-fixture")]);
    const u = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,'author@translation-t1','x','active') RETURNING id",
      [tenantId],
    );
    userId = u.rows[0].id;
    const m = await pool.query("INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,'transletide') RETURNING id", [tenantId]);
    moleculeId = m.rows[0].id;
    const b = await pool.query("INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,'Translex',$2) RETURNING id", [tenantId, moleculeId]);
    brandId = b.rows[0].id;
    const ot = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ($1,'Promo','promo-translation','TRN',24,0) RETURNING id",
      [tenantId],
    );
    objectTypeId = ot.rows[0].id;
    const lc = await pool.query(
      "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES ($1,$2,'Std','std-translation',1,1) RETURNING id",
      [tenantId, objectTypeId],
    );
    lifecycleId = lc.rows[0].id;
    await pool.query(
      "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry) VALUES ($1,$2,'Draft','draft-translation',1,0,0,0,0)",
      [tenantId, lifecycleId],
    );
    await pool.query(
      "INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity) VALUES ($1,'IN','common_disclaimer','UCPMP disclaimer required','must')",
      [tenantId],
    );
    await pool.query(
      "INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity) VALUES ($1,'VN','moh_registration','MOH registration number required','must')",
      [tenantId],
    );
    await pool.query(
      "INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity) VALUES ($1,'IN','safety_info','Safety information from India PI','should')",
      [tenantId],
    );
    await pool.query(
      "INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity) VALUES ($1,'VN','safety_info','Safety information from Vietnam PI','should')",
      [tenantId],
    );
  });

  after(async () => {
    await pool.query("DELETE FROM translation_comments WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM document_translations WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM document_references WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM document_claims WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM claims WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM document_versions WHERE document_id IN (SELECT id FROM documents WHERE tenant_id = $1)", [tenantId]);
    await pool.query("DELETE FROM documents WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM regulatory_rules WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM stages WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM lifecycles WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM object_types WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM brands WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM molecules WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM users WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    await pool.end();
  });

  it("creates a translation link", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Detail Aid");
    const row = await createTranslationLink(tdb, sourceId, {
      targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN",
    }, userId);
    assert.equal(row.source_document_id, sourceId);
    assert.equal(row.translation_status, "pending");
    assert.equal(row.translated_document_id, null);
  });

  it("rejects a duplicate language for the same source document", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN");
    await createTranslationLink(tdb, sourceId, { targetLanguageCode: "km-KH", targetLanguageLabel: "Khmer", targetCountryCode: "KH" }, userId);
    await assert.rejects(() => createTranslationLink(tdb, sourceId, { targetLanguageCode: "km-KH", targetLanguageLabel: "Khmer", targetCountryCode: "KH" }, userId));
  });

  translationTest("creates a translation document with metadata copied from the source, and claims mapped: exact match, different wording, not approved", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Empazox-L Visual Aid");

    const cvClaim = await makeClaim("Reduces CV mortality by 38%", "efficacy");
    const dosingClaim = await makeClaim("Once-daily dosing", "efficacy");
    const noMatchClaim = await makeClaim("Best in class renal protection", "efficacy");
    await linkClaim(sourceId, cvClaim);
    await linkClaim(sourceId, dosingClaim);
    await linkClaim(sourceId, noMatchClaim);

    // A Vietnam document exists with an EXACT-text approved equivalent of the CV claim...
    const vnDocWithExact = await makeDocument("VN", "Existing VN doc");
    const cvClaimVnExact = await makeClaim("Reduces CV mortality by 38%", "efficacy");
    await linkClaim(vnDocWithExact, cvClaimVnExact);
    // ...and a DIFFERENTLY-WORDED approved Vietnamese equivalent of the dosing claim.
    const dosingClaimVnDifferent = await makeClaim("Giảm tử vong do tim mạch 38%", "efficacy");
    await linkClaim(vnDocWithExact, dosingClaimVnDifferent);
    // No approved claim of "renal protection" exists in Vietnam at all.

    const translation = await createTranslationLink(tdb, sourceId, {
      targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN",
      translatorName: "Nguyen Thi Lan",
    }, userId);
    const result = await createTranslationDocument(db, tdb, tenantId, translation.id, userId);

    assert.ok(result.documentId);
    const mapped = result.claimsMapping.find((m) => m.source_claim_id === cvClaim);
    assert.equal(mapped?.mapping_status, "mapped");
    assert.equal(mapped?.target_claim_id, cvClaimVnExact);

    const differentWording = result.claimsMapping.find((m) => m.source_claim_id === dosingClaim);
    assert.equal(differentWording?.mapping_status, "different_wording");
    assert.equal(differentWording?.target_claim_id, dosingClaimVnDifferent);

    const notApproved = result.claimsMapping.find((m) => m.source_claim_id === noMatchClaim);
    assert.equal(notApproved?.mapping_status, "not_approved");
    assert.equal(notApproved?.target_claim_id, null);

    // Metadata copied from source (brand/molecule), target_country set to the NEW country.
    const newDoc = await pool.query("SELECT brand_id, molecule_id, target_country FROM documents WHERE id = $1", [result.documentId]);
    assert.equal(newDoc.rows[0].brand_id, brandId);
    assert.equal(newDoc.rows[0].molecule_id, moleculeId);
    assert.equal(newDoc.rows[0].target_country, "VNM"); // M13 — stored canonical

    // Mapped + different-wording claims got linked to the new document; not_approved did not.
    const linkedClaimIds = (await pool.query("SELECT claim_id FROM document_claims WHERE document_id = $1", [result.documentId])).rows.map((r) => r.claim_id);
    assert.ok(linkedClaimIds.includes(cvClaimVnExact));
    assert.ok(linkedClaimIds.includes(dosingClaimVnDifferent));
    assert.ok(!linkedClaimIds.includes(noMatchClaim));

    // Regulatory differences: IN has UCPMP disclaimer (removed), VN has MOH registration (added).
    const added = result.regulatoryDifferences.find((d) => d.rule_type === "added");
    const removed = result.regulatoryDifferences.find((d) => d.rule_type === "removed");
    assert.match(added?.target_rule ?? "", /MOH registration/);
    assert.match(removed?.source_rule ?? "", /UCPMP/);

    // A document_references row was also written (Where Used integration).
    const ref = await pool.query(
      "SELECT * FROM document_references WHERE source_document_id = $1 AND target_document_id = $2",
      [sourceId, result.documentId],
    );
    assert.equal(ref.rows[0].reference_type, "localization");

    // Translation status advanced since a translator was assigned.
    const updated = await pool.query("SELECT translation_status, source_version_at_translation FROM document_translations WHERE id = $1", [translation.id]);
    assert.equal(updated.rows[0].translation_status, "in_translation");
  });

  translationTest("throws when creating a document for a translation that already has one", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN");
    const translation = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "ne-NP", targetLanguageLabel: "Nepali", targetCountryCode: "NP" }, userId);
    await createTranslationDocument(db, tdb, tenantId, translation.id, userId);
    await assert.rejects(() => createTranslationDocument(db, tdb, tenantId, translation.id, userId), TranslationAlreadyCreatedError);
  });

  translationTest("Translations tab view: source document sees all its languages with a correct summary", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Multi-language Source");
    await createTranslationLink(tdb, sourceId, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);
    const t2 = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "km-KH", targetLanguageLabel: "Khmer", targetCountryCode: "KH" }, userId);
    await createTranslationDocument(db, tdb, tenantId, t2.id, userId);
    await updateTranslation(tdb, t2.id, { translationStatus: "approved" });

    const view = await getDocumentTranslationsView(tdb, sourceId) as SourceDocumentTranslationsView;
    assert.equal(view.is_source, true);
    assert.equal(view.translations.length, 2);
    assert.equal(view.summary.total_languages, 2);
    assert.equal(view.summary.approved, 1);
    assert.equal(view.summary.pending, 1);
    assert.equal(view.summary.coverage_pct, 50);
  });

  translationTest("Translations tab view: a translated document sees its source, banner-style", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Banner Source Doc");
    const translation = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "my-MM", targetLanguageLabel: "Burmese", targetCountryCode: "MM" }, userId);
    const result = await createTranslationDocument(db, tdb, tenantId, translation.id, userId);

    const view = await getDocumentTranslationsView(tdb, result.documentId) as TranslationDocumentView;
    assert.equal(view.is_source, false);
    assert.equal(view.source_document.id, sourceId);
    assert.equal(view.translation_info.target_language, "Burmese");
  });

  translationTest("Translations tab view: an unrelated document is neither a source nor a translation", async () => {
    const tdb = getTenantDb(db, tenantId);
    const plain = await makeDocument("IN", "Unrelated");
    const view = await getDocumentTranslationsView(tdb, plain);
    assert.equal(view.is_source, false);
    assert.deepEqual(view.translations, []);
  });

  translationTest("add-language then create-all-pending creates documents for every still-pending translation", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Batch Source");
    await createTranslationLink(tdb, sourceId, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);
    await createTranslationLink(tdb, sourceId, { targetLanguageCode: "km-KH", targetLanguageLabel: "Khmer", targetCountryCode: "KH" }, userId);

    const results = await createAllPendingTranslationDocuments(db, tdb, tenantId, sourceId, userId);
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.success));

    const view = await getDocumentTranslationsView(tdb, sourceId) as SourceDocumentTranslationsView;
    assert.ok(view.translations.every((t) => t.translated_document_id != null));
  });

  translationTest("deleting a translation link removes the link but preserves the translated document", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN");
    const translation = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "ne-NP", targetLanguageLabel: "Nepali", targetCountryCode: "NP" }, userId);
    const result = await createTranslationDocument(db, tdb, tenantId, translation.id, userId);

    const deleted = await deleteTranslationLink(tdb, translation.id);
    assert.equal(deleted, true);
    const stillExists = await pool.query("SELECT id FROM documents WHERE id = $1", [result.documentId]);
    assert.equal(stillExists.rows.length, 1);
  });

  translationTest("source document update flags all its translations, and acknowledging clears the flag", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Will Be Updated");
    const t1 = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);
    await createTranslationDocument(db, tdb, tenantId, t1.id, userId);
    await updateTranslation(tdb, t1.id, { translationStatus: "approved" });

    const flaggedCount = await propagateSourceDocumentUpdate(tdb, sourceId, "New clinical data added");
    assert.equal(flaggedCount, 1);

    const afterUpdate = await pool.query("SELECT requires_update, translation_status, update_reason FROM document_translations WHERE id = $1", [t1.id]);
    assert.equal(afterUpdate.rows[0].requires_update, true);
    assert.equal(afterUpdate.rows[0].translation_status, "source_updated");
    assert.equal(afterUpdate.rows[0].update_reason, "New clinical data added");

    const acked = await acknowledgeTranslationUpdate(tdb, t1.id);
    assert.equal(acked?.requires_update, false);
    assert.equal(acked?.translation_status, "in_translation");
  });

  translationTest("side-by-side compare returns both documents, the claims mapping, and a safety comparison", async () => {
    const tdb = getTenantDb(db, tenantId);
    const sourceId = await makeDocument("IN", "Compare Source");
    const safetyClaim = await makeClaim("Monitor for hypoglycemia", "safety");
    await linkClaim(sourceId, safetyClaim);
    const translation = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);
    const result = await createTranslationDocument(db, tdb, tenantId, translation.id, userId);

    const compare = await getTranslationCompare(tdb, result.documentId);
    assert.ok(compare);
    assert.equal(compare!.source.id, sourceId);
    assert.equal(compare!.translation.id, result.documentId);
    assert.equal(compare!.safety_comparison.source_safety_count, 1);
    // The safety claim had no target-country equivalent, so it was NOT auto-linked — incomplete.
    assert.equal(compare!.safety_comparison.translation_safety_count, 0);
    assert.equal(compare!.safety_comparison.status, "incomplete");
  });

  it("compare returns null for a document that isn't a translation", async () => {
    const tdb = getTenantDb(db, tenantId);
    const plain = await makeDocument("IN");
    assert.equal(await getTranslationCompare(tdb, plain), null);
  });

  translationTest("coverage map: a brand/content-type row shows approved, in_translation, pending, and gap cells correctly", async () => {
    const tdb = getTenantDb(db, tenantId);
    // Its own brand — every other test in this file shares `brandId` and may
    // leave its own VN/KH/etc. translation rows behind, which would make an
    // unordered LIMIT 1 coverage-cell lookup non-deterministic against them.
    const coverageBrand = await pool.query("INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,'CoverageOnlyBrand',$2) RETURNING id", [tenantId, moleculeId]);
    const coverageBrandId = coverageBrand.rows[0].id;
    const approvedDoc = await pool.query(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
          brand_id, molecule_id, target_country, approved_at, created_at, updated_at, needs_re_review,
          expiry_notified_days, is_expired, version_number)
       VALUES ($1,$2,$3,'COV-1','Coverage Source',(SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),$4,$5,$6,'IN',now(),now(),now(),0,0,0,1)
       RETURNING id`,
      [tenantId, objectTypeId, lifecycleId, userId, coverageBrandId, moleculeId],
    ).then((r) => r.rows[0].id);
    const version = await pool.query(
      "INSERT INTO document_versions (tenant_id, document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by) VALUES ($1,$2,1,0,1,'draft','Initial version','{}',$3) RETURNING id",
      [tenantId, approvedDoc, userId],
    );
    await pool.query("UPDATE documents SET current_version_id = $1 WHERE id = $2", [version.rows[0].id, approvedDoc]);

    const inTranslation = await createTranslationLink(tdb, approvedDoc, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);
    await createTranslationDocument(db, tdb, tenantId, inTranslation.id, userId);
    await createTranslationLink(tdb, approvedDoc, { targetLanguageCode: "km-KH", targetLanguageLabel: "Khmer", targetCountryCode: "KH" }, userId);
    // No translation at all for Myanmar -> gap, as long as no other document already covers MM.

    const coverage = await getTranslationCoverage(tdb, { countryCodes: ["IN", "VN", "KH", "MM"] });
    const row = coverage.matrix.find((r) => r.brand_id === coverageBrandId);
    assert.ok(row, "expected a coverage row for the test brand");
    // M13 — columns are canonical codes; data stored as alpha-2 still lands in them.
    const byCountry = Object.fromEntries(row!.countries.map((c) => [c.country_code, c.status]));
    assert.equal(byCountry.IND, "approved");
    assert.equal(byCountry.VNM, "in_translation");
    assert.equal(byCountry.KHM, "pending");
    assert.equal(byCountry.MMR, "gap");
  });

  it("tenant isolation: a translation created in one tenant is invisible to another tenant's tenantDb", async () => {
    const otherTenant = await pool.query("INSERT INTO tenants (name, slug) VALUES ('translation-t2','translation-t2') RETURNING id");
    const otherTenantId = otherTenant.rows[0].id;
    try {
      const tdb = getTenantDb(db, tenantId);
      const sourceId = await makeDocument("IN", "Isolation Source");
      const translation = await createTranslationLink(tdb, sourceId, { targetLanguageCode: "vi-VN", targetLanguageLabel: "Vietnamese", targetCountryCode: "VN" }, userId);

      const otherTdb = getTenantDb(db, otherTenantId);
      const fromOtherTenant = await otherTdb.get("SELECT id FROM document_translations WHERE id = ?", [translation.id]);
      assert.equal(fromOtherTenant, undefined);
    } finally {
      await pool.query("DELETE FROM tenants WHERE id = $1", [otherTenantId]);
    }
  });
});
