/**
 * Shared fixture for the seven "innovation" feature test suites (risk score,
 * velocity, SLA prediction, regulatory rules, content reuse, mission control,
 * agency portal).
 *
 * Builds one realistic tenant: a 5-stage promotional lifecycle with forward +
 * send-back transitions, two brands on two molecules in two therapy areas,
 * real content_taxonomy rows, an approved claim library with an efficacy/safety
 * pairing, and the roles/users the workflow needs. Each suite layers its own
 * documents and transitions on top.
 *
 * Not in the `tests/*.test.ts` glob, so it is never collected as a test file.
 */

import "./loadTestEnv.js";
import type pg from "pg";
import { makeDb, truncateAllTenants } from "./pgTestDb.js";
import { getTenantDb, type TenantDb } from "../../src/db/pg/tenantDb.js";
import type { Db } from "../../src/db/pg/index.js";
import { ensureRiskScoreConfig } from "../../src/services/analytics/risk-scorer.js";
import { ensureBaselineRegulatoryRules } from "../../src/services/compliance/regulatory-engine.js";

export const TENANT_ID = 1;

export interface InnovationFixture {
  tenantId: number;
  objectTypeId: number;
  lifecycleId: number;
  stages: {
    draft: number;
    brandReview: number;
    medicalReview: number;
    regulatoryReview: number;
    approved: number;
  };
  transitions: {
    draftToBrand: number;
    brandToMedical: number;
    brandToDraft: number;       // send_back
    medicalToRegulatory: number;
    medicalToBrand: number;     // send_back
    regulatoryToApproved: number;
    regulatoryToMedical: number; // send_back
  };
  roles: {
    author: number;
    brandManager: number;
    medical: number;
    regulatory: number;
    admin: number;
    viewer: number;
  };
  users: {
    author: number;
    brandManager: number;
    medical: number;
    regulatory: number;
    admin: number;
    outsider: number;
  };
  brands: { alpha: number; beta: number };
  molecules: { alpha: number; beta: number };
  therapyAreas: { cardio: number; onco: number };
  contentTypes: {
    printAdvertising: number;
    brochure: number;
    socialMedia: number;
    presentation: number;
  };
  claims: {
    efficacyAlpha: number;
    safetyAlpha: number;
    dosageAlpha: number;
    differentiatorAlpha: number;
    clinicalAlpha: number;
    adminAlpha: number;
  };
}

export async function resetDb(pool: pg.Pool): Promise<void> {
  // Deadlock-retrying: detached fire-and-forget notification work can still be
  // in flight on the app pool when this runs. See truncateAllTenants.
  await truncateAllTenants(pool);
}

