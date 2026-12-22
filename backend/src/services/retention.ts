/**
 * Configurable retention policies (F16) + data classification (F17).
 *
 * ---------------------------------------------------------------------------
 * NOTHING HERE DELETES A DOCUMENT
 * ---------------------------------------------------------------------------
 * `retention_action` is read and acted on, but no branch destroys a record:
 * 'archive' is a no-op on already-archived material, and both 'review' and
 * 'flag_for_deletion' queue the document for a human in
 * retention_review_items. In a GxP system, destroying a record an inspector may
 * ask for is a decision taken by a person with their name against it. An
 * automated sweep that quietly removed approved promotional material past an
 * arbitrary date would be the incident, not the control.
 *
 * ---------------------------------------------------------------------------
 * LEGAL HOLD IS CHECKED FIRST AND IS NOT CONFIGURABLE
 * ---------------------------------------------------------------------------
 * The sweep excludes held documents BEFORE it looks at any retention date, so a
 * held document is never flagged however long its period has run. It uses the
 * existing isUnderLegalHold, which fails CLOSED — a database hiccup reports
 * "held", so the failure mode is "we did not flag something we could have"
 * rather than "we flagged something that was preserved".
 *
 * ---------------------------------------------------------------------------
 * POLICY RESOLUTION
 * ---------------------------------------------------------------------------
 * Most specific wins: content type, then brand, then country, then global. A
 * document with no matching policy has no retention period and is never flagged
 * — absence of a policy is not a licence to act.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { isUnderLegalHold } from "./dam/legal-hold.js";

export const RETENTION_SCOPE_TYPES = ["global", "country", "brand", "content_type"] as const;
export type RetentionScopeType = (typeof RETENTION_SCOPE_TYPES)[number];

export const RETENTION_ACTIONS = ["archive", "review", "flag_for_deletion"] as const;
export type RetentionAction = (typeof RETENTION_ACTIONS)[number];

export const RETENTION_APPLIES_TO = ["documents", "assets", "all"] as const;

export const CLASSIFICATIONS = [
  "public", "internal", "confidential", "highly_confidential",
] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

/** Most specific first — the order resolvePolicyFor applies. */
const SCOPE_PRECEDENCE: RetentionScopeType[] = ["content_type", "brand", "country", "global"];

export interface RetentionPolicyRow {
  id: number;
  name: string;
  description: string | null;
  scope_type: string;
  scope_value: string;
  retention_period_days: number;
  retention_action: string;
  applies_to: string;
  is_active: boolean;
  regulation_reference: string | null;
  created_at: string;
  updated_at: string;
}

const POLICY_COLUMNS = `id, name, description, scope_type, scope_value,
        retention_period_days, retention_action, applies_to, is_active,
        regulation_reference, created_at, updated_at`;

export type RetentionErrorCode =
  | "name_required"
  | "invalid_scope_type"
  | "scope_value_required"
  | "invalid_period"
  | "invalid_action"
  | "invalid_applies_to"
  | "policy_not_found"
  | "duplicate_scope";

export class RetentionError extends Error {
  constructor(public readonly code: RetentionErrorCode, message?: string) {
    super(message ?? code);
    this.name = "RetentionError";
  }
}

export async function listPolicies(
  tdb: TenantDb, opts: { activeOnly?: boolean } = {},
): Promise<RetentionPolicyRow[]> {
  return tdb.all<RetentionPolicyRow>(
    `SELECT ${POLICY_COLUMNS} FROM retention_policies
      ${opts.activeOnly ? "WHERE is_active = true" : ""}
      ORDER BY scope_type, scope_value, name`,
  );
}

export async function getPolicy(tdb: TenantDb, id: number): Promise<RetentionPolicyRow | null> {
  const row = await tdb.get<RetentionPolicyRow>(
    `SELECT ${POLICY_COLUMNS} FROM retention_policies WHERE id = ?`, [id],
  );
  return row ?? null;
}

