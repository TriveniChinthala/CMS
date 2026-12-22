/**
 * Document Copy with Reason — Roadmap #21.
 *
 * Copies a document's METADATA into a brand-new document and records WHY the
 * copy was made, so that reuse is a queryable fact rather than tribal
 * knowledge. Lives in a service (rather than inline in routes/documents.ts)
 * for the same reason documentBinder.ts and documentBulk.ts do: the
 * authorization sequence is the interesting part and it deserves to be
 * testable without standing up an HTTP session.
 *
 * ---------------------------------------------------------------------------
 * Why this does NOT touch parent_document_id
 * ---------------------------------------------------------------------------
 * `documents.parent_document_id` looks like the obvious place to record "this
 * document came from that one", and it is already taken. It is the version
 * family used by Restart Approval Workflow (POST /documents/:id/restart): a
 * chain walked to a root by the lineage queries in routes/documents.ts and
 * services/document.ts, with its own `restart_reason` and `version_number`
 * columns riding along.
 *
 * A copy is a SIBLING, not a new version of the source. Writing copies into
 * that chain would splice unrelated documents into a version family and
 * corrupt every lineage walk that assumes "ancestor == earlier version of the
 * same material".
 *
 * ---------------------------------------------------------------------------
 * Why content_reuse_metrics
 * ---------------------------------------------------------------------------
 * `content_reuse_metrics` (pg-migrations/057_content_reuse.sql) already models
 * exactly this relationship — source_document_id, derived_document_id, and a
 * `reuse_type` whose documented vocabulary already contains `localization` and
 * `repurposing`, the two reasons this feature offers. Its own migration header
 * calls it "the durable record that reuse actually HAPPENED", which is
 * precisely what a copy-with-reason is. A second, parallel source->copy table
 * would split the one number the business asks for ("what share of our output
 * is derived rather than authored from scratch?") across two places that can
 * disagree.
 *
 * NOTE for the reader: this is not the table's first writer.
 * services/analytics/content-reuse-engine.ts `acceptSuggestion` already inserts
 * here when an author accepts a SUGGESTED reuse. That is the same fact arrived
 * at from the other direction (suggested vs. deliberate), which is an argument
 * for sharing the table, not against it. The ON CONFLICT clause below is
 * deliberately identical to that writer's, so the two paths can never produce
 * a duplicate pair or disagree about a pair's reuse_type.
 *
 * ---------------------------------------------------------------------------
 * Copying DATA, not cloning the row
 * ---------------------------------------------------------------------------
 * The new document is created through the SAME createDocument() the plain
 * POST /api/documents route uses, seeded with the source's data_json. The
 * denormalized columns (brand_id, molecule_id, countries_json, …), the
 * relational-reference validation, the lifecycle choice and the first-stage
 * resolution are all recomputed for the copy. Blindly duplicating the source's
 * denorm columns would carry forward values derived under an older field
 * configuration and skip validation entirely; more importantly, a copy must
 * start at stage 1 of a freshly resolved lifecycle and must never inherit the
 * source's approved stage, approval code or expiry.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { resolveEffectiveRoles } from "./delegation.js";
import {
  canRead,
  createDocument,
  getContentTypeScopeForUser,
  getUserRoleIds,
  isViewOnlyRole,
  type DocumentRow,
} from "./document.js";

/**
 * The reason the user picks in the UI, mapped onto the `reuse_type` vocabulary
 * that content_reuse_metrics already documents. The request vocabulary is kept
 * separate from the storage vocabulary on purpose: "localize" is the verb a
 * user performs, `localization` is the category the reuse-rate report groups
 * by, and the two should be free to diverge.
 */
export const COPY_REASON_TO_REUSE_TYPE = {
  localize: "localization",
  repurpose: "repurposing",
} as const;

export type CopyReason = keyof typeof COPY_REASON_TO_REUSE_TYPE;
export type CopyReuseType = (typeof COPY_REASON_TO_REUSE_TYPE)[CopyReason];

