
// Translation Management — a source document's translated versions across
// target languages/countries, each with its own review cycle, translator,
// and (once created) its own document.
//
// Deliberately separate from `document_references` (reference_type =
// 'localization', used by aiLocalization.ts): that table only records that
// two documents relate to each other, with no room for translation status,
// translator assignment, claims mapping, or a regulatory diff. This table
// carries that workflow state. When a translation's document is created we
// ALSO write a document_references row (see createTranslationDocument) so a
// translated document still participates in "Where Used" the same way an
// AI-localized one already does.
//
// Schema-reality adaptations made against the original request (documented
// once, here):
//  - target_country_code uses documents.target_country's real convention
//    (2-letter ISO codes, e.g. "VN") — checked against real data before
//    writing the migration; a first draft used 3-letter codes that don't
//    match anything else in this schema.
//  - claims have no country dimension (claims.country_code doesn't exist).
//    "An approved claim in the target country" is approximated as: an
//    approved claim of the same molecule already linked (via
//    document_claims) to some OTHER document whose target_country matches.
//    That's the only country signal claims transitively carry in this
//    schema. Same molecule/type but no such match -> "different_wording"
//    (needs human review, not real fuzzy text matching); no approved claim
//    of that molecule/type at all -> "not_approved".
//  - "copy metadata from source document" copies documents' own resolved
//    columns (brand_id, molecule_id, therapy_area_id, sku_id, document_type_id,
//    content_type) directly, rather than round-tripping through
//    field_definitions-driven data_json — this tenant's object types have no
//    field_definitions at all, so the field_definitions path would silently
//    produce a document with no brand/molecule set.
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountryCode, canonicalCountryList, canonicalCountrySql } from "../lib/countryCodes.js";
import { createDocument, type DocumentRow } from "./document.js";
import { translateDocumentContent } from "./aiLocalization.js";
import { linkAiInteractionResult } from "./ai/audit-trail.js";
import { markDocumentAiGenerated } from "./ai/influence.js";
import { listRegulatoryRules } from "./regulatoryRules.js";
import { createNotification } from "./notifications.js";
import { activeHoldForItem, isUnderLegalHold } from "./dam/legal-hold.js";

export interface ClaimMappingEntry {
  source_claim_id: number;
  source_claim_text: string;
  target_claim_id: number | null;
  target_claim_text: string | null;
  mapping_status: "mapped" | "different_wording" | "not_approved";
}

export interface RegulatoryDifference {
  rule_type: "added" | "removed" | "different";
  source_rule: string | null;
  target_rule: string | null;
  action_needed: string;
}

