import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  BUILTIN_FIELDS,
  DEFAULT_APV_CONFIG,
  MAX_APV_FIELDS,
  getApvConfig,
  listCustomFields,
  normalizeApvConfig,
} from "../src/services/apvMetadata.js";

// ---------------------------------------------------------------------------
// Asset Page View metadata panel config — normalization / fallback contract:
//   - allowlist validation (builtin:* keys, field:<slug> against field_definitions)
//   - dedupe, max cap, unknown-key reporting
//   - getApvConfig falls back to default on NULL / corrupt / empty stored JSON
//   - custom field discovery merges option maps across object types
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;

describe("apvMetadata service", () => {
  before(async () => {
    await ensurePgMigrations(pool);

    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('apv-t1','apv-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('apv-t2','apv-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;

    const ot1 = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'OT1','ot1','OT1'), ($1,'OT2','ot2','OT2') RETURNING id",
      [tenant1Id],
    );
    const [objectType1Id, objectType2Id] = ot1.rows.map((r: { id: number }) => r.id);
    const ot2 = await pool.query(
      "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'OT','ot','OT') RETURNING id",
      [tenant2Id],
    );
    const objectTypeOtherId = ot2.rows[0].id;

    await pool.query(
      `INSERT INTO field_definitions (tenant_id, object_type_id, slug, name, field_type, config_json, order_index) VALUES
       ($1, $2, 'audience', 'Audience', 'multi_select', '{"options":[{"value":"HCP","label":"HCP"}]}', 1),
       ($1, $3, 'audience', 'Audience', 'multi_select', '{"options":[{"value":"Patient","label":"Patient"}]}', 1),
       ($1, $2, 'indication-disease', 'Indication', 'indication_picker', '{}', 2),
       ($4, $5, 'other-tenant-field', 'Other', 'text', '{}', 1)`,
      [tenant1Id, objectType1Id, objectType2Id, tenant2Id, objectTypeOtherId],
    );

    const mol = await pool.query(
      "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1, 'probe-molecule') RETURNING id",
      [tenant1Id],
    );
    const moleculeId = mol.rows[0].id;
    await pool.query(
      "INSERT INTO indications (tenant_id, molecule_id, code, label) VALUES ($1, $2, 'DM2', 'Type 2 Diabetes')",
      [tenant1Id, moleculeId],
    );
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM indications WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM molecules WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM field_definitions WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM object_types WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenant_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end().catch(() => undefined);
  });

  it("listCustomFields dedupes slugs across object types and merges option maps", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const fields = await listCustomFields(tdb);
    const audience = fields.find((f) => f.slug === "audience");
    assert.ok(audience);
    assert.equal(audience!.options["HCP"], "HCP");
    assert.equal(audience!.options["Patient"], "Patient");
    assert.equal(fields.filter((f) => f.slug === "audience").length, 1);
  });

  it("listCustomFields resolves indication_picker labels from indications table", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const ind = (await listCustomFields(tdb)).find((f) => f.slug === "indication-disease");
    assert.equal(ind?.options["DM2"], "Type 2 Diabetes");
  });

  it("listCustomFields is tenant-isolated", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.ok(!(await listCustomFields(tdb)).some((f) => f.slug === "other-tenant-field"));
  });

  it("normalizeApvConfig accepts builtin keys and known field slugs, preserving order", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const norm = await normalizeApvConfig(tdb, ["builtin:status", "field:audience", "builtin:owner"]);
    assert.deepEqual(norm, { fields: ["builtin:status", "field:audience", "builtin:owner"], invalid: [] });
  });

  it("normalizeApvConfig reports unknown keys and rejects other tenants' slugs", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    const norm = await normalizeApvConfig(tdb, ["builtin:status", "field:other-tenant-field", "builtin:nope"]);
    assert.deepEqual(norm?.fields, ["builtin:status"]);
    assert.deepEqual(norm?.invalid, ["field:other-tenant-field", "builtin:nope"]);
  });

  it("normalizeApvConfig dedupes silently and enforces structural rules", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.deepEqual(
      (await normalizeApvConfig(tdb, ["builtin:status", "builtin:status"]))?.fields,
      ["builtin:status"],
    );
    assert.equal(await normalizeApvConfig(tdb, "not-an-array"), null);
    assert.equal(await normalizeApvConfig(tdb, []), null);
    assert.equal(await normalizeApvConfig(tdb, [42]), null);
    assert.equal(
      await normalizeApvConfig(tdb, Array.from({ length: MAX_APV_FIELDS + 1 }, () => "builtin:status")),
      null,
    );
  });

  it("getApvConfig returns default when no settings row / NULL config", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.deepEqual(await getApvConfig(tdb), DEFAULT_APV_CONFIG);
    // Plain pool.query, not tdb.run: makeDb's run() appends "RETURNING id" to
    // bare INSERTs, but tenant_settings has no id column (PK is tenant_id).
    await pool.query("INSERT INTO tenant_settings (tenant_id, restrict_source_download) VALUES ($1, 1)", [tenant1Id]);
    assert.deepEqual(await getApvConfig(tdb), DEFAULT_APV_CONFIG);
  });

  it("getApvConfig returns stored config and drops since-deleted field slugs", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    await tdb.run("UPDATE tenant_settings SET apv_metadata_config = ?", [
      JSON.stringify(["builtin:status", "field:audience", "field:deleted-later"]),
    ]);
    assert.deepEqual(await getApvConfig(tdb), ["builtin:status", "field:audience"]);
  });

  it("getApvConfig falls back to default on corrupt JSON", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    await tdb.run("UPDATE tenant_settings SET apv_metadata_config = ?", ["{not json"]);
    assert.deepEqual(await getApvConfig(tdb), DEFAULT_APV_CONFIG);
    await tdb.run("UPDATE tenant_settings SET apv_metadata_config = ?", ['["builtin:nope"]']);
    assert.deepEqual(await getApvConfig(tdb), DEFAULT_APV_CONFIG);
  });

  it("default config covers every builtin exactly once", () => {
    assert.equal(DEFAULT_APV_CONFIG.length, BUILTIN_FIELDS.length);
    assert.equal(new Set(DEFAULT_APV_CONFIG).size, DEFAULT_APV_CONFIG.length);
  });
});
