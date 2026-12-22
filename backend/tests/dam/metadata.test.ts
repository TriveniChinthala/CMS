import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng, testPngWithAlpha,
} from "./fixture.js";
import {
  extractAssetMetadata,
  persistAssetMetadata,
  classifyAssetType,
  isImageExt,
  isVideoExt,
  NO_RENDITION_EXTS,
} from "../../src/services/dam/metadata-extractor.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM metadata extraction", () => {
  it("reads dimensions, colour space and orientation from a JPEG", async () => {
    const jpeg = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#123456" } })
      .jpeg().toBuffer();
    const meta = await extractAssetMetadata(jpeg, "wide.jpg", "image/jpeg");
    assert.equal(meta.width_px, 200);
    assert.equal(meta.height_px, 100);
    assert.equal(meta.orientation, "landscape");
    assert.equal(meta.color_space, "srgb");
    assert.equal(meta.asset_type, "photograph");
    assert.equal(meta.has_transparency, false);
    assert.equal(meta.extracted.format, "jpeg");
  });

  it("detects PNG transparency and portrait orientation", async () => {
    const png = await sharp({
      create: { width: 40, height: 80, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } },
    }).png().toBuffer();
    const meta = await extractAssetMetadata(png, "tall.png", "image/png");
    assert.equal(meta.has_transparency, true);
    assert.equal(meta.orientation, "portrait");
    assert.equal(meta.width_px, 40);
    assert.equal(meta.height_px, 80);
  });

  it("reports square orientation when width equals height", async () => {
    const meta = await extractAssetMetadata(await testPngWithAlpha(50, 50), "sq.png", "image/png");
    assert.equal(meta.orientation, "square");
  });

  it("extracts page count and page size from a PDF", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]);
    pdf.addPage([595, 842]);
    pdf.addPage([595, 842]);
    pdf.setTitle("Fixture PI");
    const bytes = Buffer.from(await pdf.save());

    const meta = await extractAssetMetadata(bytes, "pi.pdf", "application/pdf");
    assert.equal(meta.extracted.page_count, 3);
    assert.equal(meta.extracted.title, "Fixture PI");
    assert.equal(meta.resolution_dpi, 72);
    assert.equal(meta.orientation, "portrait");
    assert.equal(meta.asset_type, "document");
  });

  it("always produces a content hash, even for an undecodable file", async () => {
    const junk = Buffer.from("not really an image");
    const meta = await extractAssetMetadata(junk, "broken.png", "image/png");
    assert.match(meta.content_hash, /^[0-9a-f]{64}$/);
    assert.equal(meta.width_px, null, "unreadable image degrades instead of throwing");
  });

  it("classifies types from extension and mime", () => {
    assert.equal(classifyAssetType("a.png", "image/png"), "photograph");
    assert.equal(classifyAssetType("a.mp4", "video/mp4"), "video");
    assert.equal(classifyAssetType("a.mp3", "audio/mpeg"), "audio");
    assert.equal(classifyAssetType("a.pdf", "application/pdf"), "document");
    assert.equal(classifyAssetType("a.psd", "image/vnd.adobe.photoshop"), "illustration");
    assert.ok(isImageExt("jpeg"));
    assert.ok(isVideoExt("mov"));
    assert.ok(NO_RENDITION_EXTS.has("ai"), "AI/PSD/CDR are stored without renditions");
  });

  it("persists the extraction onto the asset row", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const bytes = await testPng(120, 90);
      const assetId = await seedAsset(client, fx, { fileName: "shot.png", bytes });

      const meta = await extractAssetMetadata(bytes, "shot.png", "image/png");
      await persistAssetMetadata(db, fx.tenantId, assetId, meta);

      const row = await client.query(
        "SELECT width_px, height_px, orientation, asset_type, extracted_metadata FROM assets WHERE id = $1",
        [assetId],
      );
      assert.equal(row.rows[0].width_px, 120);
      assert.equal(row.rows[0].height_px, 90);
      assert.equal(row.rows[0].orientation, "landscape");
      assert.equal(row.rows[0].asset_type, "photograph");
      assert.equal((row.rows[0].extracted_metadata as { format: string }).format, "png");
    });
  });

  it("fills the search vector from file name, description and tags", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "zifi-hero.png",
        description: "Hero banner for the launch campaign",
        tags: ["hero", "launch"],
      });
      const row = await db.get<{ search_vector: string }>(
        "SELECT search_vector::text AS search_vector FROM assets WHERE id = ?",
        [assetId],
      );
      assert.match(row!.search_vector, /zifi/);
      assert.match(row!.search_vector, /campaign/);
      assert.match(row!.search_vector, /launch/);
    });
  });
});
