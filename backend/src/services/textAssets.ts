// ---------------------------------------------------------------------------
// Reusable Text Assets (Roadmap #27) — a pre-approved snippet library for the
// copy that is NOT a claim: headlines, standing copy blocks, calls to action,
// boilerplate.
//
// The lifecycle here intentionally mirrors the Claims Library's
// (routes/admin/claims.ts): same statuses, same legal moves, same
// re-authentication on the deciding transitions. Two approvable libraries
// behaving differently would be a usability defect and, in a regulated system,
// a training one.
//
// See pg-migrations/073_text_assets.sql for why this is a separate table from
// `claims` and why usage tracking is an append-only event log rather than a
// counter column.
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountrySql, sameCountry } from "../lib/countryCodes.js";
import { ClaimLibraryValidationError, assertClaimScope } from "./claimLibrary.js";

export class TextAssetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TextAssetValidationError";
  }
}

/** Raised when a state change is illegal for the row's current status —
 *  callers turn this into a 409, matching claims.ts's "Cannot approve claim in
 *  X status". */
export class TextAssetConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TextAssetConflictError";
  }
}

// ---------------------------------------------------------------------------
// Module types (Roadmap #97, migration 089)
//
// The first four are the original plain-copy types from Roadmap #27. `image`
// and `claim_block` were added when this library became the MODULE library that
// Modular Content assembles documents from — see
// pg-migrations/089_modular_content.sql for why the library was widened rather
// than a parallel `modules` table created.
//
// The split matters to callers: STRUCTURED_MODULE_TYPES are the two that carry
// a module_payload, and the other four must not.
// ---------------------------------------------------------------------------
export const TEXT_ASSET_TYPES = [
  "headline", "copy_block", "cta", "boilerplate", "image", "claim_block",
] as const;
export type TextAssetType = (typeof TEXT_ASSET_TYPES)[number];

/** The module types whose meaning is not fully carried by `content`. */
export const STRUCTURED_MODULE_TYPES = ["image", "claim_block", "cta"] as const;
export type StructuredModuleType = (typeof STRUCTURED_MODULE_TYPES)[number];

export function isStructuredModuleType(t: string): t is StructuredModuleType {
  return (STRUCTURED_MODULE_TYPES as readonly string[]).includes(t);
}

export type TextAssetStatus = "draft" | "under_review" | "approved" | "withdrawn";

export interface TextAsset {
  id: number;
  name: string;
  asset_type: TextAssetType;
  content: string;
  approval_status: TextAssetStatus;
  approved_at: string | null;
  approved_by: number | null;
  withdrawn_at: string | null;
  withdrawn_by: number | null;
  withdrawn_reason: string | null;
  brand_id: number | null;
  molecule_id: number | null;
  /**
   * The structured part of a richer module (Roadmap #97). `{}` for the four
   * plain-copy types, which is what every pre-089 row has. `content` keeps its
   * meaning for every type: what a human reads and what a reviewer approved.
   */
  module_payload: Record<string, unknown>;
  /**
   * Versioning (migration 094). A version is a separate ROW, so an assembled
   * document never changes because the library moved on.
   *
   * `root_asset_id` NULL means this row IS the root (version 1) of its family —
   * see the migration for why this deliberately differs from `assets`, and why
   * the resolution is always `root_asset_id ?? id`.
   * `superseded_by_id` NULL means this row is the current tip of its line.
   */
  version: number;
  root_asset_id: number | null;
  superseded_by_id: number | null;
  version_notes: string | null;
  /**
   * Localization (migration 095). `language_code` is what this module IS
   * written in; `country_code` NULL means GLOBAL — not scoped to one market,
   * the same "not scoped" convention `brand_id` already uses here.
   */
  language_code: string;
  country_code: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface TextAssetWithUsage extends TextAsset {
  /** Total insertion EVENTS — see the migration on why this is not a counter. */
  usage_count: number;
  /** Distinct documents the asset has been inserted into. */
  document_count: number;
}

const LIST_SELECT = `
  SELECT t.*,
         (SELECT COUNT(*) FROM text_asset_usages u WHERE u.text_asset_id = t.id) AS usage_count,
         (SELECT COUNT(DISTINCT u.document_id) FROM text_asset_usages u WHERE u.text_asset_id = t.id)
           AS document_count
    FROM text_assets t
`;

export interface ListTextAssetsFilter {
  status?: string;
  assetType?: string;
  brandId?: number | null;
  search?: string;
}

export async function listTextAssets(
  tdb: TenantDb,
  filter: ListTextAssetsFilter = {},
): Promise<TextAssetWithUsage[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) { where.push("t.approval_status = ?"); params.push(filter.status); }
  if (filter.assetType) { where.push("t.asset_type = ?"); params.push(filter.assetType); }
  if (filter.brandId != null) {
    // NULL brand means "not scoped", so it is in scope for every brand.
    where.push("(t.brand_id IS NULL OR t.brand_id = ?)");
    params.push(filter.brandId);
  }
  if (filter.search) {
    where.push("(t.name ILIKE ? OR t.content ILIKE ?)");
    params.push(`%${filter.search}%`, `%${filter.search}%`);
  }
  return tdb.all<TextAssetWithUsage>(
    `${LIST_SELECT} ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY t.created_at DESC, t.id DESC`,
    params,
  );
}

