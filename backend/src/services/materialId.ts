/**
 * Material ID generation — Roadmap #71.
 *
 * "Configurable Material ID separate from document number and approval code.
 *  Auto-generation rules."
 *
 * See migration 080's header for what a Material ID IS and why it is a third
 * identifier rather than a rename of either of the two this system already
 * mints. This module is only the generator.
 *
 * ONE TEMPLATE INTERPRETER
 * ------------------------
 * The rendering is approvalCode.ts's interpretTemplate(), imported unchanged.
 * It already understands {TENANT_PREFIX} {BRAND:n} {MOLECULE:n} {COUNTRY}
 * {YY} {YYYY} {MM} {QTR} {SEQ:n} and friends, already validates unknown
 * placeholders, and is already the thing the admin UI previews against. A
 * second interpreter for the same placeholder vocabulary would be guaranteed
 * to drift from the first, and the drift would show up as identifiers that
 * disagree with their own preview.
 *
 * WHY THE SIMPLE SEQUENCE, NOT approvalCode.ts's
 * ----------------------------------------------
 * approvalCode.ts's generateAndPersistCode() takes an advisory lock, derives a
 * per-scope sequence by scanning the max already-issued code matching the
 * rendered prefix/suffix, and retries on collision up to 10,000 times. All of
 * that exists to satisfy approval_codes' UNIQUE(tenant_id, code) while keeping
 * independent series per molecule/country/quarter — a requirement that arose
 * from a real duplicate after a re-seed reset a global counter.
 *
 * A Material ID has neither requirement. It is one monotonic series per
 * template, and it has no uniqueness constraint to satisfy (migration 080
 * explains why). So this uses the OTHER pattern already in this codebase, the
 * simpler one: services/document.ts's nextDocumentNumber(), a single
 *
 *     UPDATE ... SET sequence_counter = sequence_counter + 1 ... RETURNING
 *
 * which is atomic in one round trip. Two concurrent creations cannot read the
 * same value — the second blocks on the first's row lock and sees the
 * incremented number — so there is no read-then-write race to guard.
 *
 * WHEN IT IS GENERATED
 * --------------------
 * At document CREATION, inside createDocument's existing transaction, right
 * next to nextDocumentNumber. Not lazily on first request. Two reasons:
 *
 *   * A Material ID's purpose is to be quoted on the artwork and in the job
 *     bag while the piece is still in draft. "The identifier exists from the
 *     moment the document does" is the behaviour that serves that; "the
 *     identifier appears the first time someone opens the right screen" is
 *     not, and it would make the number depend on who looked when.
 *
 *   * Lazy generation puts a WRITE on a read path, which then needs its own
 *     concurrency story for two tabs opening the same document at once. That
 *     is real complexity bought for the sake of one edge case (below), and the
 *     edge case has a better answer than a race.
 *
 * The accepted consequence: documents created BEFORE a tenant configured a
 * template keep material_id NULL forever. That is correct rather than
 * regrettable — minting a Material ID for a piece that is already printed,
 * distributed or approved would create an identifier that appears nowhere on
 * the artwork it supposedly identifies, which is worse than an empty field.
 * A tenant that needs those numbered can set them through the admin surface;
 * this generator does not invent history.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  deriveTenantPrefix,
  interpretTemplate,
  type CodeGenerationContext,
} from "./approvalCode.js";

export interface MaterialIdTemplateRow {
  id: number;
  tenant_id: number;
  object_type_id: number;
  name: string;
  template_string: string;
  is_default: number;
  sequence_counter: number;
  created_at: string;
}

export const MATERIAL_ID_TEMPLATE_COLS =
  "id, tenant_id, object_type_id, name, template_string, is_default, sequence_counter, created_at";

/**
 * The {SEQ} token is mandatory in a Material ID template.
 *
 * Without it every document of an object type renders the identical string,
 * which is not an identifier. Enforced here (one definition) and called from
 * the admin route so the tenant sees a 400 they can act on, rather than
 * discovering it as a column full of repeats months later.
 */
const SEQ_TOKEN_RE = /\{SEQ(?::\d+)?\}/i;

export function templateHasSequence(templateString: string): boolean {
  return SEQ_TOKEN_RE.test(templateString);
}

/** The context every Material ID is rendered against, minus the sequence. */
export interface MaterialIdContextInput {
  objectTypeId: number;
  brandId?: number | null;
  moleculeId?: number | null;
  /** documents.target_country, as stored. */
  country?: string | null;
  now?: Date;
}

