import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const OUT = "screenshots/step-13";
mkdirSync(OUT, { recursive: true });

const BASE = "http://localhost:80";
const EXE = "/nix/store/0n9rl5l9syy808xi9bk4f6dhnfrvhkww-playwright-browsers-chromium/chromium-1080/chrome-linux/chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: EXE, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });

async function api(path, opts = {}) {
  const res = await ctx.request.fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status(), body };
}

console.log("login", (await api("/api/auth/login", {
  method: "POST",
  data: { email: "admin@hetero.com", password: "demo123", tenantSlug: "hetero" },
})).status);

// === SETUP ===

// Claim 2 already under_review, claim 5 already created+approved from prior run.
// 3. Link new safety claim 5 to doc 3 to make 3 claims linked
console.log("link 5 to doc 3:", JSON.stringify(await api(`/api/documents/3/claims`, {
  method: "POST", data: { claim_id: 5 },
})));

// 4. Use existing doc 6 (from prior run) for FB violation demo
const newDocId = 6;
{
  const t = await api(`/api/documents/${newDocId}/available-transitions`);
  const arr = Array.isArray(t.body) ? t.body : (t.body?.transitions ?? []);
  // Walk doc forward toward stage 3 — each Submit/Send-for-Medical-Review
  for (const wrapped of arr) {
    const tr = wrapped.transition ?? wrapped;
    if (tr.action_label === "Submit" && tr.require_esignature === 0) {
      const r = await api(`/api/documents/${newDocId}/transition`, {
        method: "POST", data: { transition_id: tr.id, comment: "auto walk" },
      });
      console.log("submit doc:", r.status, JSON.stringify(r.body).slice(0,100));
    }
  }
  // Link only efficacy claim 4 (no safety pairs)
  console.log("link claim 4:", JSON.stringify(await api(`/api/documents/${newDocId}/claims`, {
    method: "POST", data: { claim_id: 4 },
  })));
}

// === SCREENSHOTS ===
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("[ERR]", m.text()); });

async function shoot(name, opts = {}) {
  await sleep(500);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: opts.full ?? false });
  console.log("→", name);
}

// USER #1: Claims list with claims across statuses
await page.goto(`${BASE}/app/admin/claims`);
await page.waitForLoadState("networkidle");
await sleep(700);
await shoot("user_1_claims_list_statuses", { full: true });

// USER #2a: Claim 4 detail — PI Links tab
await page.goto(`${BASE}/app/admin/claims/4`);
await page.waitForLoadState("networkidle");
await sleep(700);
// Click PI Links tab
try {
  const tab = await page.locator('[role="tab"]', { hasText: /PI Link|Linkage/i }).first();
  if (await tab.count()) await tab.click();
} catch {}
await sleep(500);
await shoot("user_2a_claim_pi_links");

// USER #2b: Pairings tab
try {
  const tab = await page.locator('[role="tab"]', { hasText: /Pairing/i }).first();
  if (await tab.count()) await tab.click();
} catch {}
await sleep(500);
await shoot("user_2b_claim_pairings");

// USER #3: Fair Balance Required dialog
{
  await page.goto(`${BASE}/app/documents/${newDocId}`);
  await page.waitForLoadState("networkidle");
  await sleep(900);
  // Walk through transitions until we reach a stage where Send for Medical Review is available
  try {
    // Look for "Send for Medical Review" button (stage 2 → 3, triggers FB)
    let btn = page.locator("button", { hasText: /Send for Medical Review/i }).first();
    if (await btn.count() === 0) {
      // Doc may be at stage 1, click Submit first
      const subBtn = page.locator("button", { hasText: /^Submit$/i }).first();
      if (await subBtn.count()) {
        await subBtn.click();
        await sleep(700);
        // Confirm dialog
        const confirmBtn = page.locator('[role="dialog"] button', { hasText: /^(Confirm|Submit)$/i }).last();
        if (await confirmBtn.count()) await confirmBtn.click();
        await sleep(1500);
      }
      btn = page.locator("button", { hasText: /Send for Medical Review/i }).first();
    }
    if (await btn.count()) {
      await btn.click();
      await sleep(800);
      // Fill required comment textarea
      const ta = page.locator('[role="dialog"] textarea').first();
      if (await ta.count()) await ta.fill("Submitting for medical review.");
      await sleep(300);
      const confirmBtn = page.locator('[role="dialog"] button', { hasText: /Confirm Transition|^Confirm$/i }).last();
      if (await confirmBtn.count()) await confirmBtn.click();
      await sleep(2000); // wait for FB dialog to mount
    } else {
      console.log("transition button not found");
    }
    await shoot("user_3_fair_balance_dialog");
  } catch (e) {
    console.log("FB capture error:", e.message);
    await shoot("user_3_fair_balance_dialog");
  }
}

// USER #4: Doc 3 Claims tab with 3 linked + re-review banner
await page.goto(`${BASE}/app/documents/3`);
await page.waitForLoadState("networkidle");
await sleep(500);
try {
  const tab = await page.locator('[role="tab"], button', { hasText: /^Claims/i }).first();
  if (await tab.count()) await tab.click();
} catch {}
await sleep(700);
await shoot("user_4_doc_claims_tab_3_linked", { full: true });

// USER #5: Claim approval re-auth dialog (open Approve on under_review claim 2)
await page.goto(`${BASE}/app/admin/claims/2`);
await page.waitForLoadState("networkidle");
await sleep(700);
try {
  const approve = await page.locator("button", { hasText: /^Approve$/i }).first();
  if (await approve.count()) {
    await approve.click();
    await sleep(800);
  }
} catch (e) { console.log("approve click err:", e.message); }
await shoot("user_5_claim_approve_reauth");

await browser.close();
console.log("Done.");
