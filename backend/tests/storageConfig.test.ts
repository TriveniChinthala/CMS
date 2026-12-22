import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  encryptS3Secret,
  decryptS3Secret,
  isValidAwsRegion,
  AWS_REGIONS,
  getS3Settings,
  getTenantStorageProvider,
  isS3ConfigComplete,
  getStorageDriver,
  getDriverForAsset,
  invalidateStorageDriverCache,
  localDiskDriver,
  migrateLocalAssetsToS3,
  sortS3Objects,
} from "../src/services/storageConfig.js";

// ---------------------------------------------------------------------------
// Configurable storage (Local Disk vs AWS S3) — engine regression tests
//   - secret encryption round-trip + tamper detection
//   - region allowlist (strictly AWS, no custom endpoints)
//   - provider resolution: tenant setting drives NEW writes only
//   - local fallback when s3 selected but config incomplete/disabled
//   - per-ASSET driver resolution ignores `enabled` (historical reads survive
//     a provider switch) but hard-fails when credentials are gone
// ---------------------------------------------------------------------------

describe("storageConfig — secret encryption", () => {
  it("round-trips", () => {
    const enc = encryptS3Secret("super/secret+key==");
    assert.notEqual(enc, "super/secret+key==");
    assert.ok(enc.startsWith("v1:"));
    assert.equal(decryptS3Secret(enc), "super/secret+key==");
  });

  it("unique ciphertext per call (random IV)", () => {
    assert.notEqual(encryptS3Secret("x"), encryptS3Secret("x"));
  });

  it("rejects tampered ciphertext", () => {
    const enc = encryptS3Secret("abc");
    const parts = enc.split(":");
    parts[3] = Buffer.from("tampered!").toString("base64");
    assert.throws(() => decryptS3Secret(parts.join(":")));
  });

  it("rejects bad format", () => {
    assert.throws(() => decryptS3Secret("nonsense"), /bad_secret_format/);
  });
});

describe("storageConfig — region allowlist", () => {
  it("accepts real AWS regions", () => {
    assert.ok(isValidAwsRegion("us-east-1"));
    assert.ok(isValidAwsRegion("eu-central-2"));
    assert.ok(AWS_REGIONS.length >= 20);
  });
  it("rejects non-AWS values", () => {
    assert.ok(!isValidAwsRegion("mars-1"));
    assert.ok(!isValidAwsRegion(""));
    assert.ok(!isValidAwsRegion("US-EAST-1"));
  });
});

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;

describe("storageConfig — object list sorting", () => {
  it("sorts and filters S3 object rows by size and name", () => {
    const rows = [
      { key: "docs/report.pdf", size: 1200, last_modified: "2024-11-12T00:00:00.000Z" },
      { key: "images/logo.png", size: 2800, last_modified: "2024-11-15T00:00:00.000Z" },
      { key: "docs/notes.txt", size: 900, last_modified: "2024-11-10T00:00:00.000Z" },
      { key: "misc/archive.zip", size: 3400, last_modified: "2024-11-11T00:00:00.000Z" },
    ];

    const filtered = sortS3Objects(rows, { query: "doc", sortBy: "size", sortDir: "desc" });
    assert.deepEqual(filtered.map((row) => row.key), ["docs/report.pdf", "docs/notes.txt"]);

    const byName = sortS3Objects(rows, { query: "", sortBy: "name", sortDir: "asc" });
    assert.deepEqual(byName.map((row) => row.key), ["docs/notes.txt", "docs/report.pdf", "images/logo.png", "misc/archive.zip"]);
  });
});

