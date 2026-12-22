import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  searchClaims,
  searchDocuments,
  SearchUnavailableError,
} from "../src/services/documentSearch.js";
import type { VisibilityContext } from "../src/services/documentVisibility.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
after(async () => { await pool.end().catch(() => undefined); });

let slugCounter = 0;
function uniqueSlug(prefix: string): string {
  slugCounter += 1;
  return `${prefix}-${process.pid}-${slugCounter}-${Math.floor(Math.random() * 1e6)}`;
}

interface FullFixture {
  tenantId: number;
  otherTenantId: number;
  adminUserId: number;
  scopedUserId: number;
  adminRoleId: number;
  spocRoleId: number;
  brandJardiance: number;
  brandGlycomet: number;
  therapyCardio: number;
  stageDraft: number;
  stageApproved: number;
  stateApproved: number;
  objectTypeId: number;
  lifecycleId: number;
}

/**
 * Two tenants, two brands, a therapy area, two stages (one carrying a
 * document_state so the status facet has something to count), and two users:
 * a tenant admin (sees everything) and a brand-scoped non-admin.
 */
async function seedSearchFixture(client: pg.PoolClient): Promise<FullFixture> {
  const idOf = async (sql: string, params: unknown[]): Promise<number> =>
    (await client.query<{ id: number }>(sql, params)).rows[0].id;

  const tenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("search")],
  );
  const otherTenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("searchother")],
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
     VALUES ($1, $2, 'x', 'Admin', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("admin")}@test.local`],
  );
  const scopedUserId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Scoped', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("scoped")}@test.local`],
  );
  await client.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
    tenantId, adminUserId, adminRoleId,
  ]);
  await client.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
    tenantId, scopedUserId, spocRoleId,
  ]);

  const brandJardiance = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Jardiance') RETURNING id", [tenantId],
  );
  const brandGlycomet = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Glycomet') RETURNING id", [tenantId],
  );
  const therapyCardio = await idOf(
    "INSERT INTO therapy_areas (tenant_id, name) VALUES ($1, 'Cardiometabolic') RETURNING id", [tenantId],
  );

  const objectTypeId = await idOf(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'HET') RETURNING id",
    [tenantId],
  );
  const lifecycleId = await idOf(
    "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active) VALUES ($1, $2, 'Default', 'default', 1) RETURNING id",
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
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, document_state_id, owner_role_id)
     VALUES ($1, $2, 'Draft', 'draft', 0, $3, $4) RETURNING id`,
    [tenantId, lifecycleId, stateDraft, spocRoleId],
  );
  const stageApproved = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, document_state_id)
     VALUES ($1, $2, 'Approved', 'approved', 1, $3) RETURNING id`,
    [tenantId, lifecycleId, stateApproved],
  );

  return {
    tenantId, otherTenantId, adminUserId, scopedUserId, adminRoleId, spocRoleId,
    brandJardiance, brandGlycomet, therapyCardio, stageDraft, stageApproved, stateApproved,
    objectTypeId, lifecycleId,
  };
}

let docSeq = 0;
async function seedDocument(
  client: pg.PoolClient,
  fx: FullFixture,
  options: {
    number?: string;
    title: string;
    stageId?: number;
    brandId?: number | null;
    therapyId?: number | null;
    country?: string | null;
    contentType?: string;
    createdBy?: number;
    tenantId?: number;
  },
): Promise<number> {
  docSeq += 1;
  const tenantId = options.tenantId ?? fx.tenantId;
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, content_type, brand_id, therapy_area_id, target_country)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [
      tenantId, fx.objectTypeId, fx.lifecycleId,
      options.number ?? `HET-2026-${String(docSeq).padStart(4, "0")}`,
      options.title, options.stageId ?? fx.stageDraft,
      options.createdBy ?? fx.adminUserId, options.contentType ?? "promotional",
      options.brandId === undefined ? fx.brandJardiance : options.brandId,
      options.therapyId === undefined ? fx.therapyCardio : options.therapyId,
      options.country === undefined ? "IN" : options.country,
    ],
  );
  return rows[0].id;
}

