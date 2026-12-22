import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import sharp from "sharp";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  computeFingerprint,
  computeContentHash,
  computeAHash,
  hammingDistance,
  normalizeFilename,
  isHashableImage,
  checkForDuplicates,
  insertFingerprint,
  type Fingerprint,
} from "../src/services/duplicate-detector.js";

// ---------------------------------------------------------------------------
// Regression tests for advisory duplicate detection (Step 29).
//
// These lock in three behaviours that were previously only verified live:
//   1. Upload reliability — the fingerprint compute + insert is best-effort and
//      post-commit, so a fingerprint failure can NEVER block / roll back the
//      saved asset.
//   2. Cross-document access control — checkForDuplicates filters every match
//      through the caller's read predicate (brand DAC), so a duplicate warning
//      can't leak metadata about an out-of-scope document.
//   3. The three match methods (exact content / normalized filename /
//      perceptual within Hamming ≤5) each fire and are tenant-scoped +
//      self-excluding.
// ---------------------------------------------------------------------------

const testPool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

// Image helpers — deterministic 8x8 single-channel grayscale sources.
//   base : left 4 cols dark (10), right 4 cols bright (240)
//   inv  : the mirror image (left bright, right dark)
// Re-encoding the same pixels yields a DIFFERENT content hash but an IDENTICAL
// aHash (the mean threshold is far from both 10 and 240), which is exactly the
// "re-export / variant" case perceptual matching is meant to catch.
const base: number[] = [];
for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) base.push(c < 4 ? 10 : 240);
const inv = base.map((v) => (v === 10 ? 240 : 10));

function png(values: number[]): Promise<Buffer> {
  return sharp(Buffer.from(values), { raw: { width: 8, height: 8, channels: 1 } })
    .png()
    .toBuffer();
}

interface SeededFixture {
  tenant1Id: number;
  tenant2Id: number;
  user1Id: number;
  user2Id: number;
  doc1Id: number;
  doc2Id: number;
  doc3Id: number;
  aExact: number;
  dSharedAllowed: number;
  eSharedDenied: number;
  fNamed: number;
  gImg: number;
  hImg: number;
  t2Exact: number;
  fpExactA: Fingerprint;
  fpShared: Fingerprint;
}

