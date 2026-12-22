import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { seedInnovationFixture, makeDocument, type InnovationFixture } from "./helpers/innovationFixture.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import { config } from "../src/config/env.js";
import { MlrReviewClient } from "../src/services/mlrReviewClient.js";
import {
  aiReviewBlockers,
  checklistVerdicts,
  chooseReviewPdf,
  latestAiReviewRun,
  materialTypeFor,
  refreshAiReviewRun,
  startAiReview,
} from "../src/services/mlrAiReview.js";

// ---------------------------------------------------------------------------
// A fake mlr-review service: POST /reviews, GET /reviews/:id, GET .../report.
// ---------------------------------------------------------------------------

const API_KEY = "test-mlr-key";

const fake = {
  submissions: [] as { body: string; apiKey: string | undefined }[],
  status: { status: "queued", progress_done: 0, progress_total: 0, error: null as string | null },
  report: {} as Record<string, unknown>,
  missing: false,
};

function fakeMlrReviewApp() {
  const app = express();
  const authed: express.RequestHandler = (req, res, next) => {
    if (req.get("x-api-key") !== API_KEY) { res.status(401).json({ detail: "A valid API key is required." }); return; }
    next();
  };
  app.post("/reviews", authed, express.raw({ type: "multipart/form-data", limit: "10mb" }), (req, res) => {
    fake.submissions.push({ body: (req.body as Buffer).toString("utf8"), apiKey: req.get("x-api-key") });
    res.json({ review_id: `rev-${fake.submissions.length}`, status: "queued" });
  });
  app.get("/reviews/:id", authed, (req, res) => {
    if (fake.missing) { res.status(404).json({ detail: "review not found" }); return; }
    res.json({ review_id: req.params.id, ...fake.status });
  });
  app.get("/reviews/:id/report", authed, (_req, res) => { res.json(fake.report); });
  return app;
}

// ---------------------------------------------------------------------------

let pool: pg.Pool;
let tdb: TenantDb;
let fx: InnovationFixture;
let server: Server;
let client: MlrReviewClient;
let reviewDoc: number;
const uploadDir = path.join(UPLOADS_ROOT, "test-mlr-ai-review");
const itemId: Record<number, number> = {};

async function attachFile(documentId: number, name: string, content: string, mime = "application/pdf") {
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(path.join(uploadDir, name), content);
  await tdb.run(
    `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, storage_provider, asset_version)
     VALUES (?, ?, ?, ?, ?, 'local', 1)`,
    [documentId, name, mime, `test-mlr-ai-review/${name}`, content.length],
  );
}

const start = (documentId: number, c: MlrReviewClient = client) =>
  startAiReview({ tenantId: fx.tenantId, tdb, documentId, user: { id: fx.users.admin, name: "Admin" }, client: c });

async function finishRuns() {
  await tdb.run("UPDATE mlr_ai_review_runs SET status = 'completed' WHERE status IN ('queued', 'running')");
}

before(async () => {
  pool = new pg.Pool({ connectionString: TEST_URL });
  await ensurePgMigrations(pool);
  const db = makeDb(pool);
  await truncateAllTenants(pool);
  fx = await seedInnovationFixture(db);
  tdb = getTenantDb(db, fx.tenantId);

  for (const n of [1, 2, 3]) {
    itemId[n] = Number((await tdb.run(
      `INSERT INTO mlr_checklist_items (item_number, review_area, section, sub_section, checklist_item,
                                        needs_ground_truth, validation_type, priority)
       VALUES (?, 'Medical', '1. Indication', '1.1', ?, 1, 'GROUND TRUTH-DEPENDENT', 'MEDIUM')`,
      [n, `Checklist item ${n}`],
    )).lastInsertRowid);
  }

  reviewDoc = await makeDocument(tdb, fx, { stageId: fx.stages.draft, createdBy: fx.users.admin, brandId: fx.brands.alpha });
  await attachFile(reviewDoc, "alpha-detail-aid.pdf", "%PDF-1.4 alpha detail aid");

  await new Promise<void>((resolve) => { server = fakeMlrReviewApp().listen(0, resolve); });
  client = new MlrReviewClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: API_KEY });
});

