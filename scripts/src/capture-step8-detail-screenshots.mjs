import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = "http://localhost:80";
const OUT = resolve(process.cwd(), "screenshots/step8");
mkdirSync(OUT, { recursive: true });

const shot = async (loc, name) => {
  const path = `${OUT}/${name}.png`;
  await loc.screenshot({ path });
  console.log("  saved", path);
};
const shotPage = async (page, name) => {
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path, fullPage: false });
  console.log("  saved", path);
};

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  console.log("→ login");
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.getByLabel("Organisation Slug").fill("hetero");
  await page.getByLabel("Email").fill("admin@hetero.com");
  await page.getByLabel("Password").fill("demo123");
  await Promise.all([
    page.waitForURL(/\/app/),
    page.getByRole("button", { name: "Sign In" }).click(),
  ]);

  console.log("→ Designer page");
  await page.goto(`${BASE}/app/admin/lifecycles/1`, { waitUntil: "networkidle" });
  const canvas = page.locator('[data-testid="designer-canvas"]');
  await canvas.waitFor();
  await page.waitForTimeout(1200);

  // (1) Full Designer canvas — element shot of the canvas itself, no chrome
  console.log("→ 1. Designer canvas (zoomed via fit-to-view)");
  // Click the "fit view" reactflow control bottom-left
  await page.locator('.react-flow__controls-fitview').click();
  await page.waitForTimeout(400);
  await shot(canvas, "1_designer_canvas");

  // (2) Legend strip — locator-shot the legend row
  console.log("→ 2. Legend row");
  // legend is the inline flex row after the canvas; find by text "Edges:"
  const legend = page.locator('div').filter({ hasText: /^Edges:forward.*send_back.*withdraw.*re_open.*escalate/ }).first();
  await legend.waitFor();
  await shot(legend, "2_legend");

  // (3) Connect-mode banner
  console.log("→ 3. Connect-mode banner");
  await page.locator('[data-testid="designer-add-transition"]').click();
  await page.waitForTimeout(250);
  await shotPage(page, "3_connect_mode_pick_from");
  // Pick source — click Job Intake node
  await page.locator('[data-testid="designer-node-job-intake"]').click();
  await page.waitForTimeout(250);
  await shotPage(page, "3b_connect_mode_pick_to");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);

  // (4) Tooltip on Final Approval flag — Radix has a ~700ms hover delay
  console.log("→ 4. Tooltip hover on Final Approval flag");
  await page.locator('.react-flow__controls-fitview').click();
  await page.waitForTimeout(400);
  // Move away first, then hover the requires_esignature flag on Final Approval
  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  const flag = page.locator('[data-testid="designer-node-final-approval-flag-requires_esignature"]');
  await flag.waitFor();
  await flag.hover();
  // Radix Tooltip default open delay = 700ms; wait long enough to clear it.
  await page.waitForTimeout(1500);
  // Verify a tooltip popped — there should be a [role=tooltip] in the DOM
  const tipCount = await page.locator('[role="tooltip"]:visible').count();
  console.log("   visible tooltips after esig hover:", tipCount);
  await shotPage(page, "4_tooltip_esignature");

  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  const flag2 = page.locator('[data-testid="designer-node-final-approval-flag-issues_approval_code"]');
  await flag2.hover();
  await page.waitForTimeout(1500);
  const tipCount2 = await page.locator('[role="tooltip"]:visible').count();
  console.log("   visible tooltips after approval-code hover:", tipCount2);
  await shotPage(page, "4b_tooltip_approval_code");

  console.log("→ done");
} finally {
  await browser.close();
}