export interface TranslationRow {
  id: number;
  tenant_id: number;
  source_document_id: number;
  translated_document_id: number | null;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  translation_status: string;
  translator_name: string | null;
  translator_email: string | null;
  reviewer_name: string | null;
  assigned_at: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  completed_at: string | null;
  source_version_at_translation: number;
  requires_update: boolean;
  update_reason: string | null;
  claims_mapping: ClaimMappingEntry[];
  regulatory_differences: RegulatoryDifference[];
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, tenant_id, source_document_id, translated_document_id, target_language_code,
  target_language_label, target_country_code, translation_status, translator_name, translator_email,
  reviewer_name, assigned_at, submitted_at, reviewed_at, completed_at, source_version_at_translation,
  requires_update, update_reason, claims_mapping, regulatory_differences, created_by, created_at, updated_at`;

// Chip colors group the 7 detailed statuses into 5 summary buckets (see
// Translations tab spec: assigned/in_translation share blue,
// submitted/under_review share amber).
const STATUS_BUCKET: Record<string, "approved" | "in_review" | "in_translation" | "pending" | "source_updated"> = {
  pending: "pending",
  assigned: "in_translation",
  in_translation: "in_translation",
  submitted: "in_review",
  under_review: "in_review",
  approved: "approved",
  source_updated: "source_updated",
};

export async function getTranslation(tdb: TenantDb, id: number): Promise<TranslationRow | undefined> {
  return tdb.get<TranslationRow>(`SELECT ${COLUMNS} FROM document_translations WHERE id = ?`, [id]);
}

export interface SourceDocumentTranslationsView {
  is_source: true;
  translations: Array<TranslationRow & {
    translated_document_number: string | null;
    translated_document_title: string | null;
  }>;
  summary: {
    total_languages: number;
    approved: number;
    in_review: number;
    in_translation: number;
    pending: number;
    source_updated: number;
    coverage_pct: number;
  };
}
export interface TranslationDocumentView {
  is_source: false;
  source_document: {
    id: number; document_number: string; title: string;
    country: string | null; language: string;
    current_version: number; last_updated: string;
  };
  translation_info: {
    id: number; target_language: string; target_country: string; status: string;
    translator_name: string | null; requires_update: boolean; update_reason: string | null;
  };
}
export interface NoTranslationsView {
  is_source: false;
  source_document: null;
  translations: [];
}

export async function getDocumentTranslationsView(
  tdb: TenantDb,
  documentId: number,
): Promise<SourceDocumentTranslationsView | TranslationDocumentView | NoTranslationsView> {
  const asSource = await tdb.all<TranslationRow & { translated_document_number: string | null; translated_document_title: string | null }>(
    `SELECT dt.*, d.document_number AS translated_document_number, d.title AS translated_document_title
       FROM document_translations dt
       LEFT JOIN documents d ON d.id = dt.translated_document_id
      WHERE dt.source_document_id = ?
      ORDER BY dt.target_language_label`,
    [documentId],
  );
  if (asSource.length > 0) {
    const counts = { approved: 0, in_review: 0, in_translation: 0, pending: 0, source_updated: 0 };
    for (const t of asSource) {
      const bucket = t.requires_update ? "source_updated" : (STATUS_BUCKET[t.translation_status] ?? "pending");
      counts[bucket]++;
    }
    return {
      is_source: true,
      translations: asSource,
      summary: {
        total_languages: asSource.length,
        ...counts,
        coverage_pct: Math.round((counts.approved / asSource.length) * 100),
      },
    };
  }

  const asTranslation = await tdb.get<TranslationRow>(
    `SELECT ${COLUMNS} FROM document_translations WHERE translated_document_id = ?`,
    [documentId],
  );
  if (asTranslation) {
    const source = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asTranslation.source_document_id]);
    if (!source) {
      return { is_source: false, source_document: null, translations: [] };
    }
    return {
      is_source: false,
      source_document: {
        id: source.id, document_number: source.document_number, title: source.title,
        country: source.target_country, language: "source",
        current_version: source.version_number, last_updated: source.updated_at,
      },
      translation_info: {
        id: asTranslation.id,
        target_language: asTranslation.target_language_label, target_country: asTranslation.target_country_code,
        status: asTranslation.translation_status, translator_name: asTranslation.translator_name,
        requires_update: asTranslation.requires_update, update_reason: asTranslation.update_reason,
      },
    };
  }

  return { is_source: false, source_document: null, translations: [] };
}

export async function createTranslationLink(
  tdb: TenantDb,
  sourceDocumentId: number,
  args: {
    targetLanguageCode: string; targetLanguageLabel: string; targetCountryCode: string;
    translatorName?: string | null; translatorEmail?: string | null;
  },
  userId: number,
): Promise<TranslationRow> {
  const row = await tdb.get<TranslationRow>(
    `INSERT INTO document_translations
       (source_document_id, target_language_code, target_language_label, target_country_code,
        translator_name, translator_email, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     RETURNING ${COLUMNS}`,
    [
      sourceDocumentId, args.targetLanguageCode, args.targetLanguageLabel,
      canonicalCountryCode(args.targetCountryCode) ?? args.targetCountryCode.toUpperCase(),
      args.translatorName ?? null, args.translatorEmail ?? null, userId,
    ],
  );
  return row!;
}

export class TranslationAlreadyCreatedError extends Error {
  constructor() { super("this translation already has a document"); }
}

// Feature 3 lives here, inline in document creation, exactly as the spec
// requests ("Implementation in the create-document endpoint").
export async function createTranslationDocument(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  translationId: number,
  userId: number,
): Promise<{ documentId: number; documentNumber: string; claimsMapping: ClaimMappingEntry[]; regulatoryDifferences: RegulatoryDifference[] }> {
  const translation = await getTranslation(tdb, translationId);
  if (!translation) throw new Error(`translation ${translationId} not found`);
  if (translation.translated_document_id != null) throw new TranslationAlreadyCreatedError();

  const source = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [translation.source_document_id]);
  if (!source) throw new Error(`source document ${translation.source_document_id} not found`);

    // Generate the localized copy before writing the draft. This prevents an
  // unsuccessful model response from leaving an English document presented as
  // a completed localization.
  const aiTranslation = await translateDocumentContent(db, tdb, tenantId, {
    documentId: source.id,
    targetLanguageName: translation.target_language_label,
    targetCountryCode: translation.target_country_code,
    actingUserId: userId,
  });
  const title = aiTranslation.targetTitle;
  // A source document can remain in a retired workflow indefinitely. A new
  // translation must start in an active workflow, so let createDocument
  // resolve the current workflow rather than reusing source.lifecycle_id.
  const created = await createDocument(db, tenantId, userId, {
    objectTypeId: source.object_type_id, document_type_id: source.document_type_id, title,
    data: aiTranslation.data,
  });

  // Copy resolved metadata columns directly (see file header) and set the
  // new document's own target country.
  await tdb.run(
    `UPDATE documents SET brand_id = ?, molecule_id = ?, therapy_area_id = ?, sku_id = ?, product_id = ?,
       document_type_id = ?, content_type = ?, target_country = ?
     WHERE id = ?`,
    [
      source.brand_id, source.molecule_id, source.therapy_area_id, source.sku_id, source.product_id ?? null,
      source.document_type_id, source.content_type, canonicalCountryCode(translation.target_country_code) ?? translation.target_country_code,
      created.documentId,
    ],
  );

  await markDocumentAiGenerated(db, tenantId, created.documentId, "localization", aiTranslation.auditId);
  await linkAiInteractionResult(db, tenantId, aiTranslation.auditId, { documentId: created.documentId });

  const { claimsMapping, regulatoryDifferences } = await computeClaimsMappingAndRegulatoryDiff(
    tdb, translation.source_document_id, source, translation.target_country_code,
  );
  for (const m of claimsMapping) {
    if (m.target_claim_id != null) {
      await tdb.run(
        "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [created.documentId, m.target_claim_id, userId],
      );
    }
  }

  const hasTranslator = !!(translation.translator_name || translation.translator_email);
  await tdb.run(
    `UPDATE document_translations SET
       translated_document_id = ?, translation_status = ?, source_version_at_translation = ?,
       assigned_at = CASE WHEN assigned_at IS NULL AND ? THEN now() ELSE assigned_at END,
       claims_mapping = ?, regulatory_differences = ?, updated_at = now()
     WHERE id = ?`,
    [
      created.documentId, hasTranslator ? "in_translation" : "assigned", source.version_number,
      hasTranslator, JSON.stringify(claimsMapping), JSON.stringify(regulatoryDifferences), translationId,
    ],
  );

  // Deliberately duplicated into document_references too — see file header.
  await tdb.run(
    `INSERT INTO document_references (source_document_id, target_document_id, reference_type)
     VALUES (?, ?, 'localization') ON CONFLICT DO NOTHING`,
    [translation.source_document_id, created.documentId],
  );

  return { documentId: created.documentId, documentNumber: created.documentNumber, claimsMapping, regulatoryDifferences };
}

async function computeClaimsMappingAndRegulatoryDiff(
  tdb: TenantDb, sourceDocumentId: number, source: DocumentRow, targetCountryCode: string,
): Promise<{ claimsMapping: ClaimMappingEntry[]; regulatoryDifferences: RegulatoryDifference[] }> {
  const sourceClaims = await tdb.all<{ id: number; claim_text: string; claim_type: string; molecule_id: number | null; brand_id: number | null }>(
    `SELECT c.id, c.claim_text, c.claim_type, c.molecule_id, c.brand_id
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [sourceDocumentId],
  );

