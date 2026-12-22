/**
 * Email-ready public copies (migration 167): an approved image gets a fixed, processed copy served at
 * /api/public-asset/{token}.{ext}; its bytes never change, and recall or losing approval closes it.
 */
import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { makeTestPool, withRollback, seedDamFixture, seedAsset, testPng, cleanupTenantFiles } from "./fixture.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";
import {
  EmailAssetError,
  emailAssetUrl,
  listEmailAssets,
  publishEmailAsset,
  readEmailAssetBytes,
  resolveEmailAsset,
  retireEmailAssetsForAsset,
  setEmailAssetState,
} from "../../src/services/dam/emailPublicAssets.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "(no error)";
  } catch (err) {
    if (err instanceof EmailAssetError) return err.code;
    throw err;
  }
};

describe("DAM email public assets", () => {
  it("refuses a draft, an infected file and a non-image", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const draft = await seedAsset(client, fx, { fileName: "d.png", status: "draft", bytes: await testPng(50, 50) });
        assert.equal(await codeOf(publishEmailAsset(db, fx.tenantId, draft, fx.userId)), "not_approved");

        const pdf = await seedAsset(client, fx, { fileName: "doc.pdf", status: "approved", mimeType: "application/pdf" });
        assert.equal(await codeOf(publishEmailAsset(db, fx.tenantId, pdf, fx.userId)), "not_an_image");

        const sick = await seedAsset(client, fx, { fileName: "s.png", status: "approved", bytes: await testPng(50, 50) });
        await client.query("UPDATE assets SET scan_status = 'infected' WHERE id = $1", [sick]);
        assert.equal(await codeOf(publishEmailAsset(db, fx.tenantId, sick, fx.userId)), "malware_detected");

        assert.equal(await codeOf(publishEmailAsset(db, fx.tenantId, 999_999, fx.userId)), "not_found");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("publishes an approved image once: fixed bytes on a CMS address, the same copy on repeat", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(1600, 900),
        });
        const row = await publishEmailAsset(db, fx.tenantId, assetId, fx.userId);
        assert.equal(row.state, "active");
        assert.match(row.token, /^[0-9a-f]{32}$/);
        assert.equal(row.ext, "png");
        assert.equal(row.mime_type, "image/png");
        assert.equal(row.width_px, 1200, "capped at twice the 600 px email width");

        const abs = path.join(UPLOADS_ROOT, row.storage_path);
        assert.ok(fs.existsSync(abs), "the copy is on disk");
        const bytes = fs.readFileSync(abs);
        assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), row.sha256, "named by its content");
        assert.equal(bytes.length, row.byte_size);

        assert.equal(
          emailAssetUrl("https://cms.example.com/", row),
          `https://cms.example.com/api/public-asset/${row.token}.png`,
          "a CMS address under /api, never a storage address",
        );

        const again = await publishEmailAsset(db, fx.tenantId, assetId, fx.userId);
        assert.equal(again.id, row.id, "the same bytes give back the same copy");
        assert.equal(again.token, row.token);

        const resolved = await resolveEmailAsset(db, row.token);
        assert.equal(resolved?.id, row.id);
        assert.deepEqual(await readEmailAssetBytes(db, resolved!), bytes);
        assert.equal(await resolveEmailAsset(db, "0".repeat(32)), null, "an unknown token is nothing");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("recall closes the copy; a deliberate republish reopens the same one", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, { fileName: "r.png", status: "approved", bytes: await testPng(300, 200) });
        const row = await publishEmailAsset(db, fx.tenantId, assetId, fx.userId);

        assert.equal(await setEmailAssetState(db, fx.tenantId, row.id, "recalled", fx.userId, "wrong picture"), true);
        assert.equal(await resolveEmailAsset(db, row.token), null, "a recalled copy is not served");
        assert.equal(await setEmailAssetState(db, fx.tenantId, row.id, "recalled", fx.userId, "again"), false, "already recalled");

        const back = await publishEmailAsset(db, fx.tenantId, assetId, fx.userId);
        assert.equal(back.id, row.id, "republishing reactivates the same copy");
        assert.equal((await resolveEmailAsset(db, row.token))?.id, row.id);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("leaving approval retires the active copies", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, { fileName: "w.png", status: "approved", bytes: await testPng(200, 200) });
        const row = await publishEmailAsset(db, fx.tenantId, assetId, fx.userId);

        assert.equal(await retireEmailAssetsForAsset(db, fx.tenantId, assetId, "recalled", "Withdrawn", fx.userId), 1);
        assert.equal(await resolveEmailAsset(db, row.token), null);
        const list = await listEmailAssets(db, fx.tenantId, assetId);
        assert.equal(list.length, 1);
        assert.equal(list[0].state, "recalled");
        assert.equal(list[0].reason, "Withdrawn");
        assert.equal(await retireEmailAssetsForAsset(db, fx.tenantId, assetId, "retired", "x"), 0, "nothing active is left");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});
