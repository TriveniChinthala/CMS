import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng, cleanupTenantFiles,
} from "./fixture.js";
import { isAiAvailable, visionMediaTypeFor } from "../../src/services/aiClient.js";
import { autoTagImage, getStoredAiAnalysis } from "../../src/services/dam/ai-tagger.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM AI tagger", () => {
  it("maps only the media types the vision API accepts", () => {
    assert.equal(visionMediaTypeFor("image/png"), "image/png");
    assert.equal(visionMediaTypeFor("image/jpeg"), "image/jpeg");
    assert.equal(visionMediaTypeFor("image/webp"), "image/webp");
    assert.equal(visionMediaTypeFor("application/pdf"), null);
    assert.equal(visionMediaTypeFor("image/tiff"), null);
  });

  it("skips non-image assets without touching the API", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "leaflet.pdf",
        mimeType: "application/pdf",
        assetType: "document",
      });
      const outcome = await autoTagImage(db, fx.tenantId, assetId);
      assert.equal(outcome.status, "skipped");
      if (outcome.status === "skipped") {
        assert.ok(["not_an_image", "ai_unavailable"].includes(outcome.reason));
      }
    });
  });

  it("skips a missing asset rather than throwing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const outcome = await autoTagImage(db, fx.tenantId, 999_999);
      assert.equal(outcome.status, "skipped");
      if (outcome.status === "skipped") {
        assert.ok(["not_found", "ai_unavailable"].includes(outcome.reason));
      }
    });
  });

  it("reads back stored AI analysis fields", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "chart.png", tags: ["manual"] });
      await client.query(
        `UPDATE assets
            SET ai_tags = '["efficacy","dose"]', ai_description = 'A bar chart.',
                tags = '["manual","efficacy","dose"]', asset_type = 'chart',
                extracted_metadata = '{"ai_contains_text": true}'
          WHERE id = $1`,
        [assetId],
      );
      const stored = await getStoredAiAnalysis(db, fx.tenantId, assetId);
      assert.deepEqual(stored!.ai_tags, ["efficacy", "dose"]);
      assert.equal(stored!.ai_description, "A bar chart.");
      assert.equal(stored!.asset_type, "chart");
      assert.deepEqual(stored!.tags, ["manual", "efficacy", "dose"]);
      assert.equal((stored!.extracted_metadata as { ai_contains_text: boolean }).ai_contains_text, true);
    });
  });

  it(
    "tags a real image when an API key is configured, and degrades cleanly when it is not",
    { timeout: 120_000 },
    async () => {
      await withRollback(pool, async (client, db) => {
        const fx = await seedDamFixture(client);
        try {
          const assetId = await seedAsset(client, fx, {
            fileName: "swatch.png",
            bytes: await testPng(240, 180, { r: 19, g: 168, b: 158 }),
          });
          const outcome = await autoTagImage(db, fx.tenantId, assetId);

          if (!isAiAvailable()) {
            assert.equal(outcome.status, "skipped");
            if (outcome.status === "skipped") assert.equal(outcome.reason, "ai_unavailable");
            return;
          }

          // With a key configured the call is real; a transient API failure
          // must still degrade to "skipped", never throw.
          if (outcome.status === "skipped") {
            assert.ok(["ai_error", "unparseable_response"].includes(outcome.reason));
            return;
          }
          assert.ok(Array.isArray(outcome.analysis.tags));
          const stored = await getStoredAiAnalysis(db, fx.tenantId, assetId);
          assert.deepEqual(stored!.ai_tags, outcome.analysis.tags);
          for (const tag of outcome.analysis.tags) {
            assert.ok(stored!.tags.includes(tag), "AI tags merge into the tags column");
          }
        } finally {
          cleanupTenantFiles(fx.tenantId);
        }
      });
    },
  );
});