describe("storageConfig — driver resolution", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('storagecfg-t1','storagecfg-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('storagecfg-t2','storagecfg-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
    await pool.query("INSERT INTO tenant_settings (tenant_id) VALUES ($1), ($2) ON CONFLICT (tenant_id) DO NOTHING", [tenant1Id, tenant2Id]);
  });

  after(async () => {
    invalidateStorageDriverCache(tenant1Id);
    invalidateStorageDriverCache(tenant2Id);
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM tenant_s3_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenant_settings WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end().catch(() => undefined);
  });

  it("defaults to local when storage_provider=local", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(await getTenantStorageProvider(tdb), "local");
    const driver = await getStorageDriver(tenant1Id, tdb);
    assert.equal(driver.provider, "local");
    assert.equal(driver, localDiskDriver);
  });

  it("falls back to local when s3 selected but no config row", async () => {
    await pool.query("UPDATE tenant_settings SET storage_provider='s3' WHERE tenant_id=$1", [tenant1Id]);
    invalidateStorageDriverCache(tenant1Id);
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(await getTenantStorageProvider(tdb), "s3");
    assert.equal((await getStorageDriver(tenant1Id, tdb)).provider, "local");
  });

  it("falls back to local when config present but disabled", async () => {
    await pool.query(
      "INSERT INTO tenant_s3_settings (tenant_id, bucket_name, region, access_key_id, secret_access_key_enc, enabled) VALUES ($1, 'b', 'us-east-1', 'AK', $2, 0)",
      [tenant1Id, encryptS3Secret("sk")],
    );
    invalidateStorageDriverCache(tenant1Id);
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(isS3ConfigComplete(await getS3Settings(tdb)), false);
    assert.equal((await getStorageDriver(tenant1Id, tdb)).provider, "local");
  });

  it("returns s3 driver when config complete + enabled", async () => {
    await pool.query("UPDATE tenant_s3_settings SET enabled=1 WHERE tenant_id=$1", [tenant1Id]);
    invalidateStorageDriverCache(tenant1Id);
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal(isS3ConfigComplete(await getS3Settings(tdb)), true);
    assert.equal((await getStorageDriver(tenant1Id, tdb)).provider, "s3");
  });

  it("getDriverForAsset: local-stamped asset always resolves local", async () => {
    const tdb = getTenantDb(db, tenant1Id);
    assert.equal((await getDriverForAsset(tenant1Id, tdb, "local")).provider, "local");
    assert.equal((await getDriverForAsset(tenant1Id, tdb, null)).provider, "local");
  });

  it("getDriverForAsset: s3-stamped asset resolves s3 even after config disabled", async () => {
    await pool.query("UPDATE tenant_s3_settings SET enabled=0 WHERE tenant_id=$1", [tenant1Id]);
    await pool.query("UPDATE tenant_settings SET storage_provider='local' WHERE tenant_id=$1", [tenant1Id]);
    invalidateStorageDriverCache(tenant1Id);
    const tdb = getTenantDb(db, tenant1Id);
    // tenant switched back to local AND disabled the config — historical
    // s3 assets must still be readable as long as credentials exist.
    assert.equal((await getDriverForAsset(tenant1Id, tdb, "s3")).provider, "s3");
  });

  it("getDriverForAsset: throws when s3 asset but credentials deleted", async () => {
    invalidateStorageDriverCache(tenant2Id);
    const tdb = getTenantDb(db, tenant2Id);
    await assert.rejects(() => getDriverForAsset(tenant2Id, tdb, "s3"), /s3_config_missing/);
  });

  it("migrateLocalAssetsToS3 rejects when S3 is not the tenant provider", async () => {
    const tdb = getTenantDb(db, tenant2Id);
    await assert.rejects(() => migrateLocalAssetsToS3(tenant2Id, tdb), /s3_not_selected/);
  });

  it("tenant isolation: tenant 2 config invisible to tenant 1 and vice versa", async () => {
    invalidateStorageDriverCache(tenant2Id);
    const tdb2 = getTenantDb(db, tenant2Id);
    assert.equal(await getS3Settings(tdb2), null);
    assert.equal(await getTenantStorageProvider(tdb2), "local");
  });
});
