import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { encryptCrmSecret } from "../src/services/crmOAuth.js";
import { getSenderIdentity, saveSenderIdentity, snapshotMarketAndSender } from "../src/services/crmEmailMarket.js";
import { buildCrmPayload, computeBindingHash, type CrmEmailTemplateLifecycle } from "../src/services/crmEmailTemplates.js";
import { CrmEmailTemplateServiceError } from "../src/services/crmEmailTemplateError.js";
import { normalizeEmailLog, recordEmailLog } from "../src/services/crmEmailLog.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 5: the market (P1-4) and sender (P1-11) an Approved Email is approved with, and delivery tracking (P1-10).

describe("Approved Email: market, sender and delivery tracking (migration 189)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let tenantId: number;
  let userId: number;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Mkt', 'mkt') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    userId = Number((await tdb.get<{ id: number }>("INSERT INTO users (email, password_hash, name, status) VALUES ('u@mkt.test', 'x', 'U', 'active') RETURNING id"))!.id);
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings (token_name, grant_type, access_token_url, client_id, client_secret_enc, api_url, email_api_url, enabled)
       VALUES ('Salesforce', 'client_credentials', 'https://login.sf.mock/oauth/token', 'cid', ?, 'https://sf.mock/a', 'https://sf.mock/b', 1)`,
      [await encryptCrmSecret("s")],
    );
    await tdb.run("INSERT INTO countries_in_scope (country_code, country_name) VALUES ('IN', 'India'), ('DE', 'Germany')");
  });

  const errorFields = async (input: Record<string, unknown>) => {
    try { await saveSenderIdentity(tdb, input); return null; } catch (e) { return Object.keys(((e as CrmEmailTemplateServiceError).details as { fields: Record<string, string> }).fields).sort(); }
  };

  it("P1-11: the sender identity is validated and stored per tenant; default is the rep", async () => {
    assert.deepEqual(await getSenderIdentity(tdb), { display: "rep", companyName: null, replyTo: "rep", replyToAddress: null });
    assert.deepEqual(await errorFields({ display: "company", replyTo: "fixed", replyToAddress: "nope" }), ["companyName", "replyToAddress"]);
    assert.deepEqual(await errorFields({ display: "x" }), ["display", "replyTo"]);
    const saved = await saveSenderIdentity(tdb, { display: "company", companyName: "Example Pharma", replyTo: "fixed", replyToAddress: "MedInfo@Example.com" });
    assert.deepEqual(saved, { display: "company", companyName: "Example Pharma", replyTo: "fixed", replyToAddress: "medinfo@example.com" });
  });

  it("P1-4: the submission copies the source document's countries and language and the tenant sender", async () => {
    const docId = await seedLinkedDocument(tdb, "MKT_P-0001", userId);
    await tdb.run("UPDATE documents SET countries_json = ?, languages_json = ? WHERE id = ?", [JSON.stringify(["in", "DE", "IN"]), JSON.stringify(["english"]), docId]);
    await saveSenderIdentity(tdb, { display: "rep", replyTo: "fixed", replyToAddress: "medinfo@example.com" });
    const id = Number((await tdb.get<{ id: number }>(
      `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, source_document_id, cms_document_id)
       VALUES ('k', 1, 'S', '<p>B</p>', 'in_mlr_review', ?, 'MKT_E-1') RETURNING id`, [docId],
    ))!.id);
    await snapshotMarketAndSender(tdb, id);
    const lc = (await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;
    assert.equal(lc.allowed_countries, JSON.stringify(["DE", "IN"]));
    assert.equal(lc.language_code, "english");
    assert.equal(JSON.parse(lc.sender_json!).replyToAddress, "medinfo@example.com");

    const payload = buildCrmPayload(lc, { subject: "S", bodyText: "B", hash: "h", json: "{}", fields: [], attachments: [], documentNumbers: [], inlineLinks: false, placesDocuments: false } as never, { countryNames: { IN: "India", DE: "Germany" } });
    assert.deepEqual(payload.allowedCountries, [{ code: "DE", name: "Germany" }, { code: "IN", name: "India" }]);
    assert.equal(payload.languageCode, "english");
    assert.deepEqual(payload.sender, { display: "rep", displayName: null, replyTo: "medinfo@example.com" });
  });

  it("the binding hash covers market and sender, and is unchanged for rows without them", () => {
    const base = {
      render_hash: "r", body_html_snapshot: "<p>B</p>", body_text_frozen: null, subject_snapshot: "S", preheader_snapshot: null,
      headline_snapshot: null, footer_text: null, product_id: null, cms_document_id: "T", version: 1,
    };
    const approved = { validFrom: null, validUntil: null, documentVersions: {} };
    const plain = computeBindingHash(base, approved);
    assert.equal(computeBindingHash({ ...base, allowed_countries: null, language_code: null, sender_json: null }, approved), plain, "older approvals keep their hash");
    const withMarket = computeBindingHash({ ...base, allowed_countries: '["IN"]' }, approved);
    assert.notEqual(withMarket, plain);
    assert.notEqual(computeBindingHash({ ...base, allowed_countries: '["IN","DE"]' }, approved), withMarket);
    assert.notEqual(computeBindingHash({ ...base, sender_json: JSON.stringify({ display: "company", companyName: "X", replyTo: "rep", replyToAddress: null }) }, approved), plain);
  });

  it("P1-10: delivery reports merge forward only; counts only grow; a bad report is refused", async () => {
    const entry = (delivery: unknown) => normalizeEmailLog({ requestId: "SE-1", cmsDocumentId: "MKT_E-1", status: "sent", delivery });
    await recordEmailLog(tdb, tenantId, entry({ status: "accepted" }), null);
    await recordEmailLog(tdb, tenantId, entry({ status: "delivered", deliveredAt: "2026-12-03 10:00:00", openCount: 2, firstOpenedAt: "2026-12-03 11:00:00" }), null);
    await recordEmailLog(tdb, tenantId, entry({ status: "accepted", openCount: 1, clickCount: 1, lastClickedAt: "2026-12-03 12:00:00" }), null);
    const row = (await tdb.get<Record<string, unknown>>("SELECT * FROM crm_email_send_log WHERE request_id = 'SE-1'"))!;
    assert.equal(row.delivery_status, "delivered", "a late 'accepted' does not undo 'delivered'");
    assert.equal(Number(row.open_count), 2, "the open count never goes down");
    assert.equal(Number(row.click_count), 1);
    assert.equal(row.first_opened_at, "2026-12-03 11:00:00");
    assert.equal(row.last_clicked_at, "2026-12-03 12:00:00");
    assert.throws(() => entry({ status: "teleported" }), (e: unknown) => e instanceof CrmEmailTemplateServiceError && e.code === "invalid_email_log");
    assert.throws(() => entry({ openCount: -1 }), (e: unknown) => e instanceof CrmEmailTemplateServiceError);
  });
});
