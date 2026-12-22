import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  getChainOfCustody,
  type CustodyEvent,
  type CustodyEventType,
} from "../../src/services/dam/chain-of-custody.js";
import { createLegalHold, addHoldItems, releaseLegalHold } from "../../src/services/dam/legal-hold.js";
import { createShareLink } from "../../src/services/dam/collections.js";
import { logDownload, upsertAssetRights } from "../../src/services/dam/rights-manager.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

function types(events: CustodyEvent[]): CustodyEventType[] {
  return events.map((e) => e.event_type);
}

describe("DAM chain of custody", () => {
  it("aggregates transitions, signatures, uploads, downloads, shares and rights", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "evidence.png", documentId: fx.documentId,
      });

      const toStage = (
        await client.query<{ id: number }>(
          "INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index) VALUES ($1, $2, 'Review', 'review', 1) RETURNING id",
          [fx.tenantId, fx.lifecycleId],
        )
      ).rows[0].id;
      const transitionId = (
        await client.query<{ id: number }>(
          `INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type)
           VALUES ($1, $2, $3, $4, 'Submit', 'forward') RETURNING id`,
          [fx.tenantId, fx.lifecycleId, fx.stageId, toStage],
        )
      ).rows[0].id;
      await client.query(
        `INSERT INTO document_transitions
           (tenant_id, document_id, document_version_id, transition_id, from_stage_id, to_stage_id, performed_by, comment)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'Sending for medical review')`,
        [fx.tenantId, fx.documentId, fx.documentVersionId, transitionId, fx.stageId, toStage, fx.userId],
      );
      await client.query(
        `INSERT INTO esignatures
           (tenant_id, document_id, document_version_id, signer_user_id, signer_name_snapshot,
            signer_email_snapshot, meaning, statement_text, binding_hash, intent, row_hash)
         VALUES ($1, $2, $3, $4, 'DAM Tester', 'dam@test.local', 'Approved', 'I approve this content', 'bh', 'approve', 'deadbeef')`,
        [fx.tenantId, fx.documentId, fx.documentVersionId, fx.userId],
      );
      await logDownload(db, fx.tenantId, { assetId, userId: fx.userId, purpose: "print run" });
      await createShareLink(db, fx.tenantId, { assetId, expiresInDays: 7, sharedBy: fx.userId });
      await upsertAssetRights(db, fx.tenantId, assetId, { source_type: "stock", license_type: "RF" });

      const events = await getChainOfCustody(db, fx.tenantId, "document", fx.documentId);
      const found = new Set(types(events));
      for (const expected of ["transition", "signature", "asset_upload", "download", "share", "rights_change"]) {
        assert.ok(found.has(expected as CustodyEventType), `missing ${expected} event`);
      }

      const signature = events.find((e) => e.event_type === "signature")!;
      assert.equal(signature.actor.name, "DAM Tester");
      assert.equal(signature.hash, "deadbeef", "hash-chained rows carry their row_hash");
      assert.match(signature.description, /Approved/);

      const transition = events.find((e) => e.event_type === "transition")!;
      assert.match(transition.description, /Draft to Review/);
      assert.equal(transition.details.comment, "Sending for medical review");
    });
  });

  it("orders every event ascending by timestamp", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png", documentId: fx.documentId });
      await logDownload(db, fx.tenantId, { assetId, userId: fx.userId });
      await createShareLink(db, fx.tenantId, { assetId, expiresInDays: 3, sharedBy: fx.userId });

      const events = await getChainOfCustody(db, fx.tenantId, "document", fx.documentId);
      assert.ok(events.length >= 3);
      for (let i = 1; i < events.length; i++) {
        assert.ok(
          events[i - 1].timestamp <= events[i].timestamp,
          `event ${i} is out of order: ${events[i - 1].timestamp} > ${events[i].timestamp}`,
        );
      }
      for (const e of events) {
        assert.match(e.timestamp, /^\d{4}-\d{2}-\d{2}T/, "timestamps are normalised to ISO");
      }
    });
  });

  it("includes legal hold placement and release", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Matter 42", reason: "Litigation", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "asset", itemId: assetId }]);

      let events = await getChainOfCustody(db, fx.tenantId, "asset", assetId);
      const holds = events.filter((e) => e.event_type === "legal_hold");
      assert.equal(holds.length, 1);
      assert.match(holds[0].description, /Placed under legal hold/);
      assert.equal(holds[0].details.reason, "Litigation");

      await releaseLegalHold(db, fx.tenantId, holdId, fx.userId, "Matter closed");
      events = await getChainOfCustody(db, fx.tenantId, "asset", assetId);
      assert.equal(events.filter((e) => e.event_type === "legal_hold").length, 2);
      assert.ok(events.some((e) => /released/.test(e.description)));
    });
  });

  it("includes translations and claim links on a document timeline", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await client.query(
        `INSERT INTO document_translations
           (tenant_id, source_document_id, target_language_code, target_language_label, target_country_code)
         VALUES ($1, $2, 'vi', 'Vietnamese', 'VN')`,
        [fx.tenantId, fx.documentId],
      );
      const claimId = (
        await client.query<{ id: number }>(
          `INSERT INTO claims (tenant_id, claim_text, claim_type, created_by)
           VALUES ($1, 'Proven efficacy at 200mg', 'efficacy', $2) RETURNING id`,
          [fx.tenantId, fx.userId],
        )
      ).rows[0].id;
      await client.query(
        "INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES ($1, $2, $3, $4)",
        [fx.tenantId, fx.documentId, claimId, fx.userId],
      );

      const events = await getChainOfCustody(db, fx.tenantId, "document", fx.documentId);
      const translation = events.find((e) => e.event_type === "translation");
      assert.ok(translation);
      assert.match(translation!.description, /Vietnamese \(VN\)/);

      const claim = events.find((e) => e.event_type === "claim");
      assert.ok(claim);
      assert.equal(claim!.details.claim_text, "Proven efficacy at 200mg");
    });
  });

  it("is filterable by event type", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png", documentId: fx.documentId });
      await logDownload(db, fx.tenantId, { assetId, userId: fx.userId });

      const all = await getChainOfCustody(db, fx.tenantId, "document", fx.documentId);
      const onlyDownloads = all.filter((e) => e.event_type === "download");
      assert.equal(onlyDownloads.length, 1);
      assert.ok(all.length > onlyDownloads.length);
    });
  });

  it("returns an empty timeline for an unknown item instead of throwing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      assert.deepEqual(await getChainOfCustody(db, fx.tenantId, "asset", 999_999), []);
    });
  });

  it("never mixes in another tenant's events", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const events = await getChainOfCustody(db, fx.otherTenantId, "asset", assetId);
      assert.deepEqual(events, [], "the other tenant sees nothing for our asset id");
    });
  });
});
