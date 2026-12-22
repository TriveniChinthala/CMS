/**
 * Custom Report Builder — Roadmap #69.
 *
 * What these tests are actually for:
 *
 *  1. THE ALLOWLIST. A report builder turns user-chosen strings into SQL
 *     identifiers, so the tests that matter most are the ones that prove an
 *     unknown or hostile field name is refused — in the select list, in a
 *     filter, in the grouping and in the sort, because every one of those is a
 *     separate path into the query builder and a gap in any one of them is the
 *     whole hole.
 *
 *  2. VISIBILITY. A report must never surface a document its runner could not
 *     open. The test below runs the SAME saved definition as two different
 *     users and asserts they get different rows — which is both the security
 *     property and the thing that makes `is_shared` safe.
 *
 *  3. TENANT ISOLATION, asserted directly rather than trusted: the runner works
 *     against the raw Db with hand-written tenant predicates (see the module
 *     header in services/reportBuilder.ts), so there is no wrapper to fall back
 *     on if one of those predicates is wrong.
 *
 *  4. That the arithmetic is right — filters, grouping and sort against real
 *     seeded rows, and that CSV and PDF carry the same real values.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { PDFDocument } from "pdf-lib";
import { TEST_URL, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { isOfficeConversionAvailable } from "../src/services/officeConversion.js";
import { extractPdfText } from "../src/services/claimScan.js";
import {
  GROUP_COUNT_KEY,
  MAX_FILTER_VALUES,
  ReportDefinitionError,
  listReportFields,
  normaliseDefinition,
  runReport,
} from "../src/services/reportBuilder.js";
import {
  createSavedReport,
  definitionOf,
  deleteSavedReport,
  getSavedReport,
  listSavedReports,
  updateSavedReport,
} from "../src/services/savedReport.js";
import {
  renderReportCsv,
  renderReportHtml,
  renderReportPdf,
} from "../src/services/reportExport.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
after(async () => { await pool.end().catch(() => undefined); });

let slugCounter = 0;
function uniqueSlug(prefix: string): string {
  slugCounter += 1;
  return `${prefix}-${process.pid}-${slugCounter}-${Math.floor(Math.random() * 1e6)}`;
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

interface Fixture {
  tenantId: number;
  otherTenantId: number;
  adminUserId: number;
  scopedUserId: number;
  adminRoleId: number;
  spocRoleId: number;
  brandAlpha: number;
  brandBeta: number;
  therapyCardio: number;
  divisionOncology: number;
  stageDraft: number;
  stageApproved: number;
  objectTypeId: number;
  lifecycleId: number;
  otherObjectTypeId: number;
  otherLifecycleId: number;
  otherStageId: number;
  otherUserId: number;
  otherBrandId: number;
}

/**
 * Two tenants. In the first: two brands, a division, two stages, and two users
 * — a tenant admin (sees everything) and a brand-scoped non-admin whose scope
 * covers only brandAlpha. The second tenant gets just enough to own a document
 * of its own, which is what the isolation assertions look for.
 */