async function seedAsset(
  client: pg.PoolClient,
  opts: {
    tenantId: number;
    docId: number;
    uploadedBy: number;
    fileName: string;
    mime: string;
    buf: Buffer;
  },
): Promise<number> {
  const fp = await computeFingerprint(opts.buf, opts.fileName, opts.mime);
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO assets
       (tenant_id, document_id, file_name, mime_type, file_path, file_size, asset_version, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
     RETURNING id`,
    [opts.tenantId, opts.docId, opts.fileName, opts.mime, opts.fileName, opts.buf.length, opts.uploadedBy],
  );
  const id = inserted.rows[0].id;
  await client.query("UPDATE assets SET root_asset_id = $1 WHERE id = $1", [id]);
  await client.query(
    `INSERT INTO asset_fingerprints
       (tenant_id, asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [opts.tenantId, id, fp.contentHash, opts.fileName, opts.buf.length, opts.mime, fp.perceptualHash],
  );
  return id;
}

async function seedFixture(client: pg.PoolClient): Promise<SeededFixture> {
  const tenant1 = await client.query<{ id: number }>(
    "INSERT INTO tenants (name, slug) VALUES ('Tenant One', 't1') RETURNING id",
  );
  const tenant2 = await client.query<{ id: number }>(
    "INSERT INTO tenants (name, slug) VALUES ('Tenant Two', 't2') RETURNING id",
  );
  const tenant1Id = tenant1.rows[0].id;
  const tenant2Id = tenant2.rows[0].id;

  const user1 = await client.query<{ id: number }>(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, 'u1@test.local', 'x', 'U1', 'active')
     RETURNING id`,
    [tenant1Id],
  );
  const user2 = await client.query<{ id: number }>(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, 'u2@test.local', 'x', 'U2', 'active')
     RETURNING id`,
    [tenant2Id],
  );
  const user1Id = user1.rows[0].id;
  const user2Id = user2.rows[0].id;

  const ot1 = await client.query<{ id: number }>(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix)
     VALUES ($1, 'Documents', 'documents', 'DOC')
     RETURNING id`,
    [tenant1Id],
  );
  const ot2 = await client.query<{ id: number }>(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix)
     VALUES ($1, 'Documents', 'documents', 'DOC')
     RETURNING id`,
    [tenant2Id],
  );

  const lc1 = await client.query<{ id: number }>(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1)
     RETURNING id`,
    [tenant1Id, ot1.rows[0].id],
  );
  const lc2 = await client.query<{ id: number }>(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1)
     RETURNING id`,
    [tenant2Id, ot2.rows[0].id],
  );

  const stage1 = await client.query<{ id: number }>(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index)
     VALUES ($1, $2, 'Draft', 'draft', 0)
     RETURNING id`,
    [tenant1Id, lc1.rows[0].id],
  );
  const stage2 = await client.query<{ id: number }>(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index)
     VALUES ($1, $2, 'Draft', 'draft', 0)
     RETURNING id`,
    [tenant2Id, lc2.rows[0].id],
  );

  const doc1 = await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES ($1, $2, $3, 'T1-0001', 'Doc One', $4, $5, 'promotional')
     RETURNING id`,
    [tenant1Id, ot1.rows[0].id, lc1.rows[0].id, stage1.rows[0].id, user1Id],
  );
  const doc2 = await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES ($1, $2, $3, 'T1-0002', 'Doc Two', $4, $5, 'promotional')
     RETURNING id`,
    [tenant1Id, ot1.rows[0].id, lc1.rows[0].id, stage1.rows[0].id, user1Id],
  );
  const doc3 = await client.query<{ id: number }>(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, content_type)
     VALUES ($1, $2, $3, 'T2-0001', 'Doc Three', $4, $5, 'promotional')
     RETURNING id`,
    [tenant2Id, ot2.rows[0].id, lc2.rows[0].id, stage2.rows[0].id, user2Id],
  );

  const pdf = (s: string) => Buffer.from(s);

  const aExact = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc1.rows[0].id,
    uploadedBy: user1Id,
    fileName: "report.pdf",
    mime: "application/pdf",
    buf: pdf("CONTENT-EXACT-A"),
  });
  const dSharedAllowed = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc1.rows[0].id,
    uploadedBy: user1Id,
    fileName: "shared.pdf",
    mime: "application/pdf",
    buf: pdf("SHARED-CONTENT"),
  });
  const eSharedDenied = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc2.rows[0].id,
    uploadedBy: user1Id,
    fileName: "shared.pdf",
    mime: "application/pdf",
    buf: pdf("SHARED-CONTENT"),
  });
  const fNamed = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc1.rows[0].id,
    uploadedBy: user1Id,
    fileName: "campaign_v2.pdf",
    mime: "application/pdf",
    buf: pdf("FNAME-CONTENT-F"),
  });
  const gImg = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc1.rows[0].id,
    uploadedBy: user1Id,
    fileName: "photo.png",
    mime: "image/png",
    buf: await png(base),
  });
  const hImg = await seedAsset(client, {
    tenantId: tenant1Id,
    docId: doc1.rows[0].id,
    uploadedBy: user1Id,
    fileName: "other.png",
    mime: "image/png",
    buf: await png(inv),
  });
  const t2Exact = await seedAsset(client, {
    tenantId: tenant2Id,
    docId: doc3.rows[0].id,
    uploadedBy: user2Id,
    fileName: "report.pdf",
    mime: "application/pdf",
    buf: pdf("CONTENT-EXACT-A"),
  });

  const fpExactA = await computeFingerprint(pdf("CONTENT-EXACT-A"), "report.pdf", "application/pdf");
  const fpShared = await computeFingerprint(pdf("SHARED-CONTENT"), "shared.pdf", "application/pdf");

  return {
    tenant1Id,
    tenant2Id,
    user1Id,
    user2Id,
    doc1Id: doc1.rows[0].id,
    doc2Id: doc2.rows[0].id,
    doc3Id: doc3.rows[0].id,
    aExact,
    dSharedAllowed,
    eSharedDenied,
    fNamed,
    gImg,
    hImg,
    t2Exact,
    fpExactA,
    fpShared,
  };
}

async function withFixture<T>(fn: (fixture: SeededFixture, db: ReturnType<typeof makeDb>) => Promise<T>): Promise<T> {
  return withRollback(testPool, async (client, db) => {
    const fixture = await seedFixture(client);
    return fn(fixture, db);
  });
}

before(async () => {
  await ensurePgMigrations(testPool);
});

after(async () => {
  await testPool.end();
  await appPool.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// Pure helpers underpinning the three match methods.
// ---------------------------------------------------------------------------

describe("normalizeFilename", () => {
  it("strips extension + trailing version tokens", () => {
    assert.equal(normalizeFilename("report.pdf"), "report");
    assert.equal(normalizeFilename("campaign_v2.pdf"), "campaign");
    assert.equal(normalizeFilename("Zifi_VA_final (2).pdf"), "zifi_va");
  });
  it("collapses different extensions of the same name to one key", () => {
    assert.equal(normalizeFilename("test.png"), normalizeFilename("test.pptx"));
  });
});

describe("hammingDistance", () => {
  it("0 for identical, n for n differing bits", () => {
    assert.equal(hammingDistance("0000", "0000"), 0);
    assert.equal(hammingDistance("0000", "0101"), 2);
    assert.equal(hammingDistance("1111", "0000"), 4);
  });
  it("returns MAX_SAFE_INTEGER for mismatched lengths (never a false 'near' match)", () => {
    assert.equal(hammingDistance("000", "0000"), Number.MAX_SAFE_INTEGER);
  });
});

describe("isHashableImage", () => {
  it("true for raster images, false for SVG / non-images", () => {
    assert.equal(isHashableImage("a.png", "image/png"), true);
    assert.equal(isHashableImage("a.jpg", "application/octet-stream"), true); // by extension
    assert.equal(isHashableImage("a.svg", "image/svg+xml"), false);
    assert.equal(isHashableImage("a.txt", "text/plain"), false);
  });
});

// ---------------------------------------------------------------------------
// 1. Upload reliability — best-effort, post-commit fingerprinting.
// ---------------------------------------------------------------------------

describe("upload reliability (advisory, never blocks)", () => {
  it("computeFingerprint NEVER throws on an undecodable 'image' — returns NULL perceptual hash", async () => {
    const fp = await computeFingerprint(Buffer.from("this is not a real PNG"), "broken.png", "image/png");
    assert.equal(fp.perceptualHash, null);
    assert.match(fp.contentHash, /^[0-9a-f]{64}$/);
  });

  it("computeFingerprint on a non-image still yields a content hash, no perceptual hash", async () => {
    const fp = await computeFingerprint(Buffer.from("hello"), "notes.txt", "text/plain");
    assert.equal(fp.perceptualHash, null);
    assert.equal(fp.contentHash, computeContentHash(Buffer.from("hello")));
  });

  it("a fingerprint INSERT failure post-commit cannot roll back / block the saved asset", async () => {
    await withFixture(async ({ tenant1Id, doc1Id, user1Id }, db) => {
      const tdb = getTenantDb(db, tenant1Id);
      const inserted = await tdb.run(
        `INSERT INTO assets
           (document_id, file_name, mime_type, file_path, file_size, asset_version, uploaded_by)
         VALUES (?, 'late.pdf', 'application/pdf', 'p', 3, 1, ?)`,
        [doc1Id, user1Id],
      );
      const assetId = inserted.lastInsertRowid;
      const fp = await computeFingerprint(Buffer.from("LATE"), "late.pdf", "application/pdf");

      let threw = false;
      try {
        await db.run("SAVEPOINT fp_fail");
        await insertFingerprint(getTenantDb(db, tenant1Id), 9_999_999, fp, "late.pdf", 3, "application/pdf");
      } catch {
        await db.run("ROLLBACK TO SAVEPOINT fp_fail");
        threw = true; // best-effort: swallowed by the route
      } finally {
        await db.run("RELEASE SAVEPOINT fp_fail");
      }
      assert.equal(threw, true, "insertFingerprint must throw on a bad asset id");

      const still = await db.get("SELECT id FROM assets WHERE id = ?", [assetId]);
      assert.ok(still, "committed asset must survive a post-commit fingerprint failure");
    });
  });

  it("a duplicate fingerprint INSERT (UNIQUE violation) is swallowed; asset + first row survive", async () => {
    await withFixture(async ({ tenant1Id, aExact }, db) => {
      const tdb = getTenantDb(db, tenant1Id);
      const fp: Fingerprint = { contentHash: "deadbeef", perceptualHash: null };
      let threw = false;
      try {
        await db.run("SAVEPOINT fp_dup");
        await insertFingerprint(tdb, aExact, fp, "report.pdf", 10, "application/pdf");
      } catch {
        await db.run("ROLLBACK TO SAVEPOINT fp_dup");
        threw = true;
      } finally {
        await db.run("RELEASE SAVEPOINT fp_dup");
      }
      assert.equal(threw, true, "second insert for the same asset must throw");

      const n = (await db.get("SELECT COUNT(*)::int AS n FROM asset_fingerprints WHERE asset_id = ?", [aExact])) as {
        n: number;
      };
      assert.equal(n.n, 1, "still exactly one fingerprint row");
      const a = await db.get("SELECT id FROM assets WHERE id = ?", [aExact]);
      assert.ok(a, "asset remains intact");
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-document access control — predicate false-branch filters denied
//    documents while keeping allowed ones.
// ---------------------------------------------------------------------------

describe("checkForDuplicates — access-control filtering of warning metadata", () => {
  it("with no predicate / allow-all, BOTH same-content matches surface", async () => {
    await withFixture(async ({ tenant1Id, fpShared, dSharedAllowed, eSharedDenied }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const all = await checkForDuplicates(tdb1, fpShared, "shared.pdf", []);
      const ids = all.matches.map((m) => m.existingAsset.id).sort((x, y) => x - y);
      assert.deepEqual(ids, [dSharedAllowed, eSharedDenied].sort((x, y) => x - y));
      for (const m of all.matches) assert.equal(m.type, "exact_content");
    });
  });

  it("denies the out-of-scope document: only the readable match is returned", async () => {
    await withFixture(async ({ tenant1Id, doc1Id, fpShared, dSharedAllowed }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const onlyDoc1 = (documentId: number) => documentId === doc1Id;
      const res = await checkForDuplicates(tdb1, fpShared, "shared.pdf", [], onlyDoc1);
      assert.equal(res.matches.length, 1);
      assert.equal(res.matches[0].existingAsset.id, dSharedAllowed);
      assert.equal(res.matches[0].existingAsset.documentId, doc1Id);
    });
  });

  it("predicate returning false for everything filters ALL matches (no leak)", async () => {
    await withFixture(async ({ tenant1Id, fpShared }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const denyAll = () => false;
      const res = await checkForDuplicates(tdb1, fpShared, "shared.pdf", [], denyAll);
      assert.equal(res.hasDuplicates, false);
      assert.equal(res.matches.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. The three match methods — each fires, tenant-scoped + self-excluding.
// ---------------------------------------------------------------------------

describe("checkForDuplicates — exact content", () => {
  it("matches an identically-hashed asset even under a different filename", async () => {
    await withFixture(async ({ tenant1Id, fpExactA, aExact }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const res = await checkForDuplicates(tdb1, fpExactA, "renamed.pdf", []);
      assert.equal(res.matches.length, 1, "only the in-tenant asset matches");
      const m = res.matches[0];
      assert.equal(m.type, "exact_content");
      assert.equal(m.confidence, "exact");
      assert.equal(m.existingAsset.id, aExact);
      assert.equal(m.existingAsset.documentNumber, "T1-0001");
    });
  });

  it("is tenant-scoped — never matches another tenant's identical content", async () => {
    await withFixture(async ({ tenant1Id, tenant2Id, fpExactA, t2Exact }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const tdb2 = getTenantDb(db, tenant2Id);
      const r1 = await checkForDuplicates(tdb1, fpExactA, "renamed.pdf", []);
      assert.ok(r1.matches.every((m) => m.existingAsset.id !== t2Exact));
      const r2 = await checkForDuplicates(tdb2, fpExactA, "renamed.pdf", []);
      assert.equal(r2.matches.length, 1);
      assert.equal(r2.matches[0].existingAsset.id, t2Exact);
    });
  });

  it("is self-excluding — an excluded asset id is not flagged as its own duplicate", async () => {
    await withFixture(async ({ tenant1Id, fpExactA, aExact }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const res = await checkForDuplicates(tdb1, fpExactA, "renamed.pdf", [aExact]);
      assert.equal(res.hasDuplicates, false);
      assert.equal(res.matches.length, 0);
    });
  });
});

describe("checkForDuplicates — normalized filename", () => {
  it("matches a same-name asset whose CONTENT differs (a likely newer version)", async () => {
    await withFixture(async ({ tenant1Id, fNamed }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const fp = await computeFingerprint(Buffer.from("TOTALLY-DIFFERENT-XYZ"), "campaign.pdf", "application/pdf");
      const res = await checkForDuplicates(tdb1, fp, "campaign.pdf", []);
      assert.equal(res.matches.length, 1);
      const m = res.matches[0];
      assert.equal(m.type, "filename");
      assert.equal(m.confidence, "medium");
      assert.equal(m.existingAsset.id, fNamed);
    });
  });
});

describe("checkForDuplicates — perceptual image (Hamming threshold)", () => {
  it("flags a near-identical image (distance ≤ 5) with differing content", async () => {
    await withFixture(async ({ tenant1Id, fpExactA, gImg, hImg }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const variant = base.slice();
      variant[0] = 11;
      const fp = await computeFingerprint(await png(variant), "photo-variant.png", "image/png");
      assert.notEqual(fp.contentHash, fpExactA.contentHash);

      const res = await checkForDuplicates(tdb1, fp, "photo-variant.png", []);
      const sim = res.matches.filter((m) => m.type === "similar_image");
      assert.equal(sim.length, 1, "exactly one perceptual match");
      assert.equal(sim[0].existingAsset.id, gImg);
      assert.ok(res.matches.every((m) => m.existingAsset.id !== hImg));
    });
  });

  it("does NOT flag a dissimilar image (distance > 5 is excluded by the threshold)", async () => {
    await withFixture(async ({ tenant1Id, gImg, hImg }, db) => {
      const tdb1 = getTenantDb(db, tenant1Id);
      const baseHash = await computeAHash(await png(base));
      const invHash = await computeAHash(await png(inv));
      assert.ok(hammingDistance(baseHash, invHash) > 5, "base vs inverted must exceed the Hamming threshold");

      const variant = inv.slice();
      variant[0] = 241;
      const fp = await computeFingerprint(await png(variant), "z.png", "image/png");
      const res = await checkForDuplicates(tdb1, fp, "z.png", []);
      const simIds = res.matches.filter((m) => m.type === "similar_image").map((m) => m.existingAsset.id);
      assert.deepEqual(simIds, [hImg]);
      assert.ok(!simIds.includes(gImg), "the distant base image is excluded");
    });
  });
});
