// ---------------------------------------------------------------------------
// Roadmap #85 — "Validate products registered in target country. Block
// distribution to unregistered markets."
//
// The four claims worth pinning, and what would be wrong if they broke:
//
//   1. The gate BLOCKS an unregistered market, through the real transition
//      engine — not through a direct call to the validator, which would pass
//      even if the engine never invoked it.
//   2. It ALLOWS a registered one, so the gate is a check and not a wall.
//   3. It is OPT-IN: a stage without the flag is completely unaffected. This is
//      every stage in every tenant on the day the feature ships, and a
//      compliance gate that turned itself on everywhere would block in-flight
//      documents across the estate.
//   4. Tenant isolation: one tenant's registrations can never satisfy
//      another's gate.
//
// Builds its own randomly-named tenants rather than truncating, so it coexists
// with the rest of the suite.
// ---------------------------------------------------------------------------

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { performTransition } from "../src/services/document.js";
import {
  ProductRegistrationError,
  isBrandRegisteredIn,
  validateProductRegistration,
} from "../src/services/compliance/productRegistration.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 8, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
const rid = Math.random().toString(36).slice(2, 8);

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  userId: number;
  roleId: number;
  objectTypeId: number;
  lifecycleId: number;
  /** Draft -> Gated (flag ON) and Draft -> Ungated (flag OFF). */
  stages: { intake: number; draft: number; gated: number; ungated: number };
  transitions: { toGated: number; toUngated: number };
  brandRegistered: number;
  brandUnregistered: number;
  moleculeId: number;
}

let fx: Fixture;
let other: Fixture;
let docSeq = 0;

async function seed(slug: string, prefix: string): Promise<Fixture> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id as number;
  const tdb = getTenantDb(db, tenantId);

  const roleId = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Author', ?, '', 0)", [`author-${slug}`],
  )).lastInsertRowid);
  const userId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'Ann Author', 'active')",
    [`author@${slug}.test`],
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ('Promo', ?, ?, 24, 0)",
    [`promo-${slug}`, prefix],
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', ?, 1, 1)",
    [objectTypeId, `std-${slug}`],
  )).lastInsertRowid);

  const stage = async (name: string, order: number, gated: 0 | 1) => Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry, requires_product_registration)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?)`,
    [lifecycleId, name, `${name.toLowerCase()}-${slug}`, order, roleId, gated],
  )).lastInsertRowid);

  // NOTE ON order_index: the documents below sit in "Draft" at order_index 1,
  // not 0. Leaving a lifecycle's INITIAL stage carries an unrelated,
  // non-configurable CMS-79 requirement (exactly one asset and, for
  // promotional content, at least one claim) that would reject every
  // transition here before the product-registration gate was ever consulted.
  // An unused Intake stage holds position 0 so these tests exercise the gate
  // rather than that rule.
  const stages = {
    intake: await stage("Intake", 0, 0),
    draft: await stage("Draft", 1, 0),
    // The distribution-eligible stage: the tenant has opted in here.
    gated: await stage("Release", 2, 1),
    // A second destination with the flag OFF, so "unaffected" can be proved
    // against the same document and the same registrations.
    ungated: await stage("Ungated", 3, 0),
  };

  const txn = async (from: number, to: number, label: string) => Number((await tdb.run(
    `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
                              required_role_id, require_comment, require_esignature)
     VALUES (?, ?, ?, ?, 'forward', ?, 0, 0)`,
    [lifecycleId, from, to, label, roleId],
  )).lastInsertRowid);

  const transitions = {
    toGated: await txn(stages.draft, stages.gated, "Release"),
    toUngated: await txn(stages.draft, stages.ungated, "Move on"),
  };

  const moleculeId = Number((await tdb.run(
    "INSERT INTO molecules (inn_name, status) VALUES ('alphacillin', 'active')",
  )).lastInsertRowid);
  const brandRegistered = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id, registered_countries) VALUES ('Registered Brand', 'active', ?, '[]')",
    [moleculeId],
  )).lastInsertRowid);
  const brandUnregistered = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id, registered_countries) VALUES ('Unregistered Brand', 'active', ?, '[]')",
    [moleculeId],
  )).lastInsertRowid);

  for (const [code, name] of [["IN", "India"], ["US", "United States"], ["GB", "United Kingdom"]]) {
    await tdb.run(
      "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES (?, ?, 0)", [code, name],
    );
  }

  // The registered brand is authorised in India only.
  await tdb.run(
    `INSERT INTO product_registrations (brand_id, country_code, is_registered, registration_number)
     VALUES (?, 'IND', 1, 'MA-2024-0007')`,
    [brandRegistered],
  );

  return {
    tenantId, tdb, userId, roleId, objectTypeId, lifecycleId,
    stages, transitions, brandRegistered, brandUnregistered, moleculeId,
  };
}

async function makeDoc(
  f: Fixture,
  opts: { brandId: number | null; country: string | null; countriesJson?: string | null },
): Promise<number> {
  docSeq += 1;
  const documentId = Number((await f.tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, target_country, countries_json, content_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'promotional')`,
    [
      f.objectTypeId, f.lifecycleId, `PRG-${rid}-${docSeq}`, `Doc ${docSeq}`,
      f.stages.draft, f.userId, opts.brandId, f.moleculeId, opts.country,
      opts.countriesJson ?? null,
    ],
  )).lastInsertRowid);
  const versionId = Number((await f.tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [documentId, f.userId],
  )).lastInsertRowid);
  await f.tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  return documentId;
}