async function seedFixture(client: pg.PoolClient): Promise<Fixture> {
  const idOf = async (sql: string, params: unknown[]): Promise<number> =>
    (await client.query<{ id: number }>(sql, params)).rows[0]!.id;

  const tenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("report")],
  );
  const otherTenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("reportother")],
  );

  const adminRoleId = await idOf(
    "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Tenant Admin', 'tenant-admin') RETURNING id",
    [tenantId],
  );
  const spocRoleId = await idOf(
    "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Country SPOC', 'country-spoc') RETURNING id",
    [tenantId],
  );
  const adminUserId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Report Admin', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("admin")}@test.local`],
  );
  const scopedUserId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Scoped Reviewer', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("scoped")}@test.local`],
  );
  await client.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
    [tenantId, adminUserId, adminRoleId],
  );

  const brandAlpha = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Alphacillin') RETURNING id", [tenantId],
  );
  const brandBeta = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Betamab') RETURNING id", [tenantId],
  );
  // Brand DAC: the scoped user's role carries a brand scope covering only
  // Alphacillin, which is what getBrandScopeForUser reads.
  await client.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES ($1, $2, $3, $4)",
    [tenantId, scopedUserId, spocRoleId, JSON.stringify({ brand_ids: [brandAlpha] })],
  );

  const therapyCardio = await idOf(
    "INSERT INTO therapy_areas (tenant_id, name) VALUES ($1, 'Cardiometabolic') RETURNING id", [tenantId],
  );
  const divisionOncology = await idOf(
    "INSERT INTO divisions (tenant_id, name, slug) VALUES ($1, 'Oncology', 'oncology') RETURNING id",
    [tenantId],
  );

  const objectTypeId = await idOf(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'RPT') RETURNING id",
    [tenantId],
  );
  const lifecycleId = await idOf(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1) RETURNING id`,
    [tenantId, objectTypeId],
  );
  const stateDraft = await idOf(
    "INSERT INTO document_states (tenant_id, name, slug) VALUES ($1, 'Draft', 'draft') RETURNING id",
    [tenantId],
  );
  const stateApproved = await idOf(
    "INSERT INTO document_states (tenant_id, name, slug) VALUES ($1, 'Approved', 'approved') RETURNING id",
    [tenantId],
  );
  const stageDraft = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, document_state_id)
     VALUES ($1, $2, 'Draft', 'draft', 0, $3) RETURNING id`,
    [tenantId, lifecycleId, stateDraft],
  );
  const stageApproved = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, document_state_id)
     VALUES ($1, $2, 'Approved', 'approved', 1, $3) RETURNING id`,
    [tenantId, lifecycleId, stateApproved],
  );

  // --- the other tenant ----------------------------------------------------
  const otherUserId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Other Tenant User', 'active') RETURNING id`,
    [otherTenantId, `${uniqueSlug("other")}@test.local`],
  );
  const otherBrandId = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Alphacillin') RETURNING id", [otherTenantId],
  );
  const otherObjectTypeId = await idOf(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'OTH') RETURNING id",
    [otherTenantId],
  );
  const otherLifecycleId = await idOf(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1) RETURNING id`,
    [otherTenantId, otherObjectTypeId],
  );
  const otherStageId = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index)
     VALUES ($1, $2, 'Draft', 'draft', 0) RETURNING id`,
    [otherTenantId, otherLifecycleId],
  );

  return {
    tenantId, otherTenantId, adminUserId, scopedUserId, adminRoleId, spocRoleId,
    brandAlpha, brandBeta, therapyCardio, divisionOncology, stageDraft, stageApproved,
    objectTypeId, lifecycleId,
    otherObjectTypeId, otherLifecycleId, otherStageId, otherUserId, otherBrandId,
  };
}

let docSeq = 0;
async function seedDocument(
  client: pg.PoolClient,
  fx: Fixture,
  o: {
    title: string;
    brandId?: number | null;
    stageId?: number;
    country?: string | null;
    contentType?: string;
    priority?: string;
    divisionId?: number | null;
    createdBy?: number;
    tenantId?: number;
    objectTypeId?: number;
    lifecycleId?: number;
  },
): Promise<number> {
  docSeq += 1;
  const tenantId = o.tenantId ?? fx.tenantId;
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, content_type, brand_id, therapy_area_id, target_country, division_id, priority)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      tenantId,
      o.objectTypeId ?? fx.objectTypeId,
      o.lifecycleId ?? fx.lifecycleId,
      `RPT-2026-${String(docSeq).padStart(4, "0")}`,
      o.title,
      o.stageId ?? fx.stageDraft,
      o.createdBy ?? fx.adminUserId,
      o.contentType ?? "promotional",
      o.brandId === undefined ? fx.brandAlpha : o.brandId,
      tenantId === fx.tenantId ? fx.therapyCardio : null,
      o.country === undefined ? "IN" : o.country,
      o.divisionId ?? null,
      o.priority ?? "medium",
    ],
  );
  return rows[0]!.id;
}

/**
 * Four documents in the main tenant, spread across both brands, two stages,
 * two countries and two priorities, plus one in the other tenant carrying a
 * title that would match every filter the isolation tests use.
 */
