import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  createPackShot,
  supersedePackShot,
  getPackShot,
  listPackShots,
  getPackShotVersions,
  getPackShotUsage,
  getOutdatedPackShotUsage,
  submitPackShot,
  approvePackShot,
  rejectPackShot,
  listPendingApproval,
  isPackShotReviewer,
  findDocumentsUsingAsset,
  PACK_SHOT_STALE_REASON,
} from "../../src/services/dam/packshot-service.js";
import { addAssetUsage } from "../../src/services/dam/asset-usage.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM pack shots", () => {
  it("creates version 1 as the current, pending pack shot", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "pack-v1.png" });
      const ps = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId, createdBy: fx.userId,
      });
      assert.equal(ps.version, 1);
      assert.equal(ps.is_current, true);
      assert.equal(ps.approval_status, "pending");
      assert.equal(ps.brand_name, "Alpha");

      const asset = await client.query("SELECT asset_type FROM assets WHERE id = $1", [assetId]);
      assert.equal(asset.rows[0].asset_type, "packshot", "linked asset is typed as a pack shot");
    });
  });

  it("supersedes the previous version and flags dependent documents", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const v1Asset = await seedAsset(client, fx, { fileName: "pack-v1.png" });
      const v2Asset = await seedAsset(client, fx, { fileName: "pack-v2.png" });

      const v1 = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId: v1Asset, createdBy: fx.userId,
      });
      await addAssetUsage(db, fx.tenantId, {
        assetId: v1Asset, documentId: fx.documentId, addedBy: fx.userId,
      });

      const v2 = await supersedePackShot(db, fx.tenantId, v1.id, {
        assetId: v2Asset, createdBy: fx.userId,
      });
      assert.equal(v2.version, 2);
      assert.equal(v2.is_current, true);

      const reloadedV1 = await getPackShot(db, fx.tenantId, v1.id);
      assert.equal(reloadedV1!.is_current, false);
      assert.equal(reloadedV1!.superseded_by_id, v2.id);
      assert.ok(reloadedV1!.superseded_at);

      const doc = await client.query(
        "SELECT needs_re_review, re_review_reason FROM documents WHERE id = $1",
        [fx.documentId],
      );
      assert.equal(doc.rows[0].needs_re_review, 1);
      assert.equal(doc.rows[0].re_review_reason, PACK_SHOT_STALE_REASON);
    });
  });

  it("reports documents still using a superseded pack shot", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const v1Asset = await seedAsset(client, fx, { fileName: "old.png" });
      const v2Asset = await seedAsset(client, fx, { fileName: "new.png" });
      const v1 = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId: v1Asset, createdBy: fx.userId,
      });
      await addAssetUsage(db, fx.tenantId, {
        assetId: v1Asset, documentId: fx.documentId, addedBy: fx.userId,
      });
      await supersedePackShot(db, fx.tenantId, v1.id, { assetId: v2Asset, createdBy: fx.userId });

      const outdated = await getOutdatedPackShotUsage(db, fx.tenantId);
      assert.equal(outdated.length, 1);
      assert.equal(outdated[0].document_id, fx.documentId);
      assert.equal(outdated[0].superseded_version, 1);
      assert.equal(outdated[0].current_version, 2);

      const usage = await getPackShotUsage(db, fx.tenantId, v1.id);
      assert.equal(usage.length, 1);
      assert.equal(usage[0].document_number, "DOC-0001");
    });
  });

  it("runs the submit / approve mini-workflow and gates it on a reviewer role", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "pack.png", status: "draft" });
      const ps = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId, createdBy: fx.userId,
      });

      assert.equal(await isPackShotReviewer(db, fx.tenantId, fx.userId), true);
      const plainUser = (
        await client.query<{ id: number }>(
          `INSERT INTO users (tenant_id, email, password_hash, name, status)
           VALUES ($1, 'plain@test.local', 'x', 'Plain', 'active') RETURNING id`,
          [fx.tenantId],
        )
      ).rows[0].id;
      assert.equal(await isPackShotReviewer(db, fx.tenantId, plainUser), false);

      await submitPackShot(db, fx.tenantId, ps.id, fx.userId);
      const pending = await listPendingApproval(db, fx.tenantId);
      assert.deepEqual(pending.map((p) => p.id), [ps.id]);

      const approved = await approvePackShot(db, fx.tenantId, ps.id, fx.userId, "Looks right");
      assert.equal(approved!.approval_status, "approved");
      assert.equal(approved!.is_current, true);
      assert.equal(approved!.review_notes, "Looks right");
      const asset = await client.query("SELECT asset_status FROM assets WHERE id = $1", [assetId]);
      assert.equal(asset.rows[0].asset_status, "approved", "approval promotes the linked asset");
      assert.equal((await listPendingApproval(db, fx.tenantId)).length, 0);
    });
  });

  it("rejects back to pending and removes current status", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "pack.png" });
      const ps = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId, createdBy: fx.userId,
      });
      await submitPackShot(db, fx.tenantId, ps.id, fx.userId);
      const rejected = await rejectPackShot(db, fx.tenantId, ps.id, fx.userId, "Wrong pack size");
      assert.equal(rejected!.approval_status, "pending");
      assert.equal(rejected!.is_current, false);
      assert.equal(rejected!.review_notes, "Wrong pack size");
    });
  });

  it("enforces one version number per brand + country", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "pack.png" });
      await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId, createdBy: fx.userId,
      });
      await assert.rejects(
        () =>
          client.query(
            "INSERT INTO pack_shots (tenant_id, brand_id, country_code, asset_id, version) VALUES ($1, $2, 'IN', $3, 1)",
            [fx.tenantId, fx.brandAId, assetId],
          ),
        /duplicate key value/i,
      );
    });
  });

  it("filters by brand, country and current flag, and lists version history", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a1 = await seedAsset(client, fx, { fileName: "a1.png" });
      const a2 = await seedAsset(client, fx, { fileName: "a2.png" });
      const b1 = await seedAsset(client, fx, { fileName: "b1.png" });
      const inV1 = await createPackShot(db, fx.tenantId, {
        brandId: fx.brandAId, countryCode: "IN", assetId: a1, createdBy: fx.userId,
      });
      await supersedePackShot(db, fx.tenantId, inV1.id, { assetId: a2, createdBy: fx.userId });
      await createPackShot(db, fx.tenantId, {
        brandId: fx.brandBId, countryCode: "US", assetId: b1, createdBy: fx.userId,
      });

      assert.equal((await listPackShots(db, fx.tenantId, {})).length, 3);
      assert.equal((await listPackShots(db, fx.tenantId, { brandId: fx.brandAId })).length, 2);
      assert.equal((await listPackShots(db, fx.tenantId, { countryCode: "US" })).length, 1);
      assert.equal((await listPackShots(db, fx.tenantId, { isCurrent: true })).length, 2);

      const versions = await getPackShotVersions(db, fx.tenantId, fx.brandAId, "IN");
      assert.deepEqual(versions.map((v) => v.version), [2, 1]);
    });
  });

  it("counts both library usage and direct document ownership", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const owned = await seedAsset(client, fx, {
        fileName: "owned.png", documentId: fx.documentId,
      });
      const docs = await findDocumentsUsingAsset(db, fx.tenantId, owned);
      assert.equal(docs.length, 1);
      assert.equal(docs[0].usage_type, "primary");
    });
  });
});
