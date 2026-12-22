import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { buildWorkflowInsightsPdf, type WorkflowInsightsData } from "../src/services/workflowInsightsPdf.js";
import { pdfText } from "./helpers/pdfText.js";

const SAMPLE: WorkflowInsightsData = {
  generated_at: "2026-09-30T06:00:00.000Z",
  filters_applied: 0,
  show_disabled: false,
  asset_status_counts: { total: 57, in_review: 12, approved: 31, published: 9, withdrawn: 3, disabled: 2 },
  avg_mlr_cycle_days: 14.5,
  assets_by_therapy_area: [{ name: "Diabetes", document_count: 21 }, { name: "Cardiology", document_count: 8 }],
  assets_by_stage: [{ stage_name: "Medical Review", document_count: 7 }, { stage_name: "Approved", document_count: 31 }],
  workflow_health: { total_in_flow: 19, total_overdue: 4, avg_cycle_days: 11.2 },
  sla_compliance: { total_evaluated: 19, total_within_sla: 15, total_overdue: 4, percentage: 78.9, recovered_last_7_days: 2 },
  throughput_by_month: [{ label: "Aug 2026", approved_count: 6 }, { label: "Sep 2026", approved_count: 9 }],
  stage_bottlenecks: [{ stage_name: "Legal Review", lifecycle_name: "Promo MLR", sla_days: 5, avg_days_in_stage: 9.5, docs_in_stage: 3 }],
  expiring_soon: [
    { document_number: "HET-2026-0042", title: "Empazox-L HCP email", brand_name: "Empazox-L", days_until_expiry: 12 },
    { document_number: "HET-2026-0007", title: "Old leave-behind", brand_name: null, days_until_expiry: -3 },
  ],
  content_coverage_by_indication: [{ indication_label: "Type 2 diabetes", molecule_name: "Empagliflozin", document_count: 11 }],
  documents_by_workflow: [{
    lifecycle_name: "Promo MLR", lifecycle_version: 2, total: 38,
    stages: [{ stage_name: "Medical Review", document_count: 7 }, { stage_name: "Approved", document_count: 31 }],
  }],
};

const EMPTY: WorkflowInsightsData = {
  ...SAMPLE,
  asset_status_counts: { total: 0, in_review: 0, approved: 0, published: 0, withdrawn: 0, disabled: 0 },
  avg_mlr_cycle_days: 0,
  assets_by_therapy_area: [],
  assets_by_stage: [],
  workflow_health: { total_in_flow: 0, total_overdue: 0, avg_cycle_days: 0 },
  sla_compliance: { total_evaluated: 0, total_within_sla: 0, total_overdue: 0, percentage: 0, recovered_last_7_days: 0 },
  throughput_by_month: [],
  stage_bottlenecks: [],
  expiring_soon: [],
  content_coverage_by_indication: [],
  documents_by_workflow: [],
};

describe("buildWorkflowInsightsPdf", () => {
  it("renders a valid PDF carrying every section of the Workflow tab", async () => {
    const bytes = await buildWorkflowInsightsPdf("Hetero Pharma", SAMPLE);
    assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 1);

    const text = await pdfText(bytes);
    for (const heading of [
      "Workflow Insights Report", "Hetero Pharma", "Asset Status Overview", "Workflow Health & SLA Compliance",
      "Assets by Therapy Area", "Assets by Stage", "Documents Approved - Last 12 Months", "Stage Bottlenecks",
      "Approval Expiring - Next 90 Days", "Content Coverage by Indication", "Documents by Workflow: Promo MLR v2 (38 docs)",
    ]) {
      assert.ok(text.includes(heading), `missing section: ${heading}`);
    }
  });

  // The text extractor drops the gap between some adjacent items
  // ("Published9Withdrawn3"), hence \s* rather than \s+ between cells.
  it("prints the real numbers, not placeholders", async () => {
    const text = await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", SAMPLE));
    assert.match(text, /Total\s*57/);
    assert.match(text, /Published\s*9\s*Withdrawn\s*3/);
    assert.match(text, /Avg MLR cycle\s*14\.5 days/);
    assert.match(text, /On time \(current\)\s*79%/);
    assert.match(text, /Legal Review\s*Promo MLR\s*3\s*9\.5\s*5/);
    assert.match(text, /HET-2026-0042\s*Empazox-L HCP email\s*Empazox-L\s*in 12d/);
    assert.match(text, /Expired 3d ago/);
    assert.match(text, /Type\s*2\s*diabetes\s*Empagliflozin\s*11/);
  });

  it("shows the Disabled count only to a tenant admin, as the screen does", async () => {
    const regular = await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", SAMPLE));
    assert.doesNotMatch(regular, /Disabled/);
    const admin = await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", { ...SAMPLE, show_disabled: true }));
    assert.match(admin, /Disabled\s*2/);
  });

  it("never strands a section heading or table header at the bottom of a page", async () => {
    const pages = (await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", SAMPLE))).split("\n");
    for (const page of pages) {
      const body = page.replace(/SciagenCMS.*$/, "").trim();
      assert.doesNotMatch(body, /(Stage\s*Documents|\(\d+ docs\))$/, `page ends on an orphaned heading: ...${body.slice(-80)}`);
    }
  });

  it("says when the download reflects filters", async () => {
    assert.match(await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", SAMPLE)), /Filters: none/);
    assert.match(
      await pdfText(await buildWorkflowInsightsPdf("Hetero Pharma", { ...SAMPLE, filters_applied: 2 })),
      /Filters: 2 applied/,
    );
  });

  it("still renders for a tenant with no data yet, with the empty-state wording", async () => {
    const bytes = await buildWorkflowInsightsPdf("Empty Tenant", EMPTY);
    assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 1);
    const text = await pdfText(bytes);
    assert.match(text, /no documents in stages with SLA tracking/);
    assert.match(text, /No approvals expiring in the next 90 days/);
    assert.doesNotMatch(text, /Documents by Workflow/);
  });
});