export async function getTextAsset(
  tdb: TenantDb,
  id: number,
): Promise<TextAssetWithUsage | undefined> {
  return tdb.get<TextAssetWithUsage>(`${LIST_SELECT} WHERE t.id = ?`, [id]);
}

export interface CreateTextAssetInput {
  name: string;
  assetType: string;
  content: string;
  brandId?: number | null;
  moleculeId?: number | null;
  /** Required for `image` and `claim_block`; refused for the other four. */
  modulePayload?: unknown;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * Validate a module's structured payload against its asset_type.
 *
 * Lives HERE rather than in services/modularContent.ts because it validates a
 * `text_assets` column, and because putting it there would make the two modules
 * import each other. It throws the EXISTING error classes so
 * routes/admin/text-assets.ts's mapping keeps working unchanged: a caller gets
 * the same 400 it already gets for a bad asset_type.
 *
 * The four plain-copy types must carry NO payload. Silently ignoring one would
 * let an author believe they had configured something that nothing reads.
 */
export async function validateModulePayload(
  tdb: TenantDb,
  assetType: string,
  rawPayload: unknown,
): Promise<Record<string, unknown>> {
  const payload = asRecord(rawPayload);

  if (assetType === "image") {
    const src = typeof payload.src === "string" ? payload.src.trim() : "";
    // An absolute http(s) URL, not a file path and not a relative one. A module
    // is rendered into material that LEAVES this system — an email reaches a
    // mail client that fetches the image itself, from wherever it is hosted —
    // so a path that only resolves inside the app would render as a broken
    // image in the one place it matters.
    if (!/^https?:\/\/\S+$/i.test(src)) {
      throw new TextAssetValidationError(
        "An image module needs module_payload.src as an absolute http(s) URL.",
      );
    }
    const out: Record<string, unknown> = { src };
    if (typeof payload.alt === "string" && payload.alt.trim()) out.alt = payload.alt.trim();
    if (payload.width != null) {
      const width = Number(payload.width);
      if (!Number.isInteger(width) || width <= 0 || width > 2000) {
        throw new TextAssetValidationError(
          "An image module's module_payload.width must be a positive integer up to 2000.",
        );
      }
      out.width = width;
    }
    if (typeof payload.href === "string" && payload.href.trim()) {
      if (!/^https?:\/\/\S+$/i.test(payload.href.trim())) {
        throw new TextAssetValidationError(
          "An image module's module_payload.href must be an absolute http(s) URL.",
        );
      }
      out.href = payload.href.trim();
    }
    return out;
  }

  if (assetType === "cta") {
    // A call to action that cannot be clicked is not a call to action. The link
    // is OPTIONAL rather than required, because a CTA module is legitimately
    // reused across an email (where it links) and a print leave-piece (where
    // there is nothing to click and `content` alone is the instruction).
    //
    // The URL is part of what the reviewer approves — where a prescriber is
    // being sent is a compliance question, not a rendering detail — so it lives
    // on the module and goes through the module's own lifecycle rather than
    // being supplied per use.
    const out: Record<string, unknown> = {};
    if (typeof payload.href === "string" && payload.href.trim()) {
      if (!/^https?:\/\/\S+$/i.test(payload.href.trim())) {
        throw new TextAssetValidationError(
          "A call-to-action module's module_payload.href must be an absolute http(s) URL.",
        );
      }
      out.href = payload.href.trim();
    } else if (payload.href !== undefined && payload.href !== null && payload.href !== "") {
      throw new TextAssetValidationError(
        "A call-to-action module's module_payload.href must be an absolute http(s) URL.",
      );
    }
    return out;
  }

  if (assetType === "claim_block") {
    const claimId = Number(payload.claim_id);
    if (!Number.isInteger(claimId) || claimId <= 0) {
      throw new TextAssetValidationError("A claim-block module needs module_payload.claim_id.");
    }
    // Scoped through the wrapper, so a claim id from another tenant is simply
    // not found. The claim must also be APPROVED: a module rendering an
    // unsubstantiated assertion would launder it through a second library.
    const claim = await tdb.get<{ id: number; approval_status: string }>(
      "SELECT id, approval_status FROM claims WHERE id = ?", [claimId],
    );
    if (!claim) throw new TextAssetValidationError("Claim not found.");
    if (claim.approval_status !== "approved") {
      throw new TextAssetConflictError(
        `A claim-block module can only reference an approved claim (status: ${claim.approval_status}).`,
      );
    }
    return { claim_id: claimId };
  }

  if (Object.keys(payload).length > 0) {
    throw new TextAssetValidationError(
      `A ${assetType} module carries its text in content and takes no module_payload.`,
    );
  }
  return {};
}

function assertValidInput(input: { name: string; assetType: string; content: string }): void {
  const name = input.name.trim();
  if (!name) throw new TextAssetValidationError("name is required.");
  if (!TEXT_ASSET_TYPES.includes(input.assetType as TextAssetType)) {
    throw new TextAssetValidationError(
      `asset_type must be one of: ${TEXT_ASSET_TYPES.join(", ")}.`,
    );
  }
  if (!input.content.trim()) throw new TextAssetValidationError("content is required.");
}

type BrandMolecule = { brandId: number | null; moleculeId: number | null };

/**
 * CMS-276: brand/molecule go through the Claims Library's own scope check
 * (assertClaimScope), so both libraries refuse the same values with the same
 * messages. Text assets carry no indication. `previous` (edit): only ids being
 * set or changed are checked, so an asset stored with a bad pair stays editable.
 */
async function assertTextAssetScope(tdb: TenantDb, next: BrandMolecule, previous?: BrandMolecule): Promise<void> {
  try {
    await assertClaimScope(
      tdb,
      { ...next, indicationId: null },
      previous && { ...previous, indicationId: null },
    );
  } catch (e) {
    if (e instanceof ClaimLibraryValidationError) throw new TextAssetValidationError(e.message);
    throw e;
  }
}

/** Always creates in 'draft'. Like a claim, a text asset earns approval by
 *  going through review; there is no path that mints an approved one. */
export async function createTextAsset(
  tdb: TenantDb,
  input: CreateTextAssetInput,
  userId: number,
): Promise<number> {
  assertValidInput({ name: input.name, assetType: input.assetType, content: input.content });
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM text_assets WHERE name = ?", [input.name.trim()],
  );
  if (existing) {
    throw new TextAssetValidationError(`A text asset named "${input.name.trim()}" already exists.`);
  }
  await assertTextAssetScope(tdb, { brandId: input.brandId ?? null, moleculeId: input.moleculeId ?? null });
  const payload = await validateModulePayload(tdb, input.assetType, input.modulePayload);
  const r = await tdb.run(
    `INSERT INTO text_assets (name, asset_type, content, brand_id, molecule_id, module_payload, approval_status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)`,
    [input.name.trim(), input.assetType, input.content.trim(),
     input.brandId ?? null, input.moleculeId ?? null, JSON.stringify(payload), userId],
  );
  return Number(r.lastInsertRowid);
}

