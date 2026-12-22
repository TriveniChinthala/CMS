import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const BASE = "http://localhost:80";
const OUT = resolve(process.cwd(), "screenshots");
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

  console.log("→ login");
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.getByLabel("Organisation Slug").fill("hetero");
  await page.getByLabel("Email").fill("admin@hetero.com");
  await page.getByLabel("Password").fill("demo123");
  await Promise.all([
    page.waitForURL(/\/app/),
    page.getByRole("button", { name: "Sign In" }).click(),
  ]);

  console.log("→ A: Roles list");
  await page.goto(`${BASE}/app/admin/roles`, { waitUntil: "networkidle" });
  await page.getByText("Country SPOC").waitFor();
  await shot(page, "A_roles_list");

  console.log("→ B: Lifecycles list");
  await page.goto(`${BASE}/app/admin/lifecycles`, { waitUntil: "networkidle" });
  await page.getByText("Hetero Standard Promo Workflow").waitFor();
  await shot(page, "B_lifecycles_list");

  console.log("→ C: Lifecycle detail Properties");
  await page.locator('a[href^="/app/admin/lifecycles/"]').first().click();
  await page.waitForURL(/\/app\/admin\/lifecycles\/\d+/);
  await page.getByRole("tab", { name: /Properties/ }).waitFor();
  await page.waitForTimeout(400);
  await shot(page, "C_detail_properties");

  console.log("→ D: Stages tab");
  await page.getByRole("tab", { name: /Stages/ }).click();
  await page.getByText("Job Intake").waitFor();
  await page.waitForTimeout(300);
  await shot(page, "D_stages_tab");

  console.log("→ E: Stage edit dialog (Final Approval)");
  await page.getByTestId("stage-edit-final-approval").click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await dialog.getByText("BASIC").waitFor();
  await page.waitForTimeout(400);
  await shot(page, "E_stage_edit_dialog");

  console.log("→ E2: Advanced expanded");
  await dialog.getByText("Advanced (JSON)").click();
  await dialog.getByText("Entry Actions").waitFor();
  // scroll dialog so advanced section is visible
  await dialog.getByText("Entry Actions").scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot(page, "E2_stage_edit_advanced");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });

  console.log("→ F: Transitions tab");
  await page.getByRole("tab", { name: /Transitions/ }).click();
  await page.getByText("Send for Medical Review").waitFor();
  await page.waitForTimeout(300);
  await shot(page, "F_transitions_tab");

  console.log("→ G: Add Transition dropdown");
  await page.getByRole("button", { name: /Add Transition/ }).click();
  const dlg2 = page.getByRole("dialog");
  await dlg2.waitFor();
  // Action Type is the 4th select (From, To, then Action Label input, then Action Type select)
  // Use the label + sibling click
  // Each Field is a labeled wrapper. Find the trigger near "Action Type *" label.
  const actionTypeLabel = dlg2.getByText("Action Type *", { exact: true });
  await actionTypeLabel.waitFor();
  // The select trigger is the next combobox sibling in the same Field wrapper
  const triggers = dlg2.locator('[role="combobox"]');
  // Order in dialog: From Stage, To Stage, Action Type, Required Role → index 2 is Action Type
  await triggers.nth(2).click();
  // Wait for the dropdown listbox
  await page.getByRole("option", { name: "forward" }).waitFor();
  await page.waitForTimeout(300);
  await shot(page, "G_add_transition_dropdown");

  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  console.log("\nALL CAPTURED");
} finally {
  await browser.close();
}
