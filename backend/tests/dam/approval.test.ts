/**
 * Asset approval (migration 167): who may move an asset between statuses, and that the generic
 * metadata update can no longer change status or approval fields.
 */
import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { makeTestPool, withRollback, seedDamFixture } from "./fixture.js";
import { seedAsset } from "./fixture.js";
import {
  allowedAssetStatusChanges,
  applyAssetStatusChange,
  canApproveAssets,
  refuseAssetStatusChange,
  type AssetStatusSubject,
} from "../../src/services/dam/asset-approval.js";
import { updateAssetMetadata } from "../../src/services/dam/asset-library.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

async function subjectOf(client: pg.PoolClient, assetId: number): Promise<AssetStatusSubject> {
  const res = await client.query(
    "SELECT asset_status, uploaded_by, scan_status, expiry_date::text AS expiry_date FROM assets WHERE id = $1",
    [assetId],
  );
  return res.rows[0] as AssetStatusSubject;
}

async function plainUser(client: pg.PoolClient, tenantId: number): Promise<number> {
  const res = await client.query<{ id: number }>(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'No Roles', 'active') RETURNING id`,
    [tenantId, `norole-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`],
  );
  return res.rows[0].id;
}

describe("DAM asset approval", () => {
  it("a user without the permission cannot approve; a tenant admin can", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const u2 = await plainUser(client, fx.tenantId);
      const assetId = await seedAsset(client, fx, { fileName: "logo.png", status: "draft" });
      // The asset belongs to u2, so the admin's approval is not self-approval.
      await client.query("UPDATE assets SET uploaded_by = $1 WHERE id = $2", [u2, assetId]);

      assert.equal(await canApproveAssets(db, fx.tenantId, u2), false);
      assert.equal(await canApproveAssets(db, fx.tenantId, fx.userId), true, "tenant admin");

      const subject = await subjectOf(client, assetId);
      const refusal = await refuseAssetStatusChange(db, fx.tenantId, u2, subject, "approved");
      assert.equal(refusal?.error, "asset_approval_not_allowed");
      assert.equal(refusal?.status, 403);
      // Anyone may send their draft for review, and take it back.
      assert.equal(await refuseAssetStatusChange(db, fx.tenantId, u2, subject, "in_review"), null);
      assert.deepEqual(await allowedAssetStatusChanges(db, fx.tenantId, u2, subject), ["in_review"]);

      assert.equal(await refuseAssetStatusChange(db, fx.tenantId, fx.userId, subject, "approved"), null);
      assert.equal(await applyAssetStatusChange(db, fx.tenantId, assetId, fx.userId, "draft", "approved"), true);
      const row = await client.query("SELECT asset_status, approved_by, approved_at FROM assets WHERE id = $1", [assetId]);
      assert.equal(row.rows[0].asset_status, "approved");
      assert.equal(Number(row.rows[0].approved_by), fx.userId);
      assert.ok(row.rows[0].approved_at, "approval time recorded");
    });
  });

  it("the uploader cannot approve their own upload until the tenant allows it", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "own.png", status: "draft" }); // uploaded_by = fx.userId
      const subject = await subjectOf(client, assetId);

      const refusal = await refuseAssetStatusChange(db, fx.tenantId, fx.userId, subject, "approved");
      assert.equal(refusal?.error, "self_approval_not_allowed");

      await client.query(
        "INSERT INTO tenant_settings (tenant_id, restrict_source_download, dam_allow_self_approval) VALUES ($1, 1, 1)",
        [fx.tenantId],
      );
      assert.equal(await refuseAssetStatusChange(db, fx.tenantId, fx.userId, subject, "approved"), null);
    });
  });

  it("an infected or expired file cannot be approved", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const u2 = await plainUser(client, fx.tenantId);
      const assetId = await seedAsset(client, fx, { fileName: "bad.png", status: "draft" });
      await client.query("UPDATE assets SET uploaded_by = $1, scan_status = 'infected' WHERE id = $2", [u2, assetId]);
      assert.equal(
        (await refuseAssetStatusChange(db, fx.tenantId, fx.userId, await subjectOf(client, assetId), "approved"))?.error,
        "malware_detected",
      );
      await client.query("UPDATE assets SET scan_status = 'clean', expiry_date = CURRENT_DATE - 1 WHERE id = $1", [assetId]);
      assert.equal(
        (await refuseAssetStatusChange(db, fx.tenantId, fx.userId, await subjectOf(client, assetId), "approved"))?.error,
        "asset_expired",
      );
    });
  });

  it("invalid moves are refused and a stale write changes nothing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const u2 = await plainUser(client, fx.tenantId);
      const assetId = await seedAsset(client, fx, { fileName: "s.png", status: "draft" });
      await client.query("UPDATE assets SET uploaded_by = $1 WHERE id = $2", [u2, assetId]);
      const subject = await subjectOf(client, assetId);

      assert.equal(
        (await refuseAssetStatusChange(db, fx.tenantId, fx.userId, subject, "active"))?.error,
        "invalid_transition",
        "a draft cannot jump straight to active",
      );
      // Two people deciding at once: the write is guarded by the status it was decided on.
      assert.equal(await applyAssetStatusChange(db, fx.tenantId, assetId, fx.userId, "approved", "withdrawn", { reason: "r" }), false);
      assert.equal((await subjectOf(client, assetId)).asset_status, "draft", "nothing changed");
      // Withdrawing needs a reason.
      await client.query("UPDATE assets SET asset_status = 'approved' WHERE id = $1", [assetId]);
      assert.equal(
        (await refuseAssetStatusChange(db, fx.tenantId, fx.userId, await subjectOf(client, assetId), "withdrawn"))?.error,
        "reason_required",
      );
    });
  });

  it("the metadata update no longer changes status or approval fields", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "m.png", status: "draft" });

      const only = await updateAssetMetadata(db, fx.tenantId, assetId, { asset_status: "approved", approval_code: "X-1" });
      assert.equal(only, 0, "approval fields alone update nothing");

      const mixed = await updateAssetMetadata(db, fx.tenantId, assetId, { asset_status: "approved", description: "a chart" });
      assert.equal(mixed, 1, "the honest field still saves");
      const row = await client.query("SELECT asset_status, approval_code, description FROM assets WHERE id = $1", [assetId]);
      assert.equal(row.rows[0].asset_status, "draft", "status untouched");
      assert.equal(row.rows[0].approval_code, null);
      assert.equal(row.rows[0].description, "a chart");
    });
  });
});
