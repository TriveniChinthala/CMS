import "../helpers/loadTestEnv.js";
import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, cleanupTenantFiles,
  prepareRenditionProfiles,
} from "./fixture.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";
import { isFfmpegAvailable, probeMedia } from "../../src/services/dam/metadata-extractor.js";
import {
  isFFmpegAvailable,
  getVideoMetadata,
  parseFrameRate,
  processVideoAsset,
  replacePosterFrame,
} from "../../src/services/dam/video-transcoder.js";
import {
  generateRenditions,
  regenerateRenditions,
  listRenditions,
} from "../../src/services/dam/rendition-engine.js";
import { parseRangeHeader } from "../../src/lib/httpRange.js";
import { localDiskDriver } from "../../src/services/storageConfig.js";
import { ensurePgMigrations } from "../helpers/pgTestDb.js";

const execFileAsync = promisify(execFile);

/**
 * Synthesise a real H.264/AAC clip with ffmpeg so the transcode assertions run
 * against actual video. Only reachable when ffmpeg is installed.
 */
async function makeTestVideo(
  width: number,
  height: number,
  seconds = 2,
): Promise<{ absPath: string; cleanup: () => void }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-dam-vidsrc-"));
  const absPath = path.join(dir, "source.mp4");
  await execFileAsync("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", `testsrc=duration=${seconds}:size=${width}x${height}:rate=15`,
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
    "-shortest",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "aac",
    absPath,
  ], { maxBuffer: 16 * 1024 * 1024 });
  return {
    absPath,
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}
import {
  listCaptions,
  upsertCaption,
  setDefaultCaption,
  deleteCaption,
  extractCaptionText,
  detectCaptionFormat,
} from "../../src/services/dam/captions.js";
import {
  checkIsiScrollSpeed,
  countWords,
  FDA_MAX_WORDS_PER_MINUTE,
} from "../../src/services/dam/isi-scroll-checker.js";

const pool = makeTestPool();
before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

const SRT = `1
00:00:01,000 --> 00:00:04,000
Ask your doctor about <b>Zifi</b>.

2
00:00:05,000 --> 00:00:09,000
Serious side effects may occur.
`;

const VTT = `WEBVTT

NOTE this note must not be indexed

00:00.000 --> 00:02.000
Important safety information follows.
`;

