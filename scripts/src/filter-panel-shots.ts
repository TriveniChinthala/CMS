import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd(), process.cwd().endsWith("/scripts") ? ".." : ".");
const OUT = path.join(ROOT, "screenshots/filter-panel");
fs.mkdirSync(OUT, { recursive: true });

const BASE = "http://localhost:80";

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  // Login as Wockhardt admin
  await page.goto(`${BASE}/login`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.fill('[data-testid="input-tenant-slug"]', "wockhardt");
  await page.waitForTimeout(800);
  await page.fill('input[type="email"]', "admin@wockhardt.com");
  await page.fill('input[type="password"]', "demo1234");
  await page.click('button[type="submit"]');
  await page.waitForURL("**/app**", { timeout: 15000 });

  // Documents page — desktop sidebar
  await page.goto(`${BASE}/app/documents`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/a_desktop_sidebar.jpg` });
  console.log("✓ a_desktop_sidebar.jpg");

  // Apply a stage filter via the sidebar to show chips + counts
  const stageTrigger = page.locator("aside").getByRole("combobox").first();
  await stageTrigger.click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/b_stage_dropdown_counts.jpg` });
  console.log("✓ b_stage_dropdown_counts.jpg");
  const opt = page.getByRole("option").nth(1);
  await opt.click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/c_chips_applied.jpg` });
  console.log("✓ c_chips_applied.jpg");

  // Narrow viewport — Filters button + sheet
  await page.setViewportSize({ width: 800, height: 900 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/d_narrow_filters_button.jpg` });
  console.log("✓ d_narrow_filters_button.jpg");
  await page.getByRole("button", { name: /Filters/ }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/e_mobile_sheet.jpg` });
  console.log("✓ e_mobile_sheet.jpg");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
