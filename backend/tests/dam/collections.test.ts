import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  createCollection,
  getCollection,
  listCollections,
  updateCollection,
  deleteCollection,
  addAssetsToCollection,
  removeAssetFromCollection,
  getCollectionAssets,
  collectionsForAsset,
} from "../../src/services/dam/collections.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM collections", () => {
  it("creates a manual collection and adds assets idempotently", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const b = await seedAsset(client, fx, { fileName: "b.png" });
      const id = await createCollection(db, fx.tenantId, {
        name: "Launch kit", description: "Everything for launch", createdBy: fx.userId,
      });

      assert.equal(await addAssetsToCollection(db, fx.tenantId, id, [a, b], fx.userId), 2);
      assert.equal(await addAssetsToCollection(db, fx.tenantId, id, [a], fx.userId), 0, "duplicates are no-ops");

      const assets = await getCollectionAssets(db, fx.tenantId, id);
      assert.deepEqual(assets.map((x) => x.id).sort(), [a, b].sort());

      const collection = await getCollection(db, fx.tenantId, id);
      assert.equal(collection!.name, "Launch kit");
      assert.equal(Number(collection!.asset_count), 2);
    });
  });

  it("refuses assets belonging to another tenant", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const theirs = await client.query<{ id: number }>(
        `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size,
                             asset_version, uploaded_by)
         VALUES ($1, NULL, 'theirs.png', 'image/png', 'p', 10, 1, NULL) RETURNING id`,
        [fx.otherTenantId],
      );
      const id = await createCollection(db, fx.tenantId, { name: "Mine", createdBy: fx.userId });
      assert.equal(await addAssetsToCollection(db, fx.tenantId, id, [theirs.rows[0].id], fx.userId), 0);
    });
  });

  it("removes an asset without deleting it", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const id = await createCollection(db, fx.tenantId, { name: "Kit", createdBy: fx.userId });
      await addAssetsToCollection(db, fx.tenantId, id, [a], fx.userId);

      assert.equal(await removeAssetFromCollection(db, id, a), 1);
      assert.equal((await getCollectionAssets(db, fx.tenantId, id)).length, 0);
      const asset = await client.query("SELECT deleted_at FROM assets WHERE id = $1", [a]);
      assert.equal(asset.rows[0].deleted_at, null, "the asset itself is untouched");
    });
  });

  it("deletes the collection but keeps every asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const b = await seedAsset(client, fx, { fileName: "b.png" });
      const id = await createCollection(db, fx.tenantId, { name: "Temp", createdBy: fx.userId });
      await addAssetsToCollection(db, fx.tenantId, id, [a, b], fx.userId);

      assert.equal(await deleteCollection(db, fx.tenantId, id), 1);
      assert.equal(await getCollection(db, fx.tenantId, id), undefined);
      const remaining = await client.query("SELECT COUNT(*)::int AS n FROM assets WHERE tenant_id = $1", [fx.tenantId]);
      assert.equal(remaining.rows[0].n, 2);
      const items = await client.query("SELECT COUNT(*)::int AS n FROM asset_collection_items WHERE collection_id = $1", [id]);
      assert.equal(items.rows[0].n, 0, "membership rows cascade away");
    });
  });

  it("evaluates smart collection rules live", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const approvedA = await seedAsset(client, fx, { fileName: "ok-a.png", status: "approved" });
      await seedAsset(client, fx, { fileName: "draft.png", status: "draft" });

      const id = await createCollection(db, fx.tenantId, {
        name: "All approved",
        collectionType: "smart",
        smartRules: { status: ["approved"] },
        createdBy: fx.userId,
      });
      let assets = await getCollectionAssets(db, fx.tenantId, id);
      assert.deepEqual(assets.map((a) => a.id), [approvedA]);

      // A new approved asset joins without anyone touching the collection.
      const approvedB = await seedAsset(client, fx, { fileName: "ok-b.png", status: "approved" });
      assets = await getCollectionAssets(db, fx.tenantId, id);
      assert.deepEqual(assets.map((a) => a.id).sort(), [approvedA, approvedB].sort());
    });
  });

  it("hides private collections from other users but not their owner", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const otherUser = (
        await client.query<{ id: number }>(
          `INSERT INTO users (tenant_id, email, password_hash, name, status)
           VALUES ($1, 'other@test.local', 'x', 'Other', 'active') RETURNING id`,
          [fx.tenantId],
        )
      ).rows[0].id;
      await createCollection(db, fx.tenantId, { name: "Public", isPublic: true, createdBy: fx.userId });
      await createCollection(db, fx.tenantId, { name: "Private", isPublic: false, createdBy: fx.userId });

      const owner = await listCollections(db, fx.tenantId, fx.userId);
      assert.deepEqual(owner.map((c) => c.name).sort(), ["Private", "Public"]);
      const others = await listCollections(db, fx.tenantId, otherUser);
      assert.deepEqual(others.map((c) => c.name), ["Public"]);
    });
  });

  it("updates name, visibility and rules", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const id = await createCollection(db, fx.tenantId, { name: "Old", createdBy: fx.userId });
      assert.equal(
        await updateCollection(db, fx.tenantId, id, {
          name: "New", is_public: false, collection_type: "smart", smart_rules: { status: ["approved"] },
        }),
        1,
      );
      const updated = await getCollection(db, fx.tenantId, id);
      assert.equal(updated!.name, "New");
      assert.equal(updated!.is_public, false);
      assert.equal(updated!.collection_type, "smart");
      assert.equal(await updateCollection(db, fx.tenantId, id, {}), 0);
    });
  });

  it("reports which collections an asset belongs to", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const a = await seedAsset(client, fx, { fileName: "a.png" });
      const one = await createCollection(db, fx.tenantId, { name: "One", createdBy: fx.userId });
      const two = await createCollection(db, fx.tenantId, { name: "Two", createdBy: fx.userId });
      await addAssetsToCollection(db, fx.tenantId, one, [a], fx.userId);
      await addAssetsToCollection(db, fx.tenantId, two, [a], fx.userId);
      const names = (await collectionsForAsset(db, fx.tenantId, a)).map((c) => c.name);
      assert.deepEqual(names, ["One", "Two"]);
    });
  });
});
