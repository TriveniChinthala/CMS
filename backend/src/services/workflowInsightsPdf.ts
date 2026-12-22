import type { Content } from "pdfmake/interfaces";
import { renderBarChartPng } from "./reportCharts.js";
import {
  TOP_N, chartSection, dataTable, infoBox, png, renderReportPdf, statCard, statCardRow, tableSection,
} from "./reportPdf.js";

// The Insights "Workflow" tab (GET /api/insights/summary), as a PDF. Section
// order and wording follow frontend/src/pages/insights.tsx so the download
// reads like the screen it was taken from.
export interface WorkflowInsightsData {
  generated_at: string;
  filters_applied: number;
  /** Tenant admins see disabled documents in the counts; everyone else never does (CMS-87/235). */
  show_disabled: boolean;
  asset_status_counts: {
    total: number; in_review: number; approved: number; published: number; withdrawn: number; disabled: number;
  };
  avg_mlr_cycle_days: number;
  assets_by_therapy_area: Array<{ name: string; document_count: number }>;
  assets_by_stage: Array<{ stage_name: string; document_count: number }>;
  workflow_health: { total_in_flow: number; total_overdue: number; avg_cycle_days: number };
  sla_compliance: {
    total_evaluated: number; total_within_sla: number; total_overdue: number; percentage: number; recovered_last_7_days: number;
  };
  throughput_by_month: Array<{ label: string; approved_count: number }>;
  stage_bottlenecks: Array<{
    stage_name: string; lifecycle_name: string; sla_days: number | null; avg_days_in_stage: number; docs_in_stage: number;
  }>;
  expiring_soon: Array<{
    document_number: string; title: string; brand_name: string | null; days_until_expiry: number;
  }>;
  content_coverage_by_indication: Array<{ indication_label: string; molecule_name: string; document_count: number }>;
  documents_by_workflow: Array<{
    lifecycle_name: string; lifecycle_version: number; total: number;
    stages: Array<{ stage_name: string; document_count: number }>;
  }>;
}

