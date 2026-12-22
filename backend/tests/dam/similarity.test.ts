import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  computePerceptualHash,
  computeSimilarity,
  extractDominantColors,
  findSimilarAssets,
  checkNearDuplicates,
} from "../../src/services/dam/similarity-engine.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

/** Left half dark, right half bright — an aHash the mean threshold splits cleanly. */
function halves(width: number, height: number, left: number, right: number): Promise<Buffer> {
  const px: number[] = [];
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) px.push(c < width / 2 ? left : right);
  }
  return sharp(Buffer.from(px), { raw: { width, height, channels: 1 } }).png().toBuffer();
}

describe("DAM similarity engine", () => {
  it("produces a 16-hex-character hash", async () => {
    const hash = await computePerceptualHash(await halves(64, 64, 10, 240));
    assert.match(hash, /^[0-9a-f]{16}$/);
  });

  it("scores a resized copy of the same image as highly similar", async () => {
    const original = await halves(128, 128, 10, 240);
    const resized = await sharp(original).resize(48, 48).png().toBuffer();
    const score = computeSimilarity(
      await computePerceptualHash(original),
      await computePerceptualHash(resized),
    );
    assert.ok(score > 0.9, `expected > 0.9 for a resize, got ${score}`);
  });

  it("scores a mirrored image as clearly dissimilar", async () => {
    const a = await computePerceptualHash(await halves(64, 64, 10, 240));
    const b = await computePerceptualHash(await halves(64, 64, 240, 10));
    const score = computeSimilarity(a, b);
    assert.ok(score < 0.2, `expected < 0.2 for an inverted image, got ${score}`);
  });

  it("uses the full 64 bits — a one-bit difference is not 1.0", () => {
    assert.equal(computeSimilarity("ffffffffffffffff", "ffffffffffffffff"), 1);
    // Differing only in the LOWEST bit: a Number-based parseInt would round
    // this away and report a perfect match.
    assert.equal(computeSimilarity("ffffffffffffffff", "fffffffffffffffe"), 1 - 1 / 64);
    assert.equal(computeSimilarity("ffffffffffffffff", "0000000000000000"), 0);
    assert.equal(computeSimilarity("", "abc"), 0);
  });

  it("finds similar assets above the threshold and caches the score", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const base = await computePerceptualHash(await halves(64, 64, 10, 240));
      const opposite = await computePerceptualHash(await halves(64, 64, 240, 10));

      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const b = await seedAsset(client, fx, { fileName: "b.png" });
      const c = await seedAsset(client, fx, { fileName: "c.png" });
      await client.query("UPDATE assets SET phash = $1 WHERE id = $2", [base, a]);
      await client.query("UPDATE assets SET phash = $1 WHERE id = $2", [base, b]);
      await client.query("UPDATE assets SET phash = $1 WHERE id = $2", [opposite, c]);

      const similar = await findSimilarAssets(db, fx.tenantId, a, 0.7, 10);
      assert.equal(similar.length, 1);
      assert.equal(similar[0].asset_id, b);
      assert.equal(similar[0].similarity, 1);

      const cached = await client.query(
        "SELECT similarity_score FROM asset_similarity_cache WHERE tenant_id = $1",
        [fx.tenantId],
      );
      assert.equal(cached.rows.length, 1);
      assert.equal(Number(cached.rows[0].similarity_score), 1);
      assert.ok(!similar.some((s) => s.asset_id === c), "dissimilar asset excluded");
    });
  });

  it("warns about near-duplicates above 0.85 only", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const base = await computePerceptualHash(await halves(64, 64, 10, 240));
      const existing = await seedAsset(client, fx, { fileName: "existing.png" });
      await client.query("UPDATE assets SET phash = $1 WHERE id = $2", [base, existing]);
      const incoming = await seedAsset(client, fx, { fileName: "incoming.png" });

      const warnings = await checkNearDuplicates(db, fx.tenantId, incoming, base);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].asset_id, existing);

      const opposite = await computePerceptualHash(await halves(64, 64, 240, 10));
      assert.equal((await checkNearDuplicates(db, fx.tenantId, incoming, opposite)).length, 0);
    });
  });

  it("never returns another tenant's assets as similar", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const hash = await computePerceptualHash(await halves(64, 64, 10, 240));
      const mine = await seedAsset(client, fx, { fileName: "mine.png" });
      await client.query("UPDATE assets SET phash = $1 WHERE id = $2", [hash, mine]);
      const theirs = await client.query<{ id: number }>(
        `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size,
                             asset_version, uploaded_by, phash)
         VALUES ($1, NULL, 'theirs.png', 'image/png', 'p', 10, 1, NULL, $2) RETURNING id`,
        [fx.otherTenantId, hash],
      );
      const similar = await findSimilarAssets(db, fx.tenantId, mine, 0.7, 10);
      assert.ok(!similar.some((s) => s.asset_id === theirs.rows[0].id));
    });
  });

  it("extracts dominant colours as hex swatches", async () => {
    const red = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 250, g: 10, b: 10 } } })
      .png().toBuffer();
    const colors = await extractDominantColors(red);
    assert.ok(colors.length >= 1);
    assert.match(colors[0], /^#[0-9A-F]{6}$/);
    assert.equal(colors[0], "#FA0A0A");
  });

  it("returns no colours instead of throwing on an undecodable buffer", async () => {
    assert.deepEqual(await extractDominantColors(Buffer.from("nope")), []);
  });
});