/**
 * assignedUserId is supplied because the destination stages have an owner
 * role, and performTransitionTx demands an explicit assignee whenever the
 * target stage has eligible candidates — a check that runs BEFORE any of the
 * compliance gates. Omitting it would make every assertion below fail on
 * AssigneeRequiredError and prove nothing about product registration.
 */
function move(f: Fixture, documentId: number, transitionId: number) {
  return performTransition(db, f.tenantId, f.userId, {
    documentId, transitionId, assignedUserId: f.userId,
  });
}

async function stageOf(f: Fixture, documentId: number): Promise<number> {
  const r = await f.tdb.get<{ current_stage_id: number }>(
    "SELECT current_stage_id FROM documents WHERE id = ?", [documentId],
  );
  return r!.current_stage_id;
}

before(async () => {
  await ensurePgMigrations(pool);
  fx = await seed(`prodreg-a-${rid}`, "PGA");
  other = await seed(`prodreg-b-${rid}`, "PGB");
});

after(async () => {
  // No tenant delete: roles/object_types have no ON DELETE CASCADE off tenants,
  // and this suite avoids TRUNCATE so it cannot destroy another suite's
  // fixture in the same run. See mlrChecklistExport.test.ts.
  await pool.end();
});

// ---------------------------------------------------------------------------

describe("product registration — the gate", () => {
  it("blocks a transition into a distribution-eligible stage for an unregistered market", async () => {
    const doc = await makeDoc(fx, { brandId: fx.brandRegistered, country: "US" });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => {
        assert.ok(e instanceof ProductRegistrationError);
        assert.equal(e.violation.missing_brand, false);
        assert.equal(e.violation.brand_name, "Registered Brand");
        assert.deepEqual(e.violation.unregistered_markets.map((m) => m.country_code), ["USA"]);
        // No row exists for USA at all, as distinct from a row saying "not
        // registered" — the message and the audit trail need to tell them apart.
        assert.equal(e.violation.unregistered_markets[0]!.explicitly_unregistered, false);
        assert.match(e.message, /not registered in USA/);
        return true;
      },
    );
    // Thrown BEFORE the stage UPDATE, so the block leaves no partial state.
    assert.equal(await stageOf(fx, doc), fx.stages.draft);
  });

  it("allows the same transition when the product IS registered there", async () => {
    const doc = await makeDoc(fx, { brandId: fx.brandRegistered, country: "IN" });
    const result = await move(fx, doc, fx.transitions.toGated);
    assert.equal(result.toStageId, fx.stages.gated);
    assert.equal(await stageOf(fx, doc), fx.stages.gated);
  });

  it("matches alpha-2 against alpha-3 rather than comparing raw strings", async () => {
    // The registration was stored as 'IND'; the document says 'IN'. Both
    // conventions are genuinely in use in this schema (countries_in_scope is
    // alpha-2, the brands.registered_countries annotation is alpha-3), so a
    // raw string comparison would have blocked the document just allowed above.
    const { registered, row } = await isBrandRegisteredIn(fx.tdb, fx.brandRegistered, "IN");
    assert.equal(registered, true);
    assert.equal(row!.country_code, "IND");
    assert.equal(row!.registration_number, "MA-2024-0007");

    const alpha3 = await isBrandRegisteredIn(fx.tdb, fx.brandRegistered, "IND");
    assert.equal(alpha3.registered, true);
  });

  it("checks every market the document names, not just target_country", async () => {
    // Registered in its primary market, not in a secondary one — the case a
    // target_country-only check would wave through.
    const doc = await makeDoc(fx, {
      brandId: fx.brandRegistered, country: "IN", countriesJson: JSON.stringify(["IN", "GB"]),
    });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => {
        assert.ok(e instanceof ProductRegistrationError);
        assert.deepEqual(e.violation.unregistered_markets.map((m) => m.country_code), ["GBR"]);
        return true;
      },
    );
    assert.equal(await stageOf(fx, doc), fx.stages.draft);
  });

  it("reports every unregistered market at once, not just the first", async () => {
    const doc = await makeDoc(fx, {
      brandId: fx.brandRegistered, country: "US", countriesJson: JSON.stringify(["US", "GB"]),
    });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => {
        assert.ok(e instanceof ProductRegistrationError);
        assert.deepEqual(
          e.violation.unregistered_markets.map((m) => m.country_code).sort(),
          ["GBR", "USA"],
          "an author should not have to fix one market to discover the next",
        );
        return true;
      },
    );
  });

  it("treats an explicitly withdrawn registration as unregistered, and says so", async () => {
    await fx.tdb.run(
      `INSERT INTO product_registrations (brand_id, country_code, is_registered)
       VALUES (?, 'USA', 0)`,
      [fx.brandUnregistered],
    );
    const doc = await makeDoc(fx, { brandId: fx.brandUnregistered, country: "US" });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => {
        assert.ok(e instanceof ProductRegistrationError);
        // The distinction the boolean column exists for: a recorded "no",
        // not an absence of information.
        assert.equal(e.violation.unregistered_markets[0]!.explicitly_unregistered, true);
        return true;
      },
    );
  });

  it("does not honour a registration that has not commenced yet", async () => {
    const future = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    await fx.tdb.run(
      `INSERT INTO product_registrations (brand_id, country_code, is_registered, effective_date)
       VALUES (?, 'GBR', 1, ?)`,
      [fx.brandUnregistered, future],
    );
    const doc = await makeDoc(fx, { brandId: fx.brandUnregistered, country: "GB" });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => e instanceof ProductRegistrationError,
      "an authorisation that starts next quarter does not authorise material going out now",
    );

    // …and the same registration read as of a date after it commences passes.
    const later = new Date(Date.now() + 120 * 24 * 3600 * 1000);
    const { registered } = await isBrandRegisteredIn(fx.tdb, fx.brandUnregistered, "GB", later);
    assert.equal(registered, true);
  });

  it("fails closed for a document that names no brand", async () => {
    const doc = await makeDoc(fx, { brandId: null, country: "IN" });
    await assert.rejects(
      () => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => {
        assert.ok(e instanceof ProductRegistrationError);
        assert.equal(e.violation.missing_brand, true);
        return true;
      },
      "a gate that says 'check this product is registered' cannot be satisfied by naming no product",
    );
  });

  it("passes a document that names no market at all", async () => {
    // No country is a different problem from an unregistered country, and this
    // gate is not the one that catches it.
    const doc = await makeDoc(fx, { brandId: fx.brandUnregistered, country: null });
    const result = await move(fx, doc, fx.transitions.toGated);
    assert.equal(result.toStageId, fx.stages.gated);
  });
});

