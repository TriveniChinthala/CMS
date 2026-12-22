import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/full-cms";
fs.mkdirSync(OUT, { recursive: true });

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  const page = await ctx.newPage();

  await page.goto(`${BASE}/login`);
  await page.fill('input[placeholder*="hetero" i]', "hetero");
  await page.fill('input[type="email"]', "admin@hetero.com");
  await page.fill('input[type="password"]', "demo123");
  await Promise.all([page.waitForURL(/\/app/), page.click('button[type="submit"]')]);
  await page.waitForLoadState("networkidle");

  // a) Documents list (should show all 12 standard + 5 Full CMS docs)
  await page.goto(`${BASE}/app/documents`);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/a_documents_list.jpg`, fullPage: true });
  console.log("✓ a_documents_list.jpg");

  // Resolve doc ids by document_number via the same session (raw string evaluate
  // — tsx's compiled helpers break page.evaluate with arrow functions).
  const ids = await page.evaluate(`(async () => {
    const r = await fetch("/api/documents?q=HET-2026-001&per_page=200", { credentials: "include" });
    const list = (await r.json()).documents;
    return {
      d15: (list.find(d => d.document_number === "HET-2026-0015") || {}).id,
      d17: (list.find(d => d.document_number === "HET-2026-0017") || {}).id,
    };
  })()`) as { d15?: number; d17?: number };
  if (!ids.d15 || !ids.d17) throw new Error(`docs not found: ${JSON.stringify(ids)}`);

  // b) HET-2026-0015 detail — stepper with stages 1–7 visited (incl. designer loop)
  await page.goto(`${BASE}/app/documents/${ids.d15}`);
  await page.waitForSelector('[role="tab"]', { timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/b_0015_stepper.jpg`, fullPage: true });
  console.log("✓ b_0015_stepper.jpg");

  // c) HET-2026-0017 detail — approval code banner + stage 10 current
  await page.goto(`${BASE}/app/documents/${ids.d17}`);
  await page.waitForSelector('[role="tab"]', { timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/c_0017_approved.jpg`, fullPage: true });
  console.log("✓ c_0017_approved.jpg");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
