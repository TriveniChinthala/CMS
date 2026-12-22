/**
 * Plan Phase 5 — the pasted-HTML endpoints and their gates: the tenant switch (platform admin), the
 * crm_email.import_html permission, report-before-import, the outside picture copied into the asset library
 * as a DRAFT, and design saves that refuse a new or changed Custom HTML block where pasting is not allowed.
 */
import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import emailLayoutsRouter from "../src/routes/admin/email-layouts.js";
import { createEmailLayout } from "../src/services/emailDesign/layouts.js";

// A real 1x1 PNG, embedded the way pasted emails often carry pictures.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PASTE = `<!doctype html><html><head><script>alert(1)</script><style>@media (max-width:600px){.c{width:100%!important}}</style></head>
<body><table><tr><td class="c"><h1>Dear {{HCP Name}}</h1><p>See <a href="https://example.com">this</a>.</p>
<img src="${PNG}" alt="Hero"></td></tr></table></body></html>`;

describe("Pasted HTML: endpoints and gates", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let admin: number;
  let plain: number;
  let server: Server;
  let base = "";

  before(async () => {
    await ensurePgMigrations(pool);
    const slug = `hi-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    tenantId = (await appDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES (?, ?) RETURNING id", [slug, slug]))!.id;
    tdb = getTenantDb(appDb, tenantId);
    const user = async (email: string) =>
      (await appDb.get<{ id: number }>("INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', ?, 'active') RETURNING id", [tenantId, email, email]))!.id;
    admin = await user(`admin-${slug}@t.local`);
    plain = await user(`plain-${slug}@t.local`);
    const adminRole = Number((await tdb.run("INSERT INTO roles (name, slug) VALUES ('Tenant Admin', 'tenant-admin')")).lastInsertRowid);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [admin, adminRole]);
    await enableCrmEmailFeature(tdb);

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use((req, _res, next) => {
      (req as any).tenantDb = tdb;
      (req as any).tenantId = tenantId;
      (req as any).session = { userId: Number(req.get("x-user")), userType: "user", tenantId };
      next();
    });
    app.use("/layouts", emailLayoutsRouter);
    server = await new Promise<Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  const call = async (method: string, p: string, who: number, body?: unknown) => {
    const r = await fetch(`${base}${p}`, { method, headers: { "x-user": String(who), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const setSwitch = (on: boolean) => tdb.run("UPDATE tenant_crm_oauth_settings SET html_import_enabled = ?", [on ? 1 : 0]);

  it("is off until the platform admin switches it on, and then needs the permission", async () => {
    assert.deepEqual((await call("GET", "/layouts/html-import", admin)).json, { enabled: false, allowed: true });
    assert.equal((await call("POST", "/layouts/import-html", admin, { html: PASTE })).json.error, "html_import_disabled");
    await setSwitch(true);
    assert.deepEqual((await call("GET", "/layouts/html-import", plain)).json, { enabled: true, allowed: false });
    assert.equal((await call("POST", "/layouts/import-html", plain, { html: PASTE })).json.error, "html_import_not_allowed");
  });

  it("reports first and stores nothing; importing copies the outside picture into the library as a draft", async () => {
    const before = (await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM assets"))!.n;
    const check = await call("POST", "/layouts/import-html", admin, { html: PASTE, whole: true });
    assert.equal(check.status, 200, JSON.stringify(check.json));
    assert.ok(check.json.report.removed.some((r: { what: string }) => r.what === "script"));
    assert.equal(check.json.report.outsideImages.length, 1);
    assert.doesNotMatch(check.json.preview, /<script|alert\(/);
    assert.equal((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM assets"))!.n, before, "nothing stored by the check");

    const done = await call("POST", "/layouts/import-html", admin, { html: PASTE, whole: true, apply: true });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const img = done.json.images[0];
    assert.ok(img.assetId, JSON.stringify(done.json.images));
    const asset = await tdb.get<{ asset_status: string; mime_type: string }>("SELECT asset_status, mime_type FROM assets WHERE id = ?", [img.assetId]);
    assert.deepEqual(asset, { asset_status: "draft", mime_type: "image/png" }, "a draft: approved like any upload before an email may show it");
    assert.match(done.json.block.html, new RegExp(`data-cms-asset="${img.assetId}"`));
    assert.deepEqual(done.json.design.rows.map((r: any) => r.columns[0].blocks[0].type), ["html", "attachments"]);
  });

  it("a design save refuses a new or changed Custom HTML block where pasting is not allowed, and keeps an unchanged one", async () => {
    const made = await createEmailLayout(tdb, { name: `Pasted ${Date.now()}`, createdBy: admin });
    const done = await call("POST", "/layouts/import-html", admin, { html: "<p>Hello {{HCP Name}}</p>", whole: true, apply: true });
    const design = { ...made.design, rows: done.json.design.rows };

    const refused = await call("PUT", `/layouts/${made.layout.id}/design`, plain, { design, revision: 0 });
    assert.equal(refused.status, 403);
    assert.equal(refused.json.error, "html_import_not_allowed");
    const saved = await call("PUT", `/layouts/${made.layout.id}/design`, admin, { design, revision: 0 });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));

    // Switched off later: other edits still save; the pasted HTML itself can no longer change.
    await setSwitch(false);
    const otherEdit = JSON.parse(JSON.stringify(design));
    otherEdit.rows.push({ id: "row-extra", columns: [{ width: 100, blocks: [{ id: "txt-extra", type: "text", html: "<p>An added paragraph.</p>" }] }] });
    const kept = await call("PUT", `/layouts/${made.layout.id}/design`, admin, { design: otherEdit, revision: saved.json.revision });
    assert.equal(kept.status, 200, JSON.stringify(kept.json));
    const changed = JSON.parse(JSON.stringify(otherEdit));
    changed.rows[0].columns[0].blocks[0].html = "<p>Hello again</p>";
    const off = await call("PUT", `/layouts/${made.layout.id}/design`, admin, { design: changed, revision: kept.json.revision });
    assert.equal(off.json.error, "html_import_disabled");
  });
});