describe("DAM video transcoding", () => {
  it("reports ffmpeg availability as a boolean without crashing", async () => {
    const available = await isFFmpegAvailable();
    assert.equal(typeof available, "boolean");
    // The two probes disagree only if ffmpeg exists but fluent-ffmpeg cannot
    // enumerate its formats, which would itself be worth knowing about.
    assert.equal(available, await isFfmpegAvailable());
  });

  it("parses the ffprobe frame-rate fraction without eval", () => {
    assert.equal(parseFrameRate("30/1"), 30);
    assert.equal(parseFrameRate("30000/1001"), 29.97);
    assert.equal(parseFrameRate("25"), 25);
    // Degenerate ffprobe output must come back as 0, never NaN or a throw.
    assert.equal(parseFrameRate("0/0"), 0);
    assert.equal(parseFrameRate(""), 0);
    assert.equal(parseFrameRate(undefined), 0);
    assert.equal(parseFrameRate(null), 0);
    assert.equal(parseFrameRate("abc/def"), 0);
  });

  it("returns null from probeMedia rather than throwing on a bad path", async () => {
    assert.equal(await probeMedia("/nonexistent/does-not-exist.mp4"), null);
  });

  it("rejects rather than hangs when ffprobe cannot read a file", async () => {
    await assert.rejects(() => getVideoMetadata("/nonexistent/does-not-exist.mp4"));
  });

  it("leaves a video upload intact with no renditions when ffmpeg is missing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video",
          bytes: Buffer.from("not a real video"),
        });
        const available = await isFFmpegAvailable();

        // The rendition engine is the real upload path: it must come back
        // normally either way, never throw, so the upload response is unaffected.
        const result = await generateRenditions(db, fx.tenantId, assetId);
        if (!available) {
          assert.deepEqual(result.generated, [], "nothing is generated without ffmpeg");
          assert.deepEqual(
            result.skipped, ["ffmpeg_unavailable"],
            "a missing optional binary is reported, not raised",
          );
          assert.deepEqual(
            await listRenditions(db, fx.tenantId, assetId), [],
            "no half-written rendition rows are left behind",
          );
        } else {
          // ffmpeg present but the bytes are garbage — every profile fails
          // individually instead of aborting the run.
          assert.deepEqual(result.generated, []);
          assert.ok(result.skipped.length > 0);
        }

        // Same contract for the poster-frame entry point.
        const poster = await replacePosterFrame(db, fx.tenantId, assetId, 1);
        assert.ok(poster, "an existing asset always yields a result object");
        assert.deepEqual(poster!.generated, []);
        assert.equal(
          await replacePosterFrame(db, fx.tenantId, 999_999, 1), undefined,
          "a missing asset is undefined, not a throw",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("never destroys existing renditions it cannot rebuild", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video",
          bytes: Buffer.from("not a real video"),
        });
        // Stand in for renditions a previous run (on a host WITH ffmpeg) left
        // behind. Inserted directly so the assertion holds in this environment.
        const profile = await db.get<{ id: number }>(
          "SELECT id FROM rendition_profiles WHERE tenant_id = ? AND code = ?",
          [fx.tenantId, "video_poster"],
        );
        await db.run(
          `INSERT INTO asset_renditions
             (tenant_id, source_asset_id, profile_id, rendition_type, file_path, file_name,
              file_size, width_px, height_px, format, storage_provider)
           VALUES (?, ?, ?, 'poster', ?, ?, 100, 1280, 720, 'jpeg', 'local')`,
          [fx.tenantId, assetId, profile!.id, "renditions/existing.jpeg", "existing.jpeg"],
        );
        assert.equal((await listRenditions(db, fx.tenantId, assetId)).length, 1);

        if (await isFFmpegAvailable()) return; // the destructive path is the point here

        // Both entry points delete-then-rebuild. Without ffmpeg the rebuild is a
        // no-op, so the delete must not happen either — stripping an asset of
        // the renditions it had is strictly worse than doing nothing.
        const poster = await replacePosterFrame(db, fx.tenantId, assetId, 2);
        assert.deepEqual(poster!.skipped, ["ffmpeg_unavailable"]);
        assert.equal(
          (await listRenditions(db, fx.tenantId, assetId)).length, 1,
          "poster replacement left the existing still in place",
        );

        const regen = await regenerateRenditions(db, fx.tenantId, assetId);
        assert.deepEqual(regen.generated, []);
        assert.deepEqual(regen.skipped, ["ffmpeg_unavailable"]);
        assert.equal(
          (await listRenditions(db, fx.tenantId, assetId)).length, 1,
          "regeneration left the existing still in place",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("reports no video profiles rather than failing when the tenant has none", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      // Deliberately no prepareRenditionProfiles(): a brand-new tenant created
      // after migration 046 ran has no profile rows until the boot-time
      // backfill executes.
      const assetId = await seedAsset(client, fx, {
        fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video",
      });
      const result = await processVideoAsset({
        db, tenantId: fx.tenantId, assetId,
        srcAbsPath: "/nonexistent/clip.mp4", driver: localDiskDriver,
      });
      assert.deepEqual(result.generated, []);
      assert.ok(
        result.skipped.includes("ffmpeg_unavailable") || result.skipped.includes("no_video_profiles"),
        `expected a reported skip, got ${JSON.stringify(result.skipped)}`,
      );
      cleanupTenantFiles(fx.tenantId);
    });
  });
});

// ---------------------------------------------------------------------------
// The real-ffmpeg suite. Skipped with a clear message on a host without the
// binary (which is the case in this project's dev/CI container) rather than
// failing there.
// ---------------------------------------------------------------------------
const ffmpegPresent = await isFFmpegAvailable();
const skipReason = ffmpegPresent
  ? false
  : "ffmpeg is not installed on this host — transcode assertions skipped";

