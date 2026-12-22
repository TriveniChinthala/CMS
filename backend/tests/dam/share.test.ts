import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  createShareLink,
  resolveShareLink,
  incrementShareDownload,
  listShareLinks,
  revokeShareLink,
  createCollection,
} from "../../src/services/dam/collections.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM share links", () => {
  it("mints a high-entropy token and a usable share URL", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const first = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 7, sharedBy: fx.userId,
      });
      const second = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 7, sharedBy: fx.userId,
      });
      assert.ok(first.token.length >= 40, "crypto.randomBytes(32) base64url is ~43 chars");
      assert.notEqual(first.token, second.token);
      assert.equal(first.share_url, `/dam/shared/${first.token}`);
    });
  });

  it("resolves a valid link", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const share = await createShareLink(db, fx.tenantId, { assetId, expiresInDays: 7, sharedBy: fx.userId });
      const resolved = await resolveShareLink(db, share.token);
      assert.equal(resolved.ok, true);
      if (resolved.ok) assert.equal(resolved.link.asset_id, assetId);
    });
  });

  it("rejects an unknown token", async () => {
    await withRollback(pool, async (client, db) => {
      await seedDamFixture(client);
      const resolved = await resolveShareLink(db, "definitely-not-a-real-token");
      assert.equal(resolved.ok, false);
      if (!resolved.ok) assert.equal(resolved.reason, "not_found");
    });
  });

  it("rejects an expired link", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const share = await createShareLink(db, fx.tenantId, { assetId, expiresInDays: 1, sharedBy: fx.userId });
      await client.query("UPDATE asset_share_links SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [share.id]);
      const resolved = await resolveShareLink(db, share.token);
      assert.equal(resolved.ok, false);
      if (!resolved.ok) assert.equal(resolved.reason, "expired");
    });
  });

  it("requires and verifies a password without storing it in the clear", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const share = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 7, password: "correct horse", sharedBy: fx.userId,
      });

      const stored = await client.query<{ password_hash: string }>(
        "SELECT password_hash FROM asset_share_links WHERE id = $1", [share.id],
      );
      assert.notEqual(stored.rows[0].password_hash, "correct horse");
      assert.match(stored.rows[0].password_hash, /^\$2[aby]\$/, "bcrypt hash, matching the login path");

      const missing = await resolveShareLink(db, share.token);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.reason, "password_required");

      const wrong = await resolveShareLink(db, share.token, "battery staple");
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.reason, "password_invalid");

      assert.equal((await resolveShareLink(db, share.token, "correct horse")).ok, true);
    });
  });

  it("stops serving once max downloads is reached", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const share = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 7, maxDownloads: 2, sharedBy: fx.userId,
      });
      assert.equal((await resolveShareLink(db, share.token)).ok, true);
      await incrementShareDownload(db, share.id);
      assert.equal((await resolveShareLink(db, share.token)).ok, true);
      await incrementShareDownload(db, share.id);

      const blocked = await resolveShareLink(db, share.token);
      assert.equal(blocked.ok, false);
      if (!blocked.ok) assert.equal(blocked.reason, "download_limit");
    });
  });

  it("revokes a link and hides the hash from the listing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const share = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 7, password: "secret", sharedBy: fx.userId,
      });

      const listed = await listShareLinks(db, fx.tenantId, assetId);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].has_password, true);
      assert.equal((listed[0] as unknown as { password_hash?: string }).password_hash, undefined);

      assert.equal(await revokeShareLink(db, fx.tenantId, share.id), 1);
      const revoked = await resolveShareLink(db, share.token);
      assert.equal(revoked.ok, false);
      if (!revoked.ok) assert.equal(revoked.reason, "revoked");
      assert.equal((await listShareLinks(db, fx.tenantId, assetId)).length, 0);
    });
  });

  it("shares a whole collection", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const collectionId = await createCollection(db, fx.tenantId, { name: "Kit", createdBy: fx.userId });
      const share = await createShareLink(db, fx.tenantId, {
        collectionId, expiresInDays: 3, sharedBy: fx.userId,
      });
      const resolved = await resolveShareLink(db, share.token);
      assert.equal(resolved.ok, true);
      if (resolved.ok) {
        assert.equal(resolved.link.collection_id, collectionId);
        assert.equal(resolved.link.asset_id, null);
      }
    });
  });

  it("clamps the expiry window to a sane range", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, { fileName: "share.png" });
      const huge = await createShareLink(db, fx.tenantId, {
        assetId, expiresInDays: 10_000, sharedBy: fx.userId,
      });
      const row = await client.query<{ days: number }>(
        "SELECT EXTRACT(DAY FROM (expires_at - NOW()))::int AS days FROM asset_share_links WHERE id = $1",
        [huge.id],
      );
      assert.ok(row.rows[0].days <= 365, "capped at a year");
    });
  });
});
