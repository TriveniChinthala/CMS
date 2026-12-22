import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const OUT = "screenshots/step-12.5";
mkdirSync(OUT, { recursive: true });

const BASE = "http://localhost:80";
const EXE = "/nix/store/0n9rl5l9syy808xi9bk4f6dhnfrvhkww-playwright-browsers-chromium/chromium-1080/chrome-linux/chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: EXE, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });

// API-login → cookies attach to context
const loginRes = await ctx.request.post(`${BASE}/api/auth/login`, {
  data: { email: "admin@hetero.com", password: "demo123", tenantSlug: "hetero" },
});
console.log("login status", loginRes.status());

const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("[browser ERR]", m.text()); });

async function shoot(name) {
  await sleep(400);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log("→", name);
}

// (a) Users list
await page.goto(`${BASE}/app/admin/users`);
await page.waitForSelector('[data-testid^="user-row-"]', { timeout: 10000 });
await sleep(300);
await shoot("a_users_list");

// (b) New User dialog
await page.click('[data-testid="btn-new-user"]');
await page.waitForSelector('[data-testid="dialog-new-user"]');
await page.fill('[data-testid="input-email"]', "newhire@hetero.com");
await page.fill('[data-testid="input-name"]', "Demo Hire");
await page.fill('[data-testid="input-password"]', "longenough");
// pick a role to make the screenshot informative
await page.click('[data-testid="checkbox-role-designer"]');
await shoot("b_new_user_dialog");
// close without submitting
await page.keyboard.press("Escape");
await sleep(300);

// (c) Edit User dialog (Sai Kiran, user id 2 — already has Country SPOC + Therapy Lead Marketing)
await page.click('[data-testid="btn-edit-tlmarketing@hetero.com"]');
await page.waitForSelector('[data-testid="dialog-edit-user"]');
await sleep(400);
await shoot("c_edit_user_dialog");
await page.keyboard.press("Escape");
await sleep(300);

// (d) Reset password one-time modal — reset designer (id 4)
await page.click('[data-testid="btn-reset-designer@hetero.com"]');
await page.waitForSelector('[data-testid="btn-confirm-reset"]');
await page.click('[data-testid="btn-confirm-reset"]');
await page.waitForSelector('[data-testid="dialog-temp-password"]');
await page.waitForSelector('[data-testid="text-temp-password"]');
await shoot("d_reset_password_modal");
await page.keyboard.press("Escape");
await sleep(400);

// (e) Login attempt as disabled user — disable medreview via UI, log out, attempt login
await page.click('[data-testid="btn-disable-medreview@hetero.com"]');
await page.waitForSelector('[data-testid="btn-confirm-disable"]');
await page.click('[data-testid="btn-confirm-disable"]');
await sleep(800);
// log out
await ctx.request.post(`${BASE}/api/auth/logout`);
const page2 = await ctx.newPage();
await page2.goto(`${BASE}/login`);
await page2.waitForSelector('input[type="email"]');
await page2.fill('input[type="email"]', "medreview@hetero.com");
await page2.fill('input[type="password"]', "test1234");
// tenant slug field
const tenantInput = await page2.$('input[name="tenantSlug"], input[placeholder*="tenant" i], input[placeholder*="Tenant" i]');
if (tenantInput) await tenantInput.fill("hetero");
await page2.click('button[type="submit"]');
await sleep(1500);
await page2.screenshot({ path: `${OUT}/e_login_disabled_401.png`, fullPage: false });
console.log("→ e_login_disabled_401");
await page2.close();

// (f) Last-admin protection — log back in as admin, open edit dialog for admin@hetero.com, click X on Tenant Admin
const reLoginRes = await ctx.request.post(`${BASE}/api/auth/login`, {
  data: { email: "admin@hetero.com", password: "demo123", tenantSlug: "hetero" },
});
console.log("re-login status", reLoginRes.status());

// Also re-enable medreview so post-state is clean
const usersList = await (await ctx.request.get(`${BASE}/api/admin/users`)).json();
const medrev = usersList.find((u) => u.email === "medreview@hetero.com");
if (medrev) {
  await ctx.request.put(`${BASE}/api/admin/users/${medrev.id}`, { data: { status: "active" } });
}

await page.goto(`${BASE}/app/admin/users`);
await page.waitForSelector('[data-testid="btn-edit-admin@hetero.com"]');
await page.click('[data-testid="btn-edit-admin@hetero.com"]');
await page.waitForSelector('[data-testid="dialog-edit-user"]');
await page.waitForSelector('[data-testid="btn-remove-role-tenant-admin"]');
await page.click('[data-testid="btn-remove-role-tenant-admin"]');
// wait for the inline error
await page.waitForSelector('[data-testid="text-role-error"]', { timeout: 5000 });
await sleep(400);
await shoot("f_last_admin_protection");

await browser.close();
console.log("DONE");
