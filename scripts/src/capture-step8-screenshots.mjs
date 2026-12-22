import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = "http://localhost:80";
const OUT = resolve(process.cwd(), "screenshots/step8");
mkdirSync(OUT, { recursive: true });

const shot = async (page, name) => {
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path, fullPage: false });
  console.log("  saved", path);
  return path;
};

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") console.log("  [console.error]", m.text());
  });
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message));

  console.log("→ login");
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.getByLabel("Organisation Slug").fill("hetero");
  await page.getByLabel("Email").fill("admin@hetero.com");
  await page.getByLabel("Password").fill("demo123");
  await Promise.all([
    page.waitForURL(/\/app/),
    page.getByRole("button", { name: "Sign In" }).click(),
  ]);

  console.log("→ A: Designer initial (auto-layout on empty coords)");
  await page.goto(`${BASE}/app/admin/lifecycles/1`, { waitUntil: "networkidle" });
  await page.locator('[data-testid="designer-canvas"]').waitFor();
  // Wait for auto-layout PUT to flush
  await page.waitForTimeout(800);
  await shot(page, "A_designer_initial");

  console.log("→ B: Stages list tab");
  await page.getByRole("tab", { name: /Stages.*list/ }).click();
  await page.waitForTimeout(300);
  await shot(page, "B_stages_list");

  console.log("→ C: Transitions list tab");
  await page.getByRole("tab", { name: /Transitions.*list/ }).click();
  await page.waitForTimeout(300);
  await shot(page, "C_transitions_list");

  console.log("→ D: Back to Designer + connect mode");
  await page.getByRole("tab", { name: "Designer" }).click();
  await page.locator('[data-testid="designer-canvas"]').waitFor();
  await page.waitForTimeout(300);
  await page.locator('[data-testid="designer-add-transition"]').click();
  await page.waitForTimeout(200);
  await shot(page, "D_designer_connect_mode");

  // Cancel connect mode for subsequent steps
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  console.log("→ done");
} finally {
  await browser.close();
}