  const claimsMapping: ClaimMappingEntry[] = [];
  // A target claim already assigned to one source claim must not also be
  // offered for a different source claim — a document usually has more than
  // one claim of the same type (e.g. two efficacy claims), and without this
  // both could otherwise collide on the same target candidate.
  const usedTargetIds = new Set<number>();
  for (const sc of sourceClaims) {
    let target: { id: number; claim_text: string } | undefined;
    let status: ClaimMappingEntry["mapping_status"] = "not_approved";
    // "Same product" is approximated by molecule_id when the tenant sets it
    // (the real Hetero demo data does); many tenants/fixtures only set
    // brand_id, so fall back to that. With neither, there's no product
    // identifier to match on at all.
    const productClause = sc.molecule_id != null ? "c2.molecule_id = ?" : sc.brand_id != null ? "c2.brand_id = ?" : null;
    const productParam = sc.molecule_id ?? sc.brand_id;
    if (productClause) {
      const candidates = await tdb.all<{ id: number; claim_text: string }>(
        `SELECT DISTINCT c2.id, c2.claim_text
           FROM claims c2
           JOIN document_claims dc2 ON dc2.claim_id = c2.id
           JOIN documents d2 ON d2.id = dc2.document_id
          WHERE ${productClause} AND c2.claim_type = ? AND c2.approval_status = 'approved'
            AND ${canonicalCountrySql("d2.target_country")} = ${canonicalCountrySql("?")}
          ORDER BY c2.id`,
        [productParam, sc.claim_type, targetCountryCode.toUpperCase()],
      );
      const available = candidates.filter((c) => !usedTargetIds.has(c.id));
      target = available.find((c) => c.claim_text === sc.claim_text);
      if (target) {
        status = "mapped";
      } else if (available.length > 0) {
        // No byte-identical text in the target country's approved library.
        // Real similarity scoring is meaningless here in general (the target
        // is very often a different language entirely) — this is a "there's
        // likely a related approved claim, go check the wording" signal for
        // a human reviewer, not an automated translation match, so the
        // choice among equally-plausible candidates is deliberately just
        // the lowest id (deterministic, not a similarity claim).
        target = available[0];
        status = "different_wording";
      }
      if (target) usedTargetIds.add(target.id);
    }
    claimsMapping.push({
      source_claim_id: sc.id, source_claim_text: sc.claim_text,
      target_claim_id: target?.id ?? null, target_claim_text: target?.claim_text ?? null,
      mapping_status: status,
    });
  }