describe("DAM video transcoding (requires ffmpeg)", { skip: skipReason }, () => {
  it("builds the H.264 ladder plus poster and thumbnail from a 1080p source", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const src = await makeTestVideo(1920, 1080);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "spot.mp4", mimeType: "video/mp4", assetType: "video",
          bytes: fs.readFileSync(src.absPath),
        });

        const result = await processVideoAsset({
          db, tenantId: fx.tenantId, assetId,
          srcAbsPath: src.absPath, driver: localDiskDriver,
        });

        assert.deepEqual(
          result.generated.sort(),
          ["video_1080p", "video_480p", "video_720p", "video_poster", "video_thumb"],
          "three MP4 rungs and two stills",
        );
        assert.ok(result.metadata, "source metadata was probed");
        assert.equal(result.metadata!.width, 1920);
        assert.equal(result.metadata!.height, 1080);
        assert.equal(result.metadata!.codec, "h264");
        assert.equal(result.metadata!.fps, 15);
        assert.ok(result.metadata!.duration >= 1);
        assert.notEqual(result.metadata!.audioCodec, "none");

        const rows = await listRenditions(db, fx.tenantId, assetId);
        assert.equal(rows.length, 5);
        for (const row of rows) {
          assert.ok(
            fs.existsSync(path.join(UPLOADS_ROOT, row.file_path)),
            `${row.file_name} bytes are on disk`,
          );
          assert.ok(row.file_size > 0);
        }

        const rungs = rows.filter((r) => r.rendition_type === "video");
        assert.equal(rungs.length, 3);
        for (const rung of rungs) {
          assert.equal(rung.format, "mp4");
          assert.ok(rung.duration_seconds && rung.duration_seconds > 0, "duration recorded");
          assert.ok(rung.bitrate_kbps && rung.bitrate_kbps > 0, "bitrate recorded");
          // force_divisible_by=2 — H.264 cannot encode odd dimensions.
          assert.equal(rung.width_px! % 2, 0);
          assert.equal(rung.height_px! % 2, 0);
        }
        assert.equal(rows.find((r) => r.height_px === 1080)?.width_px, 1920);
        assert.ok(rows.some((r) => r.height_px === 720));
        assert.ok(rows.some((r) => r.height_px === 480));

        const stills = rows.filter((r) => r.rendition_type === "poster");
        assert.equal(stills.length, 2, "poster + list thumbnail");
        for (const still of stills) {
          assert.equal(still.format, "jpeg");
          assert.ok(still.width_px! > 0 && still.height_px! > 0, "real still dimensions stored");
        }

        // The source's own facts land on the asset row for the metadata panel.
        const asset = await db.get<{ width_px: number; duration_seconds: number; extracted_metadata: Record<string, unknown> }>(
          "SELECT width_px, duration_seconds, extracted_metadata FROM assets WHERE id = ?", [assetId],
        );
        assert.equal(asset!.width_px, 1920);
        assert.ok(asset!.duration_seconds! > 0);
        assert.equal(asset!.extracted_metadata.video_codec, "h264");
      } finally {
        src.cleanup();
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("does not upscale an H.264 source that is already smaller than a rung", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const src = await makeTestVideo(640, 360);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "small.mp4", mimeType: "video/mp4", assetType: "video",
          bytes: fs.readFileSync(src.absPath),
        });
        const result = await processVideoAsset({
          db, tenantId: fx.tenantId, assetId,
          srcAbsPath: src.absPath, driver: localDiskDriver,
        });
        // 360p H.264: every rung is taller, so all three are skipped and only
        // the stills are produced.
        assert.deepEqual(result.generated.sort(), ["video_poster", "video_thumb"]);
        assert.ok(result.skipped.includes("video_1080p:no_upscale"));
        assert.ok(result.skipped.includes("video_720p:no_upscale"));
        assert.ok(result.skipped.includes("video_480p:no_upscale"));
      } finally {
        src.cleanup();
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("replaces the poster frame at a custom timestamp", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const src = await makeTestVideo(1280, 720, 4);
      try {
        const bytes = fs.readFileSync(src.absPath);
        const assetId = await seedAsset(client, fx, {
          fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video", bytes,
        });
        const asset = await db.get<{ file_path: string }>(
          "SELECT file_path FROM assets WHERE id = ?", [assetId],
        );
        await processVideoAsset({
          db, tenantId: fx.tenantId, assetId,
          srcAbsPath: path.join(UPLOADS_ROOT, asset!.file_path), driver: localDiskDriver,
        });
        const before = (await listRenditions(db, fx.tenantId, assetId))
          .filter((r) => r.rendition_type === "poster")
          .map((r) => r.id);
        assert.equal(before.length, 2);

        const replaced = await replacePosterFrame(db, fx.tenantId, assetId, 3);
        assert.deepEqual(replaced!.generated.sort(), ["video_poster", "video_thumb"]);

        const after = (await listRenditions(db, fx.tenantId, assetId))
          .filter((r) => r.rendition_type === "poster");
        assert.equal(after.length, 2, "the old stills were replaced, not duplicated");
        for (const row of after) {
          assert.ok(!before.includes(row.id), "these are new rows");
          assert.ok(fs.existsSync(path.join(UPLOADS_ROOT, row.file_path)));
        }
        // The MP4 rungs are untouched by a poster change. This clip is 1280x720 H.264, so it has two rungs
        // (720p, 480p): 1080p is skipped, never upscaled (see "video_1080p:no_upscale" in the transcoder).
        assert.equal(
          (await listRenditions(db, fx.tenantId, assetId)).filter((r) => r.rendition_type === "video").length,
          2,
        );
      } finally {
        src.cleanup();
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("regeneration replaces renditions rather than accumulating them", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      const src = await makeTestVideo(1280, 720);
      try {
        const assetId = await seedAsset(client, fx, {
          fileName: "reg.mp4", mimeType: "video/mp4", assetType: "video",
          bytes: fs.readFileSync(src.absPath),
        });
        await generateRenditions(db, fx.tenantId, assetId);
        const first = await listRenditions(db, fx.tenantId, assetId);
        assert.ok(first.length > 0);

        await regenerateRenditions(db, fx.tenantId, assetId);
        const second = await listRenditions(db, fx.tenantId, assetId);
        assert.equal(second.length, first.length, "same count, not doubled");
        assert.equal(
          second.filter((r) => first.some((f) => f.id === r.id)).length, 0,
          "every row is a fresh one",
        );
      } finally {
        src.cleanup();
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Range serving. This codebase has no HTTP-level route tests, so the endpoint's
// decision logic is exercised through the shared parser it delegates to.
// ---------------------------------------------------------------------------
describe("HTTP Range parsing for rendition streaming", () => {
  it("serves the whole entity when there is no Range header", () => {
    assert.deepEqual(parseRangeHeader(undefined, 1000), { kind: "none" });
    assert.deepEqual(parseRangeHeader("", 1000), { kind: "none" });
  });

  it("returns a partial window for a normal Range", () => {
    assert.deepEqual(parseRangeHeader("bytes=0-499", 1000), {
      kind: "partial", start: 0, end: 499, length: 500,
    });
    // Open-ended start: run to the last byte.
    assert.deepEqual(parseRangeHeader("bytes=500-", 1000), {
      kind: "partial", start: 500, end: 999, length: 500,
    });
    // Suffix form: the last N bytes, clamped to the entity.
    assert.deepEqual(parseRangeHeader("bytes=-200", 1000), {
      kind: "partial", start: 800, end: 999, length: 200,
    });
    assert.deepEqual(parseRangeHeader("bytes=-5000", 1000), {
      kind: "partial", start: 0, end: 999, length: 1000,
    });
    // An end past the entity is clamped, not rejected (RFC 7233 2.1).
    assert.deepEqual(parseRangeHeader("bytes=900-5000", 1000), {
      kind: "partial", start: 900, end: 999, length: 100,
    });
  });

  it("ignores header forms it cannot handle instead of answering 416", () => {
    // RFC 7233 §3.1 — an unknown unit or a form the server does not support is
    // ignored (200 with the whole entity), never rejected. A speculative probe
    // must not be able to stall playback.
    assert.deepEqual(parseRangeHeader("items=0-10", 1000), { kind: "none" });
    assert.deepEqual(parseRangeHeader("bytes=0-10, 20-30", 1000), { kind: "none" });
    assert.deepEqual(parseRangeHeader("bytes=abc-def", 1000), { kind: "none" });
    // `bytes=-` matches the shape but names neither bound — both captures would
    // parse to NaN, which is the case that used to slip past the bounds check.
    assert.deepEqual(parseRangeHeader("bytes=-", 1000), { kind: "none" });
  });

  it("answers 416 only for a well-formed range outside the entity", () => {
    assert.deepEqual(parseRangeHeader("bytes=600-500", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseRangeHeader("bytes=1000-1001", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseRangeHeader("bytes=1000-", 1000), { kind: "unsatisfiable" });
    // A zero-length suffix asks for nothing and cannot be satisfied.
    assert.deepEqual(parseRangeHeader("bytes=-0", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseRangeHeader("bytes=0-0", 0), { kind: "unsatisfiable" });
  });
});

describe("DAM captions", () => {
  it("parses SRT and VTT into searchable text", () => {
    assert.equal(detectCaptionFormat("a.srt", SRT), "srt");
    assert.equal(detectCaptionFormat("a.vtt", VTT), "vtt");
    assert.equal(
      extractCaptionText(SRT),
      "Ask your doctor about Zifi. Serious side effects may occur.",
    );
    assert.equal(extractCaptionText(VTT), "Important safety information follows.");
  });

  it("stores one track per language and replaces on re-upload", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video",
      });

      await upsertCaption(db, fx.tenantId, {
        assetId, languageCode: "en", languageLabel: "English", format: "srt",
        filePath: "captions/en.srt", text: extractCaptionText(SRT),
        isDefault: true, uploadedBy: fx.userId,
      });
      await upsertCaption(db, fx.tenantId, {
        assetId, languageCode: "hi", languageLabel: "Hindi", format: "vtt",
        filePath: "captions/hi.vtt", text: "…", isDefault: false, uploadedBy: fx.userId,
      });

      let tracks = await listCaptions(db, fx.tenantId, assetId);
      assert.equal(tracks.length, 2);
      assert.equal(tracks[0].language_code, "en", "default sorts first");
      assert.equal(tracks[0].is_default, true);
      assert.match(tracks[0].caption_text!, /Ask your doctor/);

      await upsertCaption(db, fx.tenantId, {
        assetId, languageCode: "en", languageLabel: "English (US)", format: "vtt",
        filePath: "captions/en.vtt", text: "replaced", isDefault: true, uploadedBy: fx.userId,
      });
      tracks = await listCaptions(db, fx.tenantId, assetId);
      assert.equal(tracks.length, 2, "re-upload replaces rather than duplicates");
      assert.equal(tracks[0].language_label, "English (US)");
      assert.equal(tracks[0].caption_format, "vtt");
    });
  });

  it("moves the default flag and deletes a track", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "clip.mp4", mimeType: "video/mp4", assetType: "video",
      });
      await upsertCaption(db, fx.tenantId, {
        assetId, languageCode: "en", languageLabel: "English", format: "vtt",
        filePath: "a.vtt", text: "a", isDefault: true, uploadedBy: fx.userId,
      });
      const hi = await upsertCaption(db, fx.tenantId, {
        assetId, languageCode: "hi", languageLabel: "Hindi", format: "vtt",
        filePath: "b.vtt", text: "b", isDefault: false, uploadedBy: fx.userId,
      });

      await setDefaultCaption(db, fx.tenantId, hi!.id);
      const tracks = await listCaptions(db, fx.tenantId, assetId);
      assert.equal(tracks.filter((t) => t.is_default).length, 1, "exactly one default");
      assert.equal(tracks.find((t) => t.is_default)!.language_code, "hi");

      const deleted = await deleteCaption(db, fx.tenantId, hi!.id);
      assert.equal(deleted!.language_code, "hi");
      assert.equal((await listCaptions(db, fx.tenantId, assetId)).length, 1);
      assert.equal(await deleteCaption(db, fx.tenantId, hi!.id), undefined);
    });
  });
});