export async function seedInnovationFixture(db: Db): Promise<InnovationFixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const role = async (name: string, slug: string) =>
    Number((await tdb.run(
      "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
      [name, slug],
    )).lastInsertRowid);
  const roles = {
    author: await role("Author", "author"),
    brandManager: await role("Brand Manager", "brand-manager"),
    medical: await role("Medical Reviewer", "medical-reviewer"),
    regulatory: await role("Regulatory Reviewer", "regulatory-reviewer"),
    admin: await role("Tenant Admin", "tenant-admin"),
    viewer: await role("Viewer", "viewer"),
  };

  const user = async (email: string, name: string) =>
    Number((await tdb.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
      [email, name],
    )).lastInsertRowid);
  const users = {
    author: await user("author@h.com", "Ann Author"),
    brandManager: await user("bm@h.com", "Bea Brand"),
    medical: await user("med@h.com", "Dr. Mehta"),
    regulatory: await user("reg@h.com", "Raj Regulatory"),
    admin: await user("admin@h.com", "Ada Admin"),
    outsider: await user("out@h.com", "Otto Outsider"),
  };
  const grant = async (userId: number, roleId: number) =>
    tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
  await grant(users.author, roles.author);
  await grant(users.brandManager, roles.brandManager);
  await grant(users.medical, roles.medical);
  await grant(users.regulatory, roles.regulatory);
  await grant(users.admin, roles.admin);
  await grant(users.outsider, roles.viewer);

  // --- Reference data -------------------------------------------------------
  const ta = async (name: string) =>
    Number((await tdb.run("INSERT INTO therapy_areas (name) VALUES (?)", [name])).lastInsertRowid);
  const therapyAreas = { cardio: await ta("Cardiology"), onco: await ta("Oncology") };

  const molecule = async (inn: string, taId: number) =>
    Number((await tdb.run(
      "INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES (?, ?, 'active')",
      [inn, taId],
    )).lastInsertRowid);
  const molecules = {
    alpha: await molecule("alphacillin", therapyAreas.cardio),
    beta: await molecule("betazolam", therapyAreas.onco),
  };

  // Brand "Alpha" is deliberately backdated 3 years so the product-age factor
  // scores it as an established product; "Beta" keeps today's created_at so it
  // reads as a brand-new launch.
  const brandAlpha = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id, created_at) VALUES ('Alpha', 'active', ?, ?)",
    [molecules.alpha, "2022-01-15 09:00:00"],
  )).lastInsertRowid);
  const brandBeta = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id) VALUES ('Beta', 'active', ?)",
    [molecules.beta],
  )).lastInsertRowid);
  const brands = { alpha: brandAlpha, beta: brandBeta };

  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('IN', 'India', 1)",
  );
  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('US', 'United States', 0)",
  );
  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('GB', 'United Kingdom', 0)",
  );

  const ct = async (code: string, label: string, order: number) =>
    Number((await tdb.run(
      `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
       VALUES (?, ?, 'Material', ?, 1, 1)`,
      [code, label, order],
    )).lastInsertRowid);
  const contentTypes = {
    printAdvertising: await ct("print_advertising", "Print Advertising", 1),
    brochure: await ct("brochure", "Brochure", 2),
    socialMedia: await ct("social_media", "Social Media", 3),
    presentation: await ct("presentation", "Presentation", 4),
  };

  // --- Workflow -------------------------------------------------------------
  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo Material', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Standard MLR', 'standard-mlr', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (
    name: string, slug: string, order: number, owner: number | null,
    sla: number | null, issuesCode: number,
  ) =>
    Number((await tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, sla_days, issues_approval_code)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [lifecycleId, name, slug, order, owner, sla, issuesCode],
    )).lastInsertRowid);
  const stages = {
    draft: await stage("Draft", "draft", 0, roles.author, null, 0),
    brandReview: await stage("Brand Review", "brand-review", 1, roles.brandManager, 3, 0),
    medicalReview: await stage("Medical Review", "medical-review", 2, roles.medical, 5, 0),
    regulatoryReview: await stage("Regulatory Review", "regulatory-review", 3, roles.regulatory, 4, 0),
    approved: await stage("Approved", "approved", 4, roles.admin, null, 1),
  };

  const txn = async (from: number, to: number, label: string, type: string, roleId: number | null) =>
    Number((await tdb.run(
      `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
      [lifecycleId, from, to, label, type, roleId],
    )).lastInsertRowid);
  const transitions = {
    draftToBrand: await txn(stages.draft, stages.brandReview, "Submit for Review", "forward", roles.author),
    brandToMedical: await txn(stages.brandReview, stages.medicalReview, "Brand Approved", "forward", roles.brandManager),
    brandToDraft: await txn(stages.brandReview, stages.draft, "Send Back to Author", "send_back", roles.brandManager),
    medicalToRegulatory: await txn(stages.medicalReview, stages.regulatoryReview, "Medical Approved", "forward", roles.medical),
    medicalToBrand: await txn(stages.medicalReview, stages.brandReview, "Send Back to Brand", "send_back", roles.medical),
    regulatoryToApproved: await txn(stages.regulatoryReview, stages.approved, "Regulatory Approved", "forward", roles.regulatory),
    regulatoryToMedical: await txn(stages.regulatoryReview, stages.medicalReview, "Send Back for Medical", "send_back", roles.regulatory),
  };

  // --- Claims library (all approved so they can be linked) ------------------
  const claim = async (text: string, type: string, brandId: number, molId: number) =>
    Number((await tdb.run(
      `INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, approval_status, approved_at, created_by)
       VALUES (?, ?, ?, ?, 'approved', '2024-01-01 00:00:00', ?)`,
      [text, type, brandId, molId, users.medical],
    )).lastInsertRowid);
  const claims = {
    efficacyAlpha: await claim("Alpha achieves high clinical cure rates.", "efficacy", brands.alpha, molecules.alpha),
    safetyAlpha: await claim("Alpha has a well-characterised safety profile.", "safety", brands.alpha, molecules.alpha),
    dosageAlpha: await claim("Alpha is dosed once daily.", "dosage", brands.alpha, molecules.alpha),
    differentiatorAlpha: await claim("Alpha is superior to comparator therapy on time to resolution.", "differentiator", brands.alpha, molecules.alpha),
    clinicalAlpha: await claim("Phase 3 studies support Alpha efficacy.", "clinical_evidence", brands.alpha, molecules.alpha),
    adminAlpha: await claim("Alpha is given by intravenous infusion.", "administration", brands.alpha, molecules.alpha),
  };
  await tdb.run(
    "INSERT INTO claim_pairings (efficacy_claim_id, safety_claim_id) VALUES (?, ?)",
    [claims.efficacyAlpha, claims.safetyAlpha],
  );

  // Migration 053 seeds risk_score_config by CROSS JOIN over the tenants that
  // existed when it ran; this fixture creates its tenant afterwards, so the
  // same boot-time backfill the app runs has to run here too.
  await ensureRiskScoreConfig(db);
  // Same for the 35 baseline country regulatory rules (migration 056).
  await ensureBaselineRegulatoryRules(db);

  return {
    tenantId: TENANT_ID,
    objectTypeId, lifecycleId, stages, transitions, roles, users,
    brands, molecules, therapyAreas, contentTypes, claims,
  };
}

// ---------------------------------------------------------------------------
// Document + transition helpers used by the individual suites
// ---------------------------------------------------------------------------

export interface MakeDocumentOpts {
  title?: string;
  number?: string;
  stageId: number;
  createdBy: number;
  brandId?: number | null;
  moleculeId?: number | null;
  therapyAreaId?: number | null;
  documentTypeId?: number | null;
  targetCountry?: string | null;
  countriesJson?: string | null;
  contentType?: "promotional" | "non_promotional";
  createdAt?: string;
  approvedAt?: string | null;
}

let docSeq = 0;

export async function makeDocument(
  tdb: TenantDb,
  fx: InnovationFixture,
  opts: MakeDocumentOpts,
): Promise<number> {
  docSeq += 1;
  const number = opts.number ?? `HET-2026-${String(docSeq).padStart(4, "0")}`;
  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, therapy_area_id, document_type_id, target_country, countries_json,
        content_type, created_at, approved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fx.objectTypeId, fx.lifecycleId, number, opts.title ?? `Doc ${number}`,
      opts.stageId, opts.createdBy,
      opts.brandId ?? null, opts.moleculeId ?? null, opts.therapyAreaId ?? null,
      opts.documentTypeId ?? null, opts.targetCountry ?? null, opts.countriesJson ?? null,
      opts.contentType ?? "promotional",
      opts.createdAt ?? "2026-01-05 09:00:00",
      opts.approvedAt ?? null,
    ],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [documentId, opts.createdBy],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  return documentId;
}

export interface MakeTransitionOpts {
  documentId: number;
  transitionId: number;
  fromStageId: number;
  toStageId: number;
  performedBy: number;
  performedAt: string;
  /** Parallel-review sub-decision: recorded but NOT a stage move. */
  parallelAssignmentId?: number | null;
  isEmergencyBypass?: boolean;
}

/**
 * Insert a document_transitions row directly. The table has an append-only
 * trigger, so rows are written once and never updated — exactly how the engine
 * writes them.
 */
export async function makeTransition(tdb: TenantDb, opts: MakeTransitionOpts): Promise<number> {
  const version = await tdb.get<{ id: number }>(
    "SELECT id FROM document_versions WHERE document_id = ? ORDER BY id DESC LIMIT 1",
    [opts.documentId],
  );
  return Number((await tdb.run(
    `INSERT INTO document_transitions
       (document_id, document_version_id, transition_id, from_stage_id, to_stage_id,
        performed_by, performed_at, parallel_assignment_id, is_emergency_bypass)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      opts.documentId, version!.id, opts.transitionId, opts.fromStageId, opts.toStageId,
      opts.performedBy, opts.performedAt,
      opts.parallelAssignmentId ?? null, opts.isEmergencyBypass ?? false,
    ],
  )).lastInsertRowid);
}

export async function linkClaim(tdb: TenantDb, documentId: number, claimId: number, byUser: number): Promise<void> {
  await tdb.run(
    "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
    [documentId, claimId, byUser],
  );
}

/** Convenience: run `fn` against a freshly seeded tenant, then truncate. */
export async function withInnovationFixture<T>(
  pool: pg.Pool,
  appDb: Db,
  fn: (ctx: InnovationFixture & { tdb: TenantDb; db: Db }) => Promise<T>,
): Promise<T> {
  await resetDb(pool);
  const db = makeDb(pool);
  const fixture = await seedInnovationFixture(db);
  try {
    return await fn({ ...fixture, tdb: getTenantDb(appDb, TENANT_ID), db: appDb });
  } finally {
    await resetDb(pool);
  }
}