async function seedAll(client: pg.PoolClient) {
  const fx = await seedFixture(client);
  const alphaOne = await seedDocument(client, fx, {
    title: "Alphacillin cardiology leave-behind",
    stageId: fx.stageApproved, priority: "high", divisionId: fx.divisionOncology,
  });
  const alphaTwo = await seedDocument(client, fx, {
    title: "Alphacillin patient starter kit", country: "US",
  });
  const betaOne = await seedDocument(client, fx, {
    title: "Betamab oncology detail aid", brandId: fx.brandBeta, priority: "high",
  });
  const betaTwo = await seedDocument(client, fx, {
    title: "Betamab compliance training deck",
    brandId: fx.brandBeta, contentType: "non_promotional", country: null,
  });
  const foreign = await seedDocument(client, fx, {
    title: "Alphacillin cardiology leave-behind",
    tenantId: fx.otherTenantId, objectTypeId: fx.otherObjectTypeId,
    lifecycleId: fx.otherLifecycleId, stageId: fx.otherStageId,
    createdBy: fx.otherUserId, brandId: fx.otherBrandId,
  });
  return { fx, alphaOne, alphaTwo, betaOne, betaTwo, foreign };
}

function tdbFor(db: Db, tenantId: number): TenantDb {
  return getTenantDb(db, tenantId) as unknown as TenantDb;
}

/** Run as the tenant admin — the "sees everything in this tenant" case. */
function asAdmin(db: Db, fx: Fixture, definition: unknown, opts = {}) {
  return runReport(
    db, tdbFor(db, fx.tenantId), fx.tenantId, fx.adminUserId, [fx.adminRoleId], definition, opts,
  );
}

/** Run as the brand-scoped non-admin. */
function asScoped(db: Db, fx: Fixture, definition: unknown, opts = {}) {
  return runReport(
    db, tdbFor(db, fx.tenantId), fx.tenantId, fx.scopedUserId, [fx.spocRoleId], definition, opts,
  );
}

const ALL_DOC_FIELDS = {
  entity: "documents",
  fields: ["document_number", "title", "brand_name", "target_country", "priority"],
  filters: [],
  groupBy: null,
  sort: [{ field: "document_number", direction: "asc" }],
};

// ---------------------------------------------------------------------------
// The allowlist
// ---------------------------------------------------------------------------

