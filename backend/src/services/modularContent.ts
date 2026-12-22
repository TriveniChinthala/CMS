/**
 * Modular Content, full — Roadmap #97.
 *
 * "Module assembly, independent module approval, cross-document module reuse."
 *
 * ---------------------------------------------------------------------------
 * This is a LAYER ON services/textAssets.ts, not a second library
 * ---------------------------------------------------------------------------
 * Two of the roadmap line's three phrases were already shipped by Roadmap #27
 * (migration 073), and this module reuses them rather than reimplementing them:
 *
 *   * INDEPENDENT APPROVAL is `transitionTextAsset`'s lifecycle. Nothing here
 *     approves, rejects or withdraws anything — assembly asks whether a module
 *     is approved and refuses when it is not.
 *
 *   * CROSS-DOCUMENT REUSE is `recordTextAssetUsage` and its append-only log.
 *     Every assembly writes one, which is what keeps the reuse rate correct now
 *     that modules can be assembled as well as pasted.
 *
 * What is new here is ASSEMBLY: a document COMPOSED OF an ordered list of
 * modules. See pg-migrations/089_modular_content.sql for why that needs its own
 * table and cannot live in the usage log.
 *
 * ---------------------------------------------------------------------------
 * The approved-only gate is NOT re-implemented
 * ---------------------------------------------------------------------------
 * `assembleDocument` does not check `approval_status` itself. It calls
 * `recordTextAssetUsage`, which already refuses anything that is not approved
 * and has done since 073 — "a snippet that has not cleared review has no
 * business appearing in material, and allowing it would make 'pre-approved' a
 * claim the system does not back". Writing a second check here would be a
 * second thing to keep in step, and the two would eventually disagree.
 *
 * ---------------------------------------------------------------------------
 * A module WITHDRAWN AFTER assembly is FLAGGED, never silently removed
 * ---------------------------------------------------------------------------
 * The decision the roadmap line leaves open. Removal is wrong: a document that
 * has already been reviewed, approved and possibly distributed must not change
 * its content because a librarian retired a snippet months later — that would
 * alter approved material with no transition, no signature and no audit entry,
 * which in an MLR system is the most serious thing this feature could do.
 *
 * So the composition is left exactly as it is, and `listDocumentModules`
 * reports each module's CURRENT library status alongside it, with
 * `needs_attention` set when that status is no longer 'approved'.
 * `listDocumentsAffectedByModule` answers the other direction — "this module
 * was just withdrawn; which documents carry it?" — which is what makes a
 * withdrawal actionable instead of merely recorded.
 *
 * ---------------------------------------------------------------------------
 * A `claim_block` MODULE LINKS ITS CLAIM TO THE DOCUMENT (migration 093)
 * ---------------------------------------------------------------------------
 * Assembly used to write `document_modules` and nothing else. services/
 * fairBalance.ts reads `document_claims` and nothing else. The gap between
 * those two sentences was a document assembled entirely from `claim_block`
 * modules carrying efficacy claims that Fair Balance could not see — so the
 * validator that enforces PhRMA Code §6 / 21 CFR 202.1(e) was bypassable by
 * choosing the newer authoring surface.
 *
 * `reconcileModuleClaimLinks` closes that: after every assembly, the
 * `document_claims` rows marked `linked_via = 'module'` are exactly the claims
 * named by the document's current `claim_block` modules. Rows a human created
 * (`linked_via = 'manual'`) are never read, written or deleted here — see the
 * migration for why 'manual' wins when a claim is both hand-linked and
 * module-carried.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { withTransaction } from "../db/pg/index.js";
import { writeAudit } from "./audit.js";
import {
  recordTextAssetUsage,
  type TextAssetStatus,
  type TextAssetType,
} from "./textAssets.js";

export interface DocumentModuleRow {
  id: number;
  document_id: number;
  text_asset_id: number;
  order_index: number;
  usage_id: number | null;
  added_by: number;
  added_at: string;
  /** From the library row — the module's own identity. */
  name: string;
  asset_type: TextAssetType;
  content: string;
  module_payload: Record<string, unknown>;
  /** The module's CURRENT status in the library, which may have moved on. */
  module_status: TextAssetStatus;
  withdrawn_reason: string | null;
  /**
   * The library row's current version, and the version that superseded it if
   * one has (migration 094). `superseded_by_id` non-null means this document is
   * assembled from copy that is no longer the latest — which is legitimate, and
   * is why assembly validation reports it as a WARNING rather than an error.
   */
  version: number;
  superseded_by_id: number | null;
  /** The module's own scoping, for assembly validation's consistency checks. */
  brand_id: number | null;
  country_code: string | null;
  language_code: string;
  /**
   * True when the module is no longer approved. The composition is left alone;
   * this is the flag that makes the drift visible. See the header.
   */
  needs_attention: boolean;
}

