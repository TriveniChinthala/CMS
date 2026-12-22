/**
 * Binder auto-filing (schema: pg-migrations/110_binder_autofiling_templates.sql)
 * — Veeva "Auto-Filing Documents in Binders" parity.
 *
 * A section (binder node) may carry ONE filing rule: document type (NULL =
 * any; a chosen type includes its subtypes in the content taxonomy) plus field
 * criteria, "allow auto-filing" and "propagate fields and values to
 * subsections". Refreshing is ALWAYS on demand (never automatic) and runs as
 * an asynchronous bulk job with an in-app + email notification.
 *
 * WHAT A REFRESH DOES, per rule-enabled section of the binder's subtree:
 *   - resolves matching documents with the Library's own WHERE builder
 *     (services/documentSearch.ts searchDocumentIds) and buildVisibilityPredicate
 *     for the ACTOR — auto-filing never files a document the actor cannot read,
 *     because filing exposes its number and title in the binder;
 *   - excludes archived (is_disabled), withdrawn, expired and legally-held
 *     documents, and reports each with its reason;
 *   - ADDS missing matches with origin 'auto' (documents already filed in other
 *     binders are filed here too — membership is per binder);
 *   - REMOVES members with origin 'auto' that no longer match an ENABLED rule
 *     — but only ones the actor can read (a member the actor cannot see cannot
 *     be evaluated), never a version-bound member, never one under a legal hold
 *     (preservation). A section whose rule is switched off or removed keeps its
 *     auto-filed members: "no rule" never means "nothing matches" (M11);
 *   - does nothing at all inside an ARCHIVED binder (archiving switches its
 *     rules off): checked when the job runs, before each section and again,
 *     under a row lock, in the transaction that removes members (M11);
 *   - NEVER touches manually filed members (origin 'manual'), planned-document
 *     slots (which only ever become manual members) or anything inside a
 *     locked binder. DELIBERATE DEVIATION FROM VEEVA: Veeva auto-files into
 *     locked binders; here a lock freezes contents, so a refresh of a locked
 *     binder (or section) is refused / skipped and reported as "locked".
 *   - propagation: a section's effective rule is the propagated values of its
 *     ancestors (root first, recomputed on every refresh) overridden by the
 *     section's own values ("manual values on a section win");
 *   - caps: 75 filing rules per binder tree, 15,000 auto-filed documents per
 *     binder (section).
 * Every add and remove is audited per document — on the binder and on the
 * document's own Audit tab (auditBinderMembership).
 */

