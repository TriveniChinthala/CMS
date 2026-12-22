import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const OUT = "screenshots/step-13";
mkdirSync(OUT, { recursive: true });

const BASE = "http://localhost:80";
const EXE = "/nix/store/0n9rl5l9syy808xi9bk4f6dhnfrvhkww-playwright-browsers-chromium/chromium-1080/chrome-linux/chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: EXE, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });

const loginRes = await ctx.request.post(`${BASE}/api/auth/login`, {
  data: { email: "admin@hetero.com", password: "demo123", tenantSlug: "hetero" },
});
console.log("login status", loginRes.status());

const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("[browser ERR]", m.text()); });

async function shoot(name) {
  await sleep(500);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log("→", name);
}

// (a) Claims list with filters + status chips
await page.goto(`${BASE}/app/admin/claims`);
await page.waitForLoadState("networkidle");
await sleep(500);
await shoot("a_claims_list");

// (b) New claim wizard - step 0 (Type & Text)
await page.click('[data-testid="btn-new-claim"]');
await page.waitForLoadState("networkidle");
await page.fill('[data-testid="input-claim-text"]', "Empazox-L 10mg provides 0.7% greater HbA1c reduction vs placebo at 24 weeks (n=512, p<0.001).");
await sleep(300);
await shoot("b_claim_wizard_step0");

// (b2) advance through to pairing step
await page.click('[data-testid="btn-next"]'); // -> Product
await sleep(300);
await page.click('[data-testid="btn-next"]'); // -> PI Sections
await sleep(500);
// pick first available pi section if any
try {
  const cb = await page.$('input[data-testid^="pi-section-"]');
  if (cb) await cb.click();
} catch {}
await sleep(300);

// (c) Claim detail — existing approved efficacy claim (id 4)
await page.goto(`${BASE}/app/admin/claims/4`);
await page.waitForSelector('[data-testid="text-claim"]', { timeout: 10000 });
await sleep(500);
await shoot("c_claim_detail_approved");

// (d) Claim detail — withdrawn safety claim (id 3) showing withdrawal banner
await page.goto(`${BASE}/app/admin/claims/3`);
await page.waitForSelector('[data-testid="text-claim"]', { timeout: 10000 });
await sleep(500);
await shoot("d_claim_detail_withdrawn");

// (e) Document detail with Claims tab + needs_re_review banner (doc 3)
await page.goto(`${BASE}/app/documents/3`);
await page.waitForSelector('[data-testid="tab-claims"]', { timeout: 10000 });
await sleep(500);
await shoot("e_doc_with_re_review_banner");

// (f) Click claims tab
await page.click('[data-testid="tab-claims"]');
await sleep(700);
await shoot("f_doc_claims_tab");

// (g) Open claim picker dialog
const addBtn = await page.$('[data-testid="btn-add-claim"]');
if (addBtn) {
  await addBtn.click();
  await page.waitForSelector('[data-testid="dialog-claim-picker"]', { timeout: 5000 });
  await sleep(500);
  await shoot("g_claim_picker_dialog");
} else {
  console.log("no add-claim button (doc may be locked) — taking sidebar shot instead");
  await page.goto(`${BASE}/app/admin/claims`);
  await sleep(500);
  await shoot("g_sidebar_claims_nav");
}

await browser.close();
console.log("Done. 7 screenshots in", OUT);
