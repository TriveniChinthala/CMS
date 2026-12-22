import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { makeTestPool, withRollback, seedDamFixture, seedAsset, type DamFixture } from "./fixture.js";
import {
  getPortalConfig,
  updatePortalConfig,
  brandsForPortalUser,
  getPortalCategories,
  searchPortalAssets,
  portalCanAccessAsset,
} from "../../src/services/dam/portal.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

/** A user scoped to one division, which is in turn scoped to one brand. */
async function scopedUser(
  client: pg.PoolClient,
  fx: DamFixture,
  email: string,
  brandId: number,
): Promise<number> {
  const userId = (
    await client.query<{ id: number }>(
      `INSERT INTO users (tenant_id, email, password_hash, name, status)
       VALUES ($1, $2, 'x', 'Rep', 'active') RETURNING id`,
      [fx.tenantId, email],
    )
  ).rows[0].id;
  const buId = (
    await client.query<{ id: number }>(
      "INSERT INTO business_units (tenant_id, name, slug, status) VALUES ($1, 'General', 'general', 'active') RETURNING id",
      [fx.tenantId],
    )
  ).rows[0].id;
  const divisionId = (
    await client.query<{ id: number }>(
      "INSERT INTO divisions (tenant_id, name, slug, status, business_unit_id) VALUES ($1, 'Onco', 'onco', 'active', $2) RETURNING id",
      [fx.tenantId, buId],
    )
  ).rows[0].id;
  await client.query("INSERT INTO division_brands (tenant_id, division_id, brand_id) VALUES ($1, $2, $3)", [
    fx.tenantId, divisionId, brandId,
  ]);
  await client.query("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1, $2, $3)", [
    fx.tenantId, userId, divisionId,
  ]);
  return userId;
}

describe("DAM brand portal", () => {
  it("creates a disabled default config and updates it", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const config = await getPortalConfig(db, fx.tenantId);
      assert.equal(config.is_enabled, false);
      assert.equal(config.portal_title, "Brand Asset Portal");
      assert.equal(config.require_login, true);

      const updated = await updatePortalConfig(db, fx.tenantId, {
        is_enabled: true,
        portal_title: "Field Assets",
        welcome_message: "Everything approved for your territory.",
        allowed_brand_ids: [fx.brandAId],
      });
      assert.equal(updated.is_enabled, true);
      assert.equal(updated.portal_title, "Field Assets");
      assert.deepEqual(updated.allowed_brand_ids, [fx.brandAId]);
    });
  });

  it("shows only approved and active assets — never drafts", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const approved = await seedAsset(client, fx, { fileName: "approved.png", status: "approved" });
      const active = await seedAsset(client, fx, { fileName: "active.png", status: "active" });
      await seedAsset(client, fx, { fileName: "draft.png", status: "draft" });
      await seedAsset(client, fx, { fileName: "expired.png", status: "expired" });
      await seedAsset(client, fx, { fileName: "withdrawn.png", status: "withdrawn" });

      const result = await searchPortalAssets(db, fx.tenantId, fx.userId, {});
      assert.deepEqual(result.assets.map((a) => a.id).sort(), [approved, active].sort());
    });
  });

  it("restricts a division-scoped user to their own brands", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const alphaAsset = await seedAsset(client, fx, {
        fileName: "alpha.png", status: "approved", brandId: fx.brandAId,
      });
      const betaAsset = await seedAsset(client, fx, {
        fileName: "beta.png", status: "approved", brandId: fx.brandBId,
      });
      const rep = await scopedUser(client, fx, "rep-alpha@test.local", fx.brandAId);

      const brands = await brandsForPortalUser(db, fx.tenantId, rep);
      assert.deepEqual(brands.map((b) => b.name), ["Alpha"]);

      const scoped = await searchPortalAssets(db, fx.tenantId, rep, {});
      assert.deepEqual(scoped.assets.map((a) => a.id), [alphaAsset]);

      // An unscoped user (no division) sees everything the portal allows.
      const unscoped = await searchPortalAssets(db, fx.tenantId, fx.userId, {});
      assert.deepEqual(unscoped.assets.map((a) => a.id).sort(), [alphaAsset, betaAsset].sort());
    });
  });

  it("cannot be widened by asking for an out-of-scope brand", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, { fileName: "beta.png", status: "approved", brandId: fx.brandBId });
      const rep = await scopedUser(client, fx, "rep@test.local", fx.brandAId);

      const result = await searchPortalAssets(db, fx.tenantId, rep, { brandId: fx.brandBId });
      assert.equal(result.total, 0, "requesting another brand yields nothing, not everything");
    });
  });

  it("honours the portal's own brand allow-list", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const alphaAsset = await seedAsset(client, fx, {
        fileName: "alpha.png", status: "approved", brandId: fx.brandAId,
      });
      await seedAsset(client, fx, { fileName: "beta.png", status: "approved", brandId: fx.brandBId });

      await updatePortalConfig(db, fx.tenantId, { allowed_brand_ids: [fx.brandAId] });
      const result = await searchPortalAssets(db, fx.tenantId, fx.userId, {});
      assert.deepEqual(result.assets.map((a) => a.id), [alphaAsset]);
    });
  });

  it("gates single-asset access the same way as the listing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const visible = await seedAsset(client, fx, {
        fileName: "ok.png", status: "approved", brandId: fx.brandAId,
      });
      const draft = await seedAsset(client, fx, {
        fileName: "draft.png", status: "draft", brandId: fx.brandAId,
      });
      const otherBrand = await seedAsset(client, fx, {
        fileName: "beta.png", status: "approved", brandId: fx.brandBId,
      });
      const rep = await scopedUser(client, fx, "rep@test.local", fx.brandAId);

      assert.equal(await portalCanAccessAsset(db, fx.tenantId, rep, visible), true);
      assert.equal(await portalCanAccessAsset(db, fx.tenantId, rep, draft), false);
      assert.equal(await portalCanAccessAsset(db, fx.tenantId, rep, otherBrand), false);
      assert.equal(await portalCanAccessAsset(db, fx.tenantId, rep, 999_999), false);
    });
  });

  it("builds browsable categories from the visible set only", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await seedAsset(client, fx, {
        fileName: "a.png", status: "approved", assetType: "packshot", countries: ["IN"],
      });
      await seedAsset(client, fx, {
        fileName: "b.png", status: "draft", assetType: "chart", countries: ["US"],
      });
      await client.query(
        "INSERT INTO asset_collections (tenant_id, name, is_public, created_by) VALUES ($1, 'Field kit', true, $2)",
        [fx.tenantId, fx.userId],
      );

      const cats = await getPortalCategories(db, fx.tenantId, fx.userId);
      assert.equal(cats.latest_count, 1);
      assert.deepEqual(cats.content_types.map((t) => t.value), ["packshot"]);
      assert.deepEqual(cats.countries.map((c) => c.value), ["IN"]);
      assert.deepEqual(cats.collections.map((c) => c.name), ["Field kit"]);
      assert.ok(cats.brands.length >= 1);
    });
  });

  it("never exposes another tenant's assets", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await client.query(
        `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size,
                             asset_version, uploaded_by, asset_status)
         VALUES ($1, NULL, 'theirs.png', 'image/png', 'p', 10, 1, NULL, 'approved')`,
        [fx.otherTenantId],
      );
      const result = await searchPortalAssets(db, fx.tenantId, fx.userId, {});
      assert.ok(!result.assets.some((a) => a.file_name === "theirs.png"));
    });
  });
});
