import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng,
  prepareRenditionProfiles, cleanupTenantFiles,
} from "./fixture.js";
import {
  checkDownloadPermission,
  upsertAssetRights,
  logDownload,
} from "../../src/services/dam/rights-manager.js";
import { generateRenditions, getRendition } from "../../src/services/dam/rendition-engine.js";
import { exportZip } from "../../src/services/dam/export-engine.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM download enforcement", () => {
  it("serves an approved asset clean and a draft as the watermarked rendition", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const approved = await seedAsset(client, fx, {
          fileName: "approved.png", status: "approved", bytes: await testPng(600, 400),
        });
        const draft = await seedAsset(client, fx, {
          fileName: "draft.png", status: "draft", bytes: await testPng(600, 400),
        });
        await generateRenditions(db, fx.tenantId, approved);
        await generateRenditions(db, fx.tenantId, draft);

        const approvedDecision = await checkDownloadPermission(db, fx.tenantId, approved);
        assert.equal(approvedDecision.allowed, true);
        if (approvedDecision.allowed) assert.equal(approvedDecision.watermarked, false);

        const draftDecision = await checkDownloadPermission(db, fx.tenantId, draft);
        assert.equal(draftDecision.allowed, true);
        if (draftDecision.allowed) assert.equal(draftDecision.watermarked, true);

        // The route serves the draft_watermark rendition in that case, so it
        // must actually exist.
        assert.ok(await getRendition(db, fx.tenantId, draft, "draft_watermark"));
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("blocks an expired asset outright", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const expired = await seedAsset(client, fx, {
        fileName: "expired.png",
        status: "approved",
        expiryDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
      });
      const decision = await checkDownloadPermission(db, fx.tenantId, expired);
      assert.equal(decision.allowed, false);
      if (!decision.allowed) {
        assert.equal(decision.reason, "asset_expired");
        assert.match(decision.detail, /expired on/);
      }
    });
  });

  it("records every download for the audit trail and usage analytics", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "tracked.png" });
      await logDownload(db, fx.tenantId, {
        assetId, userId: fx.userId, purpose: "congress booth", ipAddress: "10.0.0.9",
      });
      const rows = await client.query(
        "SELECT download_purpose, ip_address, downloaded_by FROM asset_downloads WHERE asset_id = $1",
        [assetId],
      );
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0].download_purpose, "congress booth");
      assert.equal(rows.rows[0].ip_address, "10.0.0.9");
      assert.equal(rows.rows[0].downloaded_by, fx.userId);
    });
  });

  it("applies the same rights gate to a bulk ZIP export", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const ok = await seedAsset(client, fx, {
          fileName: "ok.png", status: "approved", bytes: await testPng(120, 80),
        });
        const restricted = await seedAsset(client, fx, {
          fileName: "restricted.png", status: "approved", bytes: await testPng(120, 80),
        });
        await upsertAssetRights(db, fx.tenantId, restricted, {
          license_expiry_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
        });
        const withdrawn = await seedAsset(client, fx, {
          fileName: "withdrawn.png", status: "withdrawn", bytes: await testPng(120, 80),
        });

        const zip = await exportZip(db, fx.tenantId, [ok, restricted, withdrawn, 999_999], {});
        assert.equal(zip.included, 1, "only the clean asset is bundled");
        assert.equal(zip.buffer.subarray(0, 2).toString(), "PK", "a real ZIP container");
        const reasons = Object.fromEntries(zip.skipped.map((s) => [s.asset_id, s.reason]));
        assert.equal(reasons[restricted], "license_expired");
        assert.equal(reasons[withdrawn], "asset_not_distributable");
        assert.equal(reasons[999_999], "not_found");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("bundles a draft into a ZIP only as its watermarked rendition", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const draft = await seedAsset(client, fx, {
          fileName: "draft.png", status: "draft", bytes: await testPng(300, 200),
        });
        // With no renditions generated there is nothing safe to ship.
        const bare = await exportZip(db, fx.tenantId, [draft], {});
        assert.equal(bare.included, 0);
        assert.equal(bare.skipped[0].reason, "rendition_missing");

        await generateRenditions(db, fx.tenantId, draft);
        const withRenditions = await exportZip(db, fx.tenantId, [draft], {});
        assert.equal(withRenditions.included, 1);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});