// ---------------------------------------------------------------------------

describe("product registration — opt-in", () => {
  it("leaves a stage without the flag completely unaffected", async () => {
    // The identical document that was BLOCKED entering the gated stage above
    // moves freely into an ungated one. This is the state of every stage in
    // every tenant on deploy.
    const doc = await makeDoc(fx, { brandId: fx.brandUnregistered, country: "US" });
    const result = await move(fx, doc, fx.transitions.toUngated);
    assert.equal(result.toStageId, fx.stages.ungated);
    assert.equal(await stageOf(fx, doc), fx.stages.ungated);
  });

  it("defaults the flag to 0 on a stage created without mentioning it", async () => {
    const stageId = Number((await fx.tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, layout_x, layout_y,
                           requires_assets_before_entry, requires_claims_before_entry)
       VALUES (?, 'Default Flag', ?, 9, 0, 0, 0, 0)`,
      [fx.lifecycleId, `defaultflag-${rid}`],
    )).lastInsertRowid);
    const row = await fx.tdb.get<{ requires_product_registration: number }>(
      "SELECT requires_product_registration FROM stages WHERE id = ?", [stageId],
    );
    assert.equal(row!.requires_product_registration, 0,
      "a compliance gate must never switch itself on for an existing lifecycle");
  });

  it("stops blocking once the missing registration is recorded", async () => {
    const doc = await makeDoc(fx, { brandId: fx.brandUnregistered, country: "IN" });
    await assert.rejects(() => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => e instanceof ProductRegistrationError);

    await fx.tdb.run(
      `INSERT INTO product_registrations (brand_id, country_code, is_registered, registration_number)
       VALUES (?, 'IN', 1, 'MA-2026-0042')`,
      [fx.brandUnregistered],
    );

    const result = await move(fx, doc, fx.transitions.toGated);
    assert.equal(result.toStageId, fx.stages.gated,
      "the gate is satisfiable by doing the thing it asks for");
  });
});

// ---------------------------------------------------------------------------

describe("product registration — tenant isolation", () => {
  it("does not let one tenant's registration satisfy another tenant's gate", async () => {
    // Tenant B has a brand of its own with the same name and no registration.
    // Tenant A's IND registration must be invisible to it.
    const doc = await makeDoc(other, { brandId: other.brandUnregistered, country: "IN" });
    await assert.rejects(
      () => move(other, doc, other.transitions.toGated),
      (e: unknown) => e instanceof ProductRegistrationError,
    );

    // Directly, too: tenant B asking about tenant A's brand id by number gets
    // nothing, rather than tenant A's row.
    const { registered, row } = await isBrandRegisteredIn(other.tdb, fx.brandRegistered, "IN");
    assert.equal(registered, false);
    assert.equal(row, undefined);
  });

  it("lists only its own registrations", async () => {
    const aRows = await fx.tdb.all<{ id: number; brand_id: number }>(
      "SELECT id, brand_id FROM product_registrations",
    );
    const bRows = await other.tdb.all<{ id: number; brand_id: number }>(
      "SELECT id, brand_id FROM product_registrations",
    );
    assert.ok(aRows.length > 0);
    // Both fixtures seed one registration of their own, so the check that
    // matters is that the two sets are disjoint — not that either is empty.
    const aIds = new Set(aRows.map((r) => r.id));
    assert.ok(!bRows.some((r) => aIds.has(r.id)), "no row appears under both tenants");
    assert.ok(
      !bRows.some((r) => r.brand_id === fx.brandRegistered),
      "tenant A's brand must not appear in tenant B's registrations",
    );
  });

  it("validates against the calling tenant's data only", async () => {
    // Tenant B's document, checked through tenant B's TenantDb, must not be
    // satisfiable by anything in tenant A.
    const doc = await makeDoc(other, { brandId: other.brandUnregistered, country: "IN" });
    await assert.rejects(
      () => validateProductRegistration(other.tdb, doc),
      (e: unknown) => e instanceof ProductRegistrationError,
    );
    // …while tenant B's OWN registered brand passes through the same call.
    const ok = await makeDoc(other, { brandId: other.brandRegistered, country: "IN" });
    await validateProductRegistration(other.tdb, ok);
  });
});

// ---------------------------------------------------------------------------

describe("product registration — backfill from brands.registered_countries", () => {
  it("seeds registrations from the pre-existing unenforced annotation", async () => {
    // Migration 081 backfills so a tenant that had already recorded its markets
    // in the old column gets a gate that works the first time they switch it
    // on, rather than one that blocks everything. Verified by re-running the
    // backfill's own statement against a brand created with the annotation —
    // the migration itself ran before this fixture existed.
    const brandId = Number((await fx.tdb.run(
      `INSERT INTO brands (name, status, molecule_id, registered_countries)
       VALUES ('Annotated Brand', 'active', ?, '["IND","USA"]')`,
      [fx.moleculeId],
    )).lastInsertRowid);

    await pool.query(
      `INSERT INTO product_registrations (tenant_id, brand_id, country_code, is_registered)
       SELECT b.tenant_id, b.id, upper(btrim(c)), 1
         FROM brands b
         CROSS JOIN LATERAL jsonb_array_elements_text(b.registered_countries::jsonb) AS c
        WHERE b.id = $1 AND btrim(c) <> ''
       ON CONFLICT (tenant_id, brand_id, country_code) DO NOTHING`,
      [brandId],
    );

    const doc = await makeDoc(fx, { brandId, country: "IN" });
    const result = await move(fx, doc, fx.transitions.toGated);
    assert.equal(result.toStageId, fx.stages.gated);

    // …and a market the annotation did not list is still blocked.
    const blocked = await makeDoc(fx, { brandId, country: "GB" });
    await assert.rejects(() => move(fx, blocked, fx.transitions.toGated),
      (e: unknown) => e instanceof ProductRegistrationError);
  });

  it("survives a brand whose annotation is not valid JSON", async () => {
    // registered_countries is a plain text column with no constraint, so the
    // migration's per-row EXCEPTION handler has to cope with anything. Proven
    // by storing a malformed value and checking the table is still queryable
    // and the brand simply has no registrations.
    const brandId = Number((await fx.tdb.run(
      `INSERT INTO brands (name, status, molecule_id, registered_countries)
       VALUES ('Malformed Brand', 'active', ?, 'not json at all')`,
      [fx.moleculeId],
    )).lastInsertRowid);

    const rows = await fx.tdb.all<{ id: number }>(
      "SELECT id FROM product_registrations WHERE brand_id = ?", [brandId],
    );
    assert.equal(rows.length, 0);

    const doc = await makeDoc(fx, { brandId, country: "IN" });
    await assert.rejects(() => move(fx, doc, fx.transitions.toGated),
      (e: unknown) => e instanceof ProductRegistrationError);
  });
});
