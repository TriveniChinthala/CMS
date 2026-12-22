import "./helpers/loadTestEnv.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { enableCrm } from "./helpers/crmFeature.js";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { crmFunctionsForTenant, getCrmOAuthSettings } from "../src/services/crmOAuth.js";
import { createNotification } from "../src/services/notifications.js";
import { ensurePublishingChannels, listVisibleChannels } from "../src/services/publishing/channels.js";

// CRM is opt-in per tenant: a tenant the platform admin has not switched it on for sees nothing of it.

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = fs.readFileSync(path.resolve(here, "../src/db/pg-migrations/195_crm_functions_opt_in.sql"), "utf8");

describe("a tenant without CRM", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let userId: number;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    const tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Plain', 'plain') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    userId = Number((await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES ('a@plain.test', 'x', 'A', 'active') RETURNING id",
    ))!.id);
  });

  const settings = (distribution: number, email: number) =>
    enableCrm(tdb, { distribution: distribution === 1, email_template: email === 1 });
  const functions = async () => crmFunctionsForTenant(await getCrmOAuthSettings(tdb));
  const crmNotes = async () => Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM in_app_notifications WHERE type = 'crm_email_review'"))!.n);

  it("has both functions off when it was never set up", async () => {
    const f = await functions();
    assert.equal(f.distribution, false);
    assert.equal(f.email_template, false);
  });

  it("has nothing of CRM while the connection's Enabled switch is off, whatever the function switches say", async () => {
    await settings(1, 1);
    assert.deepEqual([(await functions()).distribution, (await functions()).email_template], [true, true]);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET enabled = 0");
    assert.deepEqual([(await functions()).distribution, (await functions()).email_template], [false, false]);
    await createNotification(tdb, userId, "crm_email_review", "Email", null, "/app/admin/crm-email-templates");
    assert.equal(await crmNotes(), 0);
    await ensurePublishingChannels(rawDb);
    assert.ok(!(await listVisibleChannels(tdb)).some((c) => c.channel_code === "clm" || c.channel_code === "crm"));
  });

  it("gets no CRM notification for a function that is off", async () => {
    await createNotification(tdb, userId, "crm_email_review", "Email", null, "/app/admin/crm-email-templates");
    await createNotification(tdb, userId, "crm_email_review", "Content", null, "/app/distribution");
    assert.equal(await crmNotes(), 0);
    await settings(1, 0);
    await createNotification(tdb, userId, "crm_email_review", "Email", null, "/app/admin/crm-email-templates");
    assert.equal(await crmNotes(), 0, "Approved Email is still off");
    await createNotification(tdb, userId, "crm_email_review", "Content", null, "/app/distribution");
    assert.equal(await crmNotes(), 1);
  });

  it("sees no CRM publishing channel", async () => {
    await ensurePublishingChannels(rawDb);
    const hidden = await listVisibleChannels(tdb);
    assert.ok(!hidden.some((c) => c.channel_code === "clm" || c.channel_code === "crm"));
    assert.ok(!hidden.some((c) => /CRM|CLM|Approved Email|Salesforce/i.test(c.channel_name)));
    await settings(1, 1);
    const shown = await listVisibleChannels(tdb);
    assert.ok(shown.some((c) => c.channel_code === "clm"));
    assert.ok(shown.some((c) => c.channel_code === "approved_email"), "rep-sent Approved Email with the function on");
    assert.ok(shown.some((c) => c.channel_code === "email" && c.channel_name === "Mass Email (Head Office)"), "mass email is always there");
  });

  it("migration 195 switches off tenants with no credentials and deletes nothing", async () => {
    await settings(1, 1);
    await tdb.run("UPDATE tenant_crm_oauth_settings SET client_id = ''");
    await pool.query(MIGRATION);
    assert.equal((await functions()).distribution, false);
    assert.equal((await functions()).email_template, false);

    await tdb.run("UPDATE tenant_crm_oauth_settings SET client_id = 'cid', distribution_enabled = 1, email_template_enabled = 1");
    const secret = (await getCrmOAuthSettings(tdb))?.client_secret_enc;
    await pool.query(MIGRATION);
    const row = await getCrmOAuthSettings(tdb);
    assert.equal(row?.client_id, "cid");
    assert.equal(row?.client_secret_enc, secret);
    assert.equal((await functions()).distribution, true);
    assert.equal((await functions()).email_template, true);
  });
});