export type ModularContentErrorCode =
  | "document_not_found"
  | "module_not_found"
  | "duplicate_position"
  | "too_many_modules"
  | "invalid_module_list"
  | "invalid_payload";

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export class ModularContentError extends Error {
  constructor(public readonly code: ModularContentErrorCode, message?: string) {
    super(message ?? code);
    this.name = "ModularContentError";
  }
}

/** Mirrors MAX_AGENDA_DOCUMENTS / MAX_EVENT_DOCUMENTS — the same order of list. */
export const MAX_DOCUMENT_MODULES = 200;

// ---------------------------------------------------------------------------
// Reading a composition
// ---------------------------------------------------------------------------

const MODULE_SELECT = `
  SELECT dm.id, dm.document_id, dm.text_asset_id, dm.order_index, dm.usage_id,
         dm.added_by, dm.added_at,
         t.name, t.asset_type, t.content, t.module_payload,
         t.approval_status AS module_status, t.withdrawn_reason,
         t.version, t.superseded_by_id, t.brand_id, t.country_code, t.language_code
    FROM document_modules dm
    JOIN text_assets t ON t.id = dm.text_asset_id
`;

interface RawModuleRow extends Omit<DocumentModuleRow, "needs_attention"> {}

function decorate(rows: RawModuleRow[]): DocumentModuleRow[] {
  return rows.map((r) => ({
    ...r,
    module_payload: asRecord(r.module_payload),
    needs_attention: r.module_status !== "approved",
  }));
}

/**
 * The document's composition, in order, with each module's CURRENT library
 * status attached.
 *
 * Deliberately returns withdrawn modules rather than filtering them out. The
 * composition is a record of what the document IS; hiding a module because the
 * library moved on would make the document render differently from what was
 * approved without anybody having decided that.
 */
export async function listDocumentModules(
  tdb: TenantDb,
  documentId: number,
): Promise<DocumentModuleRow[]> {
  const rows = await tdb.all<RawModuleRow>(
    `${MODULE_SELECT} WHERE dm.document_id = ? ORDER BY dm.order_index ASC, dm.id ASC`,
    [documentId],
  );
  return decorate(rows);
}

/**
 * "This module was just withdrawn — which documents carry it?"
 *
 * The direction text_asset_usages cannot answer: that log records that a use
 * HAPPENED, including uses since removed. This asks what is composed of the
 * module RIGHT NOW, which is the question a withdrawal makes urgent.
 */
export async function listDocumentsAffectedByModule(
  tdb: TenantDb,
  textAssetId: number,
): Promise<Array<{ document_id: number; document_number: string; title: string; positions: number }>> {
  return tdb.all(
    `SELECT dm.document_id,
            (SELECT d.document_number FROM documents d WHERE d.id = dm.document_id) AS document_number,
            (SELECT d.title FROM documents d WHERE d.id = dm.document_id) AS title,
            COUNT(*) AS positions
       FROM document_modules dm
      WHERE dm.text_asset_id = ?
      GROUP BY dm.document_id
      ORDER BY dm.document_id ASC`,
    [textAssetId],
  );
}

/** Every module currently assembled into a document that is no longer approved. */
export async function listDriftedModules(
  tdb: TenantDb,
): Promise<Array<{ document_id: number; text_asset_id: number; name: string; module_status: string }>> {
  return tdb.all(
    `SELECT dm.document_id, dm.text_asset_id, t.name, t.approval_status AS module_status
       FROM document_modules dm
       JOIN text_assets t ON t.id = dm.text_asset_id
      WHERE t.approval_status <> 'approved'
      ORDER BY dm.document_id ASC, dm.order_index ASC`,
  );
}

