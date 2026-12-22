import { chromium } from "playwright";
import fs from "node:fs";

const BASE = process.env.SHOT_BASE ?? "http://localhost:80";
const OUT = "screenshots/polish-i";
fs.mkdirSync(OUT, { recursive: true });

const USERS = [
  { file: "a_admin_full_sidebar.jpg",     email: "admin@hetero.com",      pw: "demo123"  },
  { file: "b_saikiran_no_admin.jpg",      email: "saikiran.m@hetero.com", pw: "test1234" },
  { file: "c_someshwar_no_admin.jpg",     email: "someshwar.k@hetero.com",pw: "hZxzE3gGzMB2" },
  { file: "d_suneel_no_admin.jpg",        email: "suneel.d@hetero.com",   pw: "qwUwabKSBzwF" },
];

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  for (const u of USERS) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.fill('input[placeholder*="hetero" i]', "hetero");
    await page.fill('input[type="email"]', u.email);
    await page.fill('input[type="password"]', u.pw);
    await Promise.all([
      page.waitForURL(/\/app/),
      page.click('button[type="submit"]'),
    ]);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.goto(`${BASE}/app/documents`);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/${u.file}`, fullPage: false });
    console.log(`\u2713 ${u.file}  (${u.email})`);
    await ctx.close();
  }

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