function adminVisibility(userId: number): VisibilityContext {
  return {
    usePredicate: true,
    isTenantAdmin: true,
    isExternalDesigner: false,
    brandIds: null,
    categoryIds: null,
    divisionIds: null,
    contentTypes: null,
    userId,
    userRoleIds: [],
  };
}

function scopedVisibility(userId: number, brandIds: number[], roleIds: number[]): VisibilityContext {
  return {
    usePredicate: true,
    isTenantAdmin: false,
    isExternalDesigner: false,
    brandIds,
    categoryIds: null,
    divisionIds: null,
    contentTypes: null,
    userId,
    userRoleIds: roleIds,
  };
}

async function seedAll(client: pg.PoolClient) {
  const fx = await seedSearchFixture(client);
  const empaReg = await seedDocument(client, fx, {
    number: "HET-2026-0101",
    title: "EMPA-REG OUTCOME cardiovascular results leave-behind",
    stageId: fx.stageApproved,
  });
  const glycomet = await seedDocument(client, fx, {
    number: "HET-2026-0102",
    title: "Glycomet SR patient starter kit",
    brandId: fx.brandGlycomet,
    country: "US",
  });
  const unrelated = await seedDocument(client, fx, {
    number: "HET-2026-0103",
    title: "Annual compliance training deck",
    contentType: "non_promotional",
    brandId: null,
    therapyId: null,
    country: null,
  });
  return { fx, empaReg, glycomet, unrelated };
}