// ---------------------------------------------------------------------------
// claim_block modules -> document_claims (migration 093)
// ---------------------------------------------------------------------------

/**
 * Make `document_claims` agree with the document's current `claim_block`
 * modules.
 *
 * ONE RECONCILIATION PASS, not three code paths. assembleDocument replaces the
 * whole composition on every call — add, remove and reorder all arrive here as
 * "here is the list now" — so special-casing add-vs-remove-vs-reorder would be
 * three ways to compute the same set, and the one that got it wrong would be
 * the one nobody exercised. Diffing the desired set against the stored set is
 * the same shape as the assembly it follows, and is idempotent for the same
 * reason.
 *
 * MUST run inside assembleDocument's transaction, on its tenant-scoped handle:
 * a document whose composition says one thing while its claim links say another
 * is precisely the state Fair Balance would read wrongly.
 *
 * `linked_via = 'manual'` rows are untouchable. They are not inserted over, not
 * downgraded and not deleted — a person linking a claim in the claims tab is an
 * act the assembler has no authority to revoke, and a claim that is both
 * hand-linked and module-carried keeps its single row as 'manual'. That is why
 * the insert is guarded by the existing-row lookup rather than written as an
 * upsert on document_claims_document_id_claim_id_key: DO NOTHING would be
 * correct, but DO UPDATE would eventually be written by someone reading this as
 * an ordinary upsert, and that would silently hand the reconciler the power to
 * delete a reviewer's link.
 */
