/**
 * Step 17B — Video annotation spatial pinning screenshots.
 *  a) Annotation creation flow — paused video, click captured, indigo temp pin + form
 *  b) Playback view — multiple pinned annotations visible at currentTime ~14.5 (Payal 13s + Sai 14s)
 *  c) Side panel close-up — MapPin indicators on each annotation row
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd(), process.cwd().endsWith("/scripts") ? ".." : ".");
const OUT = path.join(ROOT, "screenshots/step-17");
fs.mkdirSync(OUT, { recursive: true });

const BASE = "http://localhost";
const EMAIL = "saikiran.m@hetero.com";
const PASSWORD = "demo123";
const DOC_ID = 1;

// Helper: synthesize an HTMLVideoElement at a given currentTime so React state catches up
// (chromium-in-CI cannot decode the bundled h264; we drive UI via synthetic events).
const SEEK_VIDEO = (ts: number) => {
  const v = (globalThis as { document?: { querySelector(s: string): unknown } })
    .document?.querySelector('[data-testid="preview-video"]') as
      { currentTime: number; dispatchEvent(e: unknown): boolean } | null;
  if (!v) return;
  v.currentTime = ts;
  v.dispatchEvent(new Event("timeupdate"));
};

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 1480, height: 980 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  await page.goto(`${BASE}/login`);
  await page.waitForSelector('[data-testid="input-tenant-slug"]');
  await page.fill('[data-testid="input-tenant-slug"]', "hetero");
  await page.fill('[data-testid="input-email"]', EMAIL);
  await page.fill('[data-testid="input-password"]', PASSWORD);
  await page.locator('[data-testid="button-login"]').click();
  await page.waitForURL(/\/app(\/|$)/, { timeout: 15000 });
  await page.waitForTimeout(600);

  await page.goto(`${BASE}/app/documents/${DOC_ID}`);
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(2000);
  await page.locator('[data-testid="tab-assets"]').click({ timeout: 15000 });
  await page.waitForSelector('[data-testid="assets-list"]', { timeout: 10000 });
  await page.waitForTimeout(400);
  await page.locator('[data-testid="button-view-15"]').first().click();
  await page.waitForSelector("[data-testid='video-player']", { timeout: 8000 });
  await page.waitForTimeout(1500);

  // ---------------------------------------------------------------------------
  // (a) Creation flow — paused, click "Annotate at" → click on frame → form open
  // ---------------------------------------------------------------------------
  // Seek to ~9.5s so the timestamp chip in the pending form reads "At 00:09".
  await page.evaluate(SEEK_VIDEO, 9.5);
  await page.waitForTimeout(300);
  await page.locator('[data-testid="button-annotate-at"]').click({ timeout: 5000 });
  await page.waitForSelector('[data-testid="placing-hint"]', { timeout: 4000 });
  // Click on the video frame at approx (0.4, 0.45) — left-of-center, mid-height.
  const videoBox = await page.locator('[data-testid="preview-video"]').boundingBox();
  if (!videoBox) throw new Error("video not laid out");
  await page.mouse.click(
    videoBox.x + videoBox.width * 0.4,
    videoBox.y + videoBox.height * 0.45,
  );
  await page.waitForSelector('[data-testid="pending-video-annotation"]', { timeout: 4000 });
  await page.locator('[data-testid="input-video-annotation-comment"]').fill(
    "ISI text contrast looks low against the bright background — bump to WCAG AA.",
  );
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/a_video_pin_creation.jpg`, fullPage: false });
  console.log("\u2713 a_video_pin_creation.jpg");

  // Cancel pending so the remaining shots are clean.
  await page.locator('[data-testid="pending-video-annotation"] >> text=Cancel').click();
  await page.waitForTimeout(200);

  // ---------------------------------------------------------------------------
  // (b) Playback view — multiple pins visible at currentTime ~14.5
  //     Payal's pin (ts=13, window 13–15) + Sai's pin (ts=14, window 14–16) overlap.
  // ---------------------------------------------------------------------------
  await page.evaluate(SEEK_VIDEO, 14.5);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/b_video_pins_during_playback.jpg`, fullPage: false });
  console.log("\u2713 b_video_pins_during_playback.jpg");

  // ---------------------------------------------------------------------------
  // (c) Side panel close-up — MapPin indicators on each annotation row
  // ---------------------------------------------------------------------------
  const dialog = page.locator('[role="dialog"]').first();
  const box = await dialog.boundingBox();
  if (box) {
    const railX = box.x + box.width - 380;
    await page.screenshot({
      path: `${OUT}/c_annotation_panel.jpg`,
      clip: { x: Math.max(0, railX), y: box.y, width: 380, height: Math.min(box.height, 700) },
    });
    console.log("\u2713 c_annotation_panel.jpg");
  }

  await browser.close();
}
main().catch(e => { console.error(e); process.exit(1); });
