import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd(), process.cwd().endsWith("/scripts") ? ".." : ".");
const OUT = path.join(ROOT, "screenshots/step-16");
fs.mkdirSync(OUT, { recursive: true });
const OUTBOX = path.join(ROOT, "backend/email-outbox/1");
const PDF = path.join(ROOT, "backend/uploads/1/171/seed_watermarked.pdf");

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const ctx = await browser.newContext({ viewport: { width: 720, height: 1100 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  const emails = [
    { file: "2026-05-25T06-40-44-706Z_stage_transition_forward_178_someshwar.k_hetero.com.html", out: "a_email_forward.jpg" },
    { file: "2026-05-25T06-40-44-710Z_approval_issued_178_saikiran.m_hetero.com.html",          out: "c_email_approval_issued.jpg" },
  ];
  for (const e of emails) {
    const abs = path.resolve(OUTBOX, e.file);
    await page.goto("file://" + abs);
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/${e.out}`, fullPage: true });
    console.log("\u2713", e.out);
  }

  // (b) PDF render via Chromium's built-in viewer.
  const pdfAbs = path.resolve(PDF);
  await page.setViewportSize({ width: 900, height: 1200 });
  await page.goto("file://" + pdfAbs);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/b_watermarked_pdf.jpg`, fullPage: false });
  console.log("\u2713 b_watermarked_pdf.jpg");

  await browser.close();
}
main().catch(e => { console.error(e); process.exit(1); });