/**
 * The tenant's default template for an object type, or undefined.
 *
 * "Default" and not "the only one": a tenant may keep several named templates
 * per object type (a migration in progress, a country-specific variant kept
 * ready), exactly as they may for approval codes. Generation uses the one
 * flagged is_default, which migration 080's partial unique index guarantees is
 * at most one row.
 */
export async function getDefaultTemplate(
  tdb: TenantDb,
  objectTypeId: number,
): Promise<MaterialIdTemplateRow | undefined> {
  return tdb.get<MaterialIdTemplateRow>(
    `SELECT ${MATERIAL_ID_TEMPLATE_COLS} FROM material_id_templates
      WHERE object_type_id = ? AND is_default = 1`,
    [objectTypeId],
  );
}

/**
 * Exactly one default per object type, mirroring approvalCode.ts's
 * setDefaultTemplate: clear the siblings, then set this one. MUST run inside a
 * transaction — the partial unique index makes the intermediate state illegal,
 * so the two statements have to commit together.
 */
export async function setDefaultTemplate(
  tdb: TenantDb,
  objectTypeId: number,
  templateId: number,
): Promise<void> {
  await tdb.run(
    "UPDATE material_id_templates SET is_default = 0 WHERE object_type_id = ? AND id != ?",
    [objectTypeId, templateId],
  );
  await tdb.run("UPDATE material_id_templates SET is_default = 1 WHERE id = ?", [templateId]);
}

/**
 * Atomically take the next sequence number for a template and render it.
 *
 * The UPDATE ... RETURNING is the whole concurrency story — see the module
 * header. Returns the rendered id and the sequence consumed.
 */
export async function nextMaterialId(
  tdb: TenantDb,
  templateId: number,
  context: Omit<CodeGenerationContext, "sequence">,
): Promise<{ materialId: string; sequence: number }> {
  const row = await tdb.get<{ template_string: string; sequence_counter: number }>(
    `UPDATE material_id_templates
        SET sequence_counter = sequence_counter + 1
      WHERE id = ?
      RETURNING template_string, sequence_counter`,
    [templateId],
  );
  if (!row) throw new Error(`material_id_template ${templateId} not found`);

  const { code } = interpretTemplate(row.template_string, {
    ...context,
    sequence: row.sequence_counter,
  });
  return { materialId: code, sequence: row.sequence_counter };
}

/**
 * Build the render context from a document's own facts.
 *
 * The tenant prefix is the SERVER's view, derived from tenants.slug by
 * approvalCode.ts's deriveTenantPrefix — never taken from a caller, for the
 * same reason generateAndPersistCode overwrites any caller-supplied tenant
 * identity: an identifier that goes onto printed artwork must not be
 * influenced by request data.
 *
 * Every other token resolves from the document's own denormalized columns, and
 * an absent one renders as interpretTemplate's XXX padding rather than failing
 * — a document with no brand yet still gets a Material ID, with the brand
 * segment visibly unfilled.
 */
export async function buildMaterialIdContext(
  tdb: TenantDb,
  tenantId: number,
  input: MaterialIdContextInput,
): Promise<Omit<CodeGenerationContext, "sequence">> {
  const [tenant, brand, molecule] = await Promise.all([
    tdb.get<{ slug: string }>("SELECT slug FROM tenants WHERE id = ?", [tenantId]),
    input.brandId == null
      ? Promise.resolve(undefined)
      : tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [input.brandId]),
    input.moleculeId == null
      ? Promise.resolve(undefined)
      : tdb.get<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [input.moleculeId]),
  ]);

  return {
    tenant: { id_prefix: deriveTenantPrefix(tenant?.slug ?? "") },
    brand: brand ? { name: brand.name } : undefined,
    molecule: molecule ? { inn_name: molecule.inn_name } : undefined,
    country: input.country ?? undefined,
    now: input.now ?? new Date(),
  };
}

/**
 * The creation-time entry point: the Material ID for a new document, or null.
 *
 * NULL — not an error, not a placeholder — when the tenant has configured no
 * default template for this object type. That is the case for every tenant on
 * the day this ships, and it is the one behaviour this feature must not
 * disturb: a tenant that does not use Material IDs sees nothing change.
 *
 * Runs inside createDocument's transaction, so a failure anywhere later in
 * creation rolls the consumed sequence number back with everything else.
 */
export async function generateMaterialIdForDocument(
  tdb: TenantDb,
  tenantId: number,
  input: MaterialIdContextInput,
): Promise<string | null> {
  const tpl = await getDefaultTemplate(tdb, input.objectTypeId);
  if (!tpl) return null;

  const context = await buildMaterialIdContext(tdb, tenantId, input);
  const { materialId } = await nextMaterialId(tdb, tpl.id, context);
  return materialId;
}
