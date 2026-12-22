import { chromium } from "playwright";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
await page.goto("http://localhost:80/login", { waitUntil: "networkidle" });
await page.getByLabel("Organisation Slug").fill("hetero");
await page.getByLabel("Email").fill("admin@hetero.com");
await page.getByLabel("Password").fill("demo123");
await Promise.all([page.waitForURL(/\/app/), page.getByRole("button", { name: "Sign In" }).click()]);
await page.goto("http://localhost:80/app/admin/roles", { waitUntil: "networkidle" });
await page.getByText("Tenant Admin").waitFor();
await page.waitForTimeout(400);
await page.screenshot({ path: "screenshots/A_roles_default.png" });

// Hover over the disabled trash icon on the Tenant Admin row
const row = page.locator('tr', { hasText: 'Tenant Admin' }).first();
const disabledTrash = row.locator('span[aria-disabled="true"]');
await disabledTrash.hover();
await page.waitForTimeout(700); // tooltip delay
await page.screenshot({ path: "screenshots/A_roles_tooltip.png" });

await browser.close();
console.log("saved both screenshots");