/**
 * Edit. Only while draft or under_review — an approved snippet is immutable,
 * exactly as an approved claim is (routes/admin/claims.ts PUT returns 409).
 * Editing approved copy in place would silently change what was approved
 * everywhere it has already been used.
 */
export async function updateTextAsset(
  tdb: TenantDb,
  id: number,
  input: Partial<CreateTextAssetInput>,
): Promise<void> {
  const existing = await tdb.get<TextAsset>("SELECT * FROM text_assets WHERE id = ?", [id]);
  if (!existing) throw new TextAssetValidationError("Text asset not found.");
  if (existing.approval_status !== "draft" && existing.approval_status !== "under_review") {
    throw new TextAssetConflictError(
      `Cannot edit a text asset in ${existing.approval_status} status.`,
    );
  }
  const name = input.name === undefined ? existing.name : input.name.trim();
  const assetType = input.assetType === undefined ? existing.asset_type : input.assetType;
  const content = input.content === undefined ? existing.content : input.content.trim();
  assertValidInput({ name, assetType, content });

  // A name identifies a FAMILY, not a row (migration 094), so a clash is
  // another family holding the name — not merely another row. Excluding only
  // `id` would make renaming version 3 of a family collide with its own
  // versions 1 and 2.
  const root = existing.root_asset_id ?? id;
  const clash = await tdb.get<{ id: number }>(
    `SELECT id FROM text_assets
      WHERE name = ? AND id <> ? AND (root_asset_id IS NULL OR root_asset_id <> ?)`,
    [name, root, root],
  );
  if (clash) throw new TextAssetValidationError(`A text asset named "${name}" already exists.`);

  const brandId = input.brandId === undefined ? existing.brand_id : input.brandId;
  const moleculeId = input.moleculeId === undefined ? existing.molecule_id : input.moleculeId;
  await assertTextAssetScope(
    tdb,
    { brandId, moleculeId },
    { brandId: existing.brand_id, moleculeId: existing.molecule_id },
  );

  // Revalidated against the RESOLVED type, not the supplied one: changing a
  // copy_block into an image without supplying a payload is the way this gets
  // violated, and checking only what was sent would let it through.
  const payload = await validateModulePayload(
    tdb, assetType,
    input.modulePayload === undefined ? existing.module_payload : input.modulePayload,
  );
  await tdb.run(
    `UPDATE text_assets
        SET name = ?, asset_type = ?, content = ?, brand_id = ?, molecule_id = ?,
            module_payload = ?, updated_at = NOW()
      WHERE id = ?`,
    [name, assetType, content, brandId, moleculeId,
     JSON.stringify(payload),
     id],
  );
}

/** Same legal moves as a claim's lifecycle, and the same shape as
 *  claimLibrary.ts's LOCALIZATION_TRANSITIONS. */