describe("reportBuilder — the field allowlist", () => {
  it("rejects an unknown field in the select list", () => {
    assert.throws(
      () => normaliseDefinition({ ...ALL_DOC_FIELDS, fields: ["title", "password_hash"] }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
    );
  });

  it("rejects a field name carrying SQL, rather than escaping it", () => {
    // The point is that these are not "sanitised" into something safe — they
    // are simply not keys in the registry, so they never reach a query.
    const hostile = [
      "title, (SELECT password_hash FROM users LIMIT 1)",
      "d.title) UNION SELECT password_hash FROM users --",
      "title\"; DROP TABLE documents; --",
      "*",
    ];
    for (const field of hostile) {
      assert.throws(
        () => normaliseDefinition({ ...ALL_DOC_FIELDS, fields: [field] }),
        (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
        `must refuse ${field}`,
      );
    }
  });

  it("refuses prototype keys rather than resolving them off Object.prototype", () => {
    for (const field of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.throws(
        () => normaliseDefinition({ ...ALL_DOC_FIELDS, fields: [field] }),
        (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
        `must refuse ${field}`,
      );
    }
  });

  it("rejects an unknown field in a filter, a grouping and a sort", () => {
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS,
        filters: [{ field: "password_hash", op: "eq", value: "x" }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
    );
    assert.throws(
      () => normaliseDefinition({ ...ALL_DOC_FIELDS, groupBy: "password_hash" }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
    );
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS, sort: [{ field: "password_hash", direction: "asc" }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
    );
  });

  it("rejects an unknown entity, an unknown operator and a bad value", () => {
    assert.throws(
      () => normaliseDefinition({ ...ALL_DOC_FIELDS, entity: "users" }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_entity",
    );
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS, filters: [{ field: "title", op: "regex", value: "x" }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_operator",
    );
    // `contains` is text-only; risk score is a number.
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS,
        filters: [{ field: "compliance_risk_score", op: "contains", value: "7" }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "operator_not_allowed",
    );
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS,
        filters: [{ field: "compliance_risk_score", op: "gt", value: "12; DROP TABLE documents" }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "invalid_value",
    );
  });

  it("bounds an IN list and requires at least one field", () => {
    assert.throws(
      () => normaliseDefinition({ ...ALL_DOC_FIELDS, fields: [] }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "no_fields",
    );
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS,
        filters: [{ field: "target_country", op: "in", value: [] }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "empty_in_list",
    );
    assert.throws(
      () => normaliseDefinition({
        ...ALL_DOC_FIELDS,
        filters: [{
          field: "target_country", op: "in",
          value: Array.from({ length: MAX_FILTER_VALUES + 1 }, (_, i) => `C${i}`),
        }],
      }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "too_many_values",
    );
  });

  it("refuses a free-text field as a grouping", () => {
    assert.throws(
      () => normaliseDefinition({ ...ALL_DOC_FIELDS, groupBy: "title" }),
      (e: unknown) => e instanceof ReportDefinitionError && e.code === "field_not_groupable",
    );
  });

  it("publishes a non-empty field vocabulary for both entities", () => {
    for (const entity of ["documents", "claims"] as const) {
      const fields = listReportFields(entity);
      assert.ok(fields.length > 5, `${entity} should expose a real field list`);
      assert.ok(fields.every((f) => f.key && f.label && f.type));
    }
  });

  it("still refuses an unknown field at RUN time, not only at save time", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      // Simulates a row written by an older build or edited in the database:
      // the definition never passed through normaliseDefinition on the way in.
      await assert.rejects(
        () => asAdmin(db, fx, { ...ALL_DOC_FIELDS, fields: ["title", "password_hash"] }),
        (e: unknown) => e instanceof ReportDefinitionError && e.code === "unknown_field",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Filters, grouping, sort
// ---------------------------------------------------------------------------

describe("reportBuilder — filters, grouping and sort", () => {
  it("returns every document in the tenant for an unfiltered admin run", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, ALL_DOC_FIELDS);
      assert.equal(result.total, 4);
      assert.equal(result.rows.length, 4);
      assert.deepEqual(
        result.columns.map((c) => c.key),
        ["document_number", "title", "brand_name", "target_country", "priority"],
      );
      // The brand join really resolved, rather than returning the id.
      assert.ok(result.rows.some((r) => r.brand_name === "Alphacillin"));
      assert.ok(result.rows.some((r) => r.brand_name === "Betamab"));
    });
  });

  it("applies an equality filter", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "brand_name", op: "eq", value: "Betamab" }],
      });
      assert.equal(result.total, 2);
      assert.ok(result.rows.every((r) => r.brand_name === "Betamab"));
    });
  });

  it("applies contains, in and is_null filters", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);

      const contains = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "title", op: "contains", value: "starter" }],
      });
      assert.equal(contains.total, 1);
      assert.equal(contains.rows[0]!.title, "Alphacillin patient starter kit");

      const inList = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "target_country", op: "in", value: ["US", "IN"] }],
      });
      assert.equal(inList.total, 3);

      const nulls = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "target_country", op: "is_null" }],
      });
      assert.equal(nulls.total, 1);
      assert.equal(nulls.rows[0]!.title, "Betamab compliance training deck");
    });
  });

  it("ANDs several filters together", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [
          { field: "priority", op: "eq", value: "high" },
          { field: "brand_name", op: "eq", value: "Betamab" },
        ],
      });
      assert.equal(result.total, 1);
      assert.equal(result.rows[0]!.title, "Betamab oncology detail aid");
    });
  });

  it("sorts ascending and descending, with NULLs last either way", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const asc = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, sort: [{ field: "title", direction: "asc" }],
      });
      const titlesAsc = asc.rows.map((r) => r.title);
      assert.deepEqual(titlesAsc, [...titlesAsc].sort());

      const desc = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, sort: [{ field: "title", direction: "desc" }],
      });
      assert.deepEqual(desc.rows.map((r) => r.title), [...titlesAsc].reverse());

      const byCountry = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, sort: [{ field: "target_country", direction: "asc" }],
      });
      assert.equal(byCountry.rows[byCountry.rows.length - 1]!.target_country, null);
    });
  });

  it("groups and counts", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, groupBy: "brand_name", sort: [],
      });
      assert.equal(result.grouped, true);
      assert.equal(result.total, 2, "two distinct brands");
      assert.deepEqual(result.columns.map((c) => c.key), ["brand_name", GROUP_COUNT_KEY]);
      const byBrand = Object.fromEntries(
        result.rows.map((r) => [r.brand_name, r[GROUP_COUNT_KEY]]),
      );
      assert.deepEqual(byBrand, { Alphacillin: 2, Betamab: 2 });
      // Counts come back as real numbers, not the bigint strings pg emits.
      assert.equal(typeof result.rows[0]![GROUP_COUNT_KEY], "number");
    });
  });

  it("combines a filter with a grouping", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "priority", op: "eq", value: "high" }],
        groupBy: "brand_name",
        sort: [{ field: GROUP_COUNT_KEY, direction: "desc" }],
      });
      assert.equal(result.total, 2);
      assert.deepEqual(
        Object.fromEntries(result.rows.map((r) => [r.brand_name, r[GROUP_COUNT_KEY]])),
        { Alphacillin: 1, Betamab: 1 },
      );
    });
  });

  it("drops a sort a grouped report cannot honour, and says so", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        groupBy: "brand_name",
        sort: [{ field: "title", direction: "asc" }],
      });
      // Not silently: applied_sort is what actually happened.
      assert.deepEqual(result.applied_sort, []);
      assert.equal(result.grouped, true);
    });
  });

  it("caps rows and reports truncation honestly", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, ALL_DOC_FIELDS, { limit: 2 });
      assert.equal(result.rows.length, 2);
      assert.equal(result.total, 4);
      assert.equal(result.truncated, true);

      const all = await asAdmin(db, fx, ALL_DOC_FIELDS, { limit: 100 });
      assert.equal(all.truncated, false);
    });
  });

  it("reports over claims as well as documents", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by, name)
         VALUES ($1, 'Reduces CV events by 38%', 'efficacy', $2, 'approved', $3, 'CV efficacy')`,
        [fx.tenantId, fx.brandAlpha, fx.adminUserId],
      );
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by, name)
         VALUES ($1, 'Once-daily dosing', 'dosage', $2, 'draft', $3, 'Dosing')`,
        [fx.tenantId, fx.brandBeta, fx.adminUserId],
      );
      const result = await asAdmin(db, fx, {
        entity: "claims",
        fields: ["name", "claim_type", "approval_status", "brand_name"],
        filters: [{ field: "approval_status", op: "eq", value: "approved" }],
        groupBy: null,
        sort: [{ field: "name", direction: "asc" }],
      });
      assert.equal(result.total, 1);
      assert.equal(result.rows[0]!.name, "CV efficacy");
      assert.equal(result.rows[0]!.brand_name, "Alphacillin");
    });
  });
});