async function reconcileModuleClaimLinks(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<void> {
  // The claims the CURRENT composition carries. Read back from
  // document_modules rather than from the caller's moduleIds so that this
  // reflects what was actually written, and so a module that is not a
  // claim_block (or whose payload predates validation) simply contributes
  // nothing.
  //
  // module_payload is read as a whole value and unpacked in JS rather than with
  // a `->>` operator: every query on this handle goes through tenantDb's
  // node-sql-parser rewrite, and this codebase already documents (see
  // document_saved_searches in db/pg/tenantDb.ts) that jsonb operators and
  // casts are the constructs that rewrite cannot take.
  const assembled = await tdb.all<{ asset_type: string; module_payload: unknown }>(
    `SELECT t.asset_type, t.module_payload
       FROM document_modules dm
       JOIN text_assets t ON t.id = dm.text_asset_id
      WHERE dm.document_id = ?`,
    [documentId],
  );

  const desired = new Set<number>();
  for (const row of assembled) {
    if (row.asset_type !== "claim_block") continue;
    const claimId = Number(asRecord(row.module_payload).claim_id);
    if (Number.isInteger(claimId) && claimId > 0) desired.add(claimId);
  }

  const existing = await tdb.all<{ claim_id: number; linked_via: string }>(
    "SELECT claim_id, linked_via FROM document_claims WHERE document_id = ?",
    [documentId],
  );
  const linkedAlready = new Set(existing.map((r) => r.claim_id));

  // Add: a claim a module now carries that the document does not link at all.
  for (const claimId of desired) {
    if (linkedAlready.has(claimId)) continue;
    await tdb.run(
      "INSERT INTO document_claims (document_id, claim_id, added_by, linked_via) VALUES (?, ?, ?, 'module')",
      [documentId, claimId, userId],
    );
  }

  // Remove: a row this reconciler created for a module that is no longer in the
  // composition. `linked_via = 'module'` is the whole safety of this statement.
  for (const row of existing) {
    if (row.linked_via !== "module") continue;
    if (desired.has(row.claim_id)) continue;
    await tdb.run(
      "DELETE FROM document_claims WHERE document_id = ? AND claim_id = ? AND linked_via = 'module'",
      [documentId, row.claim_id],
    );
  }
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export interface AssembleInput {
  /** Module ids in the order they should appear. Duplicates are allowed. */
  moduleIds: number[];
}

/**
 * Replace a document's composition with `moduleIds`, in that order.
 *
 * WHY REPLACE RATHER THAN PATCH. The builder's every action — add, remove,
 * reorder — is "here is the list now". A per-position API (insert at 3, move 2
 * to 5) would need the client and the server to agree on indices that the other
 * may already have changed, which is the classic source of a silently scrambled
 * order. Sending the whole list makes the operation idempotent and the order
 * unambiguous.
 *
 * ONE TRANSACTION. Half a composition is not a state anybody should be able to
 * read, and the intermediate renumbering while reordering is exactly the moment
 * a concurrent render would see nonsense.
 *
 * NOT-APPROVED MODULES ARE REFUSED — by recordTextAssetUsage, not by a check
 * here. See the header.
 *
 * EVERY ASSEMBLY RECONCILES document_claims. A `claim_block` module carries an
 * approved claim, and a claim carried into a document is linked to it — see
 * `reconcileModuleClaimLinks` and migration 093 for why that has to happen here
 * rather than being inferred by each reader of document_claims.
 *
 * A REASSEMBLY WRITES NEW USAGE ROWS. That is correct and is the behaviour
 * 073's log was designed for: reordering an email is a new act of using those
 * modules, and the log counts uses, not documents. Callers wanting the narrower
 * number take COUNT(DISTINCT document_id), exactly as that migration says.
 */
export async function assembleDocument(
  rawDb: Db,
  tenantId: number,
  documentId: number,
  userId: number,
  input: AssembleInput,
): Promise<DocumentModuleRow[]> {
  const moduleIds = Array.isArray(input.moduleIds) ? input.moduleIds : null;
  if (moduleIds === null) {
    throw new ModularContentError("invalid_module_list", "moduleIds must be an array.");
  }
  if (moduleIds.length > MAX_DOCUMENT_MODULES) {
    throw new ModularContentError(
      "too_many_modules",
      `A document may be assembled from at most ${MAX_DOCUMENT_MODULES} modules.`,
    );
  }
  for (const id of moduleIds) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new ModularContentError("invalid_module_list", "moduleIds must be positive integers.");
    }
  }

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, tenantId);

    const doc = await tdb.get<{ id: number }>("SELECT id FROM documents WHERE id = ?", [documentId]);
    if (!doc) throw new ModularContentError("document_not_found");

    // The old composition goes; the usage ROWS it produced stay. usage_id is
    // ON DELETE SET NULL precisely so this delete cannot take history with it.
    await tdb.run("DELETE FROM document_modules WHERE document_id = ?", [documentId]);

    for (const [index, moduleId] of moduleIds.entries()) {
      // The approved-only gate and the "module exists" check both live in
      // recordTextAssetUsage. It throws TextAssetValidationError /
      // TextAssetConflictError, which routes/admin/text-assets.ts already maps
      // to 404/400/409 — so the failure a caller sees for assembling a
      // withdrawn module is the same one they see for pasting it.
      const usage = await recordTextAssetUsage(
        tdb,
        { textAssetId: moduleId, documentId, usageContext: `module:${index}` },
        userId,
      );
      await tdb.run(
        `INSERT INTO document_modules (document_id, text_asset_id, order_index, usage_id, added_by)
         VALUES (?, ?, ?, ?, ?)`,
        [documentId, moduleId, index, usage.id, userId],
      );
    }

    // In the SAME transaction as the composition it describes. A document whose
    // modules and whose claim links disagree — even briefly — is exactly the
    // state Fair Balance would read wrongly. See migration 093.
    await reconcileModuleClaimLinks(tdb, documentId, userId);
  });

  return listDocumentModules(getTenantDb(rawDb, tenantId), documentId);
}

/**
 * Append one module to the end of a document's composition.
 *
 * A convenience over assembleDocument for the common "add this to the email"
 * action, and NOT a second code path: it reads the current list and re-sends it
 * with one more id, so the ordering, the transaction and the approved-only gate
 * are the same ones.
 */
