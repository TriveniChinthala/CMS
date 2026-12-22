import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/step-20";
fs.mkdirSync(OUT, { recursive: true });

async function login(page: import("playwright").Page, email: string, pw: string) {
  await page.goto(`${BASE}/login`);
  await page.fill('input[placeholder*="hetero" i]', "hetero");
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', pw);
  await Promise.all([
    page.waitForURL(/\/app/),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(800);
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await ctx.newPage();
  await login(page, "admin@hetero.com", "demo123");

  // (a) Documents list — Metadata column + 2-row filters
  await page.goto(`${BASE}/app/documents`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/a_documents_list_metadata.jpg`, fullPage: false });
  console.log("\u2713 a_documents_list_metadata.jpg");

  // (b) Detail Details tab — 3 new fields rendered
  // Use the EmpaSure Vietnam doc — known to have 2 indications + hcp + vi-VN.
  await page.locator('a:has-text("HET-2026-0004"), button:has-text("HET-2026-0004"), tr:has-text("HET-2026-0004")').first().click();
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(500);
  await page.locator('button:has-text("Details")').first().click().catch(() => {});
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/b_detail_details_tab.jpg`, fullPage: false });
  console.log("\u2713 b_detail_details_tab.jpg");

  // (c) New document wizard — indication picker (molecule-filtered)
  await page.goto(`${BASE}/app/documents/new`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(500);
  // Fill title
  await page.fill('input[placeholder*="title" i]', "Step 20 — indication picker demo");
  // Pick molecule = Empagliflozin so indication picker narrows
  // Brand select might appear first; click the Molecule select trigger by label.
  const molSelect = page.locator('label:has-text("Molecule") + button, button:has(span:text("Select…"))').first();
  void molSelect;
  // Simpler: click each shadcn trigger in order and pick the first option.
  // Click on the Molecule trigger
  const triggers = page.locator('button[role="combobox"]');
  const tCount = await triggers.count();
  // Try the second trigger (index 1) — typically molecule based on field order
  for (let i = 0; i < Math.min(tCount, 3); i++) {
    const t = triggers.nth(i);
    const labelText = await t.evaluate((el) => {
      const lbl = el.closest('div')?.querySelector('label');
      return lbl?.textContent ?? '';
    }).catch(() => '');
    if (/molecule/i.test(labelText)) {
      await t.click();
      await page.waitForTimeout(300);
      await page.locator('[role="option"]:has-text("Empagliflozin")').first().click().catch(() => {});
      await page.waitForTimeout(400);
      break;
    }
  }
  // Scroll so the indication picker is in view
  const indLabel = page.locator('label:has-text("Indication / Disease")').first();
  await indLabel.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/c_new_wizard_indication_picker.jpg`, fullPage: false });
  console.log("\u2713 c_new_wizard_indication_picker.jpg");

  await ctx.close();
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
