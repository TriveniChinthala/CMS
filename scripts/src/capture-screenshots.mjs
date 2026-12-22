import puppeteer from "puppeteer-core";
import fs from "node:fs";
import { execSync } from "node:child_process";

const BASE = "http://localhost:80";
const OUT = "screenshots/training";
const DOC_ID = 1;

const PAGES = [
  ["01-login", "/login", { noAuth: true }],
  ["02-my-tasks", "/app/tasks"],
  ["03-insights-dashboard", "/app/insights"],
  ["04-documents-list", "/app/documents"],
  ["05-new-document-wizard", "/app/documents/new"],
  ["06-document-details", `/app/documents/${DOC_ID}`],
  ["07-document-assets", `/app/documents/${DOC_ID}?tab=assets`],
  ["08-document-claims", `/app/documents/${DOC_ID}?tab=claims`],
  ["09-document-history", `/app/documents/${DOC_ID}?tab=history`],
  ["10-document-esignatures", `/app/documents/${DOC_ID}?tab=esignatures`],
  ["11-document-audit", `/app/documents/${DOC_ID}?tab=audit`],
  ["12-admin-users", "/app/admin/users"],
  ["13-admin-roles", "/app/admin/roles"],
  ["14-admin-brands", "/app/admin/reference/brands"],
  ["15-admin-molecules", "/app/admin/reference/molecules"],
  ["16-admin-therapy-areas", "/app/admin/reference/therapy-areas"],
  ["17-admin-countries", "/app/admin/reference/countries"],
  ["18-admin-regulatory-authorities", "/app/admin/reference/regulatory-authorities"],
  ["19-admin-pi-documents", "/app/admin/reference/pi-documents"],
  ["20-admin-skus", "/app/admin/reference/skus"],
  ["21-admin-object-types", "/app/admin/object-types"],
  ["22-admin-lifecycles", "/app/admin/lifecycles"],
  ["23-admin-content-types", "/app/admin/content-types"],
  ["24-admin-claims-library", "/app/admin/claims"],
  ["25-admin-new-claim", "/app/admin/claims/new"],
  ["26-admin-approval-codes", "/app/admin/approval-codes"],
  ["27-admin-email-log", "/app/admin/email-log"],
  ["28-admin-email-templates", "/app/admin/email-templates"],
  ["29-admin-branding", "/app/admin/branding"],
  ["30-admin-delegations", "/app/admin/delegations"],
  ["31-admin-calendars", "/app/admin/calendars"],
  ["32-admin-solution-template", "/app/admin/solution-template"],
  ["33-settings-delegation", "/app/settings/delegation"],
  ["34-settings-profile", "/app/settings/profile"],
  ["35-platform-admin-login", "/admin/login", { noAuth: true }],
];

fs.mkdirSync(OUT, { recursive: true });

const chromiumPath = execSync("which chromium").toString().trim();
const browser = await puppeteer.launch({
  executablePath: chromiumPath,
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900, deviceScaleFactor: 1 });

  // Log in once via the API so the session cookie is set for the origin.
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle2", timeout: 60000 });
  const login = await page.evaluate(async () => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "admin@sciagen.ai",
        password: "demo123",
        tenantSlug: "sciagen-ai",
      }),
    });
    return { status: res.status, body: await res.text() };
  });
  if (login.status !== 200) {
    throw new Error(`Login failed: ${login.status} ${login.body}`);
  }
  console.log("Logged in as admin@sciagen.ai");

  const skipExisting = process.env.SKIP_EXISTING === "1";
  for (const [name, path] of PAGES) {
    if (skipExisting && fs.existsSync(`${OUT}/${name}.png`)) {
      console.log(`SKIP ${name}`);
      continue;
    }
    const url = `${BASE}${path}`;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await sleep(3000); // let queries/charts settle
      await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
      console.log(`OK   ${name}`);
    } catch (err) {
      console.log(`FAIL ${name}: ${err.message}`);
    }
  }
} finally {
  await browser.close();
}
console.log("done");