export async function appendModule(
  rawDb: Db,
  tenantId: number,
  documentId: number,
  userId: number,
  moduleId: number,
): Promise<DocumentModuleRow[]> {
  const current = await listDocumentModules(getTenantDb(rawDb, tenantId), documentId);
  return assembleDocument(rawDb, tenantId, documentId, userId, {
    moduleIds: [...current.map((m) => m.text_asset_id), moduleId],
  });
}

/**
 * Remove the module at `orderIndex`.
 *
 * By POSITION, not by module id: the same module can legitimately appear twice
 * in one document, so "remove module 7" is ambiguous and would delete the wrong
 * block half the time.
 */
export async function removeModuleAt(
  rawDb: Db,
  tenantId: number,
  documentId: number,
  userId: number,
  orderIndex: number,
): Promise<DocumentModuleRow[]> {
  const current = await listDocumentModules(getTenantDb(rawDb, tenantId), documentId);
  if (!Number.isInteger(orderIndex) || orderIndex < 0 || orderIndex >= current.length) {
    throw new ModularContentError("module_not_found", `No module at position ${orderIndex}.`);
  }
  const next = current
    .filter((_, i) => i !== orderIndex)
    .map((m) => m.text_asset_id);
  return assembleDocument(rawDb, tenantId, documentId, userId, { moduleIds: next });
}

// ---------------------------------------------------------------------------
// Moving assemblies onto a new module version (migration 094)
// ---------------------------------------------------------------------------

export interface PushToAssembliesResult {
  /** How many DOCUMENTS were re-assembled. */
  updated: number;
  /** Their ids, in ascending order. */
  documents: number[];
  /**
   * Documents that carry the old version but were NOT moved, because the
   * caller did not include them in `documentIds`. In practice: documents the
   * pusher may not edit, or that are locked by their own approval. Reported
   * rather than silently omitted — "pushed to 3 of 7" is a materially
   * different outcome from "pushed to 3", and the difference is a compliance
   * fact about the four that still carry the old copy.
   */
  skipped: number[];
}

export interface PushToAssembliesOptions {
  /**
   * Restrict the push to these documents.
   *
   * THIS IS THE AUTHORIZATION SEAM, and it is why this option exists at all.
   * `assembleDocument` carries no permission check — routes/document-modules.ts
   * gates every composition write through `canModifyDocumentClaims`, which is
   * what makes an approved document's composition unrewritable without a minor
   * amendment. A push that looped over every affected document would walk
   * straight past that gate and rewrite the copy inside material that is
   * approved and possibly already distributed.
   *
   * So the SERVICE does not decide who may be moved. The caller resolves the
   * permitted set with the same gate the per-document routes use and passes it
   * here; omitting the option moves everything, which is correct only for a
   * caller that has already established it may (a test, or a system path).
   */
  documentIds?: number[];
}

/**
 * Replace every assembled occurrence of `oldVersionId` with `newVersionId`.
 *
 * WHY THIS IS A DELIBERATE, SEPARATE ACT. Minting a version changes no
 * document — that is the whole point of a version being its own row. This is
 * the step where somebody decides that documents SHOULD move, having been shown
 * how many. It is not automatic and must never become automatic: silently
 * swapping the copy inside material that has already been reviewed is the
 * failure mode 089's header calls the most serious thing this feature could do.
 *
 * WHY IT RE-ASSEMBLES RATHER THAN UPDATING document_modules IN PLACE.
 * `UPDATE document_modules SET text_asset_id = ?` is one statement and is
 * wrong. It would skip `recordTextAssetUsage` (so the reuse log would lose
 * every one of these uses), and — since migration 093 — it would skip
 * `reconcileModuleClaimLinks`, so a claim_block module whose new version names
 * a different claim would leave document_claims describing the OLD claim. Fair
 * Balance would then validate the document against claims it no longer
 * carries, which is the exact class of bug 093 exists to close. Going back
 * through assembleDocument means this path inherits every invariant that one
 * already maintains, for free and permanently.
 *
 * THE NEW VERSION MUST BE APPROVED, and that is checked ONCE up front rather
 * than being discovered on the first document. recordTextAssetUsage would
 * refuse it anyway, but only after the loop had already committed the
 * re-assembly of any earlier documents — a partial push with no record of
 * where it stopped.
 *
 * Each document is its own transaction (assembleDocument opens one). A failure
 * part-way therefore leaves earlier documents moved and later ones not, which
 * is why the result reports exactly which documents were touched.
 */
