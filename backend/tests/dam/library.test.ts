import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import {
  searchAssets,
  getAssetDetail,
  updateAssetMetadata,
  softDeleteAsset,
  listSavedSearches,
  createSavedSearch,
  deleteSavedSearch,
} from "../../src/services/dam/asset-library.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

async function seedLibrary(client: Parameters<typeof seedDamFixture>[0]) {
  const fx = await seedDamFixture(client);
  const hero = await seedAsset(client, fx, {
    fileName: "zifi-hero.png", assetType: "photograph", status: "active",
    brandId: fx.brandAId, countries: ["IN", "US"], channels: ["email", "web"],
    tags: ["hero"], description: "Hero banner for the launch campaign",
  });
  const chart = await seedAsset(client, fx, {
    fileName: "efficacy.jpg", mimeType: "image/jpeg", assetType: "chart", status: "draft",
    brandId: fx.brandBId, countries: ["IN"], description: "Efficacy chart by dose",
  });
  const pack = await seedAsset(client, fx, {
    fileName: "pack.png", assetType: "packshot", status: "approved",
    brandId: fx.brandAId, countries: ["US"],
  });
  return { fx, hero, chart, pack };
}

describe("DAM asset library search", () => {
  it("returns every live asset with facet counts", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedLibrary(client);
      const result = await searchAssets(db, fx.tenantId, {});
      assert.equal(result.total, 3);
      assert.equal(result.page, 1);

      const types = Object.fromEntries(result.facets.asset_type.map((f) => [f.value, f.count]));
      assert.deepEqual(types, { photograph: 1, chart: 1, packshot: 1 });
      const statuses = Object.fromEntries(result.facets.status.map((f) => [f.value, f.count]));
      assert.deepEqual(statuses, { active: 1, draft: 1, approved: 1 });
      const formats = Object.fromEntries(result.facets.format.map((f) => [f.value, f.count]));
      assert.deepEqual(formats, { png: 2, jpg: 1 });
      const brandNames = result.facets.brand.map((f) => f.label).sort();
      assert.deepEqual(brandNames, ["Alpha", "Beta"]);
      const countries = Object.fromEntries(result.facets.country.map((f) => [f.value, f.count]));
      assert.deepEqual(countries, { IN: 2, US: 2 });
    });
  });

  it("matches full-text queries across description and file name", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, chart, hero } = await seedLibrary(client);
      const efficacy = await searchAssets(db, fx.tenantId, { q: "efficacy" });
      assert.deepEqual(efficacy.assets.map((a) => a.id), [chart]);

      const campaign = await searchAssets(db, fx.tenantId, { q: "campaign" });
      assert.deepEqual(campaign.assets.map((a) => a.id), [hero]);

      const byName = await searchAssets(db, fx.tenantId, { q: "zifi" });
      assert.deepEqual(byName.assets.map((a) => a.id), [hero]);

      assert.equal((await searchAssets(db, fx.tenantId, { q: "nothingmatchesthis" })).total, 0);
    });
  });

  it("filters by brand, status, type, format and country", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, hero, chart, pack } = await seedLibrary(client);
      const byBrand = await searchAssets(db, fx.tenantId, { brandIds: [fx.brandAId] });
      assert.deepEqual(byBrand.assets.map((a) => a.id).sort(), [hero, pack].sort());

      const byStatus = await searchAssets(db, fx.tenantId, { statuses: ["draft"] });
      assert.deepEqual(byStatus.assets.map((a) => a.id), [chart]);

      const byType = await searchAssets(db, fx.tenantId, { assetTypes: ["packshot"] });
      assert.deepEqual(byType.assets.map((a) => a.id), [pack]);

      const byFormat = await searchAssets(db, fx.tenantId, { formats: ["jpg"] });
      assert.deepEqual(byFormat.assets.map((a) => a.id), [chart]);

      const byCountry = await searchAssets(db, fx.tenantId, { countryCodes: ["US"] });
      assert.deepEqual(byCountry.assets.map((a) => a.id).sort(), [hero, pack].sort());

      const byChannel = await searchAssets(db, fx.tenantId, { channels: ["email"] });
      assert.deepEqual(byChannel.assets.map((a) => a.id), [hero]);
    });
  });

  it("derives rights status and filters on it", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, hero, pack } = await seedLibrary(client);
      await client.query(
        `INSERT INTO asset_rights (tenant_id, asset_id, source_type, geographic_restrictions)
         VALUES ($1, $2, 'stock', '["EU"]')`,
        [fx.tenantId, pack],
      );
      await client.query(
        `INSERT INTO asset_rights (tenant_id, asset_id, source_type, license_expiry_date)
         VALUES ($1, $2, 'stock', CURRENT_DATE + 30)`,
        [fx.tenantId, hero],
      );

      const restricted = await searchAssets(db, fx.tenantId, { rightsStatus: "restricted" });
      assert.deepEqual(restricted.assets.map((a) => a.id), [pack]);
      const expiring = await searchAssets(db, fx.tenantId, { rightsStatus: "expiring" });
      assert.deepEqual(expiring.assets.map((a) => a.id), [hero]);
      assert.equal((await searchAssets(db, fx.tenantId, { rightsStatus: "clear" })).total, 1);
    });
  });

  it("never leaks another tenant's assets", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx } = await seedLibrary(client);
      await client.query(
        `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size,
                             asset_version, uploaded_by, asset_status)
         VALUES ($1, NULL, 'secret.png', 'image/png', 'p', 10, 1, NULL, 'approved')`,
        [fx.otherTenantId],
      );
      const mine = await searchAssets(db, fx.tenantId, {});
      assert.ok(!mine.assets.some((a) => a.file_name === "secret.png"));
      assert.equal(mine.total, 3);

      const theirs = await searchAssets(db, fx.otherTenantId, {});
      assert.deepEqual(theirs.assets.map((a) => a.file_name), ["secret.png"]);
    });
  });

  it("hides all but the latest version of a family", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const v1 = await seedAsset(client, fx, { fileName: "doc-v1.png" });
      const v2 = await seedAsset(client, fx, { fileName: "doc-v2.png" });
      await client.query("UPDATE assets SET root_asset_id = $1, asset_version = 2 WHERE id = $2", [v1, v2]);

      const result = await searchAssets(db, fx.tenantId, {});
      assert.deepEqual(result.assets.map((a) => a.id), [v2]);
    });
  });

  it("paginates and sorts", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      for (const name of ["a.png", "b.png", "c.png", "d.png", "e.png"]) {
        await seedAsset(client, fx, { fileName: name });
      }
      const page1 = await searchAssets(db, fx.tenantId, { pageSize: 2, page: 1, sortBy: "file_name", sortOrder: "asc" });
      assert.deepEqual(page1.assets.map((a) => a.file_name), ["a.png", "b.png"]);
      assert.equal(page1.total, 5);
      const page3 = await searchAssets(db, fx.tenantId, { pageSize: 2, page: 3, sortBy: "file_name", sortOrder: "asc" });
      assert.deepEqual(page3.assets.map((a) => a.file_name), ["e.png"]);
    });
  });

  it("updates whitelisted metadata only", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, hero } = await seedLibrary(client);
      const changed = await updateAssetMetadata(db, fx.tenantId, hero, {
        description: "Updated copy",
        tags: ["hero", "refreshed"],
        asset_status: "withdrawn",
        expiry_date: "2027-01-01",
        file_size: 999_999,
      });
      assert.equal(changed, 1);
      const detail = await getAssetDetail(db, fx.tenantId, hero);
      assert.equal(detail!.description, "Updated copy");
      assert.deepEqual(detail!.tags, ["hero", "refreshed"]);
      // Migration 167: status moves go through POST /assets/:id/status (asset-approval.ts),
      // never through the metadata update — approval publishes files publicly.
      assert.equal(detail!.asset_status, "active", "asset_status is not caller-updatable here");
      assert.notEqual(detail!.file_size, 999_999, "file_size is not caller-updatable");

      assert.equal(await updateAssetMetadata(db, fx.tenantId, hero, { bogus: 1 }), 0);
    });
  });

  it("soft-deletes so the asset disappears from search but the row survives", async () => {
    await withRollback(pool, async (client, db) => {
      const { fx, chart } = await seedLibrary(client);
      assert.equal(await softDeleteAsset(db, fx.tenantId, chart), 1);
      assert.equal((await searchAssets(db, fx.tenantId, {})).total, 2);
      assert.equal(await getAssetDetail(db, fx.tenantId, chart), undefined);

      const row = await client.query("SELECT deleted_at, asset_status FROM assets WHERE id = $1", [chart]);
      assert.ok(row.rows[0].deleted_at, "row kept for audit, just marked deleted");
      assert.equal(row.rows[0].asset_status, "archived");
      assert.equal(await softDeleteAsset(db, fx.tenantId, chart), 0, "second delete is a no-op");
    });
  });

  it("stores and removes saved searches per user", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const id = await createSavedSearch(db, fx.tenantId, fx.userId, "My drafts", { status: ["draft"] });
      const list = await listSavedSearches(db, fx.tenantId, fx.userId);
      assert.equal(list.length, 1);
      assert.equal(list[0].name, "My drafts");
      assert.deepEqual(list[0].filters, { status: ["draft"] });

      assert.equal(await deleteSavedSearch(db, fx.tenantId, 999_999, id), 0, "other users cannot delete it");
      assert.equal(await deleteSavedSearch(db, fx.tenantId, fx.userId, id), 1);
      assert.equal((await listSavedSearches(db, fx.tenantId, fx.userId)).length, 0);
    });
  });
});
