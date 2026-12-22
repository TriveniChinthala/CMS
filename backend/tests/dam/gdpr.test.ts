import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng, cleanupTenantFiles,
} from "./fixture.js";
import {
  createConsent,
  listConsents,
  updateConsent,
  getConsent,
  createDsarRequest,
  listDsarRequests,
  getDsarRequest,
  updateDsarRequest,
  exportDsarData,
  executeErasure,
} from "../../src/services/dam/privacy.js";
import { upsertAssetRights, checkDownloadPermission } from "../../src/services/dam/rights-manager.js";
import { createLegalHold, addHoldItems } from "../../src/services/dam/legal-hold.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM GDPR tooling", () => {
  it("records consent and lists it", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "patient.png" });
      const id = await createConsent(db, fx.tenantId, {
        data_subject_name: "Jane Doe",
        data_subject_email: "jane@example.test",
        data_subject_type: "patient",
        consent_basis: "consent",
        consent_scope: "Promotional use in India",
        related_asset_ids: [assetId],
      });
      const consents = await listConsents(db, fx.tenantId);
      assert.equal(consents.length, 1);
      assert.equal(consents[0].id, id);
      assert.equal(consents[0].status, "active");
      assert.deepEqual(consents[0].related_asset_ids, [assetId]);
    });
  });

  it("withdrawing consent immediately blocks the related assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "patient.png", status: "approved" });
      await upsertAssetRights(db, fx.tenantId, assetId, { patient_consent_status: "on_file" });
      assert.equal((await checkDownloadPermission(db, fx.tenantId, assetId)).allowed, true);

      const id = await createConsent(db, fx.tenantId, {
        data_subject_name: "Jane Doe", data_subject_type: "patient",
        consent_basis: "consent", related_asset_ids: [assetId],
      });
      const withdrawn = await updateConsent(db, fx.tenantId, id, { withdraw: true });
      assert.equal(withdrawn!.status, "withdrawn");
      assert.ok(withdrawn!.consent_withdrawn_at);

      const rights = await client.query(
        "SELECT patient_consent_status, consent_withdrawal_date FROM asset_rights WHERE asset_id = $1",
        [assetId],
      );
      assert.equal(rights.rows[0].patient_consent_status, "withdrawn");
      assert.ok(rights.rows[0].consent_withdrawal_date);

      const decision = await checkDownloadPermission(db, fx.tenantId, assetId);
      assert.equal(decision.allowed, false);
      if (!decision.allowed) assert.equal(decision.reason, "consent_withdrawn");
    });
  });

  it("edits consent fields without withdrawing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const id = await createConsent(db, fx.tenantId, {
        data_subject_name: "Jane Doe", data_subject_type: "model", consent_basis: "contract",
      });
      await updateConsent(db, fx.tenantId, id, { consent_scope: "Global, print only" });
      const consent = await getConsent(db, fx.tenantId, id);
      assert.equal(consent!.consent_scope, "Global, print only");
      assert.equal(consent!.status, "active");
      assert.equal(consent!.consent_withdrawn_at, null);
    });
  });

  it("defaults a DSAR due date to the one-month statutory window", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const id = await createDsarRequest(db, fx.tenantId, {
        request_type: "access", data_subject_name: "Jane Doe",
      });
      const request = await getDsarRequest(db, fx.tenantId, id);
      assert.equal(request!.status, "received");
      const due = new Date(request!.due_date).getTime();
      const expected = Date.now() + 30 * 86_400_000;
      assert.ok(Math.abs(due - expected) < 2 * 86_400_000, "roughly 30 days out");
    });
  });

  it("assigns and completes a DSAR", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const id = await createDsarRequest(db, fx.tenantId, {
        request_type: "access", data_subject_name: "Jane Doe",
      });
      await updateDsarRequest(db, fx.tenantId, id, { assigned_to: fx.userId, status: "in_progress" });
      let request = await getDsarRequest(db, fx.tenantId, id);
      assert.equal(request!.assigned_to, fx.userId);
      assert.equal(request!.status, "in_progress");

      await updateDsarRequest(db, fx.tenantId, id, { status: "completed", response_notes: "Data supplied" });
      request = await getDsarRequest(db, fx.tenantId, id);
      assert.equal(request!.status, "completed");
      assert.ok(request!.completed_at);

      const list = await listDsarRequests(db, fx.tenantId);
      assert.equal(list.length, 1);
    });
  });

  it("exports the subject's assets and record as a ZIP", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "patient.png", status: "approved", bytes: await testPng(60, 40),
        });
        await createConsent(db, fx.tenantId, {
          data_subject_name: "Jane Doe", data_subject_email: "jane@example.test",
          data_subject_type: "patient", consent_basis: "consent", related_asset_ids: [assetId],
        });
        const id = await createDsarRequest(db, fx.tenantId, {
          request_type: "access", data_subject_name: "Jane Doe",
          data_subject_email: "jane@example.test", related_asset_ids: [assetId],
        });

        const exported = await exportDsarData(db, fx.tenantId, id);
        assert.ok(exported);
        assert.equal(exported!.buffer.subarray(0, 2).toString(), "PK");
        assert.equal(exported!.assetCount, 1);
        assert.match(exported!.fileName, /^dsar-\d+-Jane_Doe\.zip$/);
        assert.equal((await getDsarRequest(db, fx.tenantId, id))!.status, "in_progress");
        assert.equal(await exportDsarData(db, fx.tenantId, 999_999), null);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("erases the requested assets and completes the request", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "patient.png", status: "approved" });
      const id = await createDsarRequest(db, fx.tenantId, {
        request_type: "erasure", data_subject_name: "Jane Doe", related_asset_ids: [assetId],
      });

      const result = await executeErasure(db, fx.tenantId, id);
      assert.deepEqual(result!.erased, [assetId]);
      assert.deepEqual(result!.blocked, []);

      const asset = await client.query(
        "SELECT deleted_at, asset_status, withdrawal_reason FROM assets WHERE id = $1", [assetId],
      );
      assert.ok(asset.rows[0].deleted_at);
      assert.equal(asset.rows[0].asset_status, "withdrawn");
      assert.equal(asset.rows[0].withdrawal_reason, "GDPR erasure request");

      const request = await getDsarRequest(db, fx.tenantId, id);
      assert.equal(request!.status, "completed");
      assert.match(request!.response_notes!, /1 asset\(s\) removed/);
    });
  });

  it("refuses to erase an asset under an active legal hold", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const held = await seedAsset(client, fx, { fileName: "held.png", status: "approved" });
      const free = await seedAsset(client, fx, { fileName: "free.png", status: "approved" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Matter", reason: "Litigation", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "asset", itemId: held }]);

      const id = await createDsarRequest(db, fx.tenantId, {
        request_type: "erasure", data_subject_name: "Jane Doe", related_asset_ids: [held, free],
      });
      const result = await executeErasure(db, fx.tenantId, id);
      assert.deepEqual(result!.erased, [free]);
      assert.deepEqual(result!.blocked, [{ asset_id: held, reason: "legal_hold" }]);

      const heldRow = await client.query("SELECT deleted_at FROM assets WHERE id = $1", [held]);
      assert.equal(heldRow.rows[0].deleted_at, null, "preservation outranks erasure");

      const request = await getDsarRequest(db, fx.tenantId, id);
      assert.equal(request!.status, "partially_completed");
    });
  });

  it("keeps consent and DSAR records tenant-scoped", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await createConsent(db, fx.tenantId, {
        data_subject_name: "Mine", data_subject_type: "patient", consent_basis: "consent",
      });
      await createDsarRequest(db, fx.otherTenantId, {
        request_type: "access", data_subject_name: "Theirs",
      });
      assert.deepEqual((await listConsents(db, fx.tenantId)).map((c) => c.data_subject_name), ["Mine"]);
      assert.equal((await listDsarRequests(db, fx.tenantId)).length, 0);
      assert.equal((await listDsarRequests(db, fx.otherTenantId)).length, 1);
    });
  });
});
