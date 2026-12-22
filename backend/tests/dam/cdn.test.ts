import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng,
  prepareRenditionProfiles, cleanupTenantFiles,
} from "./fixture.js";
import { generateRenditions } from "../../src/services/dam/rendition-engine.js";
import {
  publishToCdn,
  unpublishFromCdn,
  listCdnUrls,
  resolveCdnRequest,
} from "../../src/services/dam/cdn-service.js";
import { exportPrintReady, exportZip } from "../../src/services/dam/export-engine.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

async function tenantSlug(client: Parameters<typeof seedDamFixture>[0], tenantId: number): Promise<string> {
  const row = await client.query<{ slug: string }>("SELECT slug FROM tenants WHERE id = $1", [tenantId]);
  return row.rows[0].slug;
}

describe("DAM CDN delivery", () => {
  it("publishes a URL per rendition for an approved asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(600, 400),
        });
        await generateRenditions(db, fx.tenantId, assetId);

        const result = await publishToCdn(db, fx.tenantId, assetId);
        assert.ok(result.published > 0);
        assert.equal(result.skipped, undefined);

        const urls = await listCdnUrls(db, fx.tenantId, assetId);
        assert.equal(urls.length, result.published);
        const slug = await tenantSlug(client, fx.tenantId);
        const web = urls.find((u) => u.profile_code === "web");
        assert.ok(web);
        assert.equal(web!.cdn_url, `/cdn/${slug}/${assetId}/web`);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("refuses to publish an unapproved asset", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const draft = await seedAsset(client, fx, {
          fileName: "draft.png", status: "draft", bytes: await testPng(200, 200),
        });
        await generateRenditions(db, fx.tenantId, draft);
        const result = await publishToCdn(db, fx.tenantId, draft);
        assert.equal(result.published, 0);
        assert.equal(result.skipped, "not_approved");
        assert.equal((await listCdnUrls(db, fx.tenantId, draft)).length, 0);

        assert.equal((await publishToCdn(db, fx.tenantId, 999_999)).skipped, "not_found");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("resolves a published rendition and 404s after unpublish", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(600, 400),
        });
        await generateRenditions(db, fx.tenantId, assetId);
        await publishToCdn(db, fx.tenantId, assetId);
        const slug = await tenantSlug(client, fx.tenantId);

        const hit = await resolveCdnRequest(db, slug, assetId, "web");
        assert.ok(hit, "published rendition resolves");
        assert.equal(hit!.format, "jpeg");
        assert.match(hit!.relPath, /^renditions\//);

        assert.equal(await resolveCdnRequest(db, slug, assetId, "no_such_profile"), null);
        assert.equal(await resolveCdnRequest(db, "no-such-tenant", assetId, "web"), null);

        const invalidated = await unpublishFromCdn(db, fx.tenantId, assetId);
        assert.ok(invalidated > 0);
        assert.equal(await resolveCdnRequest(db, slug, assetId, "web"), null, "unpublished must 404");
        assert.equal((await listCdnUrls(db, fx.tenantId, assetId)).length, 0);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("stops serving as soon as the asset is withdrawn", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(400, 300),
        });
        await generateRenditions(db, fx.tenantId, assetId);
        await publishToCdn(db, fx.tenantId, assetId);
        const slug = await tenantSlug(client, fx.tenantId);
        assert.ok(await resolveCdnRequest(db, slug, assetId, "web"));

        await client.query("UPDATE assets SET asset_status = 'withdrawn' WHERE id = $1", [assetId]);
        assert.equal(
          await resolveCdnRequest(db, slug, assetId, "web"),
          null,
          "withdrawal takes effect even before the URL row is invalidated",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("re-publishing reuses the same rows rather than duplicating them", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(400, 300),
        });
        await generateRenditions(db, fx.tenantId, assetId);
        const first = await publishToCdn(db, fx.tenantId, assetId);
        await unpublishFromCdn(db, fx.tenantId, assetId);
        const second = await publishToCdn(db, fx.tenantId, assetId);

        assert.equal(second.published, first.published);
        const rows = await client.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM cdn_asset_urls WHERE asset_id = $1", [assetId],
        );
        assert.equal(rows.rows[0].n, first.published, "no duplicate rows across republish cycles");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});

describe("DAM export engine", () => {
  it("produces a print-ready TIFF with bleed at 300 dpi", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(800, 600),
        });
        const result = await exportPrintReady(db, fx.tenantId, assetId, {
          bleedMm: 3, includeCropMarks: true, colorMode: "cmyk", dpi: 300,
        });

        // 3mm at 300dpi is ~35px per side.
        assert.equal(result.bleedPx, 35);
        assert.equal(result.widthPx, 800 + 70);
        assert.equal(result.heightPx, 600 + 70);
        assert.equal(result.cropMarks, true);
        assert.equal(result.mimeType, "image/tiff");
        assert.match(result.fileName, /_print_300dpi\.tiff$/);

        const meta = await sharp(result.buffer).metadata();
        assert.equal(meta.format, "tiff");
        assert.equal(meta.density, 300);
        assert.equal(meta.width, 870);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("honours a zero-bleed, no-crop-mark export", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(200, 200),
        });
        const result = await exportPrintReady(db, fx.tenantId, assetId, {
          bleedMm: 0, includeCropMarks: false, colorMode: "rgb",
        });
        assert.equal(result.bleedPx, 0);
        assert.equal(result.cropMarks, false);
        assert.equal(result.widthPx, 200);
        assert.equal(result.colorSpace, "srgb");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("refuses print export for formats Sharp cannot decode", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "source.ai", mimeType: "application/postscript", status: "approved",
        bytes: Buffer.from("fake"),
      });
      await assert.rejects(
        () => exportPrintReady(db, fx.tenantId, assetId, {}),
        /unsupported_source_format/,
      );
      await assert.rejects(() => exportPrintReady(db, fx.tenantId, 999_999, {}), /not_found/);
      cleanupTenantFiles(fx.tenantId);
    });
  });

  it("bundles assets plus a metadata.csv into a ZIP", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const a = await seedAsset(client, fx, {
          fileName: "one.png", status: "approved", bytes: await testPng(50, 50), tags: ["hero"],
        });
        const b = await seedAsset(client, fx, {
          fileName: "two.png", status: "approved", bytes: await testPng(60, 60),
        });
        const zip = await exportZip(db, fx.tenantId, [a, b], { includeMetadata: true });
        assert.equal(zip.included, 2);
        assert.equal(zip.buffer.subarray(0, 2).toString(), "PK");
        assert.match(zip.fileName, /^dam-export-\d{4}-\d{2}-\d{2}\.zip$/);
        // Entry names are stored uncompressed in the ZIP's local headers.
        const raw = zip.buffer.toString("latin1");
        assert.match(raw, /assets\/one\.png/);
        assert.match(raw, /assets\/two\.png/);
        assert.match(raw, /metadata\.csv/);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("disambiguates duplicate file names inside the ZIP", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const a = await seedAsset(client, fx, {
          fileName: "same.png", status: "approved", bytes: await testPng(40, 40),
        });
        const b = await seedAsset(client, fx, {
          fileName: "same.png", status: "approved", bytes: await testPng(41, 41),
        });
        const zip = await exportZip(db, fx.tenantId, [a, b], {});
        assert.equal(zip.included, 2);
        const raw = zip.buffer.toString("latin1");
        assert.match(raw, new RegExp(`assets/${b}_same\\.png`), "second copy is prefixed with its id");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});