export interface PolicyInput {
  name?: unknown;
  description?: unknown;
  scope_type?: unknown;
  scope_value?: unknown;
  retention_period_days?: unknown;
  retention_action?: unknown;
  applies_to?: unknown;
  is_active?: unknown;
  regulation_reference?: unknown;
}

function normalisePolicy(input: PolicyInput, existing?: RetentionPolicyRow) {
  const name = typeof input.name === "string" ? input.name.trim() : existing?.name ?? "";
  if (!name) throw new RetentionError("name_required");

  const scopeType = (input.scope_type !== undefined
    ? String(input.scope_type).trim()
    : existing?.scope_type ?? "global") as RetentionScopeType;
  if (!(RETENTION_SCOPE_TYPES as readonly string[]).includes(scopeType)) {
    throw new RetentionError("invalid_scope_type", `scope_type must be one of: ${RETENTION_SCOPE_TYPES.join(", ")}`);
  }

  // Empty string, never null — see migration 105 on why the column is NOT NULL.
  let scopeValue = input.scope_value !== undefined
    ? (input.scope_value == null ? "" : String(input.scope_value).trim())
    : existing?.scope_value ?? "";
  if (scopeType === "global") {
    scopeValue = "";
  } else if (!scopeValue) {
    throw new RetentionError("scope_value_required", `a "${scopeType}" policy needs a scope_value`);
  }
  // Country codes in this schema are 2-letter ISO; normalise so a policy typed
  // as "in" matches a document whose target_country is "IN".
  if (scopeType === "country") scopeValue = scopeValue.toUpperCase();

  const days = input.retention_period_days !== undefined
    ? Number(input.retention_period_days)
    : existing?.retention_period_days ?? NaN;
  if (!Number.isInteger(days) || days <= 0 || days > 200 * 365) {
    throw new RetentionError("invalid_period", "retention_period_days must be a positive whole number of days");
  }

  const action = (input.retention_action !== undefined
    ? String(input.retention_action).trim()
    : existing?.retention_action ?? "archive") as RetentionAction;
  if (!(RETENTION_ACTIONS as readonly string[]).includes(action)) {
    throw new RetentionError("invalid_action", `retention_action must be one of: ${RETENTION_ACTIONS.join(", ")}`);
  }

  const appliesTo = input.applies_to !== undefined
    ? String(input.applies_to).trim()
    : existing?.applies_to ?? "documents";
  if (!(RETENTION_APPLIES_TO as readonly string[]).includes(appliesTo)) {
    throw new RetentionError("invalid_applies_to", `applies_to must be one of: ${RETENTION_APPLIES_TO.join(", ")}`);
  }

  return {
    name,
    description: input.description !== undefined
      ? (typeof input.description === "string" && input.description.trim() ? input.description.trim() : null)
      : existing?.description ?? null,
    scopeType,
    scopeValue,
    days,
    action,
    appliesTo,
    isActive: input.is_active !== undefined ? input.is_active !== false : existing?.is_active ?? true,
    regulationReference: input.regulation_reference !== undefined
      ? (typeof input.regulation_reference === "string" && input.regulation_reference.trim()
          ? input.regulation_reference.trim() : null)
      : existing?.regulation_reference ?? null,
  };
}