const TRANSITIONS: Record<string, TextAssetStatus[]> = {
  draft: ["under_review"],
  under_review: ["approved", "draft"],
  approved: ["withdrawn"],
  withdrawn: [],
};

export async function transitionTextAsset(
  tdb: TenantDb,
  id: number,
  to: TextAssetStatus,
  userId: number,
  reason?: string,
): Promise<TextAsset> {
  const asset = await tdb.get<TextAsset>("SELECT * FROM text_assets WHERE id = ?", [id]);
  if (!asset) throw new TextAssetValidationError("Text asset not found.");

  const allowed = TRANSITIONS[asset.approval_status] ?? [];
  if (!allowed.includes(to)) {
    throw new TextAssetConflictError(
      `Cannot move a text asset from ${asset.approval_status} to ${to}.`,
    );
  }
  if (to === "withdrawn" && !(reason ?? "").trim()) {
    throw new TextAssetValidationError("A reason is required to withdraw a text asset.");
  }

  if (to === "approved") {
    await tdb.run(
      `UPDATE text_assets
          SET approval_status = 'approved', approved_at = NOW(), approved_by = ?, updated_at = NOW()
        WHERE id = ? AND approval_status = 'under_review'`,
      [userId, id],
    );
  } else if (to === "withdrawn") {
    await tdb.run(
      `UPDATE text_assets
          SET approval_status = 'withdrawn', withdrawn_at = NOW(), withdrawn_by = ?,
              withdrawn_reason = ?, updated_at = NOW()
        WHERE id = ? AND approval_status = 'approved'`,
      [userId, (reason ?? "").trim(), id],
    );
  } else {
    await tdb.run(
      "UPDATE text_assets SET approval_status = ?, updated_at = NOW() WHERE id = ?",
      [to, id],
    );
  }
  return (await tdb.get<TextAsset>("SELECT * FROM text_assets WHERE id = ?", [id]))!;
}

// ---------------------------------------------------------------------------
// Versioning (migration 094)
//
// The answer to "this approved module needs to change". Editing it in place is
// refused above and stays refused; a version is a NEW ROW, so every document
// already assembled from the old one is untouched.
//
// `pushToAssemblies` — the deliberate act of moving documents onto a new
// version — is NOT here. It lives in services/modularContent.ts because it has
// to call `assembleDocument`, and this file must not import that one: the
// dependency runs one way only (modularContent layers on textAssets), and
// reversing it is what the note on validateModulePayload above is guarding
// against.
// ---------------------------------------------------------------------------

export interface CreateNewVersionInput {
  content?: string;
  modulePayload?: unknown;
  versionNotes?: string | null;
}

/**
 * Mint the next version of a module.
 *
 * ONLY FROM THE TIP OF A FAMILY, and only from a module whose review is
 * finished:
 *
 *   * A draft or under_review module is REFUSED, and points the caller at
 *     updateTextAsset. Versioning copy that has not been approved yet would
 *     leave two rows nobody ever reviewed, which is not a history — it is
 *     litter. Editing is the right move while editing is still allowed.
 *
 *   * An ALREADY-SUPERSEDED row is REFUSED. Versioning v1 when v2 exists would
 *     fork the family into two v2s, and `superseded_by_id` — a single forward
 *     pointer — cannot represent that. A line of versions is a line.
 *
 * A withdrawn module CAN be versioned: reviving retired copy with a correction
 * is a real and common act, and it is precisely the case where severing the
 * thread to the old text would lose the most.
 *
 * The new row starts in 'draft'. It has not been reviewed — nothing about
 * being descended from an approved row makes its new text approved, and a path
 * that minted an approved module would be the one hole in this library's whole
 * premise.
 *
 * The payload is revalidated through the EXISTING validateModulePayload rather
 * than copied blindly: a claim_block's claim may have been withdrawn since the
 * old version was approved, and a new version is a new act of assertion.
 */