  const regulatoryDifferences: RegulatoryDifference[] = [];
  if (source.target_country) {
    const [sourceRules, targetRules] = await Promise.all([
      listRegulatoryRules(tdb, { countryCode: source.target_country }),
      listRegulatoryRules(tdb, { countryCode: targetCountryCode }),
    ]);
    const byKeySource = new Map(sourceRules.map((r) => [r.rule_key, r]));
    const byKeyTarget = new Map(targetRules.map((r) => [r.rule_key, r]));
    for (const [key, rule] of byKeyTarget) {
      if (!byKeySource.has(key)) {
        regulatoryDifferences.push({
          rule_type: "added", source_rule: null, target_rule: rule.rule_text,
          action_needed: `Add: ${rule.rule_text} (${targetCountryCode} requirement)`,
        });
      } else if (byKeySource.get(key)!.rule_text !== rule.rule_text) {
        regulatoryDifferences.push({
          rule_type: "different", source_rule: byKeySource.get(key)!.rule_text, target_rule: rule.rule_text,
          action_needed: `Update: ${rule.rule_text}`,
        });
      }
    }
    for (const [key, rule] of byKeySource) {
      if (!byKeyTarget.has(key)) {
        regulatoryDifferences.push({
          rule_type: "removed", source_rule: rule.rule_text, target_rule: null,
          action_needed: `Remove: ${rule.rule_text} (${source.target_country}-specific)`,
        });
      }
    }
  }

