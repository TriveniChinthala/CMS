import type { Content } from "pdfmake/interfaces";
import { renderBarChartPng, renderDonutChartPng } from "./reportCharts.js";
import {
  TOP_N, chartSection, dataTable, infoBox, png, renderReportPdf, statCard, statCardRow,
} from "./reportPdf.js";

export interface AdoptionReportData {
  generated_at: string;
  period_start: string;
  period_end: string;
  total_users: number;
  active_users_in_period: number;
  new_users_in_period: number;
  dau: number;
  wau: number;
  mau: number;
  login_success_count: number;
  login_failure_count: number;
  login_trend: Array<{ date: string; count: number }>;
  feature_usage: Array<{ action: string; count: number }>;
  support_tickets: Array<{ issue_type: string; count: number }>;
  error_summary: Array<{ severity: string; count: number }>;
  storage?: { total_bytes: number; total_objects: number } | null;
}

function humanBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

export async function buildAdoptionReportPdf(
  tenantName: string,
  data: AdoptionReportData,
): Promise<Uint8Array> {
  const images: Record<string, string> = {};

  const hasLogins = data.login_trend.length > 0;
  if (hasLogins) {
    const recent = data.login_trend.slice(-TOP_N);
    images.chart_logins = png(await renderBarChartPng(recent.map((r) => r.date.slice(5)), recent.map((r) => r.count), "Logins"));
  }
  const topFeatures = data.feature_usage.slice(0, TOP_N);
  if (topFeatures.length > 0) {
    images.chart_features = png(await renderBarChartPng(topFeatures.map((f) => f.action), topFeatures.map((f) => f.count), "Uses"));
  }
  const topSupport = data.support_tickets.slice(0, TOP_N);
  if (topSupport.length > 0) {
    images.chart_support = png(await renderDonutChartPng(topSupport.map((t) => t.issue_type), topSupport.map((t) => t.count)));
  }
  const topErrors = data.error_summary.slice(0, TOP_N);
  if (topErrors.length > 0) {
    images.chart_errors = png(await renderDonutChartPng(topErrors.map((e) => e.severity), topErrors.map((e) => e.count)));
  }
  const generatedAt = new Date(data.generated_at);
  const periodStart = new Date(data.period_start);
  const periodEnd = new Date(data.period_end);
  const fmtDate = (d: Date) => d.toISOString().slice(0, 10);
  // Section headings show the actual requested period, not a hardcoded
  // "30 days" — this report's whole point is that period is now selectable.
  const periodDays = Math.round((periodEnd.getTime() - periodStart.getTime()) / (24 * 60 * 60 * 1000)) + 1;
  const periodLabel =
    periodDays === 7 || periodDays === 30 || periodDays === 90
      ? `last ${periodDays} days`
      : `${fmtDate(periodStart)} to ${fmtDate(periodEnd)}`;

  const stickinessPct = data.mau > 0 ? Math.round((data.dau / data.mau) * 100) : 0;
  const loginAttempts = data.login_success_count + data.login_failure_count;
  const loginFailurePct = loginAttempts > 0 ? Math.round((data.login_failure_count / loginAttempts) * 100) : 0;

  const content: Content[] = [
    // ---- Cover block ----
    {
      stack: [
        { text: "Adoption & Usage Report", style: "h1" },
        { text: tenantName, style: "h1Sub" },
      ],
      margin: [0, 0, 0, 12],
    },
    infoBox(
      [
        `Reporting period: ${fmtDate(periodStart)} to ${fmtDate(periodEnd)}`,
        `Generated: ${generatedAt.toISOString().replace("T", " ").slice(0, 19)} UTC`,
      ],
      "Methodology: all figures below are computed live, directly from activity recorded during the reporting period above. Only users who signed in are counted as active.",
    ),

    // ---- Users ----
    { text: "Users", style: "h2" },
    {
      stack: [
        statCardRow([
          statCard("Total users (enabled)", data.total_users),
          statCard(`Active users (${periodLabel})`, data.active_users_in_period),
          statCard("New users in period", data.new_users_in_period),
          statCard("Stickiness (DAU/MAU)", `${stickinessPct}%`),
        ]),
        { text: "", margin: [0, 4, 0, 0] },
        statCardRow([
          statCard("Daily active (DAU)", data.dau),
          statCard("Weekly active (WAU)", data.wau),
          statCard("Monthly active (MAU)", data.mau),
          statCard("Login failure rate", `${loginFailurePct}% (${data.login_failure_count}/${loginAttempts})`),
        ]),
      ],
      margin: [0, 0, 0, 20],
    },

    ...(data.storage
      ? [
          { text: "Storage", style: "h2" } as Content,
          {
            stack: [
              statCardRow([
                statCard("Total storage", humanBytes(data.storage.total_bytes)),
                statCard("Objects", data.storage.total_objects),
              ]),
            ],
            margin: [0, 0, 0, 20],
          } as Content,
        ]
      : []),

    // ---- Charts ----
    chartSection(
      `Daily logins (${periodLabel})`,
      hasLogins ? "chart_logins" : null,
      hasLogins ? dataTable(["Date", "Logins"], data.login_trend.slice(-TOP_N).map((r) => [r.date, r.count])) : null,
      "No recorded activity.",
    ),
    chartSection(
      `Feature usage (${periodLabel})`,
      topFeatures.length > 0 ? "chart_features" : null,
      topFeatures.length > 0 ? dataTable(["Feature", "Uses"], topFeatures.map((f) => [f.action, f.count])) : null,
      "No recorded activity.",
    ),
    chartSection(
      `Support requests (${periodLabel})`,
      topSupport.length > 0 ? "chart_support" : null,
      topSupport.length > 0 ? dataTable(["Type", "Count"], topSupport.map((t) => [t.issue_type, t.count])) : null,
      "No support requests.",
    ),
    chartSection(
      `Application errors (${periodLabel})`,
      topErrors.length > 0 ? "chart_errors" : null,
      topErrors.length > 0 ? dataTable(["Severity", "Count"], topErrors.map((e) => [e.severity, e.count])) : null,
      "No recorded errors.",
    ),
  ];

  return renderReportPdf("Adoption & Usage Report", tenantName, images, content);
}