export async function createNewVersion(
  tdb: TenantDb,
  textAssetId: number,
  userId: number,
  updates: CreateNewVersionInput = {},
): Promise<number> {
  const original = await tdb.get<TextAsset>(
    "SELECT * FROM text_assets WHERE id = ?", [textAssetId],
  );
  if (!original) throw new TextAssetValidationError("Text asset not found.");

  if (original.approval_status === "draft" || original.approval_status === "under_review") {
    throw new TextAssetConflictError(
      `A text asset in ${original.approval_status} status can still be edited directly; ` +
      "create a new version only once the current one has been approved.",
    );
  }
  if (original.superseded_by_id != null) {
    throw new TextAssetConflictError(
      `This version has already been superseded by version ${original.version + 1}. ` +
      "Create the new version from the latest one.",
    );
  }

  const content = updates.content === undefined ? original.content : updates.content.trim();
  if (!content) throw new TextAssetValidationError("content is required.");

  const payload = await validateModulePayload(
    tdb,
    original.asset_type,
    updates.modulePayload === undefined ? original.module_payload : updates.modulePayload,
  );

  // NULL root means the original IS the root, so the family id is its own id.
  // The same `root_asset_id ?? id` resolution routes/assets.ts uses.
  const rootId = original.root_asset_id ?? original.id;
  const nextVersion = original.version + 1;

  // Everything else is COPIED, deliberately: a new version of a module is the
  // same module, for the same brand and molecule, under the same name. Only
  // the text, the payload and the note are the author's to change here —
  // anything else is a different module and should be created as one.
  const inserted = await tdb.run(
    `INSERT INTO text_assets
       (name, asset_type, content, brand_id, molecule_id, module_payload,
        approval_status, created_by, version, root_asset_id, version_notes)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    [
      original.name, original.asset_type, content,
      original.brand_id, original.molecule_id, JSON.stringify(payload),
      userId, nextVersion, rootId,
      (updates.versionNotes ?? "").toString().trim() || null,
    ],
  );
  const newId = Number(inserted.lastInsertRowid);

  // The forward pointer, set on the OLD row. Guarded on superseded_by_id still
  // being NULL so that two concurrent version mints cannot both believe they
  // won — the second writes no rows, and the check below turns that into the
  // same conflict a serial caller would have seen.
  const updated = await tdb.run(
    "UPDATE text_assets SET superseded_by_id = ?, updated_at = NOW() WHERE id = ? AND superseded_by_id IS NULL",
    [newId, textAssetId],
  );
  if (updated.changes === 0) {
    throw new TextAssetConflictError(
      "This version was superseded by another version while this one was being created.",
    );
  }

  // The source moved, so every translation of it is now describing copy that
  // has been superseded. FLAG, never rewrite — see
  // flagLocalizationsForSourceUpdate. The localizations stay attached to the
  // OLD version's row, which is correct: they were made from that text, and a
  // translator needs to see what they were translating before they can decide
  // what the new version means for their market.
  await flagLocalizationsForSourceUpdate(
    tdb, textAssetId, `Source module updated to version ${nextVersion}`,
  );

  return newId;
}

/**
 * Every version of one module's family, oldest first.
 *
 * Takes ANY member of the family and resolves the root first, so a caller
 * holding version 3's id gets the same answer as one holding version 1's —
 * which matters because `document_modules` rows point at whichever version was
 * assembled, not at the root.
 */
export async function getVersionHistory(
  tdb: TenantDb,
  textAssetId: number,
): Promise<TextAsset[]> {
  const row = await tdb.get<{ id: number; root_asset_id: number | null }>(
    "SELECT id, root_asset_id FROM text_assets WHERE id = ?", [textAssetId],
  );
  if (!row) throw new TextAssetValidationError("Text asset not found.");
  const root = row.root_asset_id ?? row.id;
  return tdb.all<TextAsset>(
    `SELECT * FROM text_assets
      WHERE id = ? OR root_asset_id = ?
      ORDER BY version ASC, id ASC`,
    [root, root],
  );
}

/**
 * Hard delete, refused while the asset has been used anywhere.
 *
 * Mirrors routes/admin/reference/pi-documents.ts's pi_document_in_use answer:
 * the record of where a snippet was used is evidence about documents that may
 * well be approved and in market, and it must not vanish because someone
 * tidied the library. Withdrawing is the way to retire a used snippet.
 */
export async function deleteTextAsset(tdb: TenantDb, id: number): Promise<void> {
  const asset = await tdb.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM text_assets WHERE id = ?", [id],
  );
  if (!asset) throw new TextAssetValidationError("Text asset not found.");
  const used = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM text_asset_usages WHERE text_asset_id = ?", [id],
  );
  if ((used?.n ?? 0) > 0) {
    throw new TextAssetConflictError(
      "This text asset has been used in documents and cannot be deleted. Withdraw it instead.",
    );
  }
  // A row that later versions descend from cannot go either (migration 094).
  // Both root_asset_id and superseded_by_id are real foreign keys, so the
  // database would refuse this anyway — but as an opaque constraint violation
  // rather than as the explanation the caller needs. Deleting the ancestor of a
  // version family would also be the one way to lose the history the family
  // exists to keep.
  const descendants = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM text_assets WHERE root_asset_id = ? OR superseded_by_id = ?",
    [id, id],
  );
  if ((descendants?.n ?? 0) > 0) {
    throw new TextAssetConflictError(
      "Later versions of this text asset exist and reference it. Delete those first, or withdraw this one instead.",
    );
  }
  // Only a draft may go (CMS-276 D276-2). Once submitted, a snippet carries a
  // review record (and once approved, an approval) that must stay, the same
  // way a claim is never deleted; it is retired by withdrawal instead.
  if (asset.approval_status !== "draft") {
    throw new TextAssetConflictError(
      `A text asset in ${asset.approval_status} status cannot be deleted. Only an unused draft can be deleted; withdraw an approved one instead.`,
    );
  }
  await tdb.run("DELETE FROM text_assets WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export interface TextAssetUsage {
  id: number;
  text_asset_id: number;
  document_id: number;
  usage_context: string | null;
  used_by: number;
  used_at: string;
}

/**
 * Record that a text asset was actually inserted into a document.
 *
 * APPEND-ONLY: every call writes a new row. It is deliberately not idempotent
 * and deliberately not an upsert — see the migration header. The same snippet
 * genuinely can be used twice in one document, and collapsing that would
 * destroy the number the feature exists to produce.
 *
 * Only APPROVED text assets can be used. That is the point of the library: a
 * snippet that has not cleared review has no business appearing in material,
 * and allowing it would make "pre-approved" a claim the system does not back.
 */
export async function recordTextAssetUsage(
  tdb: TenantDb,
  input: { textAssetId: number; documentId: number; usageContext?: string | null },
  userId: number,
): Promise<TextAssetUsage> {
  const asset = await tdb.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM text_assets WHERE id = ?", [input.textAssetId],
  );
  if (!asset) throw new TextAssetValidationError("Text asset not found.");
  if (asset.approval_status !== "approved") {
    throw new TextAssetConflictError(
      `Only approved text assets can be used (status: ${asset.approval_status}).`,
    );
  }
  const doc = await tdb.get<{ id: number }>(
    "SELECT id FROM documents WHERE id = ?", [input.documentId],
  );
  if (!doc) throw new TextAssetValidationError("Document not found.");

  const r = await tdb.run(
    `INSERT INTO text_asset_usages (text_asset_id, document_id, usage_context, used_by)
     VALUES (?, ?, ?, ?)`,
    [input.textAssetId, input.documentId, input.usageContext ?? null, userId],
  );
  return (await tdb.get<TextAssetUsage>(
    "SELECT id, text_asset_id, document_id, usage_context, used_by, used_at FROM text_asset_usages WHERE id = ?",
    [Number(r.lastInsertRowid)],
  ))!;
}

export interface TextAssetUsageRow extends TextAssetUsage {
  document_number: string | null;
  document_title: string | null;
  used_by_name: string | null;
}

/** Every recorded use of one asset — the audit view behind the usage count. */
export async function listTextAssetUsages(
  tdb: TenantDb,
  textAssetId: number,
): Promise<TextAssetUsageRow[]> {
  return tdb.all<TextAssetUsageRow>(
    `SELECT u.id, u.text_asset_id, u.document_id, u.usage_context, u.used_by, u.used_at,
            (SELECT d.document_number FROM documents d WHERE d.id = u.document_id) AS document_number,
            (SELECT d.title FROM documents d WHERE d.id = u.document_id) AS document_title,
            (SELECT x.name FROM users x WHERE x.id = u.used_by) AS used_by_name
       FROM text_asset_usages u
      WHERE u.text_asset_id = ?
      ORDER BY u.used_at DESC, u.id DESC`,
    [textAssetId],
  );
}

// ---------------------------------------------------------------------------
// Localization (migration 095)
//
// A deliberate mirror of claimLibrary.ts's claim-localization section — same
// status vocabulary, same transitions map, same "always starts at draft" rule,
// same requires_update drift flag. It is the same problem (approved content
// that must exist in another market without the source's approval crossing the
// border), so it gets the same answer, and a reviewer who has used one can read
// the other.
// ---------------------------------------------------------------------------

export type TextAssetLocalizationStatus = TextAssetStatus;

export interface TextAssetLocalization {
  id: number;
  source_asset_id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  localized_name: string;
  localized_content: string;
  localized_payload: Record<string, unknown>;
  approval_status: TextAssetLocalizationStatus;
  approved_at: string | null;
  approved_by: number | null;
  withdrawn_at: string | null;
  withdrawn_by: number | null;
  withdrawn_reason: string | null;
  /** The source module's `version` when this localization was written. */
  source_version_at_localization: number;
  /** Set when the source moved on. Flagged, never auto-rewritten. */
  requires_update: boolean;
  update_reason: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

function decorateLocalization(row: TextAssetLocalization): TextAssetLocalization {
  return { ...row, localized_payload: asRecord(row.localized_payload) };
}

export async function listTextAssetLocalizations(
  tdb: TenantDb,
  textAssetId: number,
): Promise<TextAssetLocalization[]> {
  const rows = await tdb.all<TextAssetLocalization>(
    `SELECT * FROM text_asset_localizations
      WHERE source_asset_id = ?
      ORDER BY target_country_code, target_language_code, id`,
    [textAssetId],
  );
  return rows.map(decorateLocalization);
}

/**
 * The APPROVED localizations for one market, across a set of modules.
 *
 * The picker's read: given the document's target country, which of these
 * modules have copy already approved for it? Only 'approved' rows are
 * returned, because offering an unapproved translation for insertion is the
 * same mistake as offering an unapproved module, and recordTextAssetUsage
 * refuses the latter for exactly this reason.
 */
export async function listApprovedLocalizationsForCountry(
  tdb: TenantDb,
  countryCode: string,
): Promise<TextAssetLocalization[]> {
  const country = countryCode.trim().toUpperCase();
  if (!country) return [];
  const rows = await tdb.all<TextAssetLocalization>(
    `SELECT * FROM text_asset_localizations
      WHERE ${canonicalCountrySql("target_country_code")} = ${canonicalCountrySql("?")}
        AND approval_status = 'approved'
      ORDER BY source_asset_id, target_language_code`,
    [country],
  );
  return rows.map(decorateLocalization);
}

export interface CreateTextAssetLocalizationInput {
  targetLanguageCode: string;
  targetLanguageLabel: string;
  targetCountryCode: string;
  localizedName: string;
  localizedContent: string;
  localizedPayload?: unknown;
}

/**
 * Create a localized version of a module.
 *
 * ALWAYS 'draft', whatever the source module's status — the load-bearing rule,
 * copied verbatim in spirit from createClaimLocalization. A module approved in
 * the UK is not approved in Brazil, and there is deliberately no parameter,
 * path or override that mints an approved localization.
 *
 * The payload is validated through the SAME validateModulePayload the source
 * goes through, against the source's asset_type. A localized image module with
 * a relative src, or a localized CTA pointing somewhere unapproved, is the
 * failure this prevents — and it is precisely the case a text-only
 * localization table would have let through.
 */
export async function createTextAssetLocalization(
  tdb: TenantDb,
  textAssetId: number,
  input: CreateTextAssetLocalizationInput,
  userId: number,
): Promise<number> {
  const languageCode = input.targetLanguageCode.trim();
  const countryCode = input.targetCountryCode.trim().toUpperCase();
  const languageLabel = input.targetLanguageLabel.trim();
  const name = input.localizedName.trim();
  const content = input.localizedContent.trim();

  if (!languageCode) throw new TextAssetValidationError("target_language_code is required.");
  if (!countryCode) throw new TextAssetValidationError("target_country_code is required.");
  if (!name) throw new TextAssetValidationError("localized_name is required.");
  if (!content) throw new TextAssetValidationError("localized_content is required.");

  const source = await tdb.get<TextAsset>("SELECT * FROM text_assets WHERE id = ?", [textAssetId]);
  if (!source) throw new TextAssetValidationError("Text asset not found.");

  // Localizing a module into the market it already IS is not a localization.
  if (
    source.language_code.trim().toLowerCase() === languageCode.toLowerCase()
    && sameCountry(source.country_code, countryCode)
  ) {
    throw new TextAssetValidationError(
      `This module is already ${languageCode} for ${countryCode}.`,
    );
  }

  const existing = await tdb.get<{ id: number }>(
    `SELECT id FROM text_asset_localizations
      WHERE source_asset_id = ? AND target_language_code = ?
        AND ${canonicalCountrySql("target_country_code")} = ${canonicalCountrySql("?")}`,
    [textAssetId, languageCode, countryCode],
  );
  if (existing) {
    throw new TextAssetValidationError(
      `This module already has a ${languageCode} localization for ${countryCode}.`,
    );
  }

  const payload = await validateModulePayload(
    tdb,
    source.asset_type,
    input.localizedPayload === undefined ? source.module_payload : input.localizedPayload,
  );

  const r = await tdb.run(
    `INSERT INTO text_asset_localizations
       (source_asset_id, target_language_code, target_language_label, target_country_code,
        localized_name, localized_content, localized_payload,
        approval_status, source_version_at_localization, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    [textAssetId, languageCode, languageLabel || languageCode, countryCode,
     name, content, JSON.stringify(payload), source.version, userId],
  );
  return Number(r.lastInsertRowid);
}

export interface UpdateTextAssetLocalizationInput {
  localizedName?: string;
  localizedContent?: string;
  localizedPayload?: unknown;
}

/** Editable only while undecided — the same immutability rule the source
 *  module and the claims library both apply. */
export async function updateTextAssetLocalization(
  tdb: TenantDb,
  localizationId: number,
  input: UpdateTextAssetLocalizationInput,
): Promise<void> {
  const loc = await tdb.get<TextAssetLocalization>(
    "SELECT * FROM text_asset_localizations WHERE id = ?", [localizationId],
  );
  if (!loc) throw new TextAssetValidationError("Localization not found.");
  if (loc.approval_status !== "draft" && loc.approval_status !== "under_review") {
    throw new TextAssetConflictError(
      `Cannot edit a localization in ${loc.approval_status} status.`,
    );
  }
  const name = input.localizedName === undefined ? loc.localized_name : input.localizedName.trim();
  const content = input.localizedContent === undefined
    ? loc.localized_content : input.localizedContent.trim();
  if (!name) throw new TextAssetValidationError("localized_name is required.");
  if (!content) throw new TextAssetValidationError("localized_content is required.");

  const source = await tdb.get<{ asset_type: string }>(
    "SELECT asset_type FROM text_assets WHERE id = ?", [loc.source_asset_id],
  );
  if (!source) throw new TextAssetValidationError("Text asset not found.");
  const payload = await validateModulePayload(
    tdb, source.asset_type,
    input.localizedPayload === undefined ? loc.localized_payload : input.localizedPayload,
  );

  // Editing CLEARS the drift flag. The flag means "the source moved and nobody
  // has looked at this since"; somebody has now looked at it. Leaving it set
  // would make the flag permanent noise and train reviewers to ignore it.
  await tdb.run(
    `UPDATE text_asset_localizations
        SET localized_name = ?, localized_content = ?, localized_payload = ?,
            requires_update = false, update_reason = NULL, updated_at = NOW()
      WHERE id = ?`,
    [name, content, JSON.stringify(payload), localizationId],
  );
}

export async function deleteTextAssetLocalization(
  tdb: TenantDb,
  localizationId: number,
): Promise<void> {
  const loc = await tdb.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM text_asset_localizations WHERE id = ?", [localizationId],
  );
  if (!loc) throw new TextAssetValidationError("Localization not found.");
  // An approved localization is approved copy for a market. It is retired by
  // withdrawal, which leaves the reason and the approver on the record — the
  // same answer deleteTextAsset gives for a used module.
  if (loc.approval_status === "approved" || loc.approval_status === "withdrawn") {
    throw new TextAssetConflictError(
      `Cannot delete a localization in ${loc.approval_status} status. Withdraw it instead.`,
    );
  }
  await tdb.run("DELETE FROM text_asset_localizations WHERE id = ?", [localizationId]);
}

