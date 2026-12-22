import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/step-15";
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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await login(page, "admin@hetero.com", "demo123");

  // (a) Email Log list
  await page.goto(`${BASE}/app/admin/email-log`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/a_email_log_list.jpg`, fullPage: false });
  console.log("\u2713 a_email_log_list.jpg");

  // (b) Forward email preview
  const forwardRow = page.locator("tr", { hasText: "Stage → Forward" }).first();
  await forwardRow.locator("button:has-text('View')").click();
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/b_forward_email_render.jpg` });
  console.log("\u2713 b_forward_email_render.jpg");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  // (c) Approval-issued email preview
  const approvalRow = page.locator("tr", { hasText: "Approval Issued" }).first();
  await approvalRow.locator("button:has-text('View')").click();
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/c_approval_email_render.jpg` });
  console.log("\u2713 c_approval_email_render.jpg");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  // (d) Email Templates page
  await page.goto(`${BASE}/app/admin/email-templates`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/d_email_templates.jpg`, fullPage: false });
  console.log("\u2713 d_email_templates.jpg");

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