beforeEach(async () => {
  fake.submissions = [];
  fake.status = { status: "queued", progress_done: 0, progress_total: 0, error: null };
  fake.report = {};
  fake.missing = false;
  await finishRuns();
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  fs.rmSync(uploadDir, { recursive: true, force: true });
  await truncateAllTenants(pool).catch(() => undefined);
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("choosing what to send", () => {
  const row = (over: Record<string, unknown>) => ({
    id: 1, file_name: "a.pdf", mime_type: "application/pdf", file_path: "t/1/1.pdf", storage_provider: "local",
    converted_pdf_path: null, conversion_status: null, document_version_id: 7, ...over,
  });

  it("uses the newest asset when it is a PDF", () => {
    assert.equal(chooseReviewPdf([row({ id: 2 }), row({ id: 1 })])?.id, 2);
  });

  it("uses the PDF conversion of a non-PDF file, and nothing when there is none", () => {
    const pptx = row({ file_name: "deck.pptx", mime_type: "application/vnd.ms-powerpoint" });
    assert.equal(chooseReviewPdf([pptx]), null);
    const converted = chooseReviewPdf([{ ...pptx, conversion_status: "completed", converted_pdf_path: "t/1/1_converted.pdf" }]);
    assert.deepEqual([converted?.path, converted?.file_name], ["t/1/1_converted.pdf", "deck.pdf"]);
  });

  it("maps the document type to mlr-review's material type", () => {
    assert.equal(materialTypeFor("emailer", "Emailer"), "approved_email");
    assert.equal(materialTypeFor(null, "Website banner"), "webpage");
    assert.equal(materialTypeFor("pil", "Patient leaflet"), "patient_leaflet");
    assert.equal(materialTypeFor(null, "Congress poster"), "conference_poster");
    assert.equal(materialTypeFor("detailer", "Detail aid"), "detail_aid");
    assert.equal(materialTypeFor(null, null), "detail_aid");
  });
});

describe("startAiReview", () => {
  it("sends the PDF with the brand's Pre-MLR context and the API key, and records the run", async () => {
    const result = await start(reviewDoc);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.run.status, "queued");
    assert.equal(result.run.external_review_id, "rev-1");
    assert.equal(result.run.brand_id, fx.brands.alpha);

    const [sent] = fake.submissions;
    assert.equal(sent.apiKey, API_KEY);
    assert.match(sent.body, /%PDF-1\.4 alpha detail aid/);
    assert.match(sent.body, /name="material_type"\r\n\r\ndetail_aid/);
    const ctx = /name="brand_context"\r\n\r\n(\{.*?\})\r\n--/s.exec(sent.body);
    assert.ok(ctx, "brand_context field present");
    const context = JSON.parse(ctx[1]);
    assert.equal(context.product.brand_name, "Alpha");
    assert.ok(Array.isArray(context.claims_library) && Array.isArray(context.pi_documents));
  });

  it("refuses a second run while one is still going", async () => {
    assert.ok((await start(reviewDoc)).ok);
    const again = await start(reviewDoc);
    assert.deepEqual(again.ok ? null : [again.http, again.error], [409, "ALREADY_RUNNING"]);
  });

  it("refuses a document with no product or no PDF, and says why", async () => {
    const noBrand = await makeDocument(tdb, fx, { stageId: fx.stages.draft, createdBy: fx.users.admin });
    await attachFile(noBrand, "no-brand.pdf", "%PDF-1.4");
    const a = await start(noBrand);
    assert.deepEqual(a.ok ? null : a.error, "NO_BRAND");

    const noPdf = await makeDocument(tdb, fx, { stageId: fx.stages.draft, createdBy: fx.users.admin, brandId: fx.brands.alpha });
    await attachFile(noPdf, "deck.pptx", "pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation");
    const b = await start(noPdf);
    assert.deepEqual(b.ok ? null : b.error, "NO_PDF");
    assert.ok((await aiReviewBlockers(tdb, noPdf)).some((m) => m.includes("PDF")));
  });

  it("is off when the service is not configured", async () => {
    // Independent of the developer's .env, which may point at a local service.
    const settings = config.mlrReview as { baseUrl: string | null };
    const saved = settings.baseUrl;
    settings.baseUrl = null;
    try {
      const result = await startAiReview({ tenantId: fx.tenantId, tdb, documentId: reviewDoc, user: { id: fx.users.admin, name: "Admin" } });
      assert.deepEqual(result.ok ? null : [result.http, result.error], [503, "MLR_REVIEW_NOT_CONFIGURED"]);
      assert.ok((await aiReviewBlockers(tdb, reviewDoc)).some((m) => m.includes("not set up")));
    } finally {
      settings.baseUrl = saved;
    }
  });

  it("marks the run failed when the service rejects the key or is unreachable", async () => {
    const badKey = new MlrReviewClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "nope" });
    const rejected = await start(reviewDoc, badKey);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, "MLR_REVIEW_FAILED");
    assert.match(rejected.message, /rejected the API key/);
    assert.equal((await latestAiReviewRun(tdb, reviewDoc))?.status, "failed");

    const down = await start(reviewDoc, new MlrReviewClient({ baseUrl: "http://127.0.0.1:1", apiKey: API_KEY }));
    assert.ok(!down.ok);
    assert.equal(down.http, 502);
  });
});

