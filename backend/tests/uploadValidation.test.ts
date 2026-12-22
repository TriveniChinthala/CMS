import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_BATCH_BYTES, MAX_FILES_PER_BATCH, fileProblem, fmtSpeed, planBatchAdd, uploadFailureReason,
} from "../../frontend/src/lib/uploadValidation.js";

// CMS-250 client-side checks on "Upload multiple documents". Imported straight
// from frontend/src, as briefTypeGuidance.test.ts does.

const MB = 1024 * 1024;
const LIMITS = { maxFileBytes: 500 * MB, maxFileMb: 500 };
const f = (name: string, size = 10 * MB, type = "") => ({ name, size, type });

describe("per-file validation (extension + MIME + size)", () => {
  it("accepts a file whose browser-reported type matches its extension", () => {
    assert.equal(fileProblem(f("a.pdf", MB, "application/pdf"), LIMITS.maxFileBytes, 500), null);
    assert.equal(fileProblem(f("a.jpeg", MB, "image/jpeg"), LIMITS.maxFileBytes, 500), null);
  });

  it("rejects an extension that is not allowed", () => {
    assert.match(fileProblem(f("run.exe", MB, "application/x-msdownload"), LIMITS.maxFileBytes, 500)!, /\.exe files are not accepted/);
  });

  it("rejects a file whose MIME type contradicts its extension", () => {
    assert.match(fileProblem(f("report.pdf", MB, "image/png"), LIMITS.maxFileBytes, 500)!, /image\/png does not match its \.pdf extension/);
    assert.match(fileProblem(f("photo.png", MB, "application/x-msdownload"), LIMITS.maxFileBytes, 500)!, /does not match/);
  });

  it("lets through types the browser does not know, for the server to check", () => {
    assert.equal(fileProblem(f("layout.indd", MB, ""), LIMITS.maxFileBytes, 500), null);
    assert.equal(fileProblem(f("art.afdesign", MB, "application/octet-stream"), LIMITS.maxFileBytes, 500), null);
  });

  it("rejects empty files and files over the tenant's per-file limit", () => {
    assert.match(fileProblem(f("a.pdf", 0, "application/pdf"), LIMITS.maxFileBytes, 500)!, /empty/);
    assert.match(fileProblem(f("big.mp4", 500 * MB + 1, "video/mp4"), LIMITS.maxFileBytes, 500)!, /over your organisation's 500 MB limit/);
    assert.equal(fileProblem(f("ok.mp4", 500 * MB, "video/mp4"), LIMITS.maxFileBytes, 500), null, "exactly at the limit is fine");
  });
});

describe("batch rules (2 GB total, 100 files, per-file errors kept inline)", () => {
  it("keeps an invalid file in the batch with its own error, rather than dropping it", () => {
    const plan = planBatchAdd([f("good.pdf", MB, "application/pdf"), f("bad.exe", MB)], [], LIMITS);
    assert.deepEqual(plan.added.map((a) => [a.file.name, a.problem === null]), [["good.pdf", true], ["bad.exe", false]]);
    assert.match(plan.added[1].problem!, /\.exe files are not accepted/);
  });

  it("flags the file that would push the batch past 2 GB, and accepts later files that still fit", () => {
    const four = [1, 2, 3, 4].map((i) => f(`part${i}.mp4`, 450 * MB, "video/mp4")); // 1.76 GB
    const plan = planBatchAdd([...four, f("too-much.mp4", 400 * MB, "video/mp4"), f("small.pdf", 50 * MB, "application/pdf")], [], LIMITS);
    const byName = Object.fromEntries(plan.added.map((a) => [a.file.name, a.problem]));
    for (let i = 1; i <= 4; i++) assert.equal(byName[`part${i}.mp4`], null);
    assert.match(byName["too-much.mp4"]!, /over 2 GB/);
    assert.equal(byName["small.pdf"], null, "a smaller file that still fits is accepted");
    assert.equal(MAX_BATCH_BYTES, 2 * 1024 * MB);
  });

  it("counts the files already in the batch toward the 2 GB, but not invalid ones", () => {
    const existing = [
      { file: f("in-batch.mp4", 1900 * MB), valid: true },
      { file: f("rejected.mp4", 900 * MB), valid: false },
    ];
    const plan = planBatchAdd([f("next.mp4", 200 * MB, "video/mp4"), f("tiny.pdf", 10 * MB, "application/pdf")], existing, LIMITS);
    assert.match(plan.added[0].problem!, /over 2 GB/);
    assert.equal(plan.added[1].problem, null);
  });

  it("leaves out files past the 100-file cap and reports how many", () => {
    const incoming = Array.from({ length: MAX_FILES_PER_BATCH + 3 }, (_, i) => f(`f${i}.pdf`, MB, "application/pdf"));
    const plan = planBatchAdd(incoming, [], LIMITS);
    assert.equal(plan.added.length, MAX_FILES_PER_BATCH);
    assert.equal(plan.overflow, 3);
  });

  it("does not add the same file twice", () => {
    const plan = planBatchAdd([f("a.pdf", MB, "application/pdf")], [{ file: f("a.pdf", MB), valid: true }], LIMITS);
    assert.equal(plan.added.length, 0);
    assert.equal(plan.duplicates.length, 1);
  });
});

describe("upload progress wording (CMS-251)", () => {
  it("shows speed in KB/s below 1 MB/s and MB/s above", () => {
    assert.equal(fmtSpeed(512 * 1024), "512 KB/s");
    assert.equal(fmtSpeed(300), "1 KB/s");
    assert.equal(fmtSpeed(1.5 * 1024 * 1024), "1.5 MB/s");
    assert.equal(fmtSpeed(0), "");
    assert.equal(fmtSpeed(Number.NaN), "");
  });

  it("gives every failed upload a reason a user can act on", () => {
    assert.match(uploadFailureReason(0, null), /Network error/);
    // The server's own 413 quotes the tenant limit; the proxy's has no JSON.
    assert.equal(
      uploadFailureReason(413, { error: "File exceeds the 500 MB upload limit for your organisation.", max_upload_mb: 500 }),
      "File exceeds the 500 MB upload limit for your organisation.",
    );
    assert.match(uploadFailureReason(413, null), /too large/);
    assert.equal(uploadFailureReason(415, { error: "Unsupported file type \".exe\"." }), "Unsupported file type \".exe\".");
    assert.match(uploadFailureReason(415, null), /Unsupported file type/);
    assert.match(uploadFailureReason(403, { error: "document_locked" }), /locked/);
    assert.equal(uploadFailureReason(500, { error: "server_error", message: "boom" }), "boom");
    assert.equal(uploadFailureReason(502, null), "Upload failed (HTTP 502).");
  });
});
