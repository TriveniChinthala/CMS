/**
 * Assembly validation — is this composition fit to go forward?
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE, AND WHY NOT services/modularContent/assembly-validator.ts
 * ---------------------------------------------------------------------------
 * `services/modularContent.ts` is a FILE. Creating a `services/modularContent/`
 * DIRECTORY beside it is legal on disk and would not break the existing
 * `from "../services/modularContent.js"` import, but it would leave a reader
 * looking at a directory and a module of the same name and having to discover
 * which one holds what. So the validator sits alongside as its own module
 * instead, named for what it does.
 *
 * ---------------------------------------------------------------------------
 * THE DEPENDENCY RUNS ONE WAY, AND THAT SHAPES THE API
 * ---------------------------------------------------------------------------
 * This file imports from modularContent.ts. modularContent.ts does NOT import
 * from this one, and must not — services/textAssets.ts already documents why
 * the two-modules-importing-each-other shape is avoided in this codebase.
 *
 * That is why `assembleDocument` does not itself return a validation result,
 * which is the obvious way to give the builder live feedback and would have
 * created exactly that cycle. The ROUTE composes them instead: PUT
 * /documents/:id/modules assembles and then validates, and answers with both in
 * one response. The frontend gets its single round-trip either way; the
 * difference is only in which layer knows about both halves, and the route
 * already knows about both.
 *
 * ---------------------------------------------------------------------------
 * ERRORS BLOCK, WARNINGS INFORM
 * ---------------------------------------------------------------------------
 * The split is not cosmetic. An ERROR is something that is WRONG — unapproved
 * copy, a claim without its paired safety claim, another brand's module — and
 * would be a compliance defect if it shipped. A WARNING is something that is
 * merely UNUSUAL and might be entirely correct: an older module version is
 * often exactly what a document should carry, and a brochure without a
 * boilerplate block may simply be a brochure whose boilerplate lives in the
 * template. Warnings that block would train authors to route around the
 * validator, which is the failure mode worth avoiding most.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { listDocumentModules, type DocumentModuleRow } from "./modularContent.js";
import { FairBalanceViolationError, validateFairBalance } from "./fairBalance.js";

export interface AssemblyFinding {
  /** A stable identifier for the rule, so the UI can group or suppress. */
  rule: string;
  message: string;
  /** The module position this is about, when it is about one. */
  order_index?: number;
  text_asset_id?: number;
}

export interface AssemblyValidationResult {
  /** False when there is at least one error. Warnings never make it false. */
  valid: boolean;
  errors: AssemblyFinding[];
  warnings: AssemblyFinding[];
}

/**
 * Module types a content type is normally expected to carry.
 *
 * WARNINGS, never errors, and the list is deliberately short. These are
 * editorial conventions, not regulations: the regulation this system actually
 * enforces is Fair Balance, and that is rule 4 below with real teeth. A missing
 * boilerplate block on a brochure might mean the template already carries the
 * boilerplate, so blocking on it would be wrong more often than it was right.
 *
 * Keyed by `content_taxonomy.type_code` — the real column, joined through
 * `documents.document_type_id`. A content type absent from this map expects
 * nothing, which is the correct default for the two dozen taxonomy codes that
 * are not assembled from modules at all.
 */
const REQUIRED_MODULE_TYPES: Record<string, string[]> = {
  // An email that cannot be acted on and carries no standing legal text is not
  // a promotional email.
  email: ["cta", "boilerplate"],
  // A detail aid is the claim-carrying piece by definition.
  electronic_detail_aid: ["claim_block", "boilerplate"],
  social_media: ["boilerplate"],
  brochure: ["boilerplate"],
  print_advertising: ["boilerplate"],
  digital_advertising: ["cta", "boilerplate"],
};

/**
 * Below this ratio of safety to efficacy claim blocks, warn.
 *
 * NOT a legal threshold and deliberately not presented as one — Fair Balance
 * proper is rule 4, which checks actual canonical pairings and errors. This is
 * an editorial smell test: eight efficacy blocks and one safety block may
 * satisfy every pairing and still read as an unbalanced piece.
 */
const MIN_SAFETY_TO_EFFICACY_RATIO = 0.3;

interface DocumentContext {
  id: number;
  brand_id: number | null;
  target_country: string | null;
  document_type_id: number | null;
}