import { withTransaction, type Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import {
  BinderValidationError,
  ancestorChain,
  archivedBinder,
  assertBinderUnlocked,
  auditBinderMembership,
  binderSubtreeIds,
  getBinder,
  lockingBinder,
  normaliseCountryCode,
  type BinderAuditActor,
} from "./documentBinder.js";
import { buildVisibilityPredicate, resolveVisibility, type VisibilityContext } from "./documentVisibility.js";
import { searchDocumentIds, type DocumentSearchFilters } from "./documentSearch.js";
import {
  BulkJobRejectedError,
  registerBulkExecutor,
} from "./bulkJobs.js";

export const MAX_RULES_PER_TREE = 75;
export const MAX_AUTO_FILED_PER_BINDER = 15_000;
const MAX_VALUES_PER_FIELD = 50;

type FieldKind = "int" | "country" | "enum" | "language";
export const CRITERIA_FIELDS: Record<string, { kind: FieldKind; table?: string; values?: string[]; label: string }> = {
  brand_id: { kind: "int", table: "brands", label: "Brand" },
  molecule_id: { kind: "int", table: "molecules", label: "Molecule" },
  therapy_area_id: { kind: "int", table: "therapy_areas", label: "Therapy area" },
  division_id: { kind: "int", table: "divisions", label: "Division" },
  campaign_id: { kind: "int", table: "campaigns", label: "Campaign" },
  target_country: { kind: "country", label: "Country" },
  content_type: { kind: "enum", values: ["promotional", "non_promotional"], label: "Content type" },
  language: { kind: "language", label: "Language" },
};

export type Criteria = Record<string, Array<number | string>>;

/**
 * Validate criteria: only whitelisted document fields, each an array of at
 * most 50 values of the right shape, ids that exist in THIS tenant. Unknown
 * fields are rejected (not dropped) so a typo can never silently widen a rule.
 */
export async function normaliseCriteria(tdb: TenantDb, raw: unknown): Promise<Criteria> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new BinderValidationError("invalid_criteria", "Criteria must be an object of field → values.");
  }
  const out: Criteria = {};
  for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
    const def = CRITERIA_FIELDS[field];
    if (!def) {
      throw new BinderValidationError("unknown_criteria_field", `"${field}" is not a document field auto-filing can match on.`, { field });
    }
    const arr = (Array.isArray(value) ? value : [value]).filter((v) => v !== null && v !== undefined && v !== "");
    if (arr.length === 0) continue;
    if (arr.length > MAX_VALUES_PER_FIELD) {
      throw new BinderValidationError("invalid_criteria", `At most ${MAX_VALUES_PER_FIELD} values per field.`, { field });
    }
    if (def.kind === "int") {
      const ids = arr.map(Number);
      if (ids.some((n) => !Number.isInteger(n) || n <= 0)) {
        throw new BinderValidationError("invalid_criteria", `${def.label}: every value must be an id.`, { field });
      }
      const unique = Array.from(new Set(ids));
      const found = await tdb.all<{ id: number }>(
        `SELECT id FROM ${def.table} WHERE id IN (${unique.map(() => "?").join(",")})`,
        unique,
      );
      if (found.length !== unique.length) {
        throw new BinderValidationError("invalid_criteria", `${def.label}: a value does not exist.`, { field });
      }
      out[field] = unique;
    } else if (def.kind === "country") {
      out[field] = Array.from(new Set(arr.map((v) => normaliseCountryCode(v)!)));
    } else if (def.kind === "enum") {
      const vals = arr.map(String);
      if (vals.some((v) => !def.values!.includes(v))) {
        throw new BinderValidationError("invalid_criteria", `${def.label}: must be one of ${def.values!.join(", ")}.`, { field });
      }
      out[field] = Array.from(new Set(vals));
    } else {
      // Language values are the tenant's language slugs — what a document's
      // language picker stores in languages_json.
      const vals = Array.from(new Set(arr.map((v) => String(v).trim())));
      const found = await tdb.all<{ slug: string }>(
        `SELECT slug FROM languages WHERE slug IN (${vals.map(() => "?").join(",")})`,
        vals,
      );
      if (found.length !== vals.length) {
        throw new BinderValidationError("invalid_criteria", `${def.label}: a value is not one of this organisation's languages.`, { field });
      }
      out[field] = vals;
    }
  }
  return out;
}

export interface FilingRuleRow {
  id: number;
  binder_id: number;
  allow_auto_filing: boolean;
  document_type_id: number | null;
  criteria_json: Criteria;
  propagate_to_subsections: boolean;
  created_by: number;
  created_at: string;
  updated_by: number | null;
  updated_at: string;
}

const RULE_COLUMNS =
  "id, binder_id, allow_auto_filing, document_type_id, criteria_json, propagate_to_subsections, created_by, created_at, updated_by, updated_at";

export async function getFilingRule(tdb: TenantDb, binderId: number): Promise<FilingRuleRow | null> {
  return (await tdb.get<FilingRuleRow>(`SELECT ${RULE_COLUMNS} FROM binder_filing_rules WHERE binder_id = ?`, [binderId])) ?? null;
}

async function rootOf(tdb: TenantDb, binderId: number): Promise<number> {
  const chain = await ancestorChain(tdb, binderId);
  return chain[chain.length - 1] ?? binderId;
}

/** Every filing rule in the tree `binderId` belongs to. */
export async function listTreeRules(tdb: TenantDb, binderId: number): Promise<FilingRuleRow[]> {
  const scope = await binderSubtreeIds(tdb, await rootOf(tdb, binderId));
  return tdb.all<FilingRuleRow>(
    `SELECT ${RULE_COLUMNS} FROM binder_filing_rules WHERE binder_id IN (${scope.map(() => "?").join(",")})`,
    scope,
  );
}

export interface FilingRuleInput {
  allow_auto_filing?: unknown;
  document_type_id?: unknown;
  criteria?: unknown;
  propagate_to_subsections?: unknown;
}

