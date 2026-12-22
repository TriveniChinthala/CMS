import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/step-14";
fs.mkdirSync(OUT, { recursive: true });

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  // Login
  await page.goto(`${BASE}/login`);
  await page.fill('input[placeholder*="hetero" i]', "hetero");
  await page.fill('input[type="email"]', "admin@hetero.com");
  await page.fill('input[type="password"]', "demo123");
  await Promise.all([
    page.waitForURL(/\/app/),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForLoadState("networkidle");

  async function shot(file: string, url: string) {
    await page.goto(`${BASE}${url}`);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/${file}`, fullPage: false });
    console.log(`✓ ${file}`);
  }

  await shot("b_documents_list.jpg", "/app/documents");
  await shot("c_het_0001_detail.jpg", "/app/documents/1");
  await shot("d_users_admin.jpg", "/app/admin/users");
  await shot("e_claims_list.jpg", "/app/admin/claims");
  await shot("f_solution_template.jpg", "/app/admin/solution-template");

  // expand the "with data" mode
  await page.locator("button[role='combobox']").first().click();
  await page.waitForTimeout(300);
  await page.locator("text=Structure + reference data").click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/g_solution_template_with_data.jpg` });
  console.log("✓ g_solution_template_with_data.jpg");

  await shot("h_dashboard.jpg", "/app");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