describe("documents full-text search", () => {
  it("populates search_vector on insert and matches a real title fragment", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, empaReg } = await seedAll(client);

      const vector = await client.query<{ search_vector: string | null }>(
        "SELECT search_vector::text AS search_vector FROM documents WHERE id = $1", [empaReg],
      );
      assert.ok(vector.rows[0].search_vector, "the insert trigger must populate search_vector");
      assert.match(vector.rows[0].search_vector!, /'empa'/);

      const result = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "EMPA-REG",
      });
      assert.equal(result.total, 1);
      assert.equal(result.documents[0].id, empaReg);
      assert.ok(result.documents[0].rank > 0, "a match must carry a non-zero ts_rank");
      assert.match(result.documents[0].snippet ?? "", /<mark>/);
      assert.match(result.documents[0].snippet ?? "", /EMPA/i);
    });
  });

  it("matches on document number and orders by relevance", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, glycomet } = await seedAll(client);
      const byNumber = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "HET-2026-0102",
      });
      assert.equal(byNumber.total, 1);
      assert.equal(byNumber.documents[0].id, glycomet);

      const byWord = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "Glycomet",
      });
      assert.equal(byWord.documents[0].id, glycomet);
      assert.ok(byWord.documents.every((d, i, arr) => i === 0 || arr[i - 1].rank >= d.rank));
    });
  });

  it("still finds documents by brand / molecule / owner, which live in joined tables", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, glycomet } = await seedAll(client);
      // "Glycomet" happens to be in this document's title too, so use a brand
      // whose name appears nowhere in the documents' own indexed text.
      await client.query("UPDATE brands SET name = 'Zyxvut Pharma' WHERE id = $1", [fx.brandGlycomet]);

      const byBrand = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "Zyxvut",
      });
      assert.equal(byBrand.total, 1);
      assert.equal(byBrand.documents[0].id, glycomet);
      // An ILIKE fallback is not a full-text hit, so it ranks below one.
      assert.equal(byBrand.documents[0].rank, 0);

      const byOwner = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "Admin",
      });
      assert.equal(byOwner.total, 3);
    });
  });

  it("re-stamps the vector when the document is updated", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, unrelated } = await seedAll(client);
      assert.equal(
        (await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), { q: "dapagliflozin" })).total,
        0,
      );
      await client.query("UPDATE documents SET title = $1 WHERE id = $2", [
        "Dapagliflozin renal outcomes summary", unrelated,
      ]);
      const after = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "dapagliflozin",
      });
      assert.equal(after.total, 1);
      assert.equal(after.documents[0].id, unrelated);
    });
  });

  it("makes an issued approval code searchable via its own trigger", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, empaReg } = await seedAll(client);
      const templateId = (await client.query<{ id: number }>(
        `INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string)
         VALUES ($1, $2, 'Default', '{PREFIX}-{SEQ}') RETURNING id`,
        [fx.tenantId, fx.objectTypeId],
      )).rows[0].id;
      await client.query(
        `INSERT INTO approval_codes (tenant_id, template_id, document_id, code, issued_by)
         VALUES ($1, $2, $3, 'APRV-XYZZY-77', $4)`,
        [fx.tenantId, templateId, empaReg, fx.adminUserId],
      );

      const result = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "APRV-XYZZY-77",
      });
      assert.equal(result.total, 1);
      assert.equal(result.documents[0].id, empaReg);
    });
  });

  it("never leaks another tenant's documents", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      // Same distinctive title, other tenant.
      await client.query(
        `INSERT INTO documents
           (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
            created_by, content_type)
         VALUES ($1, $2, $3, 'OTH-0001', 'EMPA-REG OUTCOME other tenant copy', $4, $5, 'promotional')`,
        [fx.otherTenantId, fx.objectTypeId, fx.lifecycleId, fx.stageDraft, fx.adminUserId],
      );
      const mine = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "EMPA-REG",
      });
      assert.equal(mine.total, 1);
      assert.ok(mine.documents.every((d) => d.document_number !== "OTH-0001"));
    });
  });

  it("applies the same visibility rules as the documents list", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, glycomet } = await seedAll(client);
      // Brand-scoped to Glycomet only: the EMPA-REG (Jardiance) document and
      // the NULL-brand training deck both drop out.
      const scoped = scopedVisibility(fx.scopedUserId, [fx.brandGlycomet], [fx.spocRoleId]);
      const result = await searchDocuments(db, fx.tenantId, scoped, {});
      assert.ok(result.documents.every((d) => d.brand_id === fx.brandGlycomet));
      assert.equal(result.documents[0].id, glycomet);

      // A disabled document is invisible to a non-admin.
      await client.query("UPDATE documents SET is_disabled = 1 WHERE id = $1", [glycomet]);
      const afterDisable = await searchDocuments(db, fx.tenantId, scoped, {});
      assert.equal(afterDisable.total, 0);
      // …but the tenant admin still sees it — once archived documents are
      // asked for (M9: search excludes them by default, admins included).
      const asAdminDefault = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "Glycomet",
      });
      assert.equal(asAdminDefault.total, 0);
      const asAdmin = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        q: "Glycomet", archived: "include",
      });
      assert.equal(asAdmin.total, 1);
    });
  });

  it("refuses to run for an external designer rather than weakening the filter", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      await assert.rejects(
        searchDocuments(
          db, fx.tenantId,
          { ...adminVisibility(fx.adminUserId), usePredicate: false, isExternalDesigner: true },
          { q: "EMPA-REG" },
        ),
        (e: Error) => e instanceof SearchUnavailableError,
      );
    });
  });
});