  return { claimsMapping, regulatoryDifferences };
}

export async function updateTranslation(
  tdb: TenantDb,
  translationId: number,
  patch: { translationStatus?: string; translatorName?: string | null; translatorEmail?: string | null; reviewerName?: string | null },
): Promise<TranslationRow | undefined> {
  const existing = await getTranslation(tdb, translationId);
  if (!existing) return undefined;
  const status = patch.translationStatus ?? existing.translation_status;
  return tdb.get<TranslationRow>(
    `UPDATE document_translations SET
       translation_status = ?, translator_name = COALESCE(?, translator_name), translator_email = COALESCE(?, translator_email),
       reviewer_name = COALESCE(?, reviewer_name),
       submitted_at = CASE WHEN ? = 'submitted' AND submitted_at IS NULL THEN now() ELSE submitted_at END,
       reviewed_at = CASE WHEN ? IN ('under_review', 'approved') AND reviewed_at IS NULL THEN now() ELSE reviewed_at END,
       completed_at = CASE WHEN ? = 'approved' THEN now() ELSE completed_at END,
       requires_update = CASE WHEN ? = 'approved' THEN false ELSE requires_update END,
       updated_at = now()
     WHERE id = ?
     RETURNING ${COLUMNS}`,
    [status, patch.translatorName ?? null, patch.translatorEmail ?? null, patch.reviewerName ?? null, status, status, status, status, translationId],
  );
}

export class TranslationLegalHoldError extends Error {
  constructor(message: string) { super(message); this.name = "TranslationLegalHoldError"; }
}

/**
 * Unlink a translation.
 *
 * F18 — GUARDED BY LEGAL HOLD, on BOTH the source and the translated document.
 * This row is the only record that the two documents are versions of the same
 * material; deleting it while either side is preserved would leave two
 * documents that no longer know they are related, which is exactly the
 * connection a discovery request is asking about. isUnderLegalHold fails closed,
 * so a database hiccup refuses the delete rather than allowing it.
 *
 * The check needs the raw Db and the tenant id, which the DAM legal-hold module
 * takes explicitly (see its header), so they are passed in rather than being
 * derived from the TenantDb wrapper.
 */
export async function deleteTranslationLink(
  tdb: TenantDb,
  translationId: number,
  holdContext?: { db: Db; tenantId: number },
): Promise<boolean> {
  if (holdContext) {
    const row = await tdb.get<{ source_document_id: number; translated_document_id: number | null }>(
      "SELECT source_document_id, translated_document_id FROM document_translations WHERE id = ?",
      [translationId],
    );
    if (row) {
      for (const docId of [row.source_document_id, row.translated_document_id]) {
        if (docId == null) continue;
        if (await isUnderLegalHold(holdContext.db, holdContext.tenantId, "document", docId)) {
          const hold = await activeHoldForItem(holdContext.db, holdContext.tenantId, "document", docId);
          throw new TranslationLegalHoldError(
            `Document ${docId} is under legal hold "${hold?.name ?? "(unknown)"}" ` +
              `(Reason: ${hold?.reason ?? "(not recorded)"}). The translation link cannot be removed ` +
              "while the hold is in force, because it is the only record that these two documents " +
              "are the same material. Contact your compliance officer.",
          );
        }
      }
    }
  }
  const result = await tdb.run("DELETE FROM document_translations WHERE id = ?", [translationId]);
  return result.changes > 0;
}

export async function createAllPendingTranslationDocuments(
  db: Db, tdb: TenantDb, tenantId: number, sourceDocumentId: number, userId: number,
): Promise<Array<{ translationId: number; success: boolean; documentId?: number; documentNumber?: string; error?: string }>> {
  const pending = await tdb.all<{ id: number }>(
    "SELECT id FROM document_translations WHERE source_document_id = ? AND translated_document_id IS NULL",
    [sourceDocumentId],
  );
  const results: Array<{ translationId: number; success: boolean; documentId?: number; documentNumber?: string; error?: string }> = [];
  for (const p of pending) {
    try {
      const r = await createTranslationDocument(db, tdb, tenantId, p.id, userId);
      results.push({ translationId: p.id, success: true, documentId: r.documentId, documentNumber: r.documentNumber });
    } catch (e) {
      results.push({ translationId: p.id, success: false, error: (e as Error).message });
    }
  }
  return results;
}

