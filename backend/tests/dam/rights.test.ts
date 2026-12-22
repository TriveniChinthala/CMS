import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  getAssetRights,
  upsertAssetRights,
  checkDownloadPermission,
  checkExpiries,
  listExpiring,
  logDownload,
} from "../../src/services/dam/rights-manager.js";
import { addAssetUsage } from "../../src/services/dam/asset-usage.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

describe("DAM rights management", () => {
  it("creates then updates a single rights record per asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "stock.png" });

      const created = await upsertAssetRights(db, fx.tenantId, assetId, {
        source_type: "stock",
        source_name: "Getty",
        license_type: "royalty_free",
        license_expiry_date: inDays(180),
        license_cost: 450.5,
        geographic_restrictions: ["EU"],
        channel_restrictions: ["print"],
        credit_required: true,
        credit_text: "© Getty",
      });
      assert.equal(created!.source_name, "Getty");
      assert.deepEqual(created!.geographic_restrictions, ["EU"]);
      assert.equal(created!.credit_required, true);
      assert.equal(Number(created!.license_cost), 450.5);

      await upsertAssetRights(db, fx.tenantId, assetId, { source_name: "Shutterstock" });
      const updated = await getAssetRights(db, fx.tenantId, assetId);
      assert.equal(updated!.source_name, "Shutterstock");
      assert.equal(updated!.license_type, "royalty_free", "untouched fields survive");

      const count = await client.query("SELECT COUNT(*)::int AS n FROM asset_rights WHERE asset_id = $1", [assetId]);
      assert.equal(count.rows[0].n, 1, "upsert never creates a second record");
    });
  });

  it("allows a clean download of an approved asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { status: "approved" });
      const decision = await checkDownloadPermission(db, fx.tenantId, assetId);
      assert.equal(decision.allowed, true);
      if (decision.allowed) assert.equal(decision.watermarked, false);
    });
  });

  it("forces a watermark for a draft asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { status: "draft" });
      const decision = await checkDownloadPermission(db, fx.tenantId, assetId);
      assert.equal(decision.allowed, true);
      if (decision.allowed) assert.equal(decision.watermarked, true);
    });
  });

  it("blocks withdrawn, expired and deleted assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const withdrawn = await seedAsset(client, fx, { status: "withdrawn" });
      const expired = await seedAsset(client, fx, { status: "approved", expiryDate: inDays(-1) });
      const deleted = await seedAsset(client, fx, { status: "approved" });
      await client.query("UPDATE assets SET deleted_at = NOW() WHERE id = $1", [deleted]);

      const w = await checkDownloadPermission(db, fx.tenantId, withdrawn);
      assert.equal(w.allowed, false);
      if (!w.allowed) assert.equal(w.reason, "asset_not_distributable");

      const e = await checkDownloadPermission(db, fx.tenantId, expired);
      assert.equal(e.allowed, false);
      if (!e.allowed) assert.equal(e.reason, "asset_expired");

      const d = await checkDownloadPermission(db, fx.tenantId, deleted);
      assert.equal(d.allowed, false);
      if (!d.allowed) assert.equal(d.reason, "not_found");
    });
  });

  it("enforces licence, geography, channel and use-count restrictions", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);

      const expiredLicence = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, expiredLicence, { license_expiry_date: inDays(-1) });
      const l = await checkDownloadPermission(db, fx.tenantId, expiredLicence);
      assert.equal(l.allowed, false);
      if (!l.allowed) assert.equal(l.reason, "license_expired");

      const restricted = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, restricted, {
        geographic_restrictions: ["EU"], channel_restrictions: ["print"],
      });
      const geo = await checkDownloadPermission(db, fx.tenantId, restricted, { country: "EU" });
      assert.equal(geo.allowed, false);
      if (!geo.allowed) assert.equal(geo.reason, "geographic_restriction");
      assert.equal((await checkDownloadPermission(db, fx.tenantId, restricted, { country: "IN" })).allowed, true);

      const chan = await checkDownloadPermission(db, fx.tenantId, restricted, { channel: "print" });
      assert.equal(chan.allowed, false);
      if (!chan.allowed) assert.equal(chan.reason, "channel_restriction");

      const capped = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, capped, { max_uses: 2 });
      await logDownload(db, fx.tenantId, { assetId: capped, userId: fx.userId });
      assert.equal((await checkDownloadPermission(db, fx.tenantId, capped)).allowed, true);
      await logDownload(db, fx.tenantId, { assetId: capped, userId: fx.userId });
      const capReached = await checkDownloadPermission(db, fx.tenantId, capped);
      assert.equal(capReached.allowed, false);
      if (!capReached.allowed) assert.equal(capReached.reason, "max_uses_reached");
    });
  });

  it("blocks on expired model release, expired consent and withdrawn consent", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const release = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, release, { model_release_expiry: inDays(-1) });
      const r = await checkDownloadPermission(db, fx.tenantId, release);
      assert.equal(r.allowed, false);
      if (!r.allowed) assert.equal(r.reason, "model_release_expired");

      const consent = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, consent, { patient_consent_expiry: inDays(-1) });
      const c = await checkDownloadPermission(db, fx.tenantId, consent);
      assert.equal(c.allowed, false);
      if (!c.allowed) assert.equal(c.reason, "patient_consent_expired");

      const withdrawn = await seedAsset(client, fx, { status: "approved" });
      await upsertAssetRights(db, fx.tenantId, withdrawn, { consent_withdrawal_date: inDays(-5) });
      const w = await checkDownloadPermission(db, fx.tenantId, withdrawn);
      assert.equal(w.allowed, false);
      if (!w.allowed) assert.equal(w.reason, "consent_withdrawn");
    });
  });

  it("fires 90/60/30 warnings, auto-expires, and is idempotent", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const far = await seedAsset(client, fx, { fileName: "far.png", expiryDate: inDays(85) });
      const near = await seedAsset(client, fx, { fileName: "near.png", expiryDate: inDays(20) });
      const gone = await seedAsset(client, fx, { fileName: "gone.png", expiryDate: inDays(-1) });
      await addAssetUsage(db, fx.tenantId, { assetId: gone, documentId: fx.documentId, addedBy: fx.userId });

      const summary = await checkExpiries(db, fx.tenantId);
      assert.equal(summary.assetsExpired, 1);
      assert.equal(summary.assetNotifications, 5, "90d for far, 90/60/30 for near, expired for gone");

      const types = await client.query<{ asset_id: number; notification_type: string }>(
        "SELECT asset_id, notification_type FROM asset_expiry_notifications WHERE tenant_id = $1 ORDER BY asset_id, notification_type",
        [fx.tenantId],
      );
      const forNear = types.rows.filter((r) => r.asset_id === near).map((r) => r.notification_type).sort();
      assert.deepEqual(forNear, ["asset_expiry_30d", "asset_expiry_60d", "asset_expiry_90d"]);
      const forFar = types.rows.filter((r) => r.asset_id === far).map((r) => r.notification_type);
      assert.deepEqual(forFar, ["asset_expiry_90d"]);

      const goneRow = await client.query("SELECT asset_status, withdrawal_reason FROM assets WHERE id = $1", [gone]);
      assert.equal(goneRow.rows[0].asset_status, "expired");
      assert.equal(goneRow.rows[0].withdrawal_reason, "Expiry date reached");

      const doc = await client.query("SELECT needs_re_review FROM documents WHERE id = $1", [fx.documentId]);
      assert.equal(doc.rows[0].needs_re_review, 1, "documents using the expired asset are flagged");

      const inApp = await client.query("SELECT COUNT(*)::int AS n FROM in_app_notifications WHERE tenant_id = $1", [fx.tenantId]);
      assert.ok(inApp.rows[0].n > 0, "recipients get an in-app notification");

      const second = await checkExpiries(db, fx.tenantId);
      assert.equal(second.assetNotifications, 0, "re-running sends nothing twice");
      assert.equal(second.assetsExpired, 0);
    });
  });

  it("deactivates lapsed licences and marks lapsed releases/consents", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "lic.png" });
      await upsertAssetRights(db, fx.tenantId, a, {
        license_expiry_date: inDays(-1),
        model_release_expiry: inDays(-1),
        patient_consent_expiry: inDays(-1),
        model_release_status: "on_file",
        patient_consent_status: "on_file",
      });

      const summary = await checkExpiries(db, fx.tenantId);
      assert.equal(summary.rightsDeactivated, 1);
      assert.equal(summary.releasesExpired, 1);
      assert.equal(summary.consentsExpired, 1);

      const rights = await getAssetRights(db, fx.tenantId, a);
      assert.equal(rights!.is_active, false);
      assert.equal(rights!.model_release_status, "expired");
      assert.equal(rights!.patient_consent_status, "expired");
    });
  });

  it("lists what is expiring within a window, ordered by urgency", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const soon = await seedAsset(client, fx, { fileName: "soon.png", expiryDate: inDays(10) });
      const licensed = await seedAsset(client, fx, { fileName: "licensed.png" });
      await upsertAssetRights(db, fx.tenantId, licensed, {
        license_expiry_date: inDays(45), source_name: "Getty", license_type: "RF",
      });
      await seedAsset(client, fx, { fileName: "safe.png", expiryDate: inDays(300) });

      const rows = await listExpiring(db, fx.tenantId, 90);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].asset_id, soon, "soonest first");
      assert.equal(rows[0].kind, "asset");
      assert.equal(rows[1].kind, "rights");
      assert.equal(rows[1].source_name, "Getty");

      const onlyAssets = await listExpiring(db, fx.tenantId, 90, "asset");
      assert.deepEqual(onlyAssets.map((r) => r.kind), ["asset"]);
      const onlyRights = await listExpiring(db, fx.tenantId, 90, "rights");
      assert.deepEqual(onlyRights.map((r) => r.kind), ["rights"]);
    });
  });

  it("keeps expiry sweeps tenant-scoped", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await client.query(
        `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size,
                             asset_version, uploaded_by, asset_status, expiry_date)
         VALUES ($1, NULL, 'other.png', 'image/png', 'p', 10, 1, NULL, 'approved', CURRENT_DATE - 1)`,
        [fx.otherTenantId],
      );
      await checkExpiries(db, fx.tenantId);
      const other = await client.query("SELECT asset_status FROM assets WHERE tenant_id = $1", [fx.otherTenantId]);
      assert.equal(other.rows[0].asset_status, "approved", "another tenant's asset is untouched");
    });
  });
});
