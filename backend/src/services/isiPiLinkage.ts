import type { TenantDb } from "../db/pg/tenantDb.js";

// ---------------------------------------------------------------------------
// ISI / PI linkage validator (Roadmap #28)
//
// Structured deliberately as a sibling of services/fairBalance.ts: same file
// shape, same "gather violations, throw one typed error carrying all of them"
// contract, and called from the same place in services/document.ts's
// performTransitionTx, INSIDE the existing transaction, BEFORE the stage
// UPDATE. Throwing rolls the whole transition back, so a blocked transition
// never leaves partial state.
//
// Scoped per stage by `stages.requires_isi_pi_link` (migration 074), which
// defaults to 0 — this gate does nothing anywhere until a tenant turns it on
// for a specific stage. See the migration for why it is a new flag rather than
// a reuse of is_medical_review.
// ---------------------------------------------------------------------------

/** The ISI relationship, stored in document_references (fact: no new table). */
export const ISI_REFERENCE_TYPE = "isi";

/**
 * The content-taxonomy type_code an ISI target document must carry.
 *
 * "Content subtype" is `content_taxonomy` (001_baseline.sql), NOT a column on
 * `documents` — see 037_content_taxonomy_and_design_tables.sql's own header,
 * which states that the spec's "content_subtypes" IS content_taxonomy. A
 * document declares its subtype through documents.document_type_id, so every
 * check below joins rather than reading a column off the document row.
 * 'important_safety_information' has been a real Reference-category row in
 * that table since migration 037.
 */
export const ISI_CONTENT_SUBTYPE = "important_safety_information";

/** Shared predicate: `documentIdExpr` names an ISI document. Written once so
 *  the read path and the write path cannot disagree about what an ISI is. */
const IS_ISI_DOCUMENT_SQL = `
  EXISTS (
    SELECT 1
      FROM documents d
      JOIN content_taxonomy ct ON ct.id = d.document_type_id
     WHERE d.id = %ID% AND ct.type_code = ?)
`;

export interface UnsubstantiatedClaim {
  claim_id: number;
  claim_text: string;
  claim_type: string;
}

export interface IsiPiLinkageViolation {
  /** No documents.pi_document_id AND no document_references row of type 'isi'. */
  missing_safety_link: boolean;
  /** Efficacy claims attached to this document with no claim_pi_sections row. */
  unsubstantiated_claims: UnsubstantiatedClaim[];
}

export class IsiPiLinkageError extends Error {
  readonly violation: IsiPiLinkageViolation;
  constructor(violation: IsiPiLinkageViolation) {
    super(
      violation.missing_safety_link && violation.unsubstantiated_claims.length > 0
        ? "This document has no linked Prescribing Information or ISI, and carries efficacy claims with no PI substantiation."
        : violation.missing_safety_link
          ? "This document must be linked to its Prescribing Information or to an ISI document before it can enter review."
          : "Every efficacy claim on this document must be substantiated by at least one PI section before it can enter review.",
    );
    this.name = "IsiPiLinkageError";
    this.violation = violation;
  }
}

/**
 * List the ISI documents formally linked to a document.
 *
 * The content_subtype is checked on READ as well as on write. A document's
 * subtype can be changed after the link was made, and a gate that accepted a
 * link to something that is no longer an ISI would be satisfied by a
 * relationship that no longer means what it meant when it was created.
 */
export async function listIsiLinks(
  tdb: TenantDb,
  documentId: number,
): Promise<Array<{ id: number; target_document_id: number; document_number: string | null; title: string | null }>> {
  return tdb.all(
    `SELECT r.id, r.target_document_id,
            (SELECT d.document_number FROM documents d WHERE d.id = r.target_document_id) AS document_number,
            (SELECT d.title FROM documents d WHERE d.id = r.target_document_id) AS title
       FROM document_references r
      WHERE r.source_document_id = ?
        AND r.reference_type = ?
        AND ${IS_ISI_DOCUMENT_SQL.replace("%ID%", "r.target_document_id")}
      ORDER BY r.id`,
    [documentId, ISI_REFERENCE_TYPE, ISI_CONTENT_SUBTYPE],
  );
}

export class IsiLinkValidationError extends Error {}

/**
 * Formally link a promotional document to an ISI document.
 *
 * The target must really be a `documents` row of content_subtype
 * 'important_safety_information'. Anything else is refused rather than stored
 * and quietly ignored later — the gate's whole value is that the link means
 * something specific.
 */
export async function addIsiLink(
  tdb: TenantDb,
  sourceDocumentId: number,
  targetDocumentId: number,
): Promise<void> {
  if (sourceDocumentId === targetDocumentId) {
    throw new IsiLinkValidationError("A document cannot be its own ISI.");
  }
  const source = await tdb.get<{ id: number }>(
    "SELECT id FROM documents WHERE id = ?", [sourceDocumentId],
  );
  if (!source) throw new IsiLinkValidationError("Document not found.");

  const target = await tdb.get<{ id: number; type_code: string | null }>(
    `SELECT d.id,
            (SELECT ct.type_code FROM content_taxonomy ct WHERE ct.id = d.document_type_id) AS type_code
       FROM documents d WHERE d.id = ?`,
    [targetDocumentId],
  );
  if (!target) throw new IsiLinkValidationError("ISI document not found.");
  if (target.type_code !== ISI_CONTENT_SUBTYPE) {
    throw new IsiLinkValidationError(
      "The linked document is not an Important Safety Information document.",
    );
  }

  // document_references is UNIQUE (source_document_id, target_document_id), so
  // a pair that already exists under another reference_type is updated rather
  // than duplicated — the two documents have one relationship, and this is
  // what it is.
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM document_references WHERE source_document_id = ? AND target_document_id = ?",
    [sourceDocumentId, targetDocumentId],
  );
  if (existing) {
    await tdb.run(
      "UPDATE document_references SET reference_type = ? WHERE id = ?",
      [ISI_REFERENCE_TYPE, existing.id],
    );
    return;
  }
  await tdb.run(
    `INSERT INTO document_references (source_document_id, target_document_id, reference_type)
     VALUES (?, ?, ?)`,
    [sourceDocumentId, targetDocumentId, ISI_REFERENCE_TYPE],
  );
}