export interface TranslationCommentRow {
  id: number; translation_id: number; user_id: number; comment_text: string; comment_type: string; created_at: string;
  user_name: string | null;
}
export async function listTranslationComments(tdb: TenantDb, translationId: number): Promise<TranslationCommentRow[]> {
  return tdb.all<TranslationCommentRow>(
    `SELECT tc.id, tc.translation_id, tc.user_id, tc.comment_text, tc.comment_type, tc.created_at,
            u.name AS user_name
       FROM translation_comments tc
       LEFT JOIN users u ON u.id = tc.user_id
      WHERE tc.translation_id = ?
      ORDER BY tc.created_at ASC`,
    [translationId],
  );
}
export async function addTranslationComment(
  tdb: TenantDb, translationId: number, userId: number, commentText: string, commentType = "general",
): Promise<TranslationCommentRow> {
  const row = await tdb.get<TranslationCommentRow>(
    `INSERT INTO translation_comments (translation_id, user_id, comment_text, comment_type)
     VALUES (?, ?, ?, ?) RETURNING id, translation_id, user_id, comment_text, comment_type, created_at`,
    [translationId, userId, commentText, commentType],
  );
  return { ...row!, user_name: null };
}

// ---------------------------------------------------------------------------
// Feature 4 — source change propagation
// ---------------------------------------------------------------------------
export async function propagateSourceDocumentUpdate(
  tdb: TenantDb, sourceDocumentId: number, changeDescription: string,
): Promise<number> {
  const translations = await tdb.all<TranslationRow>(
    `SELECT ${COLUMNS} FROM document_translations WHERE source_document_id = ?`,
    [sourceDocumentId],
  );
  for (const t of translations) {
    await tdb.run(
      `UPDATE document_translations SET
         requires_update = true, update_reason = ?,
         translation_status = CASE WHEN translation_status = 'approved' THEN 'source_updated' ELSE translation_status END,
         updated_at = now()
       WHERE id = ?`,
      [changeDescription, t.id],
    );
    const message = `Source document has been updated: ${changeDescription}. Translation to ${t.target_language_label} may need revision.`;
    if (t.translated_document_id != null) {
      const owner = await tdb.get<{ created_by: number }>("SELECT created_by FROM documents WHERE id = ?", [t.translated_document_id]);
      if (owner) await createNotification(tdb, owner.created_by, "translation", message, t.translated_document_id);
    }
    if (t.translator_email) {
      const translatorUser = await tdb.get<{ id: number }>("SELECT id FROM users WHERE email = ?", [t.translator_email]);
      if (translatorUser) await createNotification(tdb, translatorUser.id, "translation", message, t.translated_document_id);
    }
  }
  return translations.length;
}

export async function acknowledgeTranslationUpdate(tdb: TenantDb, translationId: number): Promise<TranslationRow | undefined> {
  const translation = await getTranslation(tdb, translationId);
  if (!translation) return undefined;
  const source = await tdb.get<{ version_number: number }>("SELECT version_number FROM documents WHERE id = ?", [translation.source_document_id]);
  return tdb.get<TranslationRow>(
    `UPDATE document_translations SET
       requires_update = false,
       translation_status = CASE WHEN translation_status = 'source_updated' THEN 'in_translation' ELSE translation_status END,
       source_version_at_translation = ?, updated_at = now()
     WHERE id = ?
     RETURNING ${COLUMNS}`,
    [source?.version_number ?? translation.source_version_at_translation, translationId],
  );
}

