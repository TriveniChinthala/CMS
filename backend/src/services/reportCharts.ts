import { createCanvas } from "@napi-rs/canvas";
import { Chart as ChartJS, registerables } from "chart.js";

// chartjs-node-canvas (the previous renderer here) wraps `canvas`, a
// node-gyp/prebuild-install native module that resolves its binary via a
// separate download step at install time. That step silently produced no
// binary on the actual deploy target (crash-looped the whole backend on
// boot — `Cannot find module '../build/Release/canvas.node'`), even though
// the equivalent dev-machine install appeared to work. `@napi-rs/canvas`
// ships its native binary as an ordinary per-platform npm optionalDependency
// (the same distribution model `sharp` already uses reliably in this repo),
// resolved by pnpm/npm from the registry like any other package — no
// separate download step, no onlyBuiltDependencies entry needed.
ChartJS.register(...registerables);

const WIDTH = 520;
const HEIGHT = 260;

// Shared palette — kept visually close to the frontend's recharts colors
// (indigo primary) so the PDF and the dashboard read as the same report.
const DONUT_COLORS = [
  "#4f46e5", "#0891b2", "#16a34a", "#ca8a04",
  "#dc2626", "#7c3aed", "#db2777", "#0d9488",
];

// @napi-rs/canvas's CanvasRenderingContext2D implements the same surface
// chart.js needs; casting is required only because chart.js's own types
// expect the DOM's CanvasRenderingContext2D (not available in this
// backend's tsconfig lib list), not this native implementation.
function renderChart(config: unknown): Buffer {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext("2d");
  const chart = new ChartJS(ctx as never, config as never);
  const buf = canvas.toBuffer("image/png");
  chart.destroy();
  return buf;
}

export async function renderBarChartPng(
  labels: string[],
  data: number[],
  datasetLabel: string,
): Promise<Buffer> {
  return renderChart({
    type: "bar",
    data: {
      labels: labels.length > 0 ? labels : ["No data"],
      datasets: [{
        label: datasetLabel,
        data: data.length > 0 ? data : [0],
        backgroundColor: "#4f46e5",
      }],
    },
    options: {
      responsive: false,
      animation: false,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
    },
  });
}

export async function renderDonutChartPng(
  labels: string[],
  data: number[],
): Promise<Buffer> {
  return renderChart({
    type: "doughnut",
    data: {
      labels: labels.length > 0 ? labels : ["No data"],
      datasets: [{
        data: data.length > 0 ? data : [1],
        backgroundColor: (labels.length > 0 ? labels : ["No data"]).map(
          (_, i) => DONUT_COLORS[i % DONUT_COLORS.length],
        ),
      }],
    },
    options: {
      responsive: false,
      animation: false,
      plugins: { legend: { position: "right" as const } },
    },
  });
}
