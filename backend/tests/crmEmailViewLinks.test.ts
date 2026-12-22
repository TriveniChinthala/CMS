import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { resetDb, seedInnovationFixture, makeDocument, TENANT_ID, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { createApiKey } from "../src/services/mcpKeys.js";
import {
  deriveViewToken,
  hashToken,
  getViewStatsByRequest,
  VIEW_LINK_MAX_DAYS,
} from "../src/services/crmEmailViewLinks.js";
import { resetPublicViewLimits } from "../src/routes/publicView.js";

const ORIGINAL = Buffer.from("%PDF-1.4 ORIGINAL-UNWATERMARKED");
const WATERMARKED = Buffer.from("%PDF-1.4 WATERMARKED-APPROVED-COPY");

describe("CMS-hosted view-only links for documents attached to an approved email", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const appDb = makeDb(pool);
  let fx: InnovationFixture;
  let tdb: TenantDb;
  let server: Server;
  let base = "";
  let key = "";
  let docA = 0; // approved, distributed, on the template allow-list, PDF
  let docB = 0; // distributed but NOT on the allow-list
  let docC = 0; // on the allow-list but never distributed
  let docD = 0; // distributed, allowed, but an HTML asset (not viewable)
  const written: string[] = [];

  const file = (rel: string, bytes: Buffer) => {
    const abs = path.join(UPLOADS_ROOT, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
    written.push(abs);
  };

  async function approvedDoc(number: string, fileName: string, mime: string, locked: boolean) {
    const id = await makeDocument(tdb, fx, {
      number,
      stageId: fx.stages.approved,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      approvedAt: "2026-01-06 09:00:00",
    });
    const ver = (await tdb.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [id]))!;
    const ins = await tdb.run(
      `INSERT INTO assets (document_id, document_version_id, file_name, mime_type, file_path, file_size,
                           is_locked, watermarked_file_path, uploaded_by, storage_provider)
       VALUES (?, ?, ?, ?, '', 10, ?, NULL, ?, 'local')`,
      [id, ver.current_version_id, fileName, mime, locked ? 1 : 0, fx.users.author],
    );
    const assetId = Number(ins.lastInsertRowid);
    const ext = fileName.split(".").pop()!;
    const rel = `${TENANT_ID}/${id}/${assetId}.${ext}`;
    const relWm = `${TENANT_ID}/${id}/${assetId}_wm.${ext}`;
    file(rel, ORIGINAL);
    file(relWm, WATERMARKED);
    await tdb.run("UPDATE assets SET file_path = ?, watermarked_file_path = ? WHERE id = ?", [rel, locked ? relWm : null, assetId]);
    return id;
  }
  const distribute = (id: number) =>
    tdb.run("INSERT INTO crm_distribution_log (document_id, initiated_by, status) VALUES (?, ?, 'success')", [id, fx.users.admin]);

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
    docA = await approvedDoc("Doc_P-0001", "card.pdf", "application/pdf", true);
    docB = await approvedDoc("Doc_P-0002", "other.pdf", "application/pdf", true);
    docC = await approvedDoc("Doc_P-0003", "never.pdf", "application/pdf", true);
    docD = await approvedDoc("Doc_P-0004", "page.html", "text/html", false);
    for (const id of [docA, docB, docD]) await distribute(id);
    await tdb.run(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id, allowed_content_ids)
       VALUES ('tpl', 1, 's', '<p>b</p>', 'published', 'Tpl_E-0001', ?)`,
      [JSON.stringify(["Doc_P-0001", "Doc_P-0003", "Doc_P-0004"])],
    );
    await enableCrmEmailFeature(tdb);
    key = (await createApiKey(tdb, { name: "sf", createdBy: fx.users.admin, scopes: ["crm:send-email"] })).rawKey;
    const { default: app } = await import("../src/app.js");
    server = await new Promise<Server>((r) => {
      const sv = app.listen(0, "127.0.0.1", () => r(sv));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    for (const f of written) fs.rmSync(f, { force: true });
    await resetDb(pool);
    await pool.end();
  });

  const mint = async (body: Record<string, unknown>, k = key) => {
    const res = await fetch(`${base}/api/integrations/crm/view-links`, {
      method: "POST",
      headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const tokenOf = (url: string) => url.split("/v/")[1];
  const freshToken = async (requestId: string, doc = "Doc_P-0001") => {
    const r = await mint({ requestId, templateCmsDocumentId: "Tpl_E-0001", documents: [doc] });
    return tokenOf(r.json.links[0].url);
  };
  const meta = (token: string, headers: Record<string, string> = {}) => fetch(`${base}/api/public-view/${token}`, { headers });
  const fileOf = (token: string, headers: Record<string, string> = {}) => fetch(`${base}/api/public-view/${token}/file`, { headers });

  it("mints links only for documents that are distributed, allowed on the template, approved and viewable", async () => {
    const r = await mint({
      requestId: "email-1",
      templateCmsDocumentId: "Tpl_E-0001",
      documents: ["Doc_P-0001", "Doc_P-0002", "Doc_P-0003", "Doc_P-0004", "Nope_P-9"],
    });
    assert.equal(r.status, 200);
    const by = Object.fromEntries((r.json.links as any[]).map((l) => [l.cmsDocumentId, l]));
    assert.equal(by["Doc_P-0001"].ok, true);
    assert.equal(by["Doc_P-0002"].error, "not_allowed", "distributed but not on this template's allow-list");
    assert.equal(by["Doc_P-0003"].error, "not_distributed", "allowed but never distributed to the CRM");
    assert.equal(by["Doc_P-0004"].error, "not_viewable", "HTML is never served");
    assert.equal(by["Nope_P-9"].error, "not_found");

    const url: string = by["Doc_P-0001"].url;
    assert.match(url, new RegExp(`^${base}/v/[A-Za-z0-9_-]{30,}$`));
    assert.ok(!/s3|amazonaws|uploads|\.pdf/i.test(url), "the link reveals no storage location");
    // Idempotent: Salesforce can retry and gets the same URL.
    const again = await mint({ requestId: "email-1", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] });
    assert.equal(again.json.links[0].url, url);
    // A different email gets a different link.
    const other = await mint({ requestId: "email-2", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] });
    assert.notEqual(other.json.links[0].url, url);
    // The raw token is never stored, only its hash.
    const stored = await tdb.all<{ token_hash: string }>("SELECT token_hash FROM crm_email_view_links WHERE request_id = 'email-1'");
    assert.equal(stored[0].token_hash, hashToken(tokenOf(url)));
    assert.ok(stored.every((s) => s.token_hash !== tokenOf(url)));

    // Unknown template, bad bodies, wrong key.
    const noTpl = await mint({ requestId: "email-3", templateCmsDocumentId: "Missing_E-1", documents: ["Doc_P-0001"] });
    assert.equal(noTpl.json.links[0].error, "not_allowed");
    assert.equal((await mint({ requestId: "x" })).status, 400);
    assert.equal((await mint({ requestId: "x", templateCmsDocumentId: "Tpl_E-0001", documents: Array.from({ length: 21 }, (_, i) => `D${i}`) })).status, 400, "at most 20 documents");
    assert.equal((await mint({ requestId: "x", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] }, "mcp_bad")).status, 401);
    assert.ok(VIEW_LINK_MAX_DAYS >= 90);
  });

  it("every link is built on the server that made it, and carries its own preview API address", async () => {
    const r = await mint({ requestId: "email-server-1", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] });
    assert.equal(r.json.baseUrl, base, "the address Salesforce reached the CMS on");
    assert.equal(r.json.warning, "base_url_not_public", "a local, non-HTTPS address is flagged");
    const link = r.json.links[0];
    const token = tokenOf(link.url);
    assert.equal(link.url, `${base}/v/${token}`, "the page the doctor opens when clicking the label");
    assert.equal(link.apiUrl, `${base}/api/public-view/${token}`, "the preview API that page calls");
    const viaApi = await fetch(link.apiUrl);
    assert.equal(viaApi.status, 200);
    assert.equal(((await viaApi.json()) as { documentNumber: string }).documentNumber, "Doc_P-0001");

    // A configured public address wins: behind a proxy, tunnel or separate API host, links still point at the CMS the doctor can reach.
    process.env.PUBLIC_BASE_URL = "https://cms.allergopharma.com/";
    try {
      const configured = await mint({ requestId: "email-server-2", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] });
      assert.equal(configured.json.baseUrl, "https://cms.allergopharma.com");
      assert.equal(configured.json.warning, undefined);
      assert.match(configured.json.links[0].url, /^https:\/\/cms\.allergopharma\.com\/v\/[\w-]{30,}$/);
      assert.match(configured.json.links[0].apiUrl, /^https:\/\/cms\.allergopharma\.com\/api\/public-view\/[\w-]{30,}$/);
    } finally {
      delete process.env.PUBLIC_BASE_URL;
    }
  });

  it("the main document is always linked, first and marked, whether or not the rep attached more", async () => {
    await tdb.run(
      `INSERT INTO crm_email_template_lifecycle
         (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id, allowed_content_ids, source_document_id)
       VALUES ('tpl_main', 1, 's', '<p>b</p>', 'published', 'Tpl_E-0002', ?, ?)`,
      [JSON.stringify(["Doc_P-0001"]), docB],
    );
    const urls = (r: { json: Record<string, any> }) => (r.json.links as any[]).map((l) => [l.cmsDocumentId, l.ok, l.main === true]);

    // The rep attached only the extra document: the main one (Doc_P-0002) is still there, first.
    const attached = await mint({ requestId: "email-main-1", templateCmsDocumentId: "Tpl_E-0002", documents: ["Doc_P-0001"] });
    assert.deepEqual(urls(attached), [["Doc_P-0002", true, true], ["Doc_P-0001", true, false]]);
    assert.ok(attached.json.links[0].url.includes("/v/"), "a CMS view link, not a storage address");

    // Salesforce names no documents: every document of the template.
    const all = await mint({ requestId: "email-main-2", templateCmsDocumentId: "Tpl_E-0002" });
    assert.equal(all.status, 200);
    assert.deepEqual(urls(all), [["Doc_P-0002", true, true], ["Doc_P-0001", true, false]]);

    // The main document is never listed twice, and a template without one just links what it allows.
    const twice = await mint({ requestId: "email-main-3", templateCmsDocumentId: "Tpl_E-0002", documents: ["Doc_P-0002", "Doc_P-0001"] });
    assert.equal(twice.json.links.length, 2);
    const noMain = await mint({ requestId: "email-main-4", templateCmsDocumentId: "Tpl_E-0001" });
    assert.equal(noMain.json.links.every((l: any) => l.main !== true), true);
    assert.equal(noMain.json.links.find((l: any) => l.cmsDocumentId === "Doc_P-0001").ok, true);

    // The doctor can open it, and recalling the email closes it.
    const link = tokenOf(attached.json.links[0].url);
    assert.equal((await meta(link)).status, 200);
    await fetch(`${base}/api/integrations/crm/view-links/revoke`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "email-main-1" }) });
    assert.equal((await meta(link)).status, 404);
  });

  it("a template's permanent links show the approved copy they were made for (P0-3), and stop with the template", async () => {
    const { mintTemplateViewLinks } = await import("../src/services/crmEmailViewLinks.js");
    const lc = { cms_document_id: "Tpl_E-0001", source_document_id: null, allowed_content_ids: JSON.stringify(["Doc_P-0001"]), attachment_labels: JSON.stringify({ "Doc_P-0001": "Product brochure" }), valid_until: null };
    const links = await mintTemplateViewLinks(tdb, TENANT_ID, lc, base);
    const link = links.find((l) => l.cmsDocumentId === "Doc_P-0001")!;
    assert.equal(link.ok, true);
    assert.equal(link.label, "Product brochure");
    assert.equal((await mintTemplateViewLinks(tdb, TENANT_ID, lc, base))[0].url, link.url, "the same link every time: stable across re-publishing");
    const permanentToken = tokenOf(link.url!);
    const perEmail = tokenOf((await mint({ requestId: "email-perm-1", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] })).json.links[0].url);
    assert.notEqual(permanentToken, perEmail);

    assert.deepEqual(Buffer.from(await (await fileOf(permanentToken)).arrayBuffer()), WATERMARKED);

    // Another file arrives on the document: neither link changes what it shows. A template link is pinned to the
    // approved copy it was published with (P0-3); a new approved version makes the template expire for review.
    const ver = (await tdb.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [docA]))!;
    const NEWER = Buffer.from("%PDF-1.4 NEWER-APPROVED-COPY");
    const ins = await tdb.run(
      `INSERT INTO assets (document_id, document_version_id, file_name, mime_type, file_path, file_size, is_locked, watermarked_file_path, uploaded_by, storage_provider, asset_version)
       VALUES (?, ?, 'card-v2.pdf', 'application/pdf', '', 10, 1, NULL, ?, 'local', 2)`,
      [docA, ver.current_version_id, fx.users.author],
    );
    const newId = Number(ins.lastInsertRowid);
    file(`${TENANT_ID}/${docA}/${newId}.pdf`, NEWER);
    file(`${TENANT_ID}/${docA}/${newId}_wm.pdf`, NEWER);
    await tdb.run("UPDATE assets SET file_path = ?, watermarked_file_path = ? WHERE id = ?", [`${TENANT_ID}/${docA}/${newId}.pdf`, `${TENANT_ID}/${docA}/${newId}_wm.pdf`, newId]);
    assert.deepEqual(Buffer.from(await (await fileOf(permanentToken)).arrayBuffer()), WATERMARKED, "the permanent link keeps the approved copy");
    assert.deepEqual(Buffer.from(await (await fileOf(perEmail)).arrayBuffer()), WATERMARKED, "an email's link keeps the copy that was sent");
    await tdb.run("DELETE FROM assets WHERE id = ?", [newId]);

    // It lives exactly as long as the template is published.
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'withdrawn' WHERE cms_document_id = 'Tpl_E-0001'");
    assert.equal((await meta(permanentToken)).status, 404);
    assert.equal((await meta(perEmail)).status, 200, "a per-email link does not depend on the template staying published");
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'published' WHERE cms_document_id = 'Tpl_E-0001'");
    assert.equal((await meta(permanentToken)).status, 200, "and it comes back when the template is published again");
  });

  it("diagnoses a link from an email: why it opens or does not", async () => {
    const { diagnoseViewLink } = await import("../src/services/crmEmailViewLinks.js");
    const host = new URL(base).host;
    const check = (u: string, h = host) => diagnoseViewLink(makeDb(pool), TENANT_ID, u, h);

    const good = (await mint({ requestId: "email-diag-1", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] })).json.links[0].url as string;
    const ok = await check(good);
    assert.equal(ok.ok, true);
    assert.equal(ok.document?.documentNumber, "Doc_P-0001");
    assert.ok(ok.warnings.some((w) => /not https/.test(w)), "plain http is flagged");

    const tokenPart = good.split("/v/")[1];
    assert.equal((await check(`${base}/api/public-view/${tokenPart}`)).ok, true, "the preview API address of the same link is understood too");
    assert.ok((await check(good, "cmsbeta.sciagen.ai")).warnings.some((w) => /Each environment/.test(w)), "a link from another server says so");

    // The mistakes seen in practice.
    assert.equal((await check("https://allegopharma-cms.s3.ap-south-2.amazonaws.com/allegpharma-dev/3/13/12.pdf")).code, "storage_address");
    assert.equal((await check(`${base}/v/`)).code, "no_token");
    assert.equal((await check(`${base}/v`)).code, "no_token");
    assert.equal((await check(`${base}/app/documents/12`)).code, "not_cms_link");
    assert.equal((await check("not a link")).code, "invalid_url");
    assert.equal((await check(`${base}/v/${"A".repeat(43)}`)).code, "unknown");

    // Closed links say why.
    await tdb.run("UPDATE crm_email_view_links SET expires_at = '2020-01-01 00:00:00' WHERE token_hash = ?", [hashToken(tokenPart)]);
    assert.equal((await check(good)).code, "expired");
    await tdb.run("UPDATE crm_email_view_links SET expires_at = '2099-01-01 00:00:00', revoked_at = '2026-01-01 00:00:00' WHERE token_hash = ?", [hashToken(tokenPart)]);
    assert.equal((await check(good)).code, "revoked");
    await tdb.run("UPDATE crm_email_view_links SET revoked_at = NULL WHERE token_hash = ?", [hashToken(tokenPart)]);
    assert.equal((await check(good)).ok, true);
  });

  it("the recipient is optional: only a masked form is ever stored, and a bad address is refused", async () => {
    const base0 = { requestId: "email-rcpt", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] };
    const bad = await mint({ ...base0, recipientEmail: "not-an-email" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "invalid_recipient_email");
    const ok = await mint({ ...base0, recipientEmail: "doctor@example.com" });
    assert.equal(ok.json.links[0].ok, true);
    const row = (await tdb.get<Record<string, unknown>>("SELECT * FROM crm_email_view_links WHERE request_id = 'email-rcpt'"))!;
    assert.equal(row.recipient_masked, "d***@example.com");
    assert.ok(!JSON.stringify(row).includes("doctor@example.com"), "the address itself is not kept");
    assert.ok(!("recipient_email_enc" in row) && !("otp_hash" in row), "no code or encrypted address columns remain");
    assert.equal((await mint({ requestId: "email-norcpt", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] })).json.links[0].ok, true);
  });

  it("the link opens the APPROVED WATERMARKED copy straight away: inline, uncached, never a storage URL", async () => {
    const token = await freshToken("email-v");
    const m = await meta(token);
    assert.equal(m.status, 200);
    assert.match(m.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(m.headers.get("x-content-type-options"), "nosniff");
    assert.equal(m.headers.get("x-frame-options"), "DENY");
    assert.equal(m.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(m.headers.get("x-robots-tag") ?? "", /noindex/);
    const body = (await m.json()) as Record<string, string>;
    assert.equal(body.kind, "pdf");
    assert.equal(body.documentNumber, "Doc_P-0001");
    assert.equal(body.fileUrl, `/api/public-view/${token}/file`);
    assert.ok(!JSON.stringify(body).match(/amazonaws|uploads|file_path|verification/i));

    const f = await fileOf(token);
    assert.equal(f.status, 200);
    assert.equal(f.headers.get("content-type"), "application/pdf");
    assert.equal(f.headers.get("content-disposition"), "inline", "no filename, nothing invites a save-as");
    assert.match(f.headers.get("cache-control") ?? "", /no-store/);
    assert.match(f.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.deepEqual(Buffer.from(await f.arrayBuffer()), WATERMARKED, "never the unwatermarked original");

    // Range requests work (pdf.js / video seeking).
    const part = await fileOf(token, { Range: "bytes=0-3" });
    assert.equal(part.status, 206);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString(), "%PDF");
    // There is no code or session step any more.
    for (const step of ["code", "verify", "logout"]) {
      const r = await fetch(`${base}/api/public-view/${token}/${step}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.ok(r.status === 401 || r.status === 404, `${step} no longer exists (got ${r.status})`);
    }
  });

  it("other sites, frames and direct navigation cannot reach the content", async () => {
    const token = await freshToken("email-origin");
    assert.equal((await fileOf(token, { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" })).status, 200, "our own page works");
    for (const h of [
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document" },
      { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe" },
      { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "embed" },
      { Origin: "https://evil.example" },
    ]) {
      assert.equal((await fileOf(token, h)).status, 404, JSON.stringify(h));
      assert.equal((await meta(token, h)).status, 404, JSON.stringify(h));
    }
  });

  it("every failure is the same 404; bad tokens reveal nothing", async () => {
    const a = await meta("nonexistent_token_1234567890abc");
    const b = await meta("short");
    assert.equal(a.status, 404);
    assert.equal(b.status, 404);
    assert.deepEqual(await a.json(), { error: "not_available" });
    assert.deepEqual(await b.json(), { error: "not_available" });
  });

  it("access ends the moment the document is withdrawn, expires, is superseded, disabled, replaced by a new version, or the email is recalled", async () => {
    const expectDenied = async (label: string, mutate: () => Promise<unknown>, restore: () => Promise<unknown>) => {
      const token = await freshToken(`live-${label}`);
      assert.equal((await fileOf(token)).status, 200, `${label}: viewable before`);
      await mutate();
      assert.equal((await meta(token)).status, 404, `${label}: blocked after`);
      assert.equal((await fileOf(token)).status, 404, `${label}: file blocked after`);
      await restore();
    };

    await expectDenied(
      "superseded",
      () => tdb.run("UPDATE documents SET superseded_at = '2026-02-01 00:00:00' WHERE id = ?", [docA]),
      () => tdb.run("UPDATE documents SET superseded_at = NULL WHERE id = ?", [docA]),
    );
    await expectDenied(
      "doc-expired",
      () => tdb.run("UPDATE documents SET expires_at = '2020-01-01 00:00:00' WHERE id = ?", [docA]),
      () => tdb.run("UPDATE documents SET expires_at = NULL WHERE id = ?", [docA]),
    );
    await expectDenied(
      "disabled",
      () => tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [docA]),
      () => tdb.run("UPDATE documents SET is_disabled = 0 WHERE id = ?", [docA]),
    );
    await expectDenied(
      "non-promotional",
      () => tdb.run("UPDATE documents SET content_type = 'non_promotional' WHERE id = ?", [docA]),
      () => tdb.run("UPDATE documents SET content_type = 'promotional' WHERE id = ?", [docA]),
    );
    const prevVersion = (await tdb.get<{ current_version_id: number }>("SELECT current_version_id FROM documents WHERE id = ?", [docA]))!.current_version_id;
    await expectDenied(
      "new-version",
      async () => {
        const v = await tdb.run(
          `INSERT INTO document_versions (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
           VALUES (?, 2, 1, 0, 'draft', 'update', '{}', ?)`,
          [docA, fx.users.author],
        );
        await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [Number(v.lastInsertRowid), docA]);
      },
      () => tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [prevVersion, docA]),
    );
    await expectDenied(
      "link-expired",
      () => tdb.run("UPDATE crm_email_view_links SET expires_at = '2020-01-01 00:00:00' WHERE request_id = 'live-link-expired'"),
      async () => undefined,
    );
    await expectDenied(
      "watermark-missing",
      () => tdb.run("UPDATE assets SET watermarked_file_path = NULL WHERE document_id = ?", [docA]),
      async () => {
        const a = (await tdb.get<{ id: number; file_path: string }>("SELECT id, file_path FROM assets WHERE document_id = ?", [docA]))!;
        await tdb.run("UPDATE assets SET watermarked_file_path = ? WHERE id = ?", [a.file_path.replace(/\.pdf$/, "_wm.pdf"), a.id]);
      },
    );

    // The sender recalls the email: its links stop at once.
    const token = await freshToken("recalled");
    assert.equal((await fileOf(token)).status, 200);
    const rv = await fetch(`${base}/api/integrations/crm/view-links/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "recalled", reason: "wrong recipient" }),
    });
    assert.equal(((await rv.json()) as { revoked: number }).revoked, 1);
    assert.equal((await fileOf(token)).status, 404);
    const again = await mint({ requestId: "recalled", templateCmsDocumentId: "Tpl_E-0001", documents: ["Doc_P-0001"] });
    assert.equal(again.json.links[0].error, "revoked", "a recalled link is not silently re-created");
  });

  it("records opens and blocked requests per email (IPs hashed) and shows views with the email", async () => {
    const token = await freshToken("email-views");
    await meta(token);
    await meta(token);
    await fileOf(token);
    await fileOf(token, { "Sec-Fetch-Site": "cross-site" });

    const stats = (await getViewStatsByRequest(tdb, TENANT_ID, ["email-views", "unknown"])).get("email-views")!;
    assert.equal(stats.length, 1);
    assert.equal(stats[0].viewCount, 2);
    assert.equal(stats[0].cmsDocumentId, "Doc_P-0001");
    assert.ok(stats[0].lastViewedAt);
    assert.equal(stats[0].title !== null, true);

    const events = await tdb.all<{ kind: string; ip_hash: string | null }>(
      "SELECT e.kind, e.ip_hash FROM crm_email_view_events e JOIN crm_email_view_links l ON l.id = e.link_id WHERE l.request_id = 'email-views' ORDER BY e.id",
    );
    assert.deepEqual(events.map((e) => e.kind), ["open", "open", "file", "blocked"]);
    assert.ok(events.every((e) => !e.ip_hash || (/^[0-9a-f]{24}$/.test(e.ip_hash) && !/127\.0\.0\.1|::1/.test(e.ip_hash))));
  });

  it("the token is bound to tenant, email, document and version", () => {
    const t = deriveViewToken(1, "e1", 10, 5);
    assert.equal(t, deriveViewToken(1, "e1", 10, 5));
    for (const other of [deriveViewToken(2, "e1", 10, 5), deriveViewToken(1, "e2", 10, 5), deriveViewToken(1, "e1", 11, 5), deriveViewToken(1, "e1", 10, 6)]) {
      assert.notEqual(t, other);
    }
    assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  });
});
