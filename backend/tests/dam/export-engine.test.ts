import "../helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type pg from "pg";
import sharp from "sharp";
import {
  makeTestPool, withRollback, seedDamFixture, seedAsset, testPng,
  prepareRenditionProfiles, cleanupTenantFiles, type DamFixture,
} from "./fixture.js";
import { UPLOADS_ROOT } from "../../src/lib/appPaths.js";
import type { Db } from "../../src/db/pg/index.js";
import { generateRenditions, listRenditions } from "../../src/services/dam/rendition-engine.js";
import {
  cleanupExpiredExportJobs,
  createExportJob,
  exportPrintReady,
  exportZip,
  getExportJob,
  isExportAdmin,
  listExportJobs,
  readExportOutput,
  runPrintReadyExportJob,
  runZipExportJob,
} from "../../src/services/dam/export-engine.js";

const pool = makeTestPool();
after(async () => { await pool.end().catch(() => undefined); });

/**
 * Minimal ZIP reader, so the assertions below are about what the archive
 * actually CONTAINS rather than what strings happen to appear in its bytes.
 * (Entry names do appear in the clear, but entry *contents* are deflated, and
 * archiver streams with data descriptors — so the local headers carry zeroed
 * sizes and only the central directory is trustworthy.)
 */
function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  assert.notEqual(eocd, -1, "the buffer has a ZIP end-of-central-directory record");

  const count = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();

  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(p), 0x02014b50, "central directory entry header");
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.subarray(p + 46, p + 46 + nameLen).toString("utf8");

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `local header for ${name}`);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw));

    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function zipEntryNames(buffer: Buffer): string[] {
  return [...readZipEntries(buffer).keys()].sort();
}