export async function validateRuleInput(tdb: TenantDb, input: FilingRuleInput): Promise<{
  allow: boolean; documentTypeId: number | null; criteria: Criteria; propagate: boolean;
}> {
  const allow = input.allow_auto_filing === undefined ? true : input.allow_auto_filing === true;
  const propagate = input.propagate_to_subsections === true;
  let documentTypeId: number | null = null;
  if (input.document_type_id !== null && input.document_type_id !== undefined && input.document_type_id !== "") {
    documentTypeId = Number(input.document_type_id);
    if (!Number.isInteger(documentTypeId) || documentTypeId <= 0
      || !(await tdb.get("SELECT id FROM content_taxonomy WHERE id = ?", [documentTypeId]))) {
      throw new BinderValidationError("invalid_document_type", "That document type does not exist.");
    }
  }
  return { allow, documentTypeId, criteria: await normaliseCriteria(tdb, input.criteria), propagate };
}

/** Create or replace a section's filing rule (refused inside a locked binder). */
export async function setFilingRule(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor,
  binderId: number,
  input: FilingRuleInput,
): Promise<FilingRuleRow> {
  const binder = await getBinder(tdb, binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  await assertBinderUnlocked(tdb, binderId);
  const v = await validateRuleInput(tdb, input);
  const existing = await getFilingRule(tdb, binderId);
  if (!existing) {
    const count = (await listTreeRules(tdb, binderId)).length;
    if (count >= MAX_RULES_PER_TREE) {
      throw new BinderValidationError("rule_cap_reached", `A binder can hold at most ${MAX_RULES_PER_TREE} filing rules.`);
    }
    await tdb.run(
      `INSERT INTO binder_filing_rules (binder_id, allow_auto_filing, document_type_id, criteria_json, propagate_to_subsections, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [binderId, v.allow, v.documentTypeId, JSON.stringify(v.criteria), v.propagate, actor.actorId],
    );
  } else {
    await tdb.run(
      `UPDATE binder_filing_rules
          SET allow_auto_filing = ?, document_type_id = ?, criteria_json = ?, propagate_to_subsections = ?,
              updated_by = ?, updated_at = now()
        WHERE binder_id = ?`,
      [v.allow, v.documentTypeId, JSON.stringify(v.criteria), v.propagate, actor.actorId, binderId],
    );
  }
  const row = (await getFilingRule(tdb, binderId))!;
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: existing ? "document.binder.filing_rule.update" : "document.binder.filing_rule.create",
    targetType: "document_binders", targetId: binderId,
    before: existing ?? undefined,
    after: { allow_auto_filing: row.allow_auto_filing, document_type_id: row.document_type_id, criteria: row.criteria_json, propagate_to_subsections: row.propagate_to_subsections },
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return row;
}

export async function deleteFilingRule(tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, binderId: number): Promise<boolean> {
  if (!(await getBinder(tdb, binderId))) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  await assertBinderUnlocked(tdb, binderId);
  const existing = await getFilingRule(tdb, binderId);
  if (!existing) return false;
  await tdb.run("DELETE FROM binder_filing_rules WHERE binder_id = ?", [binderId]);
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.filing_rule.delete", targetType: "document_binders", targetId: binderId,
    before: existing, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return true;
}

// ---------------------------------------------------------------------------
// Effective rules (propagation)
// ---------------------------------------------------------------------------

export interface EffectiveRule {
  binder_id: number;
  document_type_id: number | null;
  criteria: Criteria;
  /** Ancestor rules whose propagated values shaped this one, root first. */
  inherited_from: number[];
}

/**
 * The rule each rule-enabled section of `scope` actually applies: propagated
 * values of its ancestors (root first) overridden key-by-key by its own; the
 * document type is its own, else the nearest propagating ancestor's.
 */
export async function effectiveRules(tdb: TenantDb, scope: number[]): Promise<EffectiveRule[]> {
  if (scope.length === 0) return [];
  const treeRules = await listTreeRules(tdb, scope[0]!);
  const byBinder = new Map(treeRules.map((r) => [Number(r.binder_id), r]));
  const out: EffectiveRule[] = [];
  for (const id of scope) {
    const own = byBinder.get(id);
    if (!own || !own.allow_auto_filing) continue;
    const chain = (await ancestorChain(tdb, id)).slice(1).reverse(); // root … parent
    let criteria: Criteria = {};
    let docType: number | null = null;
    const inherited: number[] = [];
    for (const a of chain) {
      const r = byBinder.get(a);
      if (!r || !r.propagate_to_subsections) continue;
      criteria = { ...criteria, ...(r.criteria_json ?? {}) };
      if (r.document_type_id !== null) docType = r.document_type_id;
      inherited.push(a);
    }
    criteria = { ...criteria, ...(own.criteria_json ?? {}) };
    if (own.document_type_id !== null) docType = own.document_type_id;
    out.push({ binder_id: id, document_type_id: docType, criteria, inherited_from: inherited });
  }
  return out;
}

/** A document type plus every subtype beneath it in the content taxonomy. */
async function documentTypeWithSubtypes(tdb: TenantDb, typeId: number): Promise<number[]> {
  const rows = await tdb.all<{ id: number }>(
    `WITH RECURSIVE sub(id, depth) AS (
       SELECT id, 1 FROM content_taxonomy WHERE id = ?
       UNION ALL
       SELECT c.id, s.depth + 1 FROM content_taxonomy c JOIN sub s ON c.parent_id = s.id WHERE s.depth < 12
     )
     SELECT DISTINCT id FROM sub`,
    [typeId],
  );
  return rows.map((r) => Number(r.id));
}

function filtersFor(rule: EffectiveRule, documentTypeIds: number[] | undefined): Omit<DocumentSearchFilters, "page" | "pageSize"> {
  const c = rule.criteria;
  const ints = (k: string) => (c[k] ? c[k]!.map(Number) : undefined);
  const strs = (k: string) => (c[k] ? c[k]!.map(String) : undefined);
  return {
    brandIds: ints("brand_id"),
    moleculeIds: ints("molecule_id"),
    therapyIds: ints("therapy_area_id"),
    divisionIds: ints("division_id"),
    campaignIds: ints("campaign_id"),
    countries: strs("target_country"),
    contentTypes: strs("content_type"),
    languages: strs("language"),
    documentTypeIds,
    // Archived matches are still wanted here: refresh reports them as skipped
    // ("Archived — not auto-filed") and removes archived auto-filed members.
    archived: "include",
  };
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

export type SkipReason =
  | "archived" | "withdrawn" | "expired" | "legal_hold" | "auto_file_cap" | "locked" | "binder_archived" | "rule_matches_everything";

export const SKIP_COPY: Record<SkipReason, string> = {
  archived: "Archived — not auto-filed.",
  withdrawn: "Withdrawn — not auto-filed.",
  expired: "Expired — not auto-filed.",
  legal_hold: "Under a legal hold — auto-filing neither adds nor removes it.",
  auto_file_cap: `The section already holds ${MAX_AUTO_FILED_PER_BINDER.toLocaleString("en-US")} auto-filed documents.`,
  locked: "Inside a locked binder — auto-filing skipped it.",
  binder_archived: "Binder archived — auto-filing skipped.",
  rule_matches_everything: "The rule has no document type and no criteria — it would file every document, so it was skipped.",
};

export interface RefreshOutcome {
  status: "completed" | "locked" | "archived";
  binder_id: number;
  sections: Array<{ binder_id: number; name: string; added: number; removed: number; skipped: number; note?: SkipReason }>;
  added: number;
  removed: number;
  skipped: number;
  /** Auto-filed members the actor cannot read: never evaluated, never removed. */
  hidden_kept: number;
}

interface Eligibility { id: number; document_number: string; is_disabled: number; expired: boolean; withdrawn: boolean; held: boolean }

async function eligibility(tdb: TenantDb, ids: number[]): Promise<Map<number, Eligibility>> {
  const out = new Map<number, Eligibility>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await tdb.all<{ id: number; document_number: string; is_disabled: number; is_expired: number; expires_at: string | null; state_slug: string | null; held: number }>(
      `SELECT d.id, d.document_number, d.is_disabled, d.is_expired, d.expires_at, ds.slug AS state_slug,
              (SELECT COUNT(*) FROM legal_hold_items lhi
                 JOIN legal_holds lh ON lh.id = lhi.legal_hold_id
                WHERE lhi.item_type = 'document' AND lhi.item_id = d.id AND lh.status = 'active') AS held
         FROM documents d
         LEFT JOIN stages st ON st.id = d.current_stage_id
         LEFT JOIN document_states ds ON ds.id = st.document_state_id
        WHERE d.id IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    const now = Date.now();
    for (const r of rows) {
      out.set(Number(r.id), {
        id: Number(r.id),
        document_number: r.document_number,
        is_disabled: Number(r.is_disabled),
        expired: Number(r.is_expired) === 1 || (r.expires_at !== null && new Date(r.expires_at).getTime() < now),
        withdrawn: r.state_slug === "withdrawn",
        held: Number(r.held) > 0,
      });
    }
  }
  return out;
}

function reasonOf(e: Eligibility | undefined): SkipReason | null {
  if (!e) return "archived";
  if (e.held) return "legal_hold";
  if (e.is_disabled === 1) return "archived";
  if (e.withdrawn) return "withdrawn";
  if (e.expired) return "expired";
  return null;
}

/**
 * Why auto-filing must leave `binderId` alone right now: it or an ancestor is
 * locked (contents frozen) or archived (rules switched off, read-only).
 */
async function filingBlocked(tdb: TenantDb, binderId: number): Promise<"locked" | "archived" | null> {
  if ((await lockingBinder(tdb, binderId)) !== null) return "locked";
  if ((await archivedBinder(tdb, binderId)) !== null) return "archived";
  return null;
}

/**
 * The same check inside a transaction, holding a share lock on the binder and
 * its ancestors (so a concurrent archive / lock waits for the transaction) and
 * on the section's rule (so it cannot be switched off underneath it). Returns
 * the reason to stop, or null when an enabled rule still governs the section.
 */
async function lockForRemoval(txDb: Db, tenantId: number, sectionId: number): Promise<"locked" | "archived" | "rule_disabled" | null> {
  const chain = await ancestorChain(getTenantDb(txDb, tenantId), sectionId);
  if (chain.length === 0) return "rule_disabled"; // the section is gone
  // The tenant wrapper cannot parse a locking clause, so these two reads are
  // tenant-scoped by hand.
  const rows = await txDb.all<{ locked_at: string | null; lifecycle_status: string }>(
    `SELECT locked_at, lifecycle_status FROM document_binders
      WHERE tenant_id = ? AND id IN (${chain.map(() => "?").join(",")}) ORDER BY id FOR SHARE`,
    [tenantId, ...chain],
  );
  if (rows.some((r) => r.locked_at !== null)) return "locked";
  if (rows.some((r) => r.lifecycle_status === "archived")) return "archived";
  const rule = await txDb.get<{ allow_auto_filing: boolean }>(
    "SELECT allow_auto_filing FROM binder_filing_rules WHERE tenant_id = ? AND binder_id = ? FOR SHARE", [tenantId, sectionId],
  );
  return rule?.allow_auto_filing ? null : "rule_disabled";
}

export type RecordFn = (entry: { document_id: number; ok: boolean; error?: string; message?: string; note?: string; document_number?: string | null }) => Promise<void>;

/**
 * Refresh auto-filing for `binderId` and every section beneath it, as `actor`
 * (whose visibility decides what may be filed). `record` receives one entry
 * per document added / removed / skipped (the bulk job's result list).
 */
export async function refreshAutoFiling(
  rawDb: Db,
  tenantId: number,
  actor: BinderAuditActor & { actorId: number },
  binderId: number,
  visibility: VisibilityContext,
  record: RecordFn = async () => undefined,
  /** Overridable for tests; production always uses the 15,000 cap. */
  limits: { maxAutoFiled?: number } = {},
): Promise<RefreshOutcome> {
  const maxAuto = limits.maxAutoFiled ?? MAX_AUTO_FILED_PER_BINDER;
  const tdb = getTenantDb(rawDb, tenantId);
  const binder = await getBinder(tdb, binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  if (!visibility.usePredicate) {
    throw new BinderValidationError("visibility_predicate_unavailable", "Auto-filing is unavailable for this user type.");
  }
  const outcome: RefreshOutcome = { status: "completed", binder_id: binderId, sections: [], added: 0, removed: 0, skipped: 0, hidden_kept: 0 };
  // Checked when the job RUNS, not only when it was queued (M11): a binder
  // archived (or locked) in between makes the whole refresh a no-op.
  const blocked = await filingBlocked(tdb, binderId);
  if (blocked !== null) {
    outcome.status = blocked;
    return outcome;
  }
  const scope = await binderSubtreeIds(tdb, binderId);
  // Only sections with an ENABLED rule are refreshed. A section whose rule is
  // switched off (by hand or by an archive) or removed is left exactly as it
  // is: its auto-filed members are never treated as non-matches (M11).
  const rules = await effectiveRules(tdb, scope);
  const names = new Map((await tdb.all<{ id: number; name: string }>(
    `SELECT id, name FROM document_binders WHERE id IN (${scope.map(() => "?").join(",")})`, scope,
  )).map((r) => [Number(r.id), r.name]));
  const { sql: pred, params: predParams } = buildVisibilityPredicate(visibility, "d");

  for (const rule of rules) {
    const section = { binder_id: rule.binder_id, name: names.get(rule.binder_id) ?? "", added: 0, removed: 0, skipped: 0 } as RefreshOutcome["sections"][number];
    outcome.sections.push(section);
    const sectionBlocked = await filingBlocked(tdb, rule.binder_id);
    if (sectionBlocked === "locked") { section.note = "locked"; continue; }
    if (sectionBlocked === "archived") {
      // Archived while this refresh was running: stop before touching anything else.
      section.note = "binder_archived";
      outcome.status = "archived";
      break;
    }
    if (rule.document_type_id === null && Object.keys(rule.criteria).length === 0) {
      section.note = "rule_matches_everything";
      continue;
    }
    const docTypes = rule.document_type_id === null ? undefined : await documentTypeWithSubtypes(tdb, rule.document_type_id);
    const matched = (await searchDocumentIds(rawDb, tenantId, visibility, filtersFor(rule, docTypes), maxAuto + 1)).ids;
    const elig = await eligibility(tdb, matched);

    const members = await tdb.all<{ id: number; document_id: number; origin: string; bound_version_id: number | null }>(
      "SELECT id, document_id, origin, bound_version_id FROM document_binder_members WHERE binder_id = ?",
      [rule.binder_id],
    );
    const memberDocs = new Set(members.map((m) => Number(m.document_id)));
    let autoCount = members.filter((m) => m.origin === "auto").length;

    const eligibleMatches = new Set<number>();
    for (const id of matched) {
      const reason = reasonOf(elig.get(id));
      if (reason) {
        // Report once per section; an already-filed ineligible document is
        // handled by the removal pass below.
        if (!memberDocs.has(id)) {
          section.skipped++; outcome.skipped++;
          await record({ document_id: id, ok: false, error: reason, message: `${section.name}: ${SKIP_COPY[reason]}`, document_number: elig.get(id)?.document_number ?? null });
        }
        continue;
      }
      eligibleMatches.add(id);
    }

    // ---- additions --------------------------------------------------------
    let nextPos = Number((await tdb.get<{ n: number | null }>(
      "SELECT MAX(position) AS n FROM document_binder_members WHERE binder_id = ?", [rule.binder_id],
    ))?.n ?? 0);
    for (const id of eligibleMatches) {
      if (memberDocs.has(id)) continue;
      if (autoCount >= maxAuto) {
        section.skipped++; outcome.skipped++;
        await record({ document_id: id, ok: false, error: "auto_file_cap", message: `${section.name}: ${SKIP_COPY.auto_file_cap}`, document_number: elig.get(id)?.document_number ?? null });
        continue;
      }
      nextPos += 1;
      try {
        await tdb.run(
          "INSERT INTO document_binder_members (binder_id, document_id, added_by, position, origin) VALUES (?, ?, ?, ?, 'auto')",
          [rule.binder_id, id, actor.actorId, nextPos],
        );
      } catch (e) {
        if ((e as { code?: string }).code === "23505") continue; // filed concurrently
        throw e;
      }
      autoCount++;
      section.added++; outcome.added++;
      await auditBinderMembership(rawDb, actor, {
        action: "document.binder.auto_file_add", binderId: rule.binder_id, documentId: id, after: { origin: "auto" },
      });
      await record({ document_id: id, ok: true, note: `added to ${section.name}`, document_number: elig.get(id)?.document_number ?? null });
    }

    // ---- removals: auto, unbound, readable, no longer an eligible match ----
    const autoUnbound = members.filter((m) => m.origin === "auto" && m.bound_version_id === null).map((m) => Number(m.document_id));
    if (autoUnbound.length > 0) {
      const readable = new Set((await tdb.all<{ id: number }>(
        `SELECT d.id FROM documents d WHERE d.id IN (${autoUnbound.map(() => "?").join(",")}) AND ${pred}`,
        [...autoUnbound, ...predParams],
      )).map((r) => Number(r.id)));
      outcome.hidden_kept += autoUnbound.filter((id) => !readable.has(id)).length;
      const stale = autoUnbound.filter((id) => readable.has(id) && !eligibleMatches.has(id));
      const staleElig = await eligibility(tdb, stale);
      const toRemove = stale.filter((id) => !staleElig.get(id)?.held); // a held record is left exactly where it is
      // Remove under a share lock on the binder chain and the rule, re-checking
      // that the binder is still neither archived nor locked and the rule still
      // enabled — a concurrent archive cannot turn these into "orphans" (M11).
      const removed = toRemove.length === 0 ? { stop: null, ids: [] as number[] } : await withTransaction(async (txDb) => {
        const tx = getTenantDb(txDb, tenantId);
        const stop = await lockForRemoval(txDb, tenantId, rule.binder_id);
        if (stop !== null) return { stop, ids: [] as number[] };
        const ids: number[] = [];
        for (const id of toRemove) {
          const r = await tx.run(
            "DELETE FROM document_binder_members WHERE binder_id = ? AND document_id = ? AND origin = 'auto' AND bound_version_id IS NULL",
            [rule.binder_id, id],
          );
          if (r.changes > 0) ids.push(id);
        }
        return { stop, ids };
      });
      if (removed.stop === "archived") {
        section.note = "binder_archived";
        outcome.status = "archived";
        break;
      }
      if (removed.stop === "locked") { section.note = "locked"; continue; }
      for (const id of removed.ids) {
        section.removed++; outcome.removed++;
        await auditBinderMembership(rawDb, actor, {
          action: "document.binder.auto_file_remove", binderId: rule.binder_id, documentId: id,
          before: { origin: "auto" }, after: { reason: reasonOf(staleElig.get(id)) ?? "no_longer_matches" },
        });
        await record({ document_id: id, ok: true, note: `removed from ${section.name} (no longer matches)`, document_number: staleElig.get(id)?.document_number ?? null });
      }
    }
  }

  // An archived binder is read-only: not even its "last auto-filed" stamp moves.
  if (outcome.status !== "archived") {
    await tdb.run(
      "UPDATE document_binders SET last_auto_filed_at = now(), last_auto_filed_by = ? WHERE id = ?",
      [actor.actorId, binderId],
    );
  }
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId, module: "documents",
    action: "document.binder.auto_file_refresh", targetType: "document_binders", targetId: binderId,
    after: { status: outcome.status, added: outcome.added, removed: outcome.removed, skipped: outcome.skipped, sections: outcome.sections.length },
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return outcome;
}

// ---------------------------------------------------------------------------
// Bulk-job executor: "binder_autofile" (whole-job; no up-front document list)
// ---------------------------------------------------------------------------

registerBulkExecutor<number>("binder_autofile", {
  prepare: async (ctx, params) => {
    const binderId = Number(params.binder_id);
    if (!Number.isInteger(binderId) || binderId <= 0) throw new BulkJobRejectedError("invalid_params", "binder_id is required");
    if (!(await getBinder(ctx.tdb, binderId))) throw new BulkJobRejectedError("binder_not_found", "That binder does not exist.", 404);
    return binderId;
  },
  runAll: async (ctx, binderId, _params, record) => {
    const visibility = await resolveVisibility(ctx.tdb, ctx.userId, ctx.effectiveRoleIds);
    const out = await refreshAutoFiling(ctx.rawDb, ctx.tenantId, {
      actorId: ctx.userId, tenantId: ctx.tenantId, ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api",
    }, binderId, visibility, record);
    const binder = await getBinder(ctx.tdb, binderId);
    const name = binder?.name ?? `binder ${binderId}`;
    const message = out.status === "locked"
      ? `Auto-filing skipped "${name}": the binder is locked.`
      : out.status === "archived"
        ? (out.added === 0 && out.removed === 0
          ? `Auto-filing skipped "${name}": binder archived — auto-filing skipped. Nothing was filed or removed.`
          : `Auto-filing stopped "${name}": binder archived — auto-filing skipped the rest (${out.added} added, ${out.removed} removed before it was archived).`)
        : `Auto-filing "${name}" finished: ${out.added} added, ${out.removed} removed, ${out.skipped} skipped.`;
    return {
      binder_id: binderId,
      status: out.status,
      added: out.added,
      removed: out.removed,
      skipped: out.skipped,
      hidden_kept: out.hidden_kept,
      sections: out.sections,
      notification_message: message,
      link_url: `/app/binders/${binderId}`,
    };
  },
});