export const COPY_REASONS = Object.keys(COPY_REASON_TO_REUSE_TYPE) as CopyReason[];

export function isCopyReason(v: unknown): v is CopyReason {
  return typeof v === "string" && Object.hasOwn(COPY_REASON_TO_REUSE_TYPE, v);
}

/**
 * Every refusal this service can produce, as a stable code the route maps onto
 * an HTTP status. Same shape as BinderValidationError in documentBinder.ts.
 */
export type CopyErrorCode =
  | "invalid_reason"
  | "invalid_title"
  | "not_found"
  | "forbidden"
  | "view_only_role"
  | "content_type_not_permitted";

export class DocumentCopyError extends Error {
  constructor(public readonly code: CopyErrorCode, message?: string) {
    super(message ?? code);
    this.name = "DocumentCopyError";
  }
}

export interface CopyDocumentInput {
  sourceDocumentId: number;
  reason: CopyReason;
  /** Defaults to `Copy of <source title>`. */
  title?: string;
}

export interface CopyDocumentResult {
  documentId: number;
  documentNumber: string;
  versionId: number;
  sourceDocumentId: number;
  reuseType: CopyReuseType;
}

/**
 * Parse a version's data_json into a plain object.
 *
 * A malformed or non-object payload yields `{}` rather than throwing: the copy
 * of a document whose data is corrupt should still be creatable (the author can
 * fill the fields in), and failing the whole request would leave the user with
 * no way forward at all.
 */
function parseDataJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* fall through */ }
  return {};
}

/**
 * Copy `sourceDocumentId` into a new document and record the source->copy
 * relationship in content_reuse_metrics.
 *
 * Authorization is the SAME sequence a fresh creation goes through, because
 * that is what this is:
 *
 *   1. not a view-only role  (CMS-132 — view-only roles browse but never author)
 *   2. canRead on the SOURCE (brand/division DAC, not merely a role check —
 *      you may only copy what you may open)
 *   3. content-type scope on BOTH axes (the document type's content_type_flag
 *      and the object type's), exactly as POST /api/documents checks them.
 *
 * Step 3 matters more than it looks: without it, copy would be a way to author
 * a non-promotional document that the caller is not scoped to create, simply
 * because they happen to be able to read one.
 */