describe("refreshAiReviewRun", () => {
  it("tracks progress while the review runs", async () => {
    assert.ok((await start(reviewDoc)).ok);
    fake.status = { status: "running", progress_done: 12, progress_total: 57, error: null };
    const run = await refreshAiReviewRun(tdb, (await latestAiReviewRun(tdb, reviewDoc))!, client);
    assert.deepEqual([run.status, run.progress_done, run.progress_total], ["running", 12, 57]);
  });

  it("on completion stores the report and writes AI verdicts without touching the reviewer's status", async () => {
    // A reviewer already passed item 2.
    await tdb.run(
      `INSERT INTO mlr_check_results (document_id, checklist_item_id, status, checked_by, checked_at, notes)
       VALUES (?, ?, 'pass', ?, now(), 'looked fine')`,
      [reviewDoc, itemId[2], fx.users.admin],
    );
    assert.ok((await start(reviewDoc)).ok);
    fake.status = { status: "completed", progress_done: 57, progress_total: 57, error: null };
    fake.report = {
      overall_status: "FAIL",
      summary: { total: 3 },
      checks: [
        { check_id: "medical.a", checklist_results: [
          { checklist_id: 1, requirement: "Item 1", status: "PASS", reason: "Matches the PI.", supporting_evidence: ["PI 4.1: adults"] },
          { checklist_id: 2, status: "NEEDS_REVIEW", reason: "Unclear." },
          { checklist_id: 999, status: "FAIL", reason: "Not in this tenant's checklist." },
        ] },
        { check_id: "medical.b", checklist_results: [
          { checklist_id: 2, status: "FAIL", reason: "Implies use in children.", recommendation: "Remove the paediatric image." },
          { checklist_id: 3, status: "NOT_APPLICABLE", reason: "No graphs." },
        ] },
      ],
    };

    const run = await refreshAiReviewRun(tdb, (await latestAiReviewRun(tdb, reviewDoc))!, client);
    assert.equal(run.status, "completed");
    assert.equal(run.overall_status, "FAIL");
    assert.equal(run.items_suggested, 3);

    const rows = await tdb.all<{ checklist_item_id: number; status: string; notes: string | null; ai_status: string; ai_suggestion: string; ai_evidence: { recommendation: string | null; supporting_evidence: unknown[] } }>(
      "SELECT checklist_item_id, status, notes, ai_status, ai_suggestion, ai_evidence FROM mlr_check_results WHERE document_id = ? ORDER BY checklist_item_id",
      [reviewDoc],
    );
    const byItem = new Map(rows.map((r) => [r.checklist_item_id, r]));
    assert.equal(byItem.get(itemId[1])!.ai_status, "pass");
    assert.deepEqual(byItem.get(itemId[1])!.ai_evidence.supporting_evidence, ["PI 4.1: adults"]);
    // The more severe verdict wins; the reviewer's own status and notes stay.
    const two = byItem.get(itemId[2])!;
    assert.deepEqual([two.ai_status, two.status, two.notes], ["fail", "pass", "looked fine"]);
    assert.match(two.ai_suggestion, /^Fail\. Implies use in children\. Recommendation: Remove the paediatric image\./);
    assert.equal(byItem.get(itemId[3])!.ai_status, "na");
    assert.equal(byItem.get(itemId[3])!.status, "not_checked");

    const stored = await tdb.get<{ report: { overall_status: string } }>("SELECT report FROM mlr_ai_review_runs WHERE id = ?", [run.id]);
    assert.equal(stored?.report.overall_status, "FAIL");
  });

  it("records a failed review with the service's message", async () => {
    assert.ok((await start(reviewDoc)).ok);
    fake.status = { status: "failed", progress_done: 3, progress_total: 57, error: "The review could not be completed." };
    const run = await refreshAiReviewRun(tdb, (await latestAiReviewRun(tdb, reviewDoc))!, client);
    assert.deepEqual([run.status, run.error], ["failed", "The review could not be completed."]);
  });

  it("fails the run when the service no longer knows it, but waits out a network blip", async () => {
    assert.ok((await start(reviewDoc)).ok);
    const queued = (await latestAiReviewRun(tdb, reviewDoc))!;
    const blip = await refreshAiReviewRun(tdb, queued, new MlrReviewClient({ baseUrl: "http://127.0.0.1:1", apiKey: API_KEY }));
    assert.equal(blip.status, "queued");

    fake.missing = true;
    const gone = await refreshAiReviewRun(tdb, queued, client);
    assert.equal(gone.status, "failed");
  });

  it("leaves a finished run alone", async () => {
    assert.ok((await start(reviewDoc)).ok);
    await finishRuns();
    const done = (await latestAiReviewRun(tdb, reviewDoc))!;
    assert.equal(done.status, "completed");
    fake.status = { status: "running", progress_done: 1, progress_total: 2, error: null };
    assert.equal((await refreshAiReviewRun(tdb, done, client)).status, "completed");
  });
});

describe("checklistVerdicts", () => {
  it("skips unknown statuses and malformed ids", () => {
    const v = checklistVerdicts({ checks: [{ checklist_results: [
      { checklist_id: 1, status: "MAYBE" },
      { checklist_id: Number.NaN, status: "PASS" },
      { checklist_id: 4, status: "pass" },
    ] }] });
    assert.deepEqual([...v.keys()], [4]);
  });
});