export async function validateAssembly(
  tdb: TenantDb,
  documentId: number,
): Promise<AssemblyValidationResult> {
  const errors: AssemblyFinding[] = [];
  const warnings: AssemblyFinding[] = [];

  const doc = await tdb.get<DocumentContext>(
    "SELECT id, brand_id, target_country, document_type_id FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) {
    return {
      valid: false,
      errors: [{ rule: "document_not_found", message: "Document not found." }],
      warnings: [],
    };
  }

  const modules = await listDocumentModules(tdb, documentId);

  // An empty composition is not invalid. A document may legitimately not be
  // assembled from modules at all — most are not — and reporting that as a
  // failure would make this validator noise on every document in the system.
  if (modules.length === 0) {
    return { valid: true, errors: [], warnings: [] };
  }

  // -------------------------------------------------------------------------
  // 1 + 3. Every module must still be approved.
  //
  // ONE FINDING, not two. `needs_attention` is defined in
  // services/modularContent.ts as `module_status !== 'approved'` — it is the
  // same fact as "this module is not approved", not a second one. Emitting an
  // error for the status and a warning for the flag would report one problem
  // twice and make the count of findings meaningless. It is read here rather
  // than recomputed, so the two can never disagree about what drift means.
  // -------------------------------------------------------------------------
  for (const m of modules) {
    if (!m.needs_attention) continue;
    errors.push({
      rule: "module_not_approved",
      order_index: m.order_index,
      text_asset_id: m.text_asset_id,
      message: m.module_status === "withdrawn"
        // The drift case: it WAS approved when it was assembled. The document
        // was deliberately left intact (089's rule — flag, never silently
        // rewrite approved material), so this is the flag doing its job.
        ? `"${m.name}" was withdrawn after it was assembled${
          m.withdrawn_reason ? ` (${m.withdrawn_reason})` : ""
        } and is no longer approved for use.`
        : `"${m.name}" is ${m.module_status.replace("_", " ")} and is not approved for use.`,
    });
  }

  // -------------------------------------------------------------------------
  // 2. A superseded version is a WARNING, not an error.
  //
  // Carrying version 1 while version 2 exists is often exactly right: the
  // document was approved with version 1's words, and migration 094 exists
  // precisely so that minting a new version does not change it. The author
  // should know, and should decide.
  // -------------------------------------------------------------------------
  for (const m of modules) {
    if (m.superseded_by_id == null) continue;
    warnings.push({
      rule: "module_superseded",
      order_index: m.order_index,
      text_asset_id: m.text_asset_id,
      message: `"${m.name}" is version ${m.version}, which has since been superseded by a newer version.`,
    });
  }

  // -------------------------------------------------------------------------
  // 4. Fair Balance — the real one.
  //
  // CALLS validateFairBalance rather than reimplementing the pairing logic.
  // That function is the system's single definition of the rule (PhRMA Code §6
  // / 21 CFR 202.1(e)) and is also what blocks the document's own stage
  // transition, so a second implementation here could tell an author their
  // assembly was fine and then have the transition refuse it.
  //
  // This is only meaningful because migration 093 made document_claims complete
  // for module-delivered claims — before that, a document assembled entirely
  // from claim_block modules had nothing for this to read.
  // -------------------------------------------------------------------------
  try {
    await validateFairBalance(tdb, documentId);
  } catch (e) {
    if (!(e instanceof FairBalanceViolationError)) throw e;
    for (const v of e.violations) {
      errors.push({
        rule: "fair_balance",
        message:
          `Efficacy claim "${truncate(v.efficacy_claim_text)}" requires its paired safety claim`
          + `${v.missing_paired_claims.length === 1 ? "" : "s"}: `
          + v.missing_paired_claims.map((c) => `"${truncate(c.claim_text)}"`).join(", "),
      });
    }
  }

  // The editorial balance smell test, separate from the rule above.
  const claimBlocks = modules.filter((m) => m.asset_type === "claim_block");
  if (claimBlocks.length > 0) {
    const types = await claimTypesFor(tdb, claimBlocks);
    let efficacy = 0;
    let safety = 0;
    for (const m of claimBlocks) {
      const claimId = Number((m.module_payload ?? {}).claim_id);
      const t = types.get(claimId);
      if (t === "efficacy") efficacy += 1;
      else if (t === "safety") safety += 1;
    }
    if (efficacy > 0 && safety / efficacy < MIN_SAFETY_TO_EFFICACY_RATIO) {
      warnings.push({
        rule: "fair_balance_ratio",
        message:
          `This assembly carries ${efficacy} efficacy claim block${efficacy === 1 ? "" : "s"} and `
          + `${safety} safety claim block${safety === 1 ? "" : "s"}. Every required pairing may still `
          + "be present, but the piece reads as weighted towards efficacy.",
      });
    }
  }

  // -------------------------------------------------------------------------
  // 5. Module types this content type normally carries. Warnings.
  // -------------------------------------------------------------------------
  if (doc.document_type_id != null) {
    // `type_label` is the human-readable name on this table; there is no
    // `name` column. type_code is the machine value the rule set is keyed on.
    const taxonomy = await tdb.get<{ type_code: string; type_label: string }>(
      "SELECT type_code, type_label FROM content_taxonomy WHERE id = ?",
      [doc.document_type_id],
    );
    const required = REQUIRED_MODULE_TYPES[taxonomy?.type_code ?? ""] ?? [];
    const present = new Set<string>(modules.map((m) => m.asset_type));
    for (const type of required) {
      if (present.has(type)) continue;
      warnings.push({
        rule: "missing_module_type",
        message: `A ${taxonomy?.type_label ?? taxonomy?.type_code} usually carries a ${
          type.replace("_", " ")
        } module, and this assembly has none.`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 6. Country consistency — WARNING.
  //
  // A NULL country_code on a module means GLOBAL (migration 095) and is always
  // in scope, so only a module scoped to a DIFFERENT named market is worth
  // mentioning. It is a warning rather than an error because reusing another
  // market's approved copy is sometimes a deliberate, reviewed decision — and
  // because a document with no target_country yet is the normal state of a
  // draft, which must not be reported as broken.
  // -------------------------------------------------------------------------
  const docCountry = (doc.target_country ?? "").trim().toUpperCase();
  if (docCountry) {
    for (const m of modules) {
      const moduleCountry = (m.country_code ?? "").trim().toUpperCase();
      if (!moduleCountry || moduleCountry === docCountry) continue;
      warnings.push({
        rule: "country_mismatch",
        order_index: m.order_index,
        text_asset_id: m.text_asset_id,
        message: `"${m.name}" is approved for ${moduleCountry}, but this document targets ${docCountry}.`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 7. Brand consistency — ERROR. This one blocks.
  //
  // A module scoped to brand A inside brand B's material is off-label
  // promotion of the wrong product: the copy was reviewed and approved in the
  // context of a specific authorisation, and carrying it under another brand's
  // name asserts something no reviewer ever approved. Unlike country (where
  // global reuse is a real pattern), there is no reading under which another
  // brand's approved claim is correct here.
  //
  // A NULL brand_id on a module means "not scoped to a brand" and is in scope
  // for every brand — the same convention services/textAssets.ts's
  // listTextAssets already applies when filtering by brand.
  // -------------------------------------------------------------------------
  if (doc.brand_id != null) {
    for (const m of modules) {
      if (m.brand_id == null || m.brand_id === doc.brand_id) continue;
      errors.push({
        rule: "brand_mismatch",
        order_index: m.order_index,
        text_asset_id: m.text_asset_id,
        message: `"${m.name}" is approved for a different brand and cannot be used in this document.`,
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * claim_type for each claim named by a set of claim_block modules.
 *
 * The ids are read out of `module_payload` in JS rather than with a `->>`
 * operator, and looked up one statement at a time, because every query on this
 * handle goes through tenantDb's node-sql-parser rewrite — which this codebase
 * documents as unable to take jsonb operators (and which would need an IN-list
 * built by string interpolation to do it in one).
 */
async function claimTypesFor(
  tdb: TenantDb,
  claimBlocks: DocumentModuleRow[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const seen = new Set<number>();
  for (const m of claimBlocks) {
    const claimId = Number((m.module_payload ?? {}).claim_id);
    if (!Number.isInteger(claimId) || claimId <= 0 || seen.has(claimId)) continue;
    seen.add(claimId);
    const row = await tdb.get<{ claim_type: string }>(
      "SELECT claim_type FROM claims WHERE id = ?", [claimId],
    );
    if (row) out.set(claimId, row.claim_type);
  }
  return out;
}

function truncate(s: string, n = 60): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