export async function buildWorkflowInsightsPdf(
  tenantName: string,
  data: WorkflowInsightsData,
): Promise<Uint8Array> {
  const images: Record<string, string> = {};
  const byTherapy = data.assets_by_therapy_area.slice(0, TOP_N);
  if (byTherapy.length > 0) {
    images.chart_therapy = png(await renderBarChartPng(byTherapy.map((r) => r.name), byTherapy.map((r) => r.document_count), "Documents"));
  }
  const byStage = data.assets_by_stage.slice(0, TOP_N);
  if (byStage.length > 0) {
    images.chart_stage = png(await renderBarChartPng(byStage.map((r) => r.stage_name), byStage.map((r) => r.document_count), "Documents"));
  }
  const throughput = data.throughput_by_month;
  if (throughput.length > 0) {
    images.chart_throughput = png(await renderBarChartPng(throughput.map((m) => m.label.split(" ")[0]), throughput.map((m) => m.approved_count), "Approved"));
  }

  const s = data.asset_status_counts;
  const sla = data.sla_compliance;
  const generatedAt = new Date(data.generated_at).toISOString().replace("T", " ").slice(0, 19);

  const content: Content[] = [
    {
      stack: [
        { text: "Workflow Insights Report", style: "h1" },
        { text: tenantName, style: "h1Sub" },
      ],
      margin: [0, 0, 0, 12],
    },
    infoBox(
      [
        `Generated: ${generatedAt} UTC`,
        data.filters_applied > 0
          ? `Filters: ${data.filters_applied} applied (as set on the Workflow tab)`
          : "Filters: none",
      ],
      "Figures are computed live and cover only the documents you can access (brand, division and content-type scope), exactly as on the Workflow tab when this report was downloaded.",
    ),

    { text: "Asset Status Overview", style: "h2" },
    {
      stack: [
        statCardRow([
          statCard("Total", s.total),
          statCard("In review", s.in_review),
          statCard("Approved", s.approved),
          statCard("Published", s.published),
        ]),
        { text: "", margin: [0, 4, 0, 0] },
        statCardRow([
          statCard("Withdrawn", s.withdrawn),
          ...(data.show_disabled ? [statCard("Disabled", s.disabled)] : []),
          statCard("Avg MLR cycle", `${data.avg_mlr_cycle_days} days`),
        ]),
      ],
      margin: [0, 0, 0, 20],
    },

    { text: "Workflow Health & SLA Compliance", style: "h2" },
    {
      stack: [
        statCardRow([
          statCard("Docs in active workflow", data.workflow_health.total_in_flow),
          statCard("Overdue", data.workflow_health.total_overdue),
          statCard("Avg cycle (90d)", `${data.workflow_health.avg_cycle_days} days`),
        ]),
        { text: "", margin: [0, 4, 0, 0] },
        sla.total_evaluated === 0
          ? { text: "SLA compliance: no documents in stages with SLA tracking.", style: "body" }
          : statCardRow([
              statCard("On time (current)", `${Math.round(sla.percentage)}%`),
              statCard("Within SLA", sla.total_within_sla),
              statCard("Overdue", sla.total_overdue),
              statCard("Recovered (7 days)", sla.recovered_last_7_days),
            ]),
      ],
      margin: [0, 0, 0, 20],
    },

    chartSection(
      "Assets by Therapy Area",
      byTherapy.length > 0 ? "chart_therapy" : null,
      byTherapy.length > 0 ? dataTable(["Therapy area", "Documents"], byTherapy.map((r) => [r.name, r.document_count])) : null,
      "No therapy areas assigned.",
    ),
    chartSection(
      "Assets by Stage",
      byStage.length > 0 ? "chart_stage" : null,
      byStage.length > 0 ? dataTable(["Stage", "Documents"], byStage.map((r) => [r.stage_name, r.document_count])) : null,
      "No documents yet.",
    ),
    chartSection(
      "Documents Approved - Last 12 Months",
      throughput.length > 0 ? "chart_throughput" : null,
      throughput.length > 0 ? dataTable(["Month", "Approved"], throughput.map((m) => [m.label, m.approved_count])) : null,
      "No approvals recorded.",
    ),

    tableSection(
      "Stage Bottlenecks (top 5 by average time)",
      data.stage_bottlenecks.length > 0
        ? dataTable(
            ["Stage", "Workflow", "Docs", "Avg days", "SLA days"],
            data.stage_bottlenecks.map((b) => [b.stage_name, b.lifecycle_name, b.docs_in_stage, b.avg_days_in_stage, b.sla_days ?? "-"]),
            ["*", "*", "auto", "auto", "auto"],
          )
        : null,
      "No documents currently sitting in any non-terminal stage.",
    ),
    tableSection(
      "Approval Expiring - Next 90 Days",
      data.expiring_soon.length > 0
        ? dataTable(
            ["Document", "Title", "Brand", "Expires"],
            data.expiring_soon.map((e) => [
              e.document_number,
              e.title,
              e.brand_name ?? "-",
              e.days_until_expiry < 0 ? `Expired ${Math.abs(e.days_until_expiry)}d ago` : `in ${e.days_until_expiry}d`,
            ]),
            ["auto", "*", "auto", "auto"],
          )
        : null,
      "No approvals expiring in the next 90 days.",
    ),
    tableSection(
      "Content Coverage by Indication (approved documents)",
      data.content_coverage_by_indication.length > 0
        ? dataTable(
            ["Indication", "Molecule", "Documents"],
            data.content_coverage_by_indication.map((c) => [c.indication_label, c.molecule_name, c.document_count]),
            ["*", "*", "auto"],
          )
        : null,
      "Indications not yet populated on documents.",
    ),
    ...data.documents_by_workflow.map((wf) =>
      tableSection(
        `Documents by Workflow: ${wf.lifecycle_name} v${wf.lifecycle_version} (${wf.total} docs)`,
        dataTable(["Stage", "Documents"], wf.stages.map((st) => [st.stage_name, st.document_count])),
        "",
      ),
    ),
  ];

  return renderReportPdf("Workflow Insights Report", tenantName, images, content);
}