/** A second user in the same tenant, for the cross-user download checks. */
async function seedOtherUser(
  client: pg.PoolClient,
  fx: DamFixture,
  options: { admin?: boolean } = {},
): Promise<number> {
  const email = `other-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const userId = (
    await client.query<{ id: number }>(
      `INSERT INTO users (tenant_id, email, password_hash, name, status)
       VALUES ($1, $2, 'x', 'Other Tester', 'active') RETURNING id`,
      [fx.tenantId, email],
    )
  ).rows[0].id;
  if (options.admin) {
    await client.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
      fx.tenantId, userId, fx.adminRoleId,
    ]);
  }
  return userId;
}

/** Queue a ZIP job and run it to completion, returning the finished row. */
async function runZip(
  db: Db,
  fx: DamFixture,
  assetIds: number[],
  parameters: Record<string, unknown> = {},
) {
  const jobId = await createExportJob(db, fx.tenantId, {
    exportType: "zip",
    parameters: { asset_ids: assetIds, ...parameters },
    totalItems: assetIds.length,
    requestedBy: fx.userId,
  });
  await runZipExportJob(db, fx.tenantId, jobId);
  const job = await getExportJob(db, fx.tenantId, jobId);
  assert.ok(job, "the job row survives the run");
  return job!;
}

describe("DAM export jobs — ZIP", () => {
  it("tracks a three-asset export from pending through to a real ZIP on disk", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const ids: number[] = [];
        for (const name of ["one.png", "two.png", "three.png"]) {
          ids.push(await seedAsset(client, fx, {
            fileName: name, status: "approved", bytes: await testPng(48, 32),
          }));
        }

        const jobId = await createExportJob(db, fx.tenantId, {
          exportType: "zip",
          parameters: { asset_ids: ids },
          totalItems: ids.length,
          requestedBy: fx.userId,
        });

        // Created queued, not already running.
        const queued = await getExportJob(db, fx.tenantId, jobId);
        assert.equal(queued!.status, "pending");
        assert.equal(queued!.total_items, 3);
        assert.equal(queued!.processed_items, 0);
        assert.equal(queued!.output_file_path, null);
        assert.ok(queued!.expires_at, "an expiry is stamped at creation");
        assert.ok(
          new Date(queued!.expires_at!).getTime() > Date.now(),
          "a fresh job has not already expired",
        );

        await runZipExportJob(db, fx.tenantId, jobId);

        const done = await getExportJob(db, fx.tenantId, jobId);
        assert.equal(done!.status, "complete");
        assert.equal(done!.processed_items, 3, "progress was written as assets were bundled");
        assert.equal(done!.mime_type, "application/zip");
        assert.ok(done!.output_file_path, "the output was persisted through the storage driver");
        assert.ok(done!.output_file_size! > 0);
        assert.ok(done!.completed_at);
        assert.equal(done!.error_message, null);
        assert.match(done!.output_file_name!, /^dam-export-\d{4}-\d{2}-\d{2}\.zip$/);
        assert.ok(
          fs.existsSync(path.join(UPLOADS_ROOT, done!.output_file_path!)),
          "the ZIP really is on disk",
        );

        const bytes = await readExportOutput(db, fx.tenantId, done!);
        assert.equal(bytes.subarray(0, 2).toString(), "PK", "a real ZIP container");
        assert.equal(bytes.length, done!.output_file_size);

        const entries = readZipEntries(bytes);
        assert.deepEqual(
          [...entries.keys()].sort(),
          ["assets/one.png", "assets/three.png", "assets/two.png", "metadata.csv"],
          "three asset entries plus the metadata sheet",
        );
        // The bytes are the real images, not empty placeholders.
        for (const name of ["assets/one.png", "assets/two.png", "assets/three.png"]) {
          const entry = entries.get(name)!;
          assert.equal(entry.subarray(1, 4).toString(), "PNG", `${name} is a real PNG`);
          assert.equal((await sharp(entry).metadata()).width, 48);
        }
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("includes a metadata.csv whose columns are real asset fields", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "hero.png", status: "approved", bytes: await testPng(40, 40),
          tags: ["hero", "launch"], description: 'A "quoted", comma-laden caption',
        });
        // includeMetadata defaults on, so this asserts the default too.
        const result = await exportZip(db, fx.tenantId, [id], { includeMetadata: true });
        const csv = readZipEntries(result.buffer).get("metadata.csv");
        assert.ok(csv, "metadata.csv is in the archive");

        const [header, row] = csv!.toString("utf8").split("\n");
        // Every column is a column that really exists on `assets` — checked by
        // the fact that exportZip's SELECT would otherwise have thrown.
        assert.deepEqual(header.split(","), [
          "asset_id", "file_name", "asset_type", "asset_status", "format", "file_size",
          "width_px", "height_px", "brand_id", "expiry_date", "tags", "description",
        ]);
        assert.ok(row.startsWith(`${id},hero.png,`), "the data row describes the asset");
        assert.match(row, /hero; launch/, "tags are joined, not JSON");
        assert.match(
          row, /"A ""quoted"", comma-laden caption"/,
          "quotes and commas are CSV-escaped rather than corrupting the row",
        );
        assert.equal(row.split(",").length >= 12, true);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("neutralises formula-like values in metadata.csv (CSV injection)", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "evil.png", status: "approved", bytes: await testPng(20, 20),
          description: '=HYPERLINK("http://x","x")',
        });
        const result = await exportZip(db, fx.tenantId, [id], { includeMetadata: true });
        const row = readZipEntries(result.buffer).get("metadata.csv")!.toString("utf8").split("\n")[1];
        assert.ok(
          row.endsWith(`"'=HYPERLINK(""http://x"",""x"")"`),
          `description cell is apostrophe-prefixed text: ${row}`,
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("omits metadata.csv when it is not asked for", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "solo.png", status: "approved", bytes: await testPng(20, 20),
        });
        const result = await exportZip(db, fx.tenantId, [id], { includeMetadata: false });
        assert.equal(result.included, 1);
        assert.deepEqual(zipEntryNames(result.buffer), ["assets/solo.png"]);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("ships one named rendition instead of the original when asked", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "big.png", status: "approved", bytes: await testPng(1200, 800),
        });
        await generateRenditions(db, fx.tenantId, id);
        const web = (await listRenditions(db, fx.tenantId, id)).find((r) => r.profile_code === "web");
        assert.ok(web, "a web rendition exists to ship");

        const job = await runZip(db, fx, [id], { rendition_code: "web" });
        assert.equal(job.status, "complete");
        const names = zipEntryNames(await readExportOutput(db, fx.tenantId, job));
        assert.deepEqual(
          names, [`assets/${web!.file_name}`, "metadata.csv"],
          "the original was replaced by the rendition, not joined by it",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("ships the original plus every rendition in a per-asset subfolder", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "kit.png", status: "approved", bytes: await testPng(1200, 800),
        });
        await generateRenditions(db, fx.tenantId, id);
        const renditions = await listRenditions(db, fx.tenantId, id);
        assert.ok(renditions.length >= 2);

        const job = await runZip(db, fx, [id], { include_all_renditions: true });
        const names = zipEntryNames(await readExportOutput(db, fx.tenantId, job));
        assert.ok(names.includes("assets/kit.png"), "the original is still included");
        for (const rendition of renditions) {
          assert.ok(
            names.includes(`renditions/${id}_kit/${rendition.file_name}`),
            `${rendition.file_name} is filed under the asset's own folder`,
          );
        }
        assert.equal(
          names.length, renditions.length + 2,
          "exactly the original, every rendition, and metadata.csv",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("never lets include_all_renditions leak a draft's clean bytes", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      await prepareRenditionProfiles(db);
      try {
        const draft = await seedAsset(client, fx, {
          fileName: "secret.png", status: "draft", bytes: await testPng(600, 400),
        });
        await generateRenditions(db, fx.tenantId, draft);

        const result = await exportZip(db, fx.tenantId, [draft], { includeAllRenditions: true });
        assert.equal(result.included, 1, "the draft still exports, watermarked");
        const names = zipEntryNames(result.buffer);
        assert.ok(names.some((n) => n.includes("draft_watermark")));
        assert.equal(names.includes("assets/secret.png"), false, "the clean original never ships");
        assert.equal(
          names.some((n) => n.startsWith("renditions/")), false,
          "nor do its clean renditions",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("records skipped assets in the job note without failing the export", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const ok = await seedAsset(client, fx, {
          fileName: "fine.png", status: "approved", bytes: await testPng(30, 30),
        });
        const job = await runZip(db, fx, [ok, 999_999]);
        assert.equal(job.status, "complete", "one bad id does not fail the whole job");
        assert.equal(job.processed_items, 2, "both ids were considered");
        assert.match(job.note!, /#999999 \(not_found\)/);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});

describe("DAM export jobs — access and expiry", () => {
  it("gates a download on ownership unless the caller is an admin", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "mine.png", status: "approved", bytes: await testPng(24, 24),
        });
        const job = await runZip(db, fx, [id]);

        const stranger = await seedOtherUser(client, fx);
        const admin = await seedOtherUser(client, fx, { admin: true });

        // This repo has no HTTP-level route tests, so the endpoint's authorisation
        // predicate — `requested_by !== caller && !isExportAdmin(caller)` → 403 —
        // is asserted against the same primitives the handler calls.
        assert.equal(job.requested_by, fx.userId);
        assert.equal(await isExportAdmin(db, fx.tenantId, stranger), false);
        assert.equal(
          job.requested_by !== stranger && !(await isExportAdmin(db, fx.tenantId, stranger)),
          true,
          "a different, non-admin user is refused",
        );
        assert.equal(
          await isExportAdmin(db, fx.tenantId, admin), true,
          "a tenant admin may fetch anyone's export",
        );
        assert.equal(
          job.requested_by !== fx.userId && !(await isExportAdmin(db, fx.tenantId, fx.userId)),
          false,
          "the requester is always allowed",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("lists only the caller's own exports, newest first", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const stranger = await seedOtherUser(client, fx);
        const mine = await createExportJob(db, fx.tenantId, {
          exportType: "zip", parameters: { asset_ids: [] }, totalItems: 0, requestedBy: fx.userId,
        });
        const theirs = await createExportJob(db, fx.tenantId, {
          exportType: "zip", parameters: { asset_ids: [] }, totalItems: 0, requestedBy: stranger,
        });

        const listed = await listExportJobs(db, fx.tenantId, fx.userId);
        assert.deepEqual(listed.map((j) => j.id), [mine]);
        assert.equal(listed.some((j) => j.id === theirs), false);

        assert.equal((await listExportJobs(db, fx.tenantId, fx.userId, { exportType: "print_ready" })).length, 0);
        assert.equal((await listExportJobs(db, fx.tenantId, fx.userId, { status: "pending" })).length, 1);
        assert.equal((await listExportJobs(db, fx.tenantId, fx.userId, { status: "complete" })).length, 0);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("sweeps an expired export's row and its file, so the download 404s", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "stale.png", status: "approved", bytes: await testPng(16, 16),
        });
        const job = await runZip(db, fx, [id]);
        const absPath = path.join(UPLOADS_ROOT, job.output_file_path!);
        assert.ok(fs.existsSync(absPath));

        // Backdate the expiry rather than waiting 24 hours.
        await db.run("UPDATE export_jobs SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = ?", [
          job.id,
        ]);
        const summary = await cleanupExpiredExportJobs(db);
        assert.ok(summary.jobsDeleted >= 1);
        assert.ok(summary.filesDeleted >= 1);

        assert.equal(
          await getExportJob(db, fx.tenantId, job.id), undefined,
          "no row left, so the download endpoint answers 404",
        );
        assert.equal(fs.existsSync(absPath), false, "the bytes are gone from storage too");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("leaves an unexpired export alone", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "fresh.png", status: "approved", bytes: await testPng(16, 16),
        });
        const job = await runZip(db, fx, [id]);
        await cleanupExpiredExportJobs(db);
        assert.ok(await getExportJob(db, fx.tenantId, job.id), "still downloadable");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });
});

describe("DAM export jobs — print-ready", () => {
  it("extends the canvas by 2x the bleed at the target DPI", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(800, 600),
        });
        const result = await exportPrintReady(db, fx.tenantId, id, {
          bleedMm: 3, includeCropMarks: true, colorMode: "rgb", dpi: 300,
        });
        // 3mm at 300dpi = 3/25.4*300 = 35.43 -> 35px per side.
        assert.equal(result.bleedPx, 35);
        assert.equal(result.widthPx, 800 + 2 * 35);
        assert.equal(result.heightPx, 600 + 2 * 35);

        // Halving the DPI halves the bleed in pixels for the same physical bleed.
        const at150 = await exportPrintReady(db, fx.tenantId, id, {
          bleedMm: 3, colorMode: "rgb", dpi: 150,
        });
        assert.equal(at150.bleedPx, 18);
        assert.equal(at150.widthPx, 800 + 36);
        assert.equal((await sharp(at150.buffer).metadata()).density, 150);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("stamps the requested DPI into the output metadata", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(400, 400),
        });
        const result = await exportPrintReady(db, fx.tenantId, id, { dpi: 300, colorMode: "rgb" });
        const meta = await sharp(result.buffer).metadata();
        assert.equal(meta.format, "tiff");
        assert.equal(meta.density, 300);
        assert.equal(result.mimeType, "image/tiff");
        assert.match(result.fileName, /_print_300dpi\.tiff$/);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("produces different bytes with crop marks than without", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(400, 300),
        });
        const marked = await exportPrintReady(db, fx.tenantId, id, {
          bleedMm: 3, includeCropMarks: true, colorMode: "rgb",
        });
        const bare = await exportPrintReady(db, fx.tenantId, id, {
          bleedMm: 3, includeCropMarks: false, colorMode: "rgb",
        });
        assert.equal(marked.cropMarks, true);
        assert.equal(bare.cropMarks, false);
        assert.equal(marked.widthPx, bare.widthPx, "the canvas is the same size either way");
        assert.notEqual(
          marked.buffer.length, bare.buffer.length,
          "the marks are actually drawn into the raster",
        );
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("reports zero bleed as no crop marks — there is no margin to draw them in", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(200, 200),
        });
        const result = await exportPrintReady(db, fx.tenantId, id, {
          bleedMm: 0, includeCropMarks: true, colorMode: "rgb",
        });
        assert.equal(result.bleedPx, 0);
        assert.equal(result.cropMarks, false);
        assert.equal(result.widthPx, 200);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("really converts a TIFF to CMYK, and says so honestly for PNG and PDF", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "artwork.png", status: "approved", bytes: await testPng(300, 200),
        });

        // TIFF + CMYK: four channels with the profile embedded. `toColourspace`
        // alone used to read back as sRGB; attaching the CMYK ICC profile is
        // what actually drives the separation in this libvips build.
        const cmyk = await exportPrintReady(db, fx.tenantId, id, { colorMode: "cmyk", format: "tiff" });
        assert.equal(cmyk.colorSpace, "cmyk", "the output genuinely reads back as CMYK");
        assert.equal(cmyk.note, undefined, "nothing to apologise for");
        const cmykMeta = await sharp(cmyk.buffer).metadata();
        assert.equal(cmykMeta.space, "cmyk");
        assert.equal(cmykMeta.channels, 4);
        assert.ok(cmykMeta.icc && cmykMeta.icc.length > 0, "the CMYK profile travels with the file");

        const rgb = await exportPrintReady(db, fx.tenantId, id, { colorMode: "rgb", format: "tiff" });
        assert.equal(rgb.colorSpace, "srgb");
        assert.equal((await sharp(rgb.buffer).metadata()).channels, 3);

        // PNG has no CMYK representation, so the result says what it is.
        const png = await exportPrintReady(db, fx.tenantId, id, { colorMode: "cmyk", format: "png" });
        assert.equal(png.mimeType, "image/png");
        assert.equal(png.colorSpace, "srgb");
        assert.match(png.note!, /PNG has no CMYK/);
        assert.match(png.fileName, /\.png$/);
        assert.equal((await sharp(png.buffer).metadata()).format, "png");

        // PDF goes through pdf-lib (already used for PI documents), so this is a
        // real PDF rather than a TIFF fallback — but it embeds sRGB.
        const pdf = await exportPrintReady(db, fx.tenantId, id, {
          colorMode: "cmyk", format: "pdf", dpi: 300, bleedMm: 3,
        });
        assert.equal(pdf.mimeType, "application/pdf");
        assert.match(pdf.fileName, /\.pdf$/);
        assert.equal(pdf.buffer.subarray(0, 5).toString(), "%PDF-");
        assert.match(pdf.note!, /CMYK separation was not applied/);
        assert.equal(pdf.widthPx, 300 + 70, "the bleed is still applied to the PDF page");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("tracks a print-ready export as a job and writes the file to storage", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        const id = await seedAsset(client, fx, {
          fileName: "press.png", status: "approved", bytes: await testPng(500, 400),
        });
        const jobId = await createExportJob(db, fx.tenantId, {
          exportType: "print_ready",
          parameters: {
            asset_id: id, bleed_mm: 3, include_crop_marks: true,
            color_mode: "cmyk", target_dpi: 300, output_format: "tiff",
          },
          totalItems: 1,
          requestedBy: fx.userId,
        });
        await runPrintReadyExportJob(db, fx.tenantId, jobId);

        const job = await getExportJob(db, fx.tenantId, jobId);
        assert.equal(job!.status, "complete");
        assert.equal(job!.processed_items, 1);
        assert.equal(job!.mime_type, "image/tiff");
        assert.match(job!.output_file_name!, /_print_300dpi\.tiff$/);
        assert.match(job!.note!, /570x470px, 35px bleed, cmyk/);
        assert.ok(fs.existsSync(path.join(UPLOADS_ROOT, job!.output_file_path!)));

        const bytes = await readExportOutput(db, fx.tenantId, job!);
        assert.equal(bytes.length, job!.output_file_size);
        assert.equal((await sharp(bytes).metadata()).space, "cmyk");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("marks a job failed with a reason instead of throwing out of the runner", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        // .ai is in NO_RENDITION_EXTS — Sharp cannot decode it.
        const undecodable = await seedAsset(client, fx, {
          fileName: "source.ai", mimeType: "application/postscript", status: "approved",
          bytes: Buffer.from("fake"),
        });
        const jobId = await createExportJob(db, fx.tenantId, {
          exportType: "print_ready",
          parameters: { asset_id: undecodable },
          totalItems: 1,
          requestedBy: fx.userId,
        });
        await runPrintReadyExportJob(db, fx.tenantId, jobId);

        const job = await getExportJob(db, fx.tenantId, jobId);
        assert.equal(job!.status, "failed");
        assert.equal(job!.error_message, "unsupported_source_format");
        assert.equal(job!.output_file_path, null, "no half-written file is left behind");
        assert.ok(job!.completed_at, "a failed job is still finished");

        // And a job pointed at a nonexistent asset fails the same way.
        const missingJob = await createExportJob(db, fx.tenantId, {
          exportType: "print_ready",
          parameters: { asset_id: 999_999 },
          totalItems: 1,
          requestedBy: fx.userId,
        });
        await runPrintReadyExportJob(db, fx.tenantId, missingJob);
        assert.equal((await getExportJob(db, fx.tenantId, missingJob))!.error_message, "not_found");
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("refuses to print an asset the caller could not download", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      try {
        // A print-ready export is the clean original at press resolution — the
        // highest-fidelity way an asset can leave — so it goes through the same
        // gate as a download rather than around it.
        const draft = await seedAsset(client, fx, {
          fileName: "wip.png", status: "draft", bytes: await testPng(200, 200),
        });
        await assert.rejects(
          () => exportPrintReady(db, fx.tenantId, draft, {}),
          /draft_not_printable/,
          "an unapproved asset has no compliant press representation",
        );

        const withdrawn = await seedAsset(client, fx, {
          fileName: "pulled.png", status: "withdrawn", bytes: await testPng(200, 200),
        });
        await assert.rejects(
          () => exportPrintReady(db, fx.tenantId, withdrawn, {}),
          /asset_not_distributable/,
        );

        const expired = await seedAsset(client, fx, {
          fileName: "old.png", status: "approved", bytes: await testPng(200, 200),
          expiryDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
        });
        await assert.rejects(() => exportPrintReady(db, fx.tenantId, expired, {}), /asset_expired/);

        // And the job runner records the refusal rather than producing a file.
        const jobId = await createExportJob(db, fx.tenantId, {
          exportType: "print_ready",
          parameters: { asset_id: draft },
          totalItems: 1,
          requestedBy: fx.userId,
        });
        await runPrintReadyExportJob(db, fx.tenantId, jobId);
        const job = await getExportJob(db, fx.tenantId, jobId);
        assert.equal(job!.status, "failed");
        assert.equal(job!.error_message, "draft_not_printable");
        assert.equal(job!.output_file_path, null);
      } finally {
        cleanupTenantFiles(fx.tenantId);
      }
    });
  });

  it("ignores a job handed to the wrong runner", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const jobId = await createExportJob(db, fx.tenantId, {
        exportType: "zip", parameters: { asset_ids: [] }, totalItems: 0, requestedBy: fx.userId,
      });
      await runPrintReadyExportJob(db, fx.tenantId, jobId);
      assert.equal(
        (await getExportJob(db, fx.tenantId, jobId))!.status, "pending",
        "the print-ready runner leaves a ZIP job untouched",
      );
      cleanupTenantFiles(fx.tenantId);
    });
  });
});
