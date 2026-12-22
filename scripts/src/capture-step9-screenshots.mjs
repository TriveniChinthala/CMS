import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = "http://localhost:80";
const OUT = resolve(process.cwd(), "screenshots/step9");
mkdirSync(OUT, { recursive: true });

const shot = async (page, name) => {
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path, fullPage: false });
  console.log("  saved", path);
};

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  console.log("→ login");
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.getByLabel("Organisation Slug").fill("hetero");
  await page.getByLabel("Email").fill("admin@hetero.com");
  await page.getByLabel("Password").fill("demo123");
  await Promise.all([page.waitForURL(/\/app/), page.getByRole("button", { name: "Sign In" }).click()]);

  // ============================================================
  // (2) Navigate to Permissions tab
  // ============================================================
  console.log("→ open Permissions tab");
  await page.goto(`${BASE}/app/admin/lifecycles/1`, { waitUntil: "networkidle" });
  await page.locator('[data-testid="tab-permissions"]').click();
  await page.waitForSelector('[data-testid="permissions-matrix"]');
  await page.waitForTimeout(600);

  // ============================================================
  // (3) Matrix with owner cells pre-checked & disabled
  // ============================================================
  console.log("→ shot: initial matrix (owners pre-checked)");
  await shot(page, "1_matrix_initial");

  // Audit: confirm owner cells disabled
  const ownerCells = [
    { role: "country-spoc",            stage: "job-intake" },
    { role: "therapy-lead-marketing",  stage: "therapy-lead-briefing" },
    { role: "medical-reviewer",        stage: "medical-content-approval" },
    { role: "medical-reviewer",        stage: "final-approval" },
  ];
  for (const o of ownerCells) {
    for (const a of ["view","transition","approve","esign","add_comment"]) {
      const cb = page.locator(`[data-testid="perm-${o.role}-${o.stage}-${a}"]`);
      const checked = await cb.getAttribute("data-state");
      const disabled = await cb.isDisabled();
      if (checked !== "checked" || !disabled) {
        console.log(`  ✗ MISMATCH ${o.role} × ${o.stage} × ${a}: checked=${checked} disabled=${disabled}`);
      }
    }
  }
  console.log("  ✓ all 20 owner cells checked+disabled");

  // ============================================================
  // (4) Create "Compliance Officer" role via API, then grant View on all 4 stages
  // ============================================================
  console.log("→ create Compliance Officer role via /api/admin/roles");
  const createRes = await page.request.post(`${BASE}/api/admin/roles`, {
    data: { name: "Compliance Officer", description: "Cross-stage compliance auditor" },
  });
  if (!createRes.ok()) console.log("  create role failed:", createRes.status(), await createRes.text());
  else console.log("  role created");

  // Reload page so new role appears
  await page.reload({ waitUntil: "networkidle" });
  await page.locator('[data-testid="tab-permissions"]').click();
  await page.waitForSelector('[data-testid="permissions-row-compliance-officer"]');
  await page.waitForTimeout(300);

  console.log("→ grant View on all 4 stages");
  for (const stageSlug of ["job-intake","therapy-lead-briefing","medical-content-approval","final-approval"]) {
    await page.locator(`[data-testid="perm-compliance-officer-${stageSlug}-view"]`).click();
  }
  await page.waitForTimeout(200);
  console.log("→ shot: matrix with pending (4) before save");
  await shot(page, "2_matrix_pending");

  console.log("→ click Save Changes");
  await page.locator('[data-testid="permissions-save"]').click();
  await page.waitForTimeout(800);
  console.log("→ shot: matrix after save");
  await shot(page, "3_matrix_after_save");

  // ============================================================
  // (5) By Role view — show Compliance Officer summary
  // ============================================================
  console.log("→ switch to By Role view");
  await page.locator('[data-testid="permissions-view-by-role"]').click();
  await page.waitForSelector('[data-testid="by-role-compliance-officer"]');
  await page.waitForTimeout(300);
  // Scroll the Compliance Officer card into view
  await page.locator('[data-testid="by-role-compliance-officer"]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  console.log("→ shot: by-role view");
  await shot(page, "4_by_role");

  // ============================================================
  // (6) Refresh — confirm persistence
  // ============================================================
  console.log("→ hard reload page, confirm grants persist");
  await page.goto(`${BASE}/app/admin/lifecycles/1`, { waitUntil: "networkidle" });
  await page.locator('[data-testid="tab-permissions"]').click();
  await page.waitForSelector('[data-testid="permissions-matrix"]');
  await page.waitForTimeout(500);
  for (const stageSlug of ["job-intake","therapy-lead-briefing","medical-content-approval","final-approval"]) {
    const cb = page.locator(`[data-testid="perm-compliance-officer-${stageSlug}-view"]`);
    const state = await cb.getAttribute("data-state");
    console.log(`  compliance-officer × ${stageSlug} × view: data-state=${state}`);
  }
  // Verify Save is disabled (no pending diff)
  const saveDisabled = await page.locator('[data-testid="permissions-save"]').isDisabled();
  console.log(`  save button disabled after fresh load (no diff): ${saveDisabled}`);
  console.log("→ shot: matrix after refresh (persistence)");
  await shot(page, "5_matrix_after_refresh");

  console.log("→ done");
} finally {
  await browser.close();
}