export async function createPolicy(tdb: TenantDb, input: PolicyInput): Promise<RetentionPolicyRow> {
  const n = normalisePolicy(input);
  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM retention_policies WHERE scope_type = ? AND scope_value = ? AND applies_to = ?",
    [n.scopeType, n.scopeValue, n.appliesTo],
  );
  if (clash) {
    throw new RetentionError(
      "duplicate_scope",
      `a policy already covers ${n.scopeType}${n.scopeValue ? ` "${n.scopeValue}"` : ""} for ${n.appliesTo}`,
    );
  }
  const res = await tdb.run(
    `INSERT INTO retention_policies
       (name, description, scope_type, scope_value, retention_period_days,
        retention_action, applies_to, is_active, regulation_reference)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      n.name, n.description, n.scopeType, n.scopeValue, n.days,
      n.action, n.appliesTo, n.isActive, n.regulationReference,
    ],
  );
  return (await getPolicy(tdb, Number(res.lastInsertRowid)))!;
}

export async function updatePolicy(
  tdb: TenantDb, id: number, patch: PolicyInput,
): Promise<RetentionPolicyRow> {
  const existing = await getPolicy(tdb, id);
  if (!existing) throw new RetentionError("policy_not_found");
  const n = normalisePolicy(patch, existing);

  if (n.scopeType !== existing.scope_type || n.scopeValue !== existing.scope_value
      || n.appliesTo !== existing.applies_to) {
    const clash = await tdb.get<{ id: number }>(
      "SELECT id FROM retention_policies WHERE scope_type = ? AND scope_value = ? AND applies_to = ? AND id <> ?",
      [n.scopeType, n.scopeValue, n.appliesTo, id],
    );
    if (clash) throw new RetentionError("duplicate_scope");
  }

  await tdb.run(
    `UPDATE retention_policies
        SET name = ?, description = ?, scope_type = ?, scope_value = ?,
            retention_period_days = ?, retention_action = ?, applies_to = ?,
            is_active = ?, regulation_reference = ?, updated_at = now()
      WHERE id = ?`,
    [
      n.name, n.description, n.scopeType, n.scopeValue, n.days,
      n.action, n.appliesTo, n.isActive, n.regulationReference, id,
    ],
  );
  return (await getPolicy(tdb, id))!;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface RetentionSubject {
  id: number;
  target_country: string | null;
  brand_id: number | null;
  document_type_id: number | null;
  /** The clock starts at approval. */
  approved_at: string | null;
}

/**
 * The single policy that governs a document: most specific scope wins.
 *
 * Returns null when nothing matches — and the sweep then leaves the document
 * alone. The absence of a policy is not permission to act on a record.
 */
export function resolvePolicyFor(
  policies: RetentionPolicyRow[], doc: RetentionSubject,
): RetentionPolicyRow | null {
  const active = policies.filter(
    (p) => p.is_active && (p.applies_to === "documents" || p.applies_to === "all"),
  );
  for (const scope of SCOPE_PRECEDENCE) {
    const match = active.find((p) => {
      if (p.scope_type !== scope) return false;
      switch (scope) {
        case "global": return true;
        case "country":
          return !!doc.target_country
            && doc.target_country.toUpperCase() === p.scope_value.toUpperCase();
        case "brand": return doc.brand_id != null && String(doc.brand_id) === p.scope_value;
        case "content_type":
          return doc.document_type_id != null && String(doc.document_type_id) === p.scope_value;
        default: return false;
      }
    });
    if (match) return match;
  }
  return null;
}

export function retentionEndsAt(
  policy: RetentionPolicyRow, approvedAt: string | null,
): Date | null {
  if (!approvedAt) return null;
  const start = new Date(approvedAt);
  if (Number.isNaN(start.getTime())) return null;
  return new Date(start.getTime() + policy.retention_period_days * 24 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// Classification (F17)
// ---------------------------------------------------------------------------

export interface ClassificationSuggestion {
  suggested: Classification;
  current: Classification;
  reasons: string[];
}

/**
 * Suggest a classification from the document's real attributes.
 *
 * SUGGEST, not set. Nothing in this module writes documents.classification —
 * the API hands this to the author or admin, who applies it. A promotional piece
 * silently marked 'public' by a heuristic is a disclosure risk; the same value
 * accepted by a person is a decision with a name against it.
 *
 * The rules, most restrictive first:
 *   pre-approval (no approval code issued yet) → highly_confidential
 *   any comparative claim linked               → confidential
 *   patient-facing audience                    → public
 *   otherwise                                  → internal
 *
 * "Pre-launch" in the original brief is expressed as "not yet approved",
 * because that is the state this schema actually records: a stage that issues
 * an approval code is what "approved" means everywhere else in this codebase.
 */
export async function suggestClassification(
  tdb: TenantDb, documentId: number,
): Promise<ClassificationSuggestion | null> {
  const doc = await tdb.get<{
    id: number; classification: string; current_stage_id: number; current_version_id: number | null;
  }>(
    "SELECT id, classification, current_stage_id, current_version_id FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) return null;

  const reasons: string[] = [];
  let suggested: Classification = "internal";

  const stage = await tdb.get<{ issues_approval_code: number }>(
    "SELECT issues_approval_code FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  const isApproved = stage?.issues_approval_code === 1;

  const claimTypes = await tdb.all<{ claim_type: string; n: number }>(
    `SELECT c.claim_type, COUNT(*) AS n
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ? GROUP BY c.claim_type`,
    [documentId],
  );
  const hasComparative = claimTypes.some((r) => r.claim_type === "comparative" && Number(r.n) > 0);

  // Audience lives in the version payload, not on `documents` — the same place
  // the workflow condition evaluator reads it from.
  let audience: string | null = null;
  if (doc.current_version_id != null) {
    const v = await tdb.get<{ data_json: string }>(
      "SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id],
    );
    if (v?.data_json) {
      try {
        const data = JSON.parse(v.data_json) as Record<string, unknown>;
        const raw = data.audience ?? data["target-audience"];
        audience = typeof raw === "string" ? raw.toLowerCase() : null;
      } catch { /* leave null */ }
    }
  }
  const isPatientFacing = !!audience && /patient|caregiver|consumer|lay/.test(audience);

  if (!isApproved) {
    suggested = "highly_confidential";
    reasons.push("Not yet approved — unapproved promotional material must not leave the company.");
  } else if (hasComparative) {
    suggested = "confidential";
    reasons.push("Carries a comparative claim, which is commercially and legally sensitive.");
  } else if (isPatientFacing) {
    suggested = "public";
    reasons.push("Approved and patient-facing, so it is intended for an external lay audience.");
  } else {
    reasons.push("Approved material with no comparative claim and a professional audience.");
  }

  return {
    suggested,
    current: (CLASSIFICATIONS as readonly string[]).includes(doc.classification)
      ? (doc.classification as Classification)
      : "internal",
    reasons,
  };
}

export function isValidClassification(value: unknown): value is Classification {
  return typeof value === "string" && (CLASSIFICATIONS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// The sweep (scheduled job)
// ---------------------------------------------------------------------------

export interface RetentionSweepResult {
  tenants: number;
  examined: number;
  skipped_legal_hold: number;
  no_policy: number;
  archive_noop: number;
  flagged: number;
  already_flagged: number;
}

/**
 * One tenant's sweep. Exported so a test or an operator can run it for a single
 * tenant without touching the others.
 */
export async function runRetentionSweepForTenant(
  rawDb: Db, tenantId: number, now: Date = new Date(),
): Promise<Omit<RetentionSweepResult, "tenants">> {
  const tdb = getTenantDb(rawDb, tenantId);
  const result = {
    examined: 0, skipped_legal_hold: 0, no_policy: 0,
    archive_noop: 0, flagged: 0, already_flagged: 0,
  };

  const policies = await listPolicies(tdb, { activeOnly: true });
  if (policies.length === 0) return result;

  // Candidates: ARCHIVED documents only. Live material is not a retention
  // question — it is in use, and its expiry is handled by the publication
  // expiry sweep, which is a different concern with a different meaning.
  const candidates = await tdb.all<RetentionSubject & { archived_at: string | null }>(
    `SELECT d.id, d.target_country, d.brand_id, d.document_type_id, d.approved_at,
            NULL AS archived_at
       FROM documents d
      WHERE d.approved_at IS NOT NULL
        AND (d.is_disabled = 1 OR d.is_expired = 1 OR d.superseded_at IS NOT NULL)`,
  );

  for (const doc of candidates) {
    result.examined += 1;

    // FIRST, before any date arithmetic. isUnderLegalHold fails closed, so a
    // lookup failure counts as held and the document is left alone.
    if (await isUnderLegalHold(rawDb, tenantId, "document", doc.id)) {
      result.skipped_legal_hold += 1;
      continue;
    }

    const policy = resolvePolicyFor(policies, doc);
    if (!policy) { result.no_policy += 1; continue; }

    const endsAt = retentionEndsAt(policy, doc.approved_at);
    if (!endsAt || endsAt > now) continue;

    if (policy.retention_action === "archive") {
      // Already archived, and 'archive' is the action — there is nothing to do,
      // and deliberately so.
      result.archive_noop += 1;
      continue;
    }

    const inserted = await tdb.run(
      `INSERT INTO retention_review_items
         (document_id, policy_id, retention_ends_at, suggested_action, status)
       VALUES (?, ?, ?, ?, 'open')
       ON CONFLICT (tenant_id, document_id, policy_id) DO NOTHING`,
      [doc.id, policy.id, endsAt.toISOString(), policy.retention_action],
    );
    if (inserted.changes > 0) result.flagged += 1;
    else result.already_flagged += 1;
  }

  return result;
}

/** Every tenant. Called by the nightly job in services/scheduler.ts. */
export async function runRetentionSweep(
  rawDb: Db, now: Date = new Date(),
): Promise<RetentionSweepResult> {
  const totals: RetentionSweepResult = {
    tenants: 0, examined: 0, skipped_legal_hold: 0, no_policy: 0,
    archive_noop: 0, flagged: 0, already_flagged: 0,
  };
  const tenants = await rawDb.all<{ id: number }>("SELECT id FROM tenants ORDER BY id");
  for (const t of tenants) {
    try {
      const r = await runRetentionSweepForTenant(rawDb, t.id, now);
      totals.tenants += 1;
      totals.examined += r.examined;
      totals.skipped_legal_hold += r.skipped_legal_hold;
      totals.no_policy += r.no_policy;
      totals.archive_noop += r.archive_noop;
      totals.flagged += r.flagged;
      totals.already_flagged += r.already_flagged;
    } catch (err) {
      // Per tenant, so one tenant's bad data cannot stop every other tenant's
      // sweep — the same arrangement the other nightly jobs use.
      logger.error(
        { tenantId: t.id, err: (err as Error).message },
        "retention: sweep failed for tenant",
      );
    }
  }
  return totals;
}

// ---------------------------------------------------------------------------
// Dashboard (F19)
// ---------------------------------------------------------------------------

export interface RetentionStatusRow {
  document_id: number;
  document_number: string;
  title: string;
  target_country: string | null;
  classification: string;
  approved_at: string | null;
  policy_id: number | null;
  policy_name: string | null;
  retention_period_days: number | null;
  retention_ends_at: string | null;
  days_remaining: number | null;
  under_legal_hold: boolean;
  state: "within" | "past" | "held" | "no_policy";
}

export interface RetentionStatus {
  summary: {
    within_retention: number;
    past_retention: number;
    under_legal_hold: number;
    pending_review: number;
    no_policy: number;
  };
  /** Approaching or past the end of retention, soonest first. */
  approaching: RetentionStatusRow[];
  by_country: { country: string; count: number }[];
  expiring_by_quarter: { quarter: string; count: number }[];
  policies: RetentionPolicyRow[];
}

/** Documents whose retention window is within this many days, or already past. */
const APPROACHING_WINDOW_DAYS = 365;

export async function getRetentionStatus(
  rawDb: Db, tenantId: number, now: Date = new Date(),
): Promise<RetentionStatus> {
  const tdb = getTenantDb(rawDb, tenantId);
  const policies = await listPolicies(tdb);

  const docs = await tdb.all<{
    id: number; document_number: string; title: string; target_country: string | null;
    brand_id: number | null; document_type_id: number | null; approved_at: string | null;
    classification: string;
  }>(
    `SELECT id, document_number, title, target_country, brand_id, document_type_id,
            approved_at, classification
       FROM documents
      WHERE approved_at IS NOT NULL`,
  );

  const pendingRow = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM retention_review_items WHERE status = 'open'",
  );

  const summary = {
    within_retention: 0, past_retention: 0, under_legal_hold: 0,
    pending_review: Number(pendingRow?.n ?? 0), no_policy: 0,
  };
  const rows: RetentionStatusRow[] = [];
  const byCountry = new Map<string, number>();
  const byQuarter = new Map<string, number>();

  for (const doc of docs) {
    const held = await isUnderLegalHold(rawDb, tenantId, "document", doc.id);
    const policy = resolvePolicyFor(policies, doc);
    const endsAt = policy ? retentionEndsAt(policy, doc.approved_at) : null;
    const daysRemaining = endsAt
      ? Math.round((endsAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
      : null;

    // A held document is reported as HELD, not as past retention, however long
    // its period has run — the hold is what governs it.
    const state: RetentionStatusRow["state"] = held
      ? "held"
      : !policy || endsAt == null
        ? "no_policy"
        : endsAt <= now ? "past" : "within";

    if (state === "held") summary.under_legal_hold += 1;
    else if (state === "no_policy") summary.no_policy += 1;
    else if (state === "past") summary.past_retention += 1;
    else summary.within_retention += 1;

    if (state !== "no_policy") {
      const key = doc.target_country?.toUpperCase() || "Unspecified";
      byCountry.set(key, (byCountry.get(key) ?? 0) + 1);
    }
    if (endsAt) {
      const q = `${endsAt.getUTCFullYear()}-Q${Math.floor(endsAt.getUTCMonth() / 3) + 1}`;
      byQuarter.set(q, (byQuarter.get(q) ?? 0) + 1);
    }

    if (daysRemaining != null && daysRemaining <= APPROACHING_WINDOW_DAYS) {
      rows.push({
        document_id: doc.id,
        document_number: doc.document_number,
        title: doc.title,
        target_country: doc.target_country,
        classification: doc.classification,
        approved_at: doc.approved_at,
        policy_id: policy?.id ?? null,
        policy_name: policy?.name ?? null,
        retention_period_days: policy?.retention_period_days ?? null,
        retention_ends_at: endsAt ? endsAt.toISOString() : null,
        days_remaining: daysRemaining,
        under_legal_hold: held,
        state,
      });
    }
  }

  rows.sort((a, b) => (a.days_remaining ?? 0) - (b.days_remaining ?? 0));

  return {
    summary,
    approaching: rows.slice(0, 200),
    by_country: [...byCountry.entries()]
      .map(([country, count]) => ({ country, count }))
      .sort((a, b) => b.count - a.count),
    expiring_by_quarter: [...byQuarter.entries()]
      .map(([quarter, count]) => ({ quarter, count }))
      .sort((a, b) => a.quarter.localeCompare(b.quarter)),
    policies,
  };
}

export interface RetentionReviewItem {
  id: number;
  document_id: number;
  document_number: string | null;
  title: string | null;
  policy_id: number | null;
  policy_name: string | null;
  retention_ends_at: string | null;
  suggested_action: string;
  status: string;
  resolution: string | null;
  resolved_by: number | null;
  resolved_at: string | null;
  created_at: string;
}

export async function listReviewItems(
  tdb: TenantDb, opts: { status?: string } = {},
): Promise<RetentionReviewItem[]> {
  const where = opts.status && opts.status !== "all" ? "WHERE r.status = ?" : "";
  return tdb.all<RetentionReviewItem>(
    `SELECT r.id, r.document_id, r.policy_id, r.retention_ends_at, r.suggested_action,
            r.status, r.resolution, r.resolved_by, r.resolved_at, r.created_at,
            (SELECT d.document_number FROM documents d WHERE d.id = r.document_id) AS document_number,
            (SELECT d.title FROM documents d WHERE d.id = r.document_id) AS title,
            (SELECT p.name FROM retention_policies p WHERE p.id = r.policy_id) AS policy_name
       FROM retention_review_items r
      ${where}
      ORDER BY r.created_at DESC`,
    opts.status && opts.status !== "all" ? [opts.status] : [],
  );
}

export async function resolveReviewItem(
  tdb: TenantDb, id: number, userId: number, resolution: string,
): Promise<void> {
  await tdb.run(
    `UPDATE retention_review_items
        SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = now()
      WHERE id = ? AND status = 'open'`,
    [resolution, userId, id],
  );
}
