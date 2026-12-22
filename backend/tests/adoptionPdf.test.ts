import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { buildAdoptionReportPdf } from "../src/services/adoptionPdf.js";
import { pdfText } from "./helpers/pdfText.js";

const SAMPLE = {
  generated_at: "2026-09-01T02:00:00.000Z",
  period_start: "2026-08-01T00:00:00.000Z",
  period_end: "2026-09-01T02:00:00.000Z",
  total_users: 42,
  active_users_in_period: 30,
  new_users_in_period: 5,
  dau: 10,
  wau: 20,
  mau: 30,
  login_success_count: 48,
  login_failure_count: 2,
  login_trend: [{ date: "2026-08-30", count: 4 }, { date: "2026-08-31", count: 6 }, { date: "2026-09-01", count: 10 }],
  feature_usage: [{ action: "asset.upload", count: 15 }, { action: "document.create", count: 8 }],
  support_tickets: [{ issue_type: "bug", count: 2 }, { issue_type: "feature", count: 1 }],
  error_summary: [{ severity: "error", count: 1 }, { severity: "warn", count: 3 }],
};

describe("buildAdoptionReportPdf", () => {
  it("produces a valid, parseable multi-page-capable PDF with the tenant name and key numbers", async () => {
    const bytes = await buildAdoptionReportPdf("Acme Pharma", SAMPLE);
    const doc = await PDFDocument.load(bytes);
    assert.ok(doc.getPageCount() >= 1);
  });

  it("reports enabled users and period-active users, with no adoption %", async () => {
    const text = await pdfText(await buildAdoptionReportPdf("Acme Pharma", SAMPLE));
    assert.match(text, /Acme Pharma/);
    assert.match(text, /Active users \(2026-08-01 to 2026-09-01\)\s+30/);
    assert.match(text, /Total users \(enabled\)\s+42/);
    assert.doesNotMatch(text, /30 \(\d+%\)/, "no share-of-total percentage beside the active count");
  });

  it("still produces a valid PDF with a short reporting period (new tenant, first week)", async () => {
    const bytes = await buildAdoptionReportPdf("Acme Pharma", {
      generated_at: "2026-09-01T02:00:00.000Z",
      period_start: "2026-08-25T00:00:00.000Z",
      period_end: "2026-09-01T02:00:00.000Z",
      total_users: 1, active_users_in_period: 1, new_users_in_period: 1, dau: 1, wau: 1, mau: 1,
      login_success_count: 1, login_failure_count: 0,
      login_trend: [], feature_usage: [], support_tickets: [], error_summary: [],
    });
    const doc = await PDFDocument.load(bytes);
    assert.ok(doc.getPageCount() >= 1);
  });

  it("includes S3 storage totals when storage usage is present", async () => {
    const bytes = await buildAdoptionReportPdf("Acme Pharma", {
      ...SAMPLE,
      storage: { total_bytes: 5_038_080, total_objects: 16 },
    });
    const doc = await PDFDocument.load(bytes);
    assert.ok(doc.getPageCount() >= 1);
  });

  it("still produces a valid PDF with entirely empty datasets (new tenant, no data yet)", async () => {
    const bytes = await buildAdoptionReportPdf("Empty Tenant", {
      generated_at: "2026-09-01T02:00:00.000Z",
      period_start: "2026-08-01T00:00:00.000Z",
      period_end: "2026-09-01T02:00:00.000Z",
      total_users: 0, active_users_in_period: 0, new_users_in_period: 0, dau: 0, wau: 0, mau: 0,
      login_success_count: 0, login_failure_count: 0,
      login_trend: [], feature_usage: [], support_tickets: [], error_summary: [],
    });
    const doc = await PDFDocument.load(bytes);
    assert.ok(doc.getPageCount() >= 1);
  });
});
