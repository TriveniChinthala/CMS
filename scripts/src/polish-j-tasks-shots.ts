import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/polish-j";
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

  // (a) Empty state — admin
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await login(page, "admin@hetero.com", "demo123");
    await page.goto(`${BASE}/app/tasks`);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${OUT}/a_empty_state_admin.jpg` });
    console.log("\u2713 a_empty_state_admin.jpg");
    await ctx.close();
  }

  // (b) Multi-task — sai
  // (c) Close-up of first 2 cards — sai (cropped via clip)
  // (d) Click-through to document detail — sai
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await login(page, "saikiran.m@hetero.com", "test1234");
    await page.goto(`${BASE}/app/tasks`);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/b_multi_task_saikiran.jpg` });
    console.log("\u2713 b_multi_task_saikiran.jpg");

    // Close-up — capture the first card region
    await page.screenshot({
      path: `${OUT}/c_card_detail.jpg`,
      clip: { x: 260, y: 180, width: 1180, height: 380 },
    });
    console.log("\u2713 c_card_detail.jpg");

    // Click first task card → document detail
    await page.locator("button:has-text('HET-')").first().click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/d_clickthrough_doc_detail.jpg` });
    console.log("\u2713 d_clickthrough_doc_detail.jpg");
    await ctx.close();
  }

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
