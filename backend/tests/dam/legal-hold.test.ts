import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  isUnderLegalHold,
  holdsForItem,
  createLegalHold,
  addHoldItems,
  removeHoldItem,
  listHoldItems,
  listLegalHolds,
  getLegalHold,
  releaseLegalHold,
} from "../../src/services/dam/legal-hold.js";
import { softDeleteAsset } from "../../src/services/dam/asset-library.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

/** Mirrors the route-level gate: check the hold, then delete only if clear. */
async function deleteIfNotHeld(
  db: Parameters<typeof isUnderLegalHold>[0],
  tenantId: number,
  assetId: number,
): Promise<"blocked" | "deleted"> {
  if (await isUnderLegalHold(db, tenantId, "asset", assetId)) return "blocked";
  await softDeleteAsset(db, tenantId, assetId);
  return "deleted";
}

describe("DAM legal hold", () => {
  it("blocks deletion while held and allows it after release", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "evidence.png" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Matter 42", reason: "Litigation hold", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "asset", itemId: assetId }]);

      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", assetId), true);
      assert.equal(await deleteIfNotHeld(db, fx.tenantId, assetId), "blocked");
      const still = await client.query("SELECT deleted_at FROM assets WHERE id = $1", [assetId]);
      assert.equal(still.rows[0].deleted_at, null);

      assert.equal(await releaseLegalHold(db, fx.tenantId, holdId, fx.userId, "Matter closed"), 1);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", assetId), false);
      assert.equal(await deleteIfNotHeld(db, fx.tenantId, assetId), "deleted");
      const gone = await client.query("SELECT deleted_at FROM assets WHERE id = $1", [assetId]);
      assert.ok(gone.rows[0].deleted_at);
    });
  });

  it("holds documents as well as assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Investigation", reason: "Regulator request", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "document", itemId: fx.documentId }]);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "document", fx.documentId), true);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", fx.documentId), false, "type is part of the key");
    });
  });

  it("ignores items added twice and reports labels", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "evidence.png" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Matter 7", reason: "Litigation", placedBy: fx.userId,
      });
      assert.equal(
        await addHoldItems(db, fx.tenantId, holdId, [
          { itemType: "asset", itemId: assetId },
          { itemType: "document", itemId: fx.documentId },
        ]),
        2,
      );
      assert.equal(await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "asset", itemId: assetId }]), 0);

      const items = await listHoldItems(db, fx.tenantId, holdId);
      assert.equal(items.length, 2);
      const labels = Object.fromEntries(items.map((i) => [i.item_type, i.label]));
      assert.equal(labels.asset, "evidence.png");
      assert.equal(labels.document, "DOC-0001");
    });
  });

  it("removing an item lifts the hold for that item alone", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const b = await seedAsset(client, fx, { fileName: "b.png" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Matter", reason: "Litigation", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [
        { itemType: "asset", itemId: a }, { itemType: "asset", itemId: b },
      ]);
      const items = await listHoldItems(db, fx.tenantId, holdId);
      const rowForA = items.find((i) => i.item_id === a)!;

      assert.equal(await removeHoldItem(db, fx.tenantId, holdId, rowForA.id), 1);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", a), false);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", b), true);
    });
  });

  it("a released hold no longer counts, even with its items still listed", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const holdId = await createLegalHold(db, fx.tenantId, {
        name: "Old matter", reason: "Closed", placedBy: fx.userId,
      });
      await addHoldItems(db, fx.tenantId, holdId, [{ itemType: "asset", itemId: assetId }]);
      await releaseLegalHold(db, fx.tenantId, holdId, fx.userId, "Done");

      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", assetId), false);
      assert.equal((await holdsForItem(db, fx.tenantId, "asset", assetId)).length, 0);
      assert.equal((await listHoldItems(db, fx.tenantId, holdId)).length, 1, "history is preserved");

      const hold = await getLegalHold(db, fx.tenantId, holdId);
      assert.equal(hold!.status, "released");
      assert.equal(hold!.release_notes, "Done");
      assert.equal(hold!.released_by, fx.userId);
      assert.equal(await releaseLegalHold(db, fx.tenantId, holdId, fx.userId, "again"), 0);
    });
  });

  it("a second active hold keeps an item held after the first is released", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const first = await createLegalHold(db, fx.tenantId, { name: "A", reason: "r", placedBy: fx.userId });
      const second = await createLegalHold(db, fx.tenantId, { name: "B", reason: "r", placedBy: fx.userId });
      await addHoldItems(db, fx.tenantId, first, [{ itemType: "asset", itemId: assetId }]);
      await addHoldItems(db, fx.tenantId, second, [{ itemType: "asset", itemId: assetId }]);

      await releaseLegalHold(db, fx.tenantId, first, fx.userId, null);
      assert.equal(await isUnderLegalHold(db, fx.tenantId, "asset", assetId), true);
      assert.equal((await holdsForItem(db, fx.tenantId, "asset", assetId)).length, 1);
    });
  });

  it("never sees another tenant's holds", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const otherUser = (
        await client.query<{ id: number }>(
          `INSERT INTO users (tenant_id, email, password_hash, name, status)
           VALUES ($1, 'other-tenant@test.local', 'x', 'Other', 'active') RETURNING id`,
          [fx.otherTenantId],
        )
      ).rows[0].id;
      const theirHold = await createLegalHold(db, fx.otherTenantId, {
        name: "Their matter", reason: "r", placedBy: otherUser,
      });
      await addHoldItems(db, fx.otherTenantId, theirHold, [{ itemType: "asset", itemId: assetId }]);

      assert.equal(
        await isUnderLegalHold(db, fx.tenantId, "asset", assetId),
        false,
        "a hold in another tenant must not block our asset",
      );
      assert.equal((await listLegalHolds(db, fx.tenantId)).length, 0);
      assert.equal((await listLegalHolds(db, fx.otherTenantId)).length, 1);
    });
  });

  it("orders active holds first and counts their items", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "a.png" });
      const released = await createLegalHold(db, fx.tenantId, { name: "Released", reason: "r", placedBy: fx.userId });
      await releaseLegalHold(db, fx.tenantId, released, fx.userId, null);
      const active = await createLegalHold(db, fx.tenantId, { name: "Active", reason: "r", placedBy: fx.userId });
      await addHoldItems(db, fx.tenantId, active, [{ itemType: "asset", itemId: assetId }]);

      const holds = await listLegalHolds(db, fx.tenantId);
      assert.equal(holds[0].name, "Active");
      assert.equal(Number(holds[0].item_count), 1);
      assert.equal(holds[0].placed_by_name, "DAM Tester");
    });
  });
});