describe("DAM ISI scroll-speed check", () => {
  it("counts words ignoring extra whitespace", () => {
    assert.equal(countWords("  one   two\nthree  "), 3);
    assert.equal(countWords(""), 0);
  });

  it("fails text that scrolls faster than 40 wpm and recommends a duration", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const result = checkIsiScrollSpeed(text, 30);
    assert.equal(result.wordCount, 60);
    assert.equal(result.wordsPerMinute, 120);
    assert.equal(result.fdaThreshold, FDA_MAX_WORDS_PER_MINUTE);
    assert.equal(result.status, "fail");
    assert.equal(result.recommendedMinDuration, 90);
    assert.match(result.message, /Extend the scroll to at least 90s/);
  });

  it("passes text within the threshold", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const result = checkIsiScrollSpeed(text, 120);
    assert.equal(result.wordsPerMinute, 30);
    assert.equal(result.status, "pass");
    assert.match(result.message, /within the 40 wpm limit/);
  });

  it("treats exactly 40 wpm as a pass", () => {
    const text = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    assert.equal(checkIsiScrollSpeed(text, 60).status, "pass");
  });

  it("fails a zero-duration scroll instead of dividing by zero", () => {
    const result = checkIsiScrollSpeed("one two three", 0);
    assert.equal(result.status, "fail");
    assert.equal(result.wordsPerMinute, 0);
  });
});