/**
 * The localization's own lifecycle, evaluated against its OWN status and never
 * against the source module's — that independence is the whole feature.
 *
 * Deliberately the same TRANSITIONS map the source module uses, imported by
 * reference rather than copied, so a change to the module lifecycle cannot
 * leave localizations following the old one.
 */
export async function transitionTextAssetLocalization(
  tdb: TenantDb,
  localizationId: number,
  to: TextAssetLocalizationStatus,
  userId: number,
  reason?: string,
): Promise<TextAssetLocalization> {
  const loc = await tdb.get<TextAssetLocalization>(
    "SELECT * FROM text_asset_localizations WHERE id = ?", [localizationId],
  );
  if (!loc) throw new TextAssetValidationError("Localization not found.");

  const allowed = TRANSITIONS[loc.approval_status] ?? [];
  if (!allowed.includes(to)) {
    throw new TextAssetConflictError(
      `Cannot move a localization from ${loc.approval_status} to ${to}.`,
    );
  }
  if (to === "withdrawn" && !(reason ?? "").trim()) {
    throw new TextAssetValidationError("A reason is required to withdraw a localization.");
  }

  if (to === "approved") {
    await tdb.run(
      `UPDATE text_asset_localizations
          SET approval_status = 'approved', approved_at = NOW(), approved_by = ?, updated_at = NOW()
        WHERE id = ? AND approval_status = 'under_review'`,
      [userId, localizationId],
    );
  } else if (to === "withdrawn") {
    await tdb.run(
      `UPDATE text_asset_localizations
          SET approval_status = 'withdrawn', withdrawn_at = NOW(), withdrawn_by = ?,
              withdrawn_reason = ?, updated_at = NOW()
        WHERE id = ? AND approval_status = 'approved'`,
      [userId, (reason ?? "").trim(), localizationId],
    );
  } else {
    await tdb.run(
      "UPDATE text_asset_localizations SET approval_status = ?, updated_at = NOW() WHERE id = ?",
      [to, localizationId],
    );
  }

  return decorateLocalization((await tdb.get<TextAssetLocalization>(
    "SELECT * FROM text_asset_localizations WHERE id = ?", [localizationId],
  ))!);
}