// ---------------------------------------------------------------------------
// Feature 5 — side-by-side compare
// ---------------------------------------------------------------------------
export async function getTranslationCompare(tdb: TenantDb, translatedDocumentId: number) {
  const translation = await tdb.get<TranslationRow>(
    `SELECT ${COLUMNS} FROM document_translations WHERE translated_document_id = ?`,
    [translatedDocumentId],
  );
  if (!translation) return null;

  const [source, translated] = await Promise.all([
    loadCompareDoc(tdb, translation.source_document_id),
    loadCompareDoc(tdb, translatedDocumentId),
  ]);
  const [sourceSafety, translationSafety] = await Promise.all([
    countLinkedSafetyClaims(tdb, translation.source_document_id),
    countLinkedSafetyClaims(tdb, translatedDocumentId),
  ]);

  return {
    translation_id: translation.id,
    source, translation: translated,
    claims_mapping: translation.claims_mapping,
    regulatory_differences: translation.regulatory_differences,
    safety_comparison: {
      source_safety_count: sourceSafety, translation_safety_count: translationSafety,
      status: sourceSafety === 0 ? "unknown" : (translationSafety >= sourceSafety ? "complete" : "incomplete"),
    },
  };
}

async function loadCompareDoc(tdb: TenantDb, documentId: number) {
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new Error(`document ${documentId} not found`);
  const version = await tdb.get<{ data_json: string }>(
    "SELECT data_json FROM document_versions WHERE id = ?",
    [doc.current_version_id],
  );
  const claims = await tdb.all<{ id: number; claim_text: string; claim_type: string }>(
    `SELECT c.id, c.claim_text, c.claim_type FROM document_claims dc JOIN claims c ON c.id = dc.claim_id WHERE dc.document_id = ?`,
    [documentId],
  );
  return {
    id: doc.id, document_number: doc.document_number, title: doc.title, target_country: doc.target_country,
    content: version?.data_json ?? null, claims,
  };
}