export async function copyDocumentWithReason(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: CopyDocumentInput,
): Promise<CopyDocumentResult> {
  if (!isCopyReason(input.reason)) {
    throw new DocumentCopyError(
      "invalid_reason",
      `reason must be one of: ${COPY_REASONS.join(", ")}`,
    );
  }
  if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim())) {
    throw new DocumentCopyError("invalid_title", "title must be a non-empty string");
  }

  const tdb: TenantDb = getTenantDb(rawDb, tenantId);

  // 1. Authoring gate.
  const creatorRoleIds = await getUserRoleIds(tdb, userId);
  if (await isViewOnlyRole(tdb, creatorRoleIds)) {
    throw new DocumentCopyError("view_only_role");
  }

  // The tenantDb wrapper injects `tenant_id = ?`, so a document belonging to
  // another tenant is simply not found here — cross-tenant copy is refused by
  // the same mechanism that scopes every other query in this codebase.
  const source = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [
    input.sourceDocumentId,
  ]);
  if (!source) throw new DocumentCopyError("not_found");

  // 2. Read gate on the source.
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, source, userId))) {
    throw new DocumentCopyError("forbidden");
  }

  // 3. Content-type scope, on both axes.
  //
  // Judgment call: this does NOT re-check object_type_document_types (the
  // admin-configured list of document types each content type may be paired
  // with) the way POST /api/documents does. That pairing was validated when the
  // SOURCE was created, and the copy inherits it rather than choosing it. If an
  // admin later unlinks the pair, re-validating here would make historical
  // documents silently uncopyable — a worse outcome than carrying forward a
  // pairing the source already legitimately holds. The content-type SCOPE check
  // is kept, because it is about the CALLER's permissions, which the source
  // document says nothing about.
  const objectType = await tdb.get<{ content_type_flag: string | null }>(
    "SELECT content_type_flag FROM object_types WHERE id = ?",
    [source.object_type_id],
  );
  const objectFlag = objectType?.content_type_flag ?? null;
  const derivedContentType: "promotional" | "non_promotional" =
    source.content_type === "non_promotional" ? "non_promotional" : "promotional";
  const creatorScope = await getContentTypeScopeForUser(tdb, userId);
  if (creatorScope !== null) {
    if (!creatorScope.includes(derivedContentType)
        || (objectFlag !== null && !creatorScope.includes(objectFlag))) {
      throw new DocumentCopyError("content_type_not_permitted");
    }
  }

  // The source's field data, read from its CURRENT version.
  const sourceVersion = source.current_version_id
    ? await tdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?",
        [source.current_version_id],
      )
    : null;
  const sourceData = parseDataJson(sourceVersion?.data_json);

  const newTitle = input.title?.trim() || `Copy of ${source.title}`;

  // The real engine — never a hand-rolled INSERT. Note the absence of
  // lifecycleId: createDocument resolves the object type's current default
  // workflow, so a copy made long after the source enters today's workflow
  // rather than inheriting a retired one.
  const created = await createDocument(rawDb, tenantId, userId, {
    document_type_id: null,
    objectTypeId: source.object_type_id,
    title: newTitle,
    data: { ...sourceData },
  });

  // Metadata that lives on `documents` rather than in data_json, and that
  // createDocument does not accept as input. Mirrors what POST /api/documents
  // writes immediately after its own createDocument call.
  //
  // `priority` (migration 051) is carried by subselect rather than through
  // DocumentRow, which does not declare it — widening that shared interface for
  // one column here would touch every consumer of it.
  await tdb.run(
    `UPDATE documents
        SET document_type_id = ?, content_type = ?, division_id = ?,
            priority = (SELECT priority FROM documents WHERE id = ?)
      WHERE id = ?`,
    [
      source.document_type_id, derivedContentType, source.division_id,
      source.id, created.documentId,
    ],
  );

  // Method of Delivery is a join table, so it is copied row by row.
  await tdb.run(
    `INSERT INTO document_methods_of_delivery (document_id, method_id)
     SELECT ?, method_id FROM document_methods_of_delivery WHERE document_id = ?
     ON CONFLICT (document_id, method_id) DO NOTHING`,
    [created.documentId, source.id],
  );

  // The point of the feature: the durable source -> copy record, carrying WHY.
  const reuseType = COPY_REASON_TO_REUSE_TYPE[input.reason];
  await tdb.run(
    `INSERT INTO content_reuse_metrics (source_document_id, derived_document_id, reuse_type)
     VALUES (?, ?, ?)
     ON CONFLICT (source_document_id, derived_document_id) DO UPDATE SET
       reuse_type = excluded.reuse_type`,
    [source.id, created.documentId, reuseType],
  );

  return {
    documentId: created.documentId,
    documentNumber: created.documentNumber,
    versionId: created.versionId,
    sourceDocumentId: source.id,
    reuseType,
  };
}

export interface CopyOfRow {
  id: number;
  document_number: string;
  title: string;
  reuse_type: string;
  created_at: string;
}

/**
 * The copies made FROM a document, for the source document's detail page.
 *
 * Deliberately does not apply canRead to the results: this is a provenance
 * listing on a document the caller has already opened, and the same visibility
 * question is answered when they click through. Callers that surface this to a
 * user filter it themselves — see routes/documents.ts.
 */
export async function listCopiesOf(
  tdb: TenantDb,
  sourceDocumentId: number,
): Promise<CopyOfRow[]> {
  return tdb.all<CopyOfRow>(
    `SELECT d.id, d.document_number, d.title, m.reuse_type, m.created_at
       FROM content_reuse_metrics m
       JOIN documents d ON d.id = m.derived_document_id
      WHERE m.source_document_id = ?
      ORDER BY m.created_at DESC, d.id DESC`,
    [sourceDocumentId],
  );
}