// ---------------------------------------------------------------------------
// Visibility and tenant isolation
// ---------------------------------------------------------------------------

describe("reportBuilder — visibility and tenant isolation", () => {
  it("never returns a document the running user cannot read", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);

      const admin = await asAdmin(db, fx, ALL_DOC_FIELDS);
      assert.equal(admin.total, 4);

      // The scoped user is brand-scoped to Alphacillin AND has no granting
      // path onto documents the admin created, so the visibility predicate
      // leaves them nothing — exactly as the documents list would.
      const scoped = await asScoped(db, fx, ALL_DOC_FIELDS);
      assert.ok(scoped.total < admin.total, "a scoped user must not see everything");
      assert.ok(
        scoped.rows.every((r) => r.brand_name === "Alphacillin"),
        "a Betamab document must never reach an Alphacillin-scoped user",
      );
    });
  });

  it("gives a scoped user their own documents but not a colleague's other-brand ones", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      // Created by the scoped user: the "creator" granting path applies, but
      // the brand narrowing gate still does not.
      await seedDocument(client, fx, {
        title: "Alphacillin field note", createdBy: fx.scopedUserId,
      });
      await seedDocument(client, fx, {
        title: "Betamab field note", brandId: fx.brandBeta, createdBy: fx.scopedUserId,
      });

      const scoped = await asScoped(db, fx, ALL_DOC_FIELDS);
      const titles = scoped.rows.map((r) => r.title);
      assert.ok(titles.includes("Alphacillin field note"));
      assert.ok(
        !titles.includes("Betamab field note"),
        "brand scope narrows even a document the user created",
      );
    });
  });

  it("applies the brand DAC scope to a claims report too", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by, name)
         VALUES ($1, 'Alpha claim', 'efficacy', $2, 'approved', $3, 'Alpha')`,
        [fx.tenantId, fx.brandAlpha, fx.adminUserId],
      );
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by, name)
         VALUES ($1, 'Beta claim', 'efficacy', $2, 'approved', $3, 'Beta')`,
        [fx.tenantId, fx.brandBeta, fx.adminUserId],
      );
      const def = {
        entity: "claims", fields: ["name", "brand_name"], filters: [],
        groupBy: null, sort: [{ field: "name", direction: "asc" }],
      };
      assert.equal((await asAdmin(db, fx, def)).total, 2);
      const scoped = await asScoped(db, fx, def);
      assert.equal(scoped.total, 1);
      assert.equal(scoped.rows[0]!.name, "Alpha");
    });
  });

  it("never crosses a tenant boundary, for documents or for claims", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, foreign } = await seedAll(client);
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by, name)
         VALUES ($1, 'Foreign claim', 'efficacy', $2, 'approved', $3, 'Foreign')`,
        [fx.otherTenantId, fx.otherBrandId, fx.otherUserId],
      );

      // The other tenant's document carries the SAME title as one of ours, so
      // a missing tenant predicate would show up as a duplicate row.
      const docs = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS,
        filters: [{ field: "title", op: "eq", value: "Alphacillin cardiology leave-behind" }],
      });
      assert.equal(docs.total, 1, "the other tenant's identically-titled document must not appear");

      const claims = await asAdmin(db, fx, {
        entity: "claims", fields: ["name"], filters: [], groupBy: null, sort: [],
      });
      assert.ok(!claims.rows.some((r) => r.name === "Foreign"));

      // And the other tenant, running the same report, sees only its own.
      const theirs = await runReport(
        db, tdbFor(db, fx.otherTenantId), fx.otherTenantId, fx.otherUserId, [],
        ALL_DOC_FIELDS,
      );
      assert.equal(theirs.total, 1);
      assert.equal(theirs.rows[0]!.document_number, (await client.query<{ document_number: string }>(
        "SELECT document_number FROM documents WHERE id = $1", [foreign],
      )).rows[0]!.document_number);
    });
  });

  it("does not leak another tenant's rows through a grouped report either", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const grouped = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, groupBy: "brand_name", sort: [],
      });
      const total = grouped.rows.reduce((n, r) => n + Number(r[GROUP_COUNT_KEY]), 0);
      assert.equal(total, 4, "group counts must sum to this tenant's documents only");
    });
  });
});

// ---------------------------------------------------------------------------
// Saved reports: private vs shared
// ---------------------------------------------------------------------------

describe("savedReport — private and shared", () => {
  it("keeps a private report out of another user's list", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const tdb = tdbFor(db, fx.tenantId);

      const mine = await createSavedReport(tdb, fx.adminUserId, "Admin only", ALL_DOC_FIELDS, false);
      assert.equal(mine.is_shared, false);

      const theirList = await listSavedReports(tdb, fx.scopedUserId, false);
      assert.equal(theirList.length, 0);
      assert.equal(await getSavedReport(tdb, fx.scopedUserId, false, mine.id), undefined);
    });
  });

  it("shows a shared report to another user, who may run but not edit it", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const tdb = tdbFor(db, fx.tenantId);

      const shared = await createSavedReport(
        tdb, fx.adminUserId, "Everything, shared", ALL_DOC_FIELDS, true,
      );

      const theirs = await getSavedReport(tdb, fx.scopedUserId, false, shared.id);
      assert.ok(theirs, "a shared report must be visible to the tenant");
      assert.equal(theirs!.can_edit, false);
      assert.equal(theirs!.created_by, fx.adminUserId);

      // Runnable — and, crucially, under THEIR visibility, not the author's.
      const authorRun = await asAdmin(db, fx, definitionOf(shared));
      const otherRun = await asScoped(db, fx, definitionOf(theirs!));
      assert.equal(authorRun.total, 4);
      assert.ok(
        otherRun.total < authorRun.total,
        "a shared report must not hand over the author's access",
      );

      // Not editable, and not deletable.
      await assert.rejects(
        () => updateSavedReport(tdb, fx.scopedUserId, false, shared.id, { name: "Hijacked" }),
        (e: unknown) => (e as { code?: string }).code === "forbidden",
      );
      await assert.rejects(
        () => deleteSavedReport(tdb, fx.scopedUserId, false, shared.id),
        (e: unknown) => (e as { code?: string }).code === "forbidden",
      );
    });
  });

  it("lets the author rename, redefine, unshare and delete", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.adminUserId, "Draft", ALL_DOC_FIELDS, true);

      const renamed = await updateSavedReport(tdb, fx.adminUserId, false, report.id, {
        name: "Approved promo",
        definition: {
          ...ALL_DOC_FIELDS,
          filters: [{ field: "brand_name", op: "eq", value: "Betamab" }],
        },
        is_shared: false,
      } as never);
      assert.equal(renamed.name, "Approved promo");
      assert.equal(renamed.filters.length, 1);

      // is_shared was passed under the API's snake_case name, which the
      // service does not read — confirm the explicit camelCase path works.
      const unshared = await updateSavedReport(tdb, fx.adminUserId, false, report.id, {
        isShared: false,
      });
      assert.equal(unshared.is_shared, false);
      assert.equal(await getSavedReport(tdb, fx.scopedUserId, false, report.id), undefined);

      await deleteSavedReport(tdb, fx.adminUserId, false, report.id);
      assert.equal(await getSavedReport(tdb, fx.adminUserId, false, report.id), undefined);
    });
  });

  it("lets a tenant admin administer someone else's SHARED report, never a private one (CMS-303)", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const tdb = tdbFor(db, fx.tenantId);
      const priv = await createSavedReport(
        tdb, fx.scopedUserId, "Reviewer's private", ALL_DOC_FIELDS, false,
      );
      for (const attempt of [
        () => updateSavedReport(tdb, fx.adminUserId, true, priv.id, { isShared: true }),
        () => deleteSavedReport(tdb, fx.adminUserId, true, priv.id),
      ]) {
        await assert.rejects(attempt, (e: unknown) => (e as { code?: string }).code === "not_found");
      }

      const theirs = await createSavedReport(
        tdb, fx.scopedUserId, "Reviewer's own", ALL_DOC_FIELDS, true,
      );
      const seen = await getSavedReport(tdb, fx.scopedUserId, false, theirs.id);
      assert.ok(seen);

      const updated = await updateSavedReport(tdb, fx.adminUserId, true, theirs.id, {
        name: "Renamed by admin",
      });
      assert.equal(updated.name, "Renamed by admin");
      // Still owned by the original author.
      assert.equal(updated.created_by, fx.scopedUserId);
      await deleteSavedReport(tdb, fx.adminUserId, true, theirs.id);
    });
  });

  it("refuses a duplicate name for the same author and validates on save", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const tdb = tdbFor(db, fx.tenantId);
      await createSavedReport(tdb, fx.adminUserId, "Q3", ALL_DOC_FIELDS, false);
      await assert.rejects(
        () => createSavedReport(tdb, fx.adminUserId, "Q3", ALL_DOC_FIELDS, false),
        (e: unknown) => (e as { code?: string }).code === "name_taken",
      );
      // A different author may reuse the name.
      await createSavedReport(tdb, fx.scopedUserId, "Q3", ALL_DOC_FIELDS, false);

      await assert.rejects(
        () => createSavedReport(
          tdb, fx.adminUserId, "Bad", { ...ALL_DOC_FIELDS, fields: ["password_hash"] }, false,
        ),
        (e: unknown) => e instanceof ReportDefinitionError,
      );
    });
  });

  it("keeps saved reports inside their tenant", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const mine = await createSavedReport(
        tdbFor(db, fx.tenantId), fx.adminUserId, "Mine", ALL_DOC_FIELDS, true,
      );
      const otherTdb = tdbFor(db, fx.otherTenantId);
      assert.equal(await getSavedReport(otherTdb, fx.otherUserId, true, mine.id), undefined);
      assert.equal((await listSavedReports(otherTdb, fx.otherUserId, true)).length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

describe("reportExport — CSV and PDF", () => {
  it("writes a CSV with the real values, correctly quoted", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      await seedDocument(client, fx, { title: 'Quote "me", please' });

      const result = await asAdmin(db, fx, {
        ...ALL_DOC_FIELDS, sort: [{ field: "title", direction: "asc" }],
      });
      const csv = renderReportCsv(result);
      const lines = csv.split("\n");

      assert.equal(lines[0], "Document number,Title,Brand,Target country,Priority");
      assert.equal(lines.length, result.rows.length + 1);
      assert.ok(csv.includes("Alphacillin cardiology leave-behind"));
      assert.ok(csv.includes("Betamab oncology detail aid"));
      // A comma and an embedded quote must be quoted and doubled.
      assert.ok(csv.includes('"Quote ""me"", please"'), csv);
      // A NULL country renders as an empty field, not the string "null".
      assert.ok(!csv.includes("null"), csv);
    });
  });

  it("writes a CSV of a grouped report", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, { ...ALL_DOC_FIELDS, groupBy: "brand_name", sort: [] });
      const csv = renderReportCsv(result);
      assert.equal(csv.split("\n")[0], "Brand,Count");
      assert.ok(/Alphacillin,2/.test(csv), csv);
      assert.ok(/Betamab,2/.test(csv), csv);
    });
  });

  it("escapes HTML in the rendered report rather than emitting markup", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      await seedDocument(client, fx, { title: "<script>alert(1)</script> detail aid" });
      const result = await asAdmin(db, fx, ALL_DOC_FIELDS);
      const html = renderReportHtml({
        reportName: "Injection & friends", result, generatedAt: new Date(),
      });
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "title must be escaped");
      assert.ok(!html.includes("<script>alert(1)</script>"));
      assert.ok(html.includes("Injection &amp; friends"), "the report name must be escaped too");
    });
  });

  it("produces a real PDF whose text carries the report's data", async (t) => {
    if (!isOfficeConversionAvailable()) {
      t.skip("LibreOffice not installed in this environment");
      return;
    }
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, ALL_DOC_FIELDS);
      const pdf = await renderReportPdf({
        reportName: "Content inventory",
        result,
        generatedAt: new Date(),
        runByName: "Report Admin",
      });

      assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
      const parsed = await PDFDocument.load(pdf);
      assert.ok(parsed.getPageCount() >= 1);

      // Magic bytes prove nothing about the CONTENT — read the text back out.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-pdf-assert-"));
      try {
        const p = path.join(dir, "report.pdf");
        fs.writeFileSync(p, pdf);
        const text = (await extractPdfText(p)).map((pg_) => pg_.text).join(" ");
        assert.ok(text.includes("Content inventory"), "the report name must appear");
        assert.ok(text.includes("Alphacillin"), "a real brand value must appear");
        assert.ok(text.includes("Betamab"), "every row must be typeset, not just the first");
        assert.ok(text.includes("Report Admin"), "the run-as attribution must appear");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("leaves no temp directory behind after a PDF render", async (t) => {
    if (!isOfficeConversionAvailable()) { t.skip("LibreOffice not installed"); return; }
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedAll(client);
      const result = await asAdmin(db, fx, ALL_DOC_FIELDS);
      const before = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("report-export-"));
      await renderReportPdf({ reportName: "Temp check", result, generatedAt: new Date() });
      const afterDirs = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("report-export-"));
      assert.deepEqual(afterDirs.sort(), before.sort());
    });
  });
});