export async function pushToAssemblies(
  rawDb: Db,
  tenantId: number,
  oldVersionId: number,
  newVersionId: number,
  userId: number,
  opts: PushToAssembliesOptions = {},
): Promise<PushToAssembliesResult> {
  const tdb = getTenantDb(rawDb, tenantId);

  if (oldVersionId === newVersionId) {
    throw new ModularContentError(
      "invalid_module_list", "The target version is the version already assembled.",
    );
  }

  const from = await tdb.get<{ id: number; root_asset_id: number | null; name: string }>(
    "SELECT id, root_asset_id, name FROM text_assets WHERE id = ?", [oldVersionId],
  );
  if (!from) throw new ModularContentError("module_not_found", "Source module version not found.");

  const to = await tdb.get<{
    id: number; root_asset_id: number | null; name: string;
    approval_status: string; version: number;
  }>(
    "SELECT id, root_asset_id, name, approval_status, version FROM text_assets WHERE id = ?",
    [newVersionId],
  );
  if (!to) throw new ModularContentError("module_not_found", "Target module version not found.");

  // SAME FAMILY ONLY. Without this, "push to assemblies" would be a general
  // find-and-replace that could swap any approved module for any other across
  // every document carrying it — a content substitution wearing the clothes of
  // a version bump, and one that no document's own audit trail would explain.
  if ((from.root_asset_id ?? from.id) !== (to.root_asset_id ?? to.id)) {
    throw new ModularContentError(
      "invalid_module_list",
      "The target version belongs to a different module. Only versions of the same module can be pushed.",
    );
  }

  if (to.approval_status !== "approved") {
    throw new ModularContentError(
      "invalid_module_list",
      `Version ${to.version} is ${to.approval_status} and cannot be assembled into documents until it is approved.`,
    );
  }

  const affected = await listDocumentsAffectedByModule(tdb, oldVersionId);
  const allowed = opts.documentIds === undefined ? null : new Set(opts.documentIds.map(Number));
  const documents: number[] = [];
  const skipped: number[] = [];

  for (const row of affected) {
    const documentId = Number(row.document_id);
    if (allowed !== null && !allowed.has(documentId)) {
      skipped.push(documentId);
      continue;
    }
    const current = await listDocumentModules(tdb, documentId);
    const before = current.map((m) => m.text_asset_id);
    const after = before.map((id) => (id === oldVersionId ? newVersionId : id));

    await assembleDocument(rawDb, tenantId, documentId, userId, { moduleIds: after });
    documents.push(documentId);

    // One entry per DOCUMENT, against the document, because that is where
    // somebody auditing this piece of material will look for the reason its
    // copy changed.
    await writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      tenantId,
      module: "content",
      source: "ui",
      action: "module_version_pushed_to_assemblies",
      targetType: "document",
      targetId: documentId,
      entityType: "document",
      entityId: documentId,
      entityLabel: row.title,
      before: { module_ids: before },
      after: {
        module_ids: after,
        module_name: to.name,
        from_text_asset_id: oldVersionId,
        to_text_asset_id: newVersionId,
        to_version: to.version,
        positions_replaced: Number(row.positions),
      },
    });
  }

  return { updated: documents.length, documents, skipped };
}

/** Move the module at `from` to `to`, keeping everything else in order. */
export async function moveModule(
  rawDb: Db,
  tenantId: number,
  documentId: number,
  userId: number,
  from: number,
  to: number,
): Promise<DocumentModuleRow[]> {
  const current = await listDocumentModules(getTenantDb(rawDb, tenantId), documentId);
  const ids = current.map((m) => m.text_asset_id);
  const valid = (n: number) => Number.isInteger(n) && n >= 0 && n < ids.length;
  if (!valid(from) || !valid(to)) {
    throw new ModularContentError("module_not_found", "from and to must be existing positions.");
  }
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved!);
  return assembleDocument(rawDb, tenantId, documentId, userId, { moduleIds: ids });
}
