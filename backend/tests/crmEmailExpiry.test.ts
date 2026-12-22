import "./helpers/loadTestEnv.js";
import { enableCrmEmailFeature } from "./helpers/crmFeature.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { runCrmEmailExpiryReminders } from "../src/services/crmEmailExpiryReminders.js";
import { capAtLinkedExpiry } from "../src/services/crmEmailTemplates.js";
import { saveRequiredContent } from "../src/services/crmEmailRequiredContent.js";
import { seedLinkedDocument } from "./helpers/crmWorkflowFixture.js";

// Sprint 3, P1-12: an Approved Email never outlives what it links or carries, and people are reminded to re-certify.

const DAY = 86_400_000;
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

describe("Approved Email: expiry cap and re-certification reminders (migration 187)", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
  const rawDb: Db = makeDb(pool);
  let tdb: TenantDb;
  let adminId: number;
  let authorId: number;

  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { await pool.end(); });

  beforeEach(async () => {
    await truncateAllTenants(pool);
    const tenantId = (await rawDb.get<{ id: number }>("INSERT INTO tenants (name, slug) VALUES ('Exp', 'exp') RETURNING id"))!.id;
    tdb = getTenantDb(rawDb, tenantId);
    // The platform admin has Approved Email on for this tenant.
    await enableCrmEmailFeature(tdb);
    const user = async (email: string) => Number((await tdb.get<{ id: number }>(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active') RETURNING id", [email, email],
    ))!.id);
    adminId = await user("admin@exp.test");
    authorId = await user("author@exp.test");
    const role = (await tdb.get<{ id: number }>("INSERT INTO roles (name, slug) VALUES ('Tenant Admin', 'tenant-admin') RETURNING id"))!.id;
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [adminId, role]);
  });

  const template = async (status: string, validUntil: string | null, key = "k") => Number((await tdb.get<{ id: number }>(
    `INSERT INTO crm_email_template_lifecycle (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, valid_until, submitted_by, template_name, cms_document_id)
     VALUES (?, 1, 'S', '<p>B</p>', ?, ?, ?, 'Follow-up', ?) RETURNING id`,
    [key, status, validUntil, authorId, `Exp_E-${key}`],
  ))!.id);
  const notes = async (userId: number) => (await tdb.all<{ message: string }>("SELECT message FROM in_app_notifications WHERE user_id = ? ORDER BY id", [userId])).map((n) => n.message);

  it("reminds the author and admins at 30, 7 and 1 day(s), once each", async () => {
    const t0 = Date.now();
    const id = await template("published", at(t0 + 20 * DAY));
    await template("withdrawn", at(t0 + 20 * DAY), "gone");
    await template("approved", at(t0 + 90 * DAY), "far");

    assert.equal(await runCrmEmailExpiryReminders(rawDb, t0), 1);
    let author = await notes(authorId);
    assert.equal(author.length, 1);
    assert.match(author[0], /"Follow-up" expires on .* \(20 days left\)\. Reps can send it until then/);
    assert.equal((await notes(adminId)).length, 1, "the admins too");
    assert.equal(await runCrmEmailExpiryReminders(rawDb, t0), 0, "once per threshold");

    assert.equal(await runCrmEmailExpiryReminders(rawDb, t0 + 14 * DAY), 1, "the 7-day reminder");
    assert.equal(await runCrmEmailExpiryReminders(rawDb, t0 + 19.5 * DAY), 1, "the last-day reminder");
    author = await notes(authorId);
    assert.equal(author.length, 3);
    const sent = (await tdb.get<{ expiry_reminders_sent: string }>("SELECT expiry_reminders_sent FROM crm_email_template_lifecycle WHERE id = ?", [id]))!;
    assert.deepEqual(JSON.parse(sent.expiry_reminders_sent), [30, 7, 1]);
  });

  it("validity is capped at the earliest expiry of a linked document or a required-content document", async () => {
    const linked = await seedLinkedDocument(tdb, "EXP_P-0001", authorId);
    const isi = await seedLinkedDocument(tdb, "EXP_ISI-0001", authorId);
    const far = at(Date.now() + 400 * DAY);
    const lc = { allowed_content_ids: JSON.stringify(["EXP_P-0001"]), source_document_id: null, product_id: null };
    assert.equal(await capAtLinkedExpiry(tdb, lc, far), far, "nothing expires: unchanged");

    const linkedExpiry = at(Date.now() + 200 * DAY);
    // documents.expires_at is text, written by the app as an ISO string.
    await tdb.run("UPDATE documents SET expires_at = ? WHERE id = ?", [`${linkedExpiry.replace(" ", "T")}.000Z`, linked]);
    assert.equal(await capAtLinkedExpiry(tdb, lc, far), linkedExpiry);
    assert.equal(await capAtLinkedExpiry(tdb, lc, null), linkedExpiry, "an open end gets the cap");

    await saveRequiredContent(tdb, { productId: null, kind: "isi", documentId: isi, text: "Safety text.", actorId: adminId });
    const isiExpiry = at(Date.now() + 100 * DAY);
    await tdb.run("UPDATE documents SET expires_at = ? WHERE id = ?", [`${isiExpiry.replace(" ", "T")}.000Z`, isi]);
    assert.equal(await capAtLinkedExpiry(tdb, lc, far), isiExpiry, "the required content's source counts too");
  });
});