describe("documents faceted search", () => {
  it("returns correct counts per status, content type, brand, country and therapy", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      const result = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {});
      assert.equal(result.total, 3);

      const status = Object.fromEntries(result.facets.status.map((f) => [f.label, f.count]));
      assert.deepEqual(status, { Draft: 2, Approved: 1 });

      const contentTypes = Object.fromEntries(result.facets.content_type.map((f) => [f.value, f.count]));
      assert.deepEqual(contentTypes, { promotional: 2, non_promotional: 1 });

      const brands = Object.fromEntries(result.facets.brand.map((f) => [f.label, f.count]));
      assert.deepEqual(brands, { Jardiance: 1, Glycomet: 1 });

      // M13 — country facet values are the canonical (alpha-3) code; the
      // fixture stores alpha-2.
      const countries = Object.fromEntries(result.facets.country.map((f) => [f.value, f.count]));
      assert.deepEqual(countries, { IND: 1, USA: 1 });

      const therapy = Object.fromEntries(result.facets.therapy.map((f) => [f.label, f.count]));
      assert.deepEqual(therapy, { Cardiometabolic: 2 });
    });
  });

  it("narrows results and counts as facet filters are applied", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx, glycomet } = await seedAll(client);
      const filtered = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        brandIds: [fx.brandGlycomet],
      });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.documents[0].id, glycomet);
      assert.deepEqual(
        Object.fromEntries(filtered.facets.country.map((f) => [f.value, f.count])),
        { USA: 1 }, // M13 — canonical code
      );

      const byState = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        statuses: [String(fx.stateApproved)],
      });
      assert.equal(byState.total, 1);
      assert.equal(byState.documents[0].document_state_name, "Approved");

      const byContentType = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        contentTypes: ["non_promotional"],
      });
      assert.equal(byContentType.total, 1);
    });
  });

  it("paginates", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      const first = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        page: 1, pageSize: 2,
      });
      assert.equal(first.documents.length, 2);
      assert.equal(first.total, 3);
      const second = await searchDocuments(db, fx.tenantId, adminVisibility(fx.adminUserId), {
        page: 2, pageSize: 2,
      });
      assert.equal(second.documents.length, 1);
      assert.equal(second.page, 2);
    });
  });
});

describe("claims full-text search", () => {
  it("populates search_vector and ranks matches with a snippet", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      const claimId = (await client.query<{ id: number }>(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, name, approval_status, created_by)
         VALUES ($1, $2, 'efficacy', 'Empagliflozin CV death reduction', 'approved', $3) RETURNING id`,
        [
          fx.tenantId,
          "Empagliflozin reduced cardiovascular death by 38% versus placebo in EMPA-REG OUTCOME.",
          fx.adminUserId,
        ],
      )).rows[0].id;
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, created_by)
         VALUES ($1, 'Well tolerated in elderly patients.', 'safety', 'approved', $2)`,
        [fx.tenantId, fx.adminUserId],
      );

      const vector = await client.query<{ search_vector: string | null }>(
        "SELECT search_vector::text AS search_vector FROM claims WHERE id = $1", [claimId],
      );
      assert.ok(vector.rows[0].search_vector, "the claims insert trigger must populate search_vector");

      const results = await searchClaims(db, fx.tenantId, "cardiovascular death", null);
      assert.equal(results.length, 1);
      assert.equal(results[0].id, claimId);
      assert.ok(results[0].rank > 0);
      assert.match(results[0].snippet ?? "", /<mark>/);

      // claim_type is the real analog of the spec's "category" and is indexed.
      const byType = await searchClaims(db, fx.tenantId, "safety", null);
      assert.equal(byType.length, 1);
      assert.notEqual(byType[0].id, claimId);
    });
  });

  it("honours brand scope and tenant isolation", async () => {
    await withRollback(pool, async (client, db: Db) => {
      const { fx } = await seedAll(client);
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, brand_id, created_by)
         VALUES ($1, 'Jardiance lowers HbA1c meaningfully.', 'efficacy', 'approved', $2, $3)`,
        [fx.tenantId, fx.brandJardiance, fx.adminUserId],
      );
      await client.query(
        `INSERT INTO claims (tenant_id, claim_text, claim_type, approval_status, created_by)
         VALUES ($1, 'Jardiance lowers HbA1c meaningfully elsewhere.', 'efficacy', 'approved', $2)`,
        [fx.otherTenantId, fx.adminUserId],
      );

      assert.equal((await searchClaims(db, fx.tenantId, "HbA1c", null)).length, 1);
      assert.equal((await searchClaims(db, fx.tenantId, "HbA1c", [fx.brandJardiance])).length, 1);
      assert.equal((await searchClaims(db, fx.tenantId, "HbA1c", [fx.brandGlycomet])).length, 0);
      assert.equal((await searchClaims(db, fx.tenantId, "HbA1c", [])).length, 0);
    });
  });
});