export async function removeIsiLink(
  tdb: TenantDb,
  sourceDocumentId: number,
  targetDocumentId: number,
): Promise<boolean> {
  const r = await tdb.run(
    `DELETE FROM document_references
      WHERE source_document_id = ? AND target_document_id = ? AND reference_type = ?`,
    [sourceDocumentId, targetDocumentId, ISI_REFERENCE_TYPE],
  );
  return r.changes > 0;
}

/**
 * The gate.
 *
 * Two independent checks, both evaluated so a blocked transition reports
 * everything wrong at once rather than making the author discover the second
 * problem after fixing the first — the same reason validateFairBalance
 * accumulates violations instead of throwing on the first one.
 *
 *   (a) SAFETY LINKAGE. The document must declare the label content it was
 *       written against: EITHER documents.pi_document_id is set OR it has at
 *       least one document_references row of type 'isi'.
 *
 *       EITHER SATISFIES THE GATE — they are not both required. This is a
 *       judgement call and the simpler of the two options, taken deliberately:
 *       a PI link and an ISI link are two ways of declaring the same
 *       dependency, and an ISI is itself derived from the PI. Requiring both
 *       would block material that legitimately carries only one — a piece that
 *       embeds a full ISI block and reaches the label through it, or a
 *       reminder-style piece that names the PI directly and carries no ISI.
 *
 *       The stricter "both, for promotional content specifically" rule was
 *       considered and rejected for now because it needs per-content-type
 *       configuration that does not exist yet, and inventing a second
 *       configuration axis for one gate is worse than the rule being slightly
 *       permissive. The gate is already per-stage configurable, so that is
 *       where a tenant needing the stricter behaviour would express it, and
 *       widening this check later does not require unpicking anything here.
 *
 *   (b) CLAIM SUBSTANTIATION. Every EFFICACY claim actually attached to the
 *       document (via document_claims) must have at least one claim_pi_sections
 *       row — the formal statement of which PI section substantiates it.
 *
 *       Restricted to efficacy claims on purpose, mirroring the asymmetry
 *       validateFairBalance already encodes: an efficacy claim asserts a
 *       benefit and must be traceable to the label, whereas a safety,
 *       mechanism or economic claim may legitimately be substantiated by
 *       something other than a PI section.
 *
 *       Note the `document_id IS NULL` predicate: migration 052 made
 *       claim_pi_sections hold BOTH the library-level row (document_id NULL)
 *       and a per-document mirror row for Where-Used tracking. Counting the
 *       mirrors would make the check self-satisfying — linking a claim to this
 *       document writes a mirror row, which would then count as the claim's own
 *       substantiation. Only the library-level rows are real evidence.
 */
/**
 * CMS-277: a document may only rely on a PI of its own brand. Null-tolerant
 * both ways, the same rule as the claim PI-section check
 * (validatePiSectionLinksForBrand): an unbranded document or an unbranded PI
 * never mismatches. Used by setDocumentPiLink (write) and by the gate below
 * (read), so a wrong link stored before the write check cannot satisfy it.
 */
export function piBrandMismatch(documentBrandId: number | null, piBrandId: number | null): boolean {
  return documentBrandId != null && piBrandId != null && Number(documentBrandId) !== Number(piBrandId);
}

export async function validateIsiPiLinkage(tdb: TenantDb, documentId: number): Promise<void> {
  const doc = await tdb.get<{ id: number; pi_document_id: number | null; brand_id: number | null; pi_brand_id: number | null }>(
    `SELECT d.id, d.pi_document_id, d.brand_id,
            (SELECT p.brand_id FROM pi_documents p WHERE p.id = d.pi_document_id) AS pi_brand_id
       FROM documents d WHERE d.id = ?`,
    [documentId],
  );
  if (!doc) return; // performTransition already established the document exists

  // (a) Safety linkage. A PI of another brand is not this document's label.
  let hasSafetyLink = doc.pi_document_id != null && !piBrandMismatch(doc.brand_id, doc.pi_brand_id);
  if (!hasSafetyLink) {
    hasSafetyLink = (await listIsiLinks(tdb, documentId)).length > 0;
  }

  // (b) Efficacy claims without library-level PI substantiation.
  const unsubstantiated = await tdb.all<UnsubstantiatedClaim>(
    `SELECT c.id AS claim_id, c.claim_text, c.claim_type
       FROM document_claims dc
       JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?
        AND c.claim_type = 'efficacy'
        AND NOT EXISTS (
          SELECT 1 FROM claim_pi_sections cps
           WHERE cps.claim_id = c.id AND cps.document_id IS NULL)
      ORDER BY c.id`,
    [documentId],
  );

  if (!hasSafetyLink || unsubstantiated.length > 0) {
    throw new IsiPiLinkageError({
      missing_safety_link: !hasSafetyLink,
      unsubstantiated_claims: unsubstantiated,
    });
  }
}
