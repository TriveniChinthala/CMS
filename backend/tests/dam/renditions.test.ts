import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng,
  prepareRenditionProfiles, cleanupTenantFiles,
} from "./fixture.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";
import {
  generateRenditions,
  regenerateRenditions,
  deleteRenditions,
  listRenditions,
  getRendition,
} from "../../src/services/dam/rendition-engine.js";
import { listRenditionProfiles } from "../../src/services/dam/renditionProfiles.js";
import { renderDraftOverlay, buildDraftWatermarkSvg } from "../../src/services/dam/watermark-engine.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

describe("DAM rendition engine", () => {
  it("seeds the ten image and five video profiles for a new tenant", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const profiles = await listRenditionProfiles(db, fx.tenantId, false);
      const codes = profiles.map((p) => p.code).sort();
      assert.deepEqual(codes, [
        "clm_tablet", "draft_watermark", "email", "presentation", "print",
        "social_landscape", "social_square", "social_story", "thumbnail",
        "video_1080p", "video_480p", "video_720p", "video_poster", "video_thumb",
        "web",
      ]);
      assert.equal(profiles.find((p) => p.code === "draft_watermark")?.watermark, true);

      // media_type is what keeps the two pipelines apart: without the filter,
      // Sharp would be handed the H.264 ladder on every image upload.
      const images = await listRenditionProfiles(db, fx.tenantId, false, "image");
      const videos = await listRenditionProfiles(db, fx.tenantId, false, "video");
      assert.equal(images.length, 10);
      assert.equal(videos.length, 5);
      assert.equal(images.filter((p) => p.is_default).length, 8);
      assert.equal(videos.filter((p) => p.is_default).length, 5, "every video profile is generated on upload");

      const ladder = videos.filter((p) => p.target_format === "mp4");
      assert.deepEqual(ladder.map((p) => p.code), ["video_1080p", "video_720p", "video_480p"]);
      for (const rung of ladder) {
        assert.equal(rung.video_codec, "libx264");
        assert.equal(rung.audio_codec, "aac");
        assert.equal(rung.video_crf, 23);
        assert.equal(rung.audio_bitrate, "128k");
        assert.equal(rung.video_preset, "medium");
      }
      // The frame grabs are stills, so they carry no encoder settings.
      for (const frame of videos.filter((p) => p.target_format === "jpeg")) {
        assert.equal(frame.video_codec, null);
        assert.equal(frame.video_crf, null);
      }
    });
  });

  it("generates the thumbnail and web renditions with real files on disk", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "hero.png",
          bytes: await testPng(1600, 900),
        });

        const result = await generateRenditions(db, fx.tenantId, assetId);
        assert.ok(result.generated.includes("thumbnail"));
        assert.ok(result.generated.includes("web"));
        assert.deepEqual(result.skipped, []);

        const thumb = await getRendition(db, fx.tenantId, assetId, "thumbnail");
        assert.ok(thumb, "thumbnail rendition row exists");
        assert.equal(thumb!.format, "jpeg");
        assert.ok(thumb!.width_px! <= 150 && thumb!.height_px! <= 150);
        assert.ok(fs.existsSync(path.join(UPLOADS_ROOT, thumb!.file_path)), "thumbnail bytes written");

        const web = await getRendition(db, fx.tenantId, assetId, "web");
        assert.equal(web!.width_px, 1200, "web profile caps width at 1200");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("produces a watermarked draft rendition that differs from the clean one", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "draft.png",
          status: "draft",
          bytes: await testPng(800, 600, { r: 255, g: 255, b: 255 }),
        });
        await generateRenditions(db, fx.tenantId, assetId);

        const draft = await getRendition(db, fx.tenantId, assetId, "draft_watermark");
        assert.ok(draft, "draft watermark rendition generated for every image");
        const web = await getRendition(db, fx.tenantId, assetId, "web");
        const draftBytes = fs.readFileSync(path.join(UPLOADS_ROOT, draft!.file_path));
        const webBytes = fs.readFileSync(path.join(UPLOADS_ROOT, web!.file_path));
        assert.notEqual(
          draftBytes.toString("base64"),
          webBytes.toString("base64"),
          "watermarked bytes must not equal the clean rendition",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("regenerates renditions on a new version without leaving duplicates", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "v1.png",
          bytes: await testPng(400, 300),
        });
        await generateRenditions(db, fx.tenantId, assetId);
        const first = await listRenditions(db, fx.tenantId, assetId);
        assert.ok(first.length > 0);

        await regenerateRenditions(db, fx.tenantId, assetId);
        const second = await listRenditions(db, fx.tenantId, assetId);
        assert.equal(second.length, first.length, "regeneration replaces rather than appends");
        assert.notEqual(second[0].id, first[0].id, "rows are genuinely new");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("deletes rendition rows and bytes", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, { fileName: "x.png", bytes: await testPng() });
        await generateRenditions(db, fx.tenantId, assetId);
        const before = await listRenditions(db, fx.tenantId, assetId);
        const samplePath = path.join(UPLOADS_ROOT, before[0].file_path);
        assert.ok(fs.existsSync(samplePath));

        const removed = await deleteRenditions(db, fx.tenantId, assetId);
        assert.equal(removed, before.length);
        assert.equal((await listRenditions(db, fx.tenantId, assetId)).length, 0);
        assert.equal(fs.existsSync(samplePath), false, "bytes removed too");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("skips formats Sharp cannot decode instead of failing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const assetId = await seedAsset(client, fx, {
        fileName: "artwork.ai",
        mimeType: "application/postscript",
        bytes: Buffer.from("%PDF-1.4 fake adobe source"),
      });
      const result = await generateRenditions(db, fx.tenantId, assetId);
      assert.deepEqual(result.generated, []);
      assert.deepEqual(result.skipped, ["unsupported_source_format"]);
      cleanupTenantFiles(fx.tenantId);
    });
  });

  it("renders the draft overlay at exactly the requested size", async () => {
    const overlay = await renderDraftOverlay(321, 123);
    const meta = await sharp(overlay).metadata();
    assert.equal(meta.width, 321);
    assert.equal(meta.height, 123);
    assert.match(buildDraftWatermarkSvg(100, 100), /DRAFT — NOT FOR DISTRIBUTION/);
  });
});
