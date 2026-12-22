import { chromium } from "playwright";

const BASE = "http://localhost:80";
const OUT = "screenshots/step-11c";
const CHROME = "/home/runner/workspace/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome";

async function login(page) {
  await page.goto(`${BASE}/login`);
  await page.fill('input[type="text"], input[name="email"], input#email', "admin@hetero.com");
  await page.fill('input[type="password"]', "demo123");
  // tenant slug field
  const slug = await page.$('input[name="tenantSlug"], input#tenantSlug, input[placeholder*="tenant" i]');
  if (slug) await slug.fill("hetero");
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/app/, { timeout: 8000 });
}

async function gotoDoc(page, docNumber) {
  await page.goto(`${BASE}/app/documents`);
  await page.waitForSelector(`text=${docNumber}`, { timeout: 8000 });
  await page.click(`text=${docNumber}`);
  await page.waitForSelector("text=Available actions", { timeout: 8000 });
}

async function snap(page, name) {
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path, fullPage: false });
  console.log("saved", path);
}

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();

  try {
    await login(page);

    // (a) Simple confirmation dialog (Submit on doc HET-2026-0001)
    await gotoDoc(page, "HET-2026-0001");
    await page.click('button:has-text("Submit")');
    await page.waitForSelector('text=Confirm: Submit', { timeout: 4000 });
    await page.waitForTimeout(300);
    await snap(page, "a-dialog-simple-submit");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);

    // Now actually Submit so we land on stage 2 for (b)
    await page.click('button:has-text("Submit")');
    await page.waitForSelector('text=Confirm: Submit');
    await page.click('button:has-text("Confirm Transition")');
    await page.waitForSelector('text=Send for Medical Review', { timeout: 4000 });

    // (b) Comment-required dialog
    await page.click('button:has-text("Send for Medical Review")');
    await page.waitForSelector('text=Confirm: Send for Medical Review');
    await page.fill('textarea#tx-comment', "First draft ready for medical review of CV outcome claims");
    await page.waitForTimeout(300);
    await snap(page, "b-dialog-comment-required");
    await page.click('button:has-text("Confirm Transition")');
    await page.waitForSelector('text=Approve', { timeout: 4000 });

    // Now at stage 3. Send Back to stage 2 to trigger the stepper critical state.
    await page.click('button:has-text("Send Back")');
    await page.waitForSelector('text=Confirm: Send Back');
    await page.fill('textarea#tx-comment', "Update CV outcome data to reference EMPA-REG OUTCOME primary endpoint");
    await page.click('button:has-text("Confirm Transition")');
    await page.waitForSelector('text=Send for Medical Review', { timeout: 4000 });
    // Wait for the page to reflect the new state
    await page.waitForTimeout(800);

    // (c) CRITICAL: stepper post-send-back — Stage 3 must show as visited even though current=Stage 2
    await snap(page, "c-stepper-after-send-back-CRITICAL");

    // Move back to stage 3 for the eSignature dialog screenshot
    await page.click('button:has-text("Send for Medical Review")');
    await page.waitForSelector('text=Confirm: Send for Medical Review');
    await page.fill('textarea#tx-comment', "Updated with EMPA-REG OUTCOME citations");
    await page.click('button:has-text("Confirm Transition")');
    await page.waitForSelector('text=Approve', { timeout: 4000 });

    // (d) eSignature dialog
    await page.click('button:has-text("Approve")');
    await page.waitForSelector('text=Confirm: Approve');
    await page.fill('input#tx-password', "demo123");
    await page.waitForTimeout(300);
    await snap(page, "d-dialog-esignature");

    // (e) wrong-password inline error
    await page.fill('input#tx-password', "wrongpass");
    await page.click('button:has-text("Confirm Transition")');
    await page.waitForSelector('text=Password incorrect', { timeout: 4000 });
    await page.waitForTimeout(300);
    await snap(page, "e-dialog-wrong-password");
    // close
    await page.click('button:has-text("Cancel")');
    await page.waitForTimeout(300);

    // (f) Approved-state document = HET-2026-0003 already in Final Approval with approval code
    await gotoDoc(page, "HET-2026-0003");
    await page.waitForTimeout(400);
    await snap(page, "f-detail-approved-with-banner");

    // (g) eSignatures tab populated
    await page.click('button:has-text("eSignatures")');
    await page.waitForSelector('text=medical_approval', { timeout: 4000 });
    await page.waitForTimeout(300);
    await snap(page, "g-esignatures-tab");

    console.log("DONE");
  } catch (e) {
    console.error("FAILED:", e);
    await snap(page, "_failure_state");
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
