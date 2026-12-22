import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/step-14";
fs.mkdirSync(OUT, { recursive: true });

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();

  await page.goto(`${BASE}/login`);
  await page.fill('input[placeholder*="hetero" i]', "hetero");
  await page.fill('input[type="email"]', "admin@hetero.com");
  await page.fill('input[type="password"]', "demo123");
  await Promise.all([page.waitForURL(/\/app/), page.click('button[type="submit"]')]);
  await page.waitForLoadState("networkidle");

  // i) History tab on HET-2026-0001 — show full Dec→Feb timeline
  await page.goto(`${BASE}/app/documents/1`);
  // Wait for document content to render (header/tabs) — networkidle alone races React Query.
  await page.waitForSelector('[role="tab"]', { timeout: 15000 });
  await page.waitForTimeout(800);

  const historyTab = page.locator('[role="tab"]', { hasText: /history/i }).first();
  await historyTab.click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/i_het_0001_history.jpg`, fullPage: true });
  console.log("✓ i_het_0001_history.jpg");

  // ii) eSignatures tab — target by exact text, expand the per-signature
  // Details collapsible (NOT the Details tab) by clicking the row that
  // contains "Details" *inside* the eSignatures tab panel.
  await page.locator('[role="tab"]:has-text("eSignatures")').first().click();
  await page.waitForTimeout(1500);
  const sigDetails = page.locator('[role="tabpanel"] button:has-text("Details")').first();
  if (await sigDetails.count()) {
    try { await sigDetails.click({ timeout: 1500 }); await page.waitForTimeout(500); } catch { /* ignore */ }
  }
  await page.screenshot({ path: `${OUT}/j_het_0001_esignatures.jpg`, fullPage: true });
  console.log("✓ j_het_0001_esignatures.jpg");

  // iii) Watermarked PNG — open the asset file URL directly. The in-app
  // Asset Preview Modal trigger is flaky against the table row order; the
  // direct file URL is the canonical proof that the regenerated watermark
  // shows the new MED-EMP-MMR-Q1-26-0001 footer + Issued 2026-02-21.
  await page.goto(`${BASE}/api/assets/9/file`);
  await page.waitForLoadState("load").catch(() => {});
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${OUT}/k_het_0001_watermarked_preview.jpg`, fullPage: false });
  console.log("✓ k_het_0001_watermarked_preview.jpg");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