async function countLinkedSafetyClaims(tdb: TenantDb, documentId: number): Promise<number> {
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM document_claims dc JOIN claims c ON c.id = dc.claim_id WHERE dc.document_id = ? AND c.claim_type = 'safety'`,
    [documentId],
  );
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Feature 6 — content coverage map
// ---------------------------------------------------------------------------
export interface CoverageCell {
  country_code: string; status: "approved" | "in_review" | "in_translation" | "pending" | "gap";
  document_id: number | null; translation_id: number | null;
}
export interface CoverageRow {
  brand_id: number; brand_name: string; molecule_name: string | null;
  document_type_id: number | null; content_type_label: string | null;
  countries: CoverageCell[];
}

export async function getTranslationCoverage(
  tdb: TenantDb,
  filters: { therapyAreaId?: number; documentTypeId?: number; countryCodes?: string[] } = {},
): Promise<{ matrix: CoverageRow[]; summary: Record<string, unknown> }> {
  const rowFilters: string[] = ["d.brand_id IS NOT NULL"];
  const rowParams: unknown[] = [];
  if (filters.therapyAreaId != null) { rowFilters.push("d.therapy_area_id = ?"); rowParams.push(filters.therapyAreaId); }
  if (filters.documentTypeId != null) { rowFilters.push("d.document_type_id = ?"); rowParams.push(filters.documentTypeId); }

  const productRows = await tdb.all<{ brand_id: number; brand_name: string; molecule_name: string | null; document_type_id: number | null; content_type_label: string | null }>(
    `SELECT DISTINCT d.brand_id, b.name AS brand_name, m.inn_name AS molecule_name,
            d.document_type_id, ct.type_label AS content_type_label
       FROM documents d
       LEFT JOIN brands b ON b.id = d.brand_id
       LEFT JOIN molecules m ON m.id = b.molecule_id
       LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE ${rowFilters.join(" AND ")}
        AND d.id NOT IN (SELECT translated_document_id FROM document_translations WHERE translated_document_id IS NOT NULL)
      ORDER BY b.name, ct.type_label`,
    rowParams,
  );

  // M13 — one column per country (canonical code), whichever spelling is stored.
  let countries = filters.countryCodes ? canonicalCountryList(filters.countryCodes) : undefined;
  if (!countries || countries.length === 0) {
    const found = await tdb.all<{ code: string }>(
      `SELECT DISTINCT target_country AS code FROM documents WHERE target_country IS NOT NULL
       UNION SELECT DISTINCT target_country_code AS code FROM document_translations`,
    );
    countries = canonicalCountryList(found.map((f) => f.code).filter(Boolean)).sort();
  }

  const matrix: CoverageRow[] = [];
  const summary = { total_cells: 0, approved: 0, in_review: 0, in_translation: 0, pending: 0, gap: 0 };
  const byCountry = new Map<string, { approved: number; total: number }>();
  for (const c of countries) byCountry.set(c, { approved: 0, total: 0 });

  for (const p of productRows) {
    const cells: CoverageCell[] = [];
    for (const country of countries) {
      const cell = await computeCoverageCell(tdb, p.brand_id, p.document_type_id, country);
      cells.push(cell);
      summary.total_cells++;
      summary[cell.status]++;
      const bucket = byCountry.get(country)!;
      bucket.total++;
      if (cell.status === "approved") bucket.approved++;
    }
    matrix.push({ ...p, countries: cells });
  }

  return {
    matrix,
    summary: {
      ...summary,
      coverage_pct: summary.total_cells > 0 ? Math.round((summary.approved / summary.total_cells) * 100) : 0,
      by_country: countries.map((code) => {
        const b = byCountry.get(code)!;
        return { code, coverage_pct: b.total > 0 ? Math.round((b.approved / b.total) * 100) : 0 };
      }),
    },
  };
}

async function computeCoverageCell(
  tdb: TenantDb, brandId: number, documentTypeId: number | null, countryCode: string,
): Promise<CoverageCell> {
  // Built conditionally rather than `(col = ? OR (col IS NULL AND ? IS NULL))`
  // — a bare `? IS NULL` parameter with a genuinely-null JS value gives
  // Postgres nothing to infer its type from ("could not determine data type
  // of parameter"), confirmed against the real database before landing this.
  const typeClause = documentTypeId != null ? "document_type_id = ?" : "document_type_id IS NULL";
  const typeParams = documentTypeId != null ? [documentTypeId] : [];

  // Check translation pipeline state FIRST: a translated document's own
  // target_country trivially matches this cell (that's how it was created),
  // so checking plain `documents` first would always report it as a normal
  // "in_review" doc and the "in_translation" bucket would never fire for
  // anything that already has a document. Checking translations first, and
  // only falling back to a plain "organic" document in this country when no
  // translation record exists at all, keeps the two buckets meaningful.
  const srcTypeClause = documentTypeId != null ? "src.document_type_id = ?" : "src.document_type_id IS NULL";
  const translation = await tdb.get<{ id: number; translated_document_id: number | null; approved_at: string | null }>(
    `SELECT dt.id, dt.translated_document_id, td.approved_at
       FROM document_translations dt
       JOIN documents src ON src.id = dt.source_document_id
       LEFT JOIN documents td ON td.id = dt.translated_document_id
      WHERE src.brand_id = ? AND ${canonicalCountrySql("dt.target_country_code")} = ${canonicalCountrySql("?")} AND ${srcTypeClause}
      LIMIT 1`,
    [brandId, countryCode, ...typeParams],
  );
  if (translation) {
    const status = translation.translated_document_id == null ? "pending" : translation.approved_at ? "approved" : "in_translation";
    return { country_code: countryCode, status, document_id: translation.translated_document_id, translation_id: translation.id };
  }

  const doc = await tdb.get<{ id: number; approved_at: string | null }>(
    `SELECT id, approved_at FROM documents
      WHERE brand_id = ? AND ${canonicalCountrySql("target_country")} = ${canonicalCountrySql("?")} AND ${typeClause}
      ORDER BY approved_at DESC NULLS LAST LIMIT 1`,
    [brandId, countryCode, ...typeParams],
  );
  if (doc) {
    return { country_code: countryCode, status: doc.approved_at ? "approved" : "in_review", document_id: doc.id, translation_id: null };
  }
  return { country_code: countryCode, status: "gap", document_id: null, translation_id: null };
}