/**
 * FLAG every localization of `textAssetId` as needing attention.
 *
 * Called when the source module is superseded by a new version. It sets a flag
 * and changes no text — the same philosophy services/modularContent.ts's header
 * states for a withdrawn module, applied one layer out. Automatically
 * re-translating would put unreviewed words in front of a prescriber in a
 * market nobody looked at, which is a worse outcome than a stale translation
 * somebody can see is stale.
 *
 * Approved localizations are flagged too, and that is the point: an approved
 * Brazilian translation of superseded English copy is exactly the row a
 * reviewer needs to be shown.
 */
export async function flagLocalizationsForSourceUpdate(
  tdb: TenantDb,
  textAssetId: number,
  updateReason: string,
): Promise<number> {
  const r = await tdb.run(
    `UPDATE text_asset_localizations
        SET requires_update = true, update_reason = ?, updated_at = NOW()
      WHERE source_asset_id = ?`,
    [updateReason, textAssetId],
  );
  return r.changes;
}

/** Every text asset used in one document — the document-side view. */
export async function listDocumentTextAssetUsages(
  tdb: TenantDb,
  documentId: number,
): Promise<Array<TextAssetUsageRow & { name: string; asset_type: string; content: string }>> {
  return tdb.all(
    `SELECT u.id, u.text_asset_id, u.document_id, u.usage_context, u.used_by, u.used_at,
            t.name, t.asset_type, t.content,
            (SELECT d.document_number FROM documents d WHERE d.id = u.document_id) AS document_number,
            (SELECT d.title FROM documents d WHERE d.id = u.document_id) AS document_title,
            (SELECT x.name FROM users x WHERE x.id = u.used_by) AS used_by_name
       FROM text_asset_usages u
       JOIN text_assets t ON t.id = u.text_asset_id
      WHERE u.document_id = ?
      ORDER BY u.used_at DESC, u.id DESC`,
    [documentId],
  );
}
