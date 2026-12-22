/**
 * Scheduled report delivery — Roadmap #101.
 *
 * The tick is the interesting part, and what these tests hold it to:
 *
 *  - DUE MEANS DUE. A schedule whose next_run_at is in the future does not
 *    fire, and an inactive one never fires however overdue it looks. Both are
 *    asserted directly, because "it fired when it shouldn't have" is a
 *    report emailed to an outside address that nobody asked for.
 *
 *  - THE ATTACHMENT IS REAL. Not "an email was sent" — the CSV handed to the
 *    mailer is parsed and its rows are checked against the seeded data, and the
 *    PDF is loaded and its text read back. A delivery that mails an empty file
 *    every night is a working scheduler and a broken feature.
 *
 *  - ONE FAILURE IS NOT A TICK FAILURE. A schedule whose send throws must not
 *    cost the next tenant's schedule its delivery. That is asserted with a
 *    sender that throws for one tenant and succeeds for the other.
 *
 *  - TENANT ISOLATION. Two tenants, each with a schedule, each with documents
 *    the other must never receive.
 *
 * The mailer is injected rather than module-mocked: this suite runs without
 * --experimental-test-module-mocks (see tests/cloudwatchMetrics.test.ts), so an
 * injectable seam is the house pattern, and it is also the only way to inspect
 * the Buffer that would have gone out.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { TEST_URL, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { isOfficeConversionAvailable } from "../src/services/officeConversion.js";
import { extractPdfText } from "../src/services/claimScan.js";
import {
  ReportScheduleError,
  computeNextRun,
  createReportSchedule,
  deleteReportSchedule,
  listReportSchedules,
  normaliseRecipients,
  processDueReportSchedules,
  updateReportSchedule,
  type ReportEmailSender,
} from "../src/services/reportSchedule.js";
import { createSavedReport } from "../src/services/savedReport.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
after(async () => { await pool.end().catch(() => undefined); });

let slugCounter = 0;
function uniqueSlug(prefix: string): string {
  slugCounter += 1;
  return `${prefix}-${process.pid}-${slugCounter}-${Math.floor(Math.random() * 1e6)}`;
}

// ---------------------------------------------------------------------------
// Fixture: a self-contained tenant with one document and one saved report
// ---------------------------------------------------------------------------

interface TenantFixture {
  tenantId: number;
  userId: number;
  adminRoleId: number;
  brandId: number;
  objectTypeId: number;
  lifecycleId: number;
  stageId: number;
}

let docSeq = 0;

async function seedTenant(
  client: pg.PoolClient,
  label: string,
  docTitles: string[],
): Promise<TenantFixture> {
  const idOf = async (sql: string, params: unknown[]): Promise<number> =>
    (await client.query<{ id: number }>(sql, params)).rows[0]!.id;

  const tenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug(label)],
  );
  const adminRoleId = await idOf(
    "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Tenant Admin', 'tenant-admin') RETURNING id",
    [tenantId],
  );
  const userId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', $3, 'active') RETURNING id`,
    [tenantId, `${uniqueSlug(label)}@test.local`, `${label} owner`],
  );
  await client.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
    [tenantId, userId, adminRoleId],
  );
  const brandId = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, $2) RETURNING id",
    [tenantId, `${label} brand`],
  );
  const objectTypeId = await idOf(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'SCH') RETURNING id",
    [tenantId],
  );
  const lifecycleId = await idOf(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1) RETURNING id`,
    [tenantId, objectTypeId],
  );
  const stageId = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index)
     VALUES ($1, $2, 'Draft', 'draft', 0) RETURNING id`,
    [tenantId, lifecycleId],
  );

  for (const title of docTitles) {
    docSeq += 1;
    await client.query(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
          created_by, content_type, brand_id, target_country)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'promotional',$8,'IN')`,
      [
        tenantId, objectTypeId, lifecycleId,
        `SCH-2026-${String(docSeq).padStart(4, "0")}`, title, stageId, userId, brandId,
      ],
    );
  }

  return { tenantId, userId, adminRoleId, brandId, objectTypeId, lifecycleId, stageId };
}

function tdbFor(db: Db, tenantId: number): TenantDb {
  return getTenantDb(db, tenantId) as unknown as TenantDb;
}

const DEFINITION = {
  entity: "documents",
  fields: ["document_number", "title", "brand_name"],
  filters: [],
  groupBy: null,
  sort: [{ field: "title", direction: "asc" }],
};

/** A recording mailer. `behaviour` decides what happens per recipient. */
function recordingSender(behaviour?: (to: string) => "ok" | "reject" | "throw") {
  const calls: Array<{
    to: string;
    subject: string;
    html: string;
    attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
    tenantId?: number;
  }> = [];
  const send: ReportEmailSender = async (o) => {
    calls.push({
      to: o.to, subject: o.subject, html: o.html,
      attachments: o.attachments, tenantId: o.tenantId,
    });
    const verdict = behaviour ? behaviour(o.to) : "ok";
    if (verdict === "throw") throw new Error("smtp exploded");
    if (verdict === "reject") return { sent: false, error: "smtp_not_configured" };
    return { sent: true };
  };
  return { calls, send };
}

/** Force a schedule's due time, bypassing the service's own scheduling. */
async function setDue(client: pg.PoolClient, scheduleId: number, when: Date | null, active = true) {
  await client.query(
    "UPDATE report_schedules SET next_run_at = COALESCE($2, next_run_at), is_active = $3 WHERE id = $1",
    [scheduleId, when, active],
  );
}

// ---------------------------------------------------------------------------
// Validation and CRUD
// ---------------------------------------------------------------------------

describe("reportSchedule — validation", () => {
  it("normalises, de-duplicates and lower-cases recipients", () => {
    assert.deepEqual(
      normaliseRecipients([" Auditor@Example.COM ", "auditor@example.com", "b@example.org"]),
      ["auditor@example.com", "b@example.org"],
    );
    assert.deepEqual(
      normaliseRecipients("a@example.com, b@example.com; c@example.com"),
      ["a@example.com", "b@example.com", "c@example.com"],
    );
  });

  it("rejects a malformed address and an empty list", () => {
    assert.throws(
      () => normaliseRecipients(["not-an-email"]),
      (e: unknown) => e instanceof ReportScheduleError && e.code === "invalid_email",
    );
    assert.throws(
      () => normaliseRecipients([]),
      (e: unknown) => e instanceof ReportScheduleError && e.code === "no_recipients",
    );
  });

  it("advances the next run by the frequency, from the run time", () => {
    const from = new Date("2026-03-10T06:00:00.000Z");
    assert.equal(computeNextRun("daily", from).toISOString(), "2026-03-11T06:00:00.000Z");
    assert.equal(computeNextRun("weekly", from).toISOString(), "2026-03-17T06:00:00.000Z");
    assert.equal(computeNextRun("monthly", from).toISOString(), "2026-04-10T06:00:00.000Z");
  });

  it("creates, lists, updates and deletes a schedule", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "sched", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Inventory", DEFINITION, false);

      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id,
        frequency: "weekly",
        recipients: ["auditor@example.com"],
        format: "csv",
      });
      assert.equal(schedule.frequency, "weekly");
      assert.deepEqual(schedule.recipient_emails, ["auditor@example.com"]);
      assert.equal(schedule.is_active, true);
      assert.equal(schedule.report_name, "Inventory");

      const list = await listReportSchedules(tdb, fx.userId);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.id, schedule.id);

      const paused = await updateReportSchedule(tdb, fx.userId, false, schedule.id, {
        isActive: false, recipients: ["a@example.com", "b@example.com"],
      });
      assert.equal(paused.is_active, false);
      assert.equal(paused.recipient_emails.length, 2);

      await deleteReportSchedule(tdb, fx.userId, false, schedule.id);
      assert.equal((await listReportSchedules(tdb, fx.userId)).length, 0);
    });
  });

  it("refuses a schedule on a report the user cannot see", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "schedown", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const other = (await client.query<{ id: number }>(
        `INSERT INTO users (tenant_id, email, password_hash, name, status)
         VALUES ($1, $2, 'x', 'Other', 'active') RETURNING id`,
        [fx.tenantId, `${uniqueSlug("other")}@test.local`],
      )).rows[0]!.id;

      const priv = await createSavedReport(tdb, fx.userId, "Private", DEFINITION, false);
      await assert.rejects(
        () => createReportSchedule(tdb, other, {
          savedReportId: priv.id, frequency: "daily", recipients: ["x@example.com"],
        }),
        (e: unknown) => (e as { code?: string }).code === "report_not_found",
      );

      // But a shared one is schedulable by anyone in the tenant.
      const shared = await createSavedReport(tdb, fx.userId, "Shared", DEFINITION, true);
      const ok = await createReportSchedule(tdb, other, {
        savedReportId: shared.id, frequency: "daily", recipients: ["x@example.com"],
      });
      assert.equal(ok.created_by, other);
      // …and the report's author cannot edit somebody else's subscription.
      await assert.rejects(
        () => updateReportSchedule(tdb, fx.userId, false, ok.id, { frequency: "weekly" }),
        (e: unknown) => (e as { code?: string }).code === "forbidden",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

describe("reportSchedule — the delivery tick", () => {
  it("fires a due schedule and attaches a real CSV of the report's rows", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "due", ["Alpha detail aid", "Beta leave-behind"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Content inventory", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id,
        frequency: "daily",
        recipients: ["auditor@example.com", "qa@example.com"],
        format: "csv",
      });

      const now = new Date("2026-03-10T06:00:00.000Z");
      await setDue(client, schedule.id, new Date("2026-03-10T05:00:00.000Z"));

      const mailer = recordingSender();
      const outcomes = await processDueReportSchedules(db, { now, sendEmail: mailer.send });

      const mine = outcomes.filter((o) => o.tenantId === fx.tenantId);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.status, "delivered");
      assert.equal(mine[0]!.sent, 2, "one email per recipient");
      assert.equal(mine[0]!.rows, 2);

      const calls = mailer.calls.filter((c) => c.tenantId === fx.tenantId);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls.map((c) => c.to).sort(), ["auditor@example.com", "qa@example.com"]);
      assert.ok(calls[0]!.subject.includes("Content inventory"));
      assert.ok(calls[0]!.subject.includes("daily"));
      assert.ok(calls[0]!.subject.includes("2026-03-10"));

      // The attachment, parsed — not merely present.
      const att = calls[0]!.attachments![0]!;
      assert.equal(att.filename, "Content_inventory-2026-03-10.csv");
      assert.match(att.contentType!, /^text\/csv/);
      assert.ok(Buffer.isBuffer(att.content));
      const csv = att.content.toString("utf8");
      const lines = csv.trim().split("\n");
      assert.equal(lines[0], "Document number,Title,Brand");
      assert.equal(lines.length, 3, `expected a header and two rows, got:\n${csv}`);
      assert.ok(csv.includes("Alpha detail aid"));
      assert.ok(csv.includes("Beta leave-behind"));
      assert.ok(csv.includes("due brand"));

      // The body carries the same rows, so it cannot disagree with the file.
      assert.ok(calls[0]!.html.includes("Alpha detail aid"));
      assert.ok(calls[0]!.html.includes("due owner"), "the run-as attribution");

      // And the schedule has moved on by exactly one day, from the run time.
      const after = await client.query<{ last_run_at: Date; next_run_at: Date }>(
        "SELECT last_run_at, next_run_at FROM report_schedules WHERE id = $1", [schedule.id],
      );
      assert.equal(after.rows[0]!.last_run_at.toISOString(), now.toISOString());
      assert.equal(after.rows[0]!.next_run_at.toISOString(), "2026-03-11T06:00:00.000Z");
    });
  });

  it("attaches a real PDF when the schedule asks for one", async (t) => {
    if (!isOfficeConversionAvailable()) {
      t.skip("LibreOffice not installed in this environment");
      return;
    }
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "duepdf", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "PDF inventory", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "monthly",
        recipients: ["auditor@example.com"], format: "pdf",
      });
      await setDue(client, schedule.id, new Date("2026-03-10T05:00:00.000Z"));

      const mailer = recordingSender();
      await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });

      const call = mailer.calls.find((c) => c.tenantId === fx.tenantId)!;
      const att = call.attachments![0]!;
      assert.equal(att.filename, "PDF_inventory-2026-03-10.pdf");
      assert.equal(att.contentType, "application/pdf");
      assert.equal(att.content.subarray(0, 5).toString("latin1"), "%PDF-");

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-pdf-assert-"));
      try {
        const p = path.join(dir, "r.pdf");
        fs.writeFileSync(p, att.content);
        const text = (await extractPdfText(p)).map((page) => page.text).join(" ");
        assert.ok(text.includes("PDF inventory"), "the report name must be typeset");
        assert.ok(text.includes("Alpha detail aid"), "a real row must be typeset");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("does not fire a schedule that is not yet due", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "notdue", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Later", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "daily", recipients: ["a@example.com"],
      });
      await setDue(client, schedule.id, new Date("2026-03-20T06:00:00.000Z"));

      const mailer = recordingSender();
      const outcomes = await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });

      assert.equal(outcomes.filter((o) => o.tenantId === fx.tenantId).length, 0);
      assert.equal(mailer.calls.filter((c) => c.tenantId === fx.tenantId).length, 0);
      // Untouched — a schedule that did not run must not have its clock moved.
      const after = await client.query<{ last_run_at: Date | null; next_run_at: Date }>(
        "SELECT last_run_at, next_run_at FROM report_schedules WHERE id = $1", [schedule.id],
      );
      assert.equal(after.rows[0]!.last_run_at, null);
      assert.equal(after.rows[0]!.next_run_at.toISOString(), "2026-03-20T06:00:00.000Z");
    });
  });

  it("never fires an inactive schedule, however overdue", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "inactive", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Paused", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "daily", recipients: ["a@example.com"],
      });
      await setDue(client, schedule.id, new Date("2020-01-01T00:00:00.000Z"), false);

      const mailer = recordingSender();
      const outcomes = await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });
      assert.equal(outcomes.filter((o) => o.tenantId === fx.tenantId).length, 0);
      assert.equal(mailer.calls.filter((c) => c.tenantId === fx.tenantId).length, 0);
    });
  });

  it("skips a schedule whose owner has been deactivated", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "gone", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Departed", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "daily", recipients: ["a@example.com"],
      });
      await setDue(client, schedule.id, new Date("2026-03-09T06:00:00.000Z"));
      await client.query("UPDATE users SET status = 'inactive' WHERE id = $1", [fx.userId]);

      const mailer = recordingSender();
      const outcomes = await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });
      const mine = outcomes.filter((o) => o.tenantId === fx.tenantId);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.status, "skipped");
      assert.equal(mine[0]!.reason, "owner_inactive");
      assert.equal(mailer.calls.filter((c) => c.tenantId === fx.tenantId).length, 0);
    });
  });

  it("delivers each tenant only its own rows", async () => {
    await withRollback(pool, async (client, db) => {
      const a = await seedTenant(client, "tenanta", ["Acme launch deck"]);
      const b = await seedTenant(client, "tenantb", ["Borealis launch deck"]);

      for (const fx of [a, b]) {
        const tdb = tdbFor(db, fx.tenantId);
        const report = await createSavedReport(tdb, fx.userId, "Inventory", DEFINITION, false);
        const schedule = await createReportSchedule(tdb, fx.userId, {
          savedReportId: report.id, frequency: "daily", recipients: ["ops@example.com"],
        });
        await setDue(client, schedule.id, new Date("2026-03-09T06:00:00.000Z"));
      }

      const mailer = recordingSender();
      await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });

      const csvA = mailer.calls.find((c) => c.tenantId === a.tenantId)!
        .attachments![0]!.content.toString("utf8");
      const csvB = mailer.calls.find((c) => c.tenantId === b.tenantId)!
        .attachments![0]!.content.toString("utf8");

      assert.ok(csvA.includes("Acme launch deck"));
      assert.ok(!csvA.includes("Borealis launch deck"), "tenant A must not receive tenant B's rows");
      assert.ok(csvB.includes("Borealis launch deck"));
      assert.ok(!csvB.includes("Acme launch deck"), "tenant B must not receive tenant A's rows");
    });
  });

  it("keeps delivering other schedules when one tenant's send throws", async () => {
    await withRollback(pool, async (client, db) => {
      const bad = await seedTenant(client, "badtenant", ["Doomed deck"]);
      const good = await seedTenant(client, "goodtenant", ["Healthy deck"]);

      const ids: Record<string, number> = {};
      for (const [label, fx] of [["bad", bad], ["good", good]] as const) {
        const tdb = tdbFor(db, fx.tenantId);
        const report = await createSavedReport(tdb, fx.userId, "Inventory", DEFINITION, false);
        const schedule = await createReportSchedule(tdb, fx.userId, {
          savedReportId: report.id, frequency: "daily",
          recipients: [`${label}@example.com`],
        });
        ids[label] = schedule.id;
        // The failing one is ordered FIRST, so a tick that aborted on the
        // first error would never reach the healthy one.
        await setDue(
          client, schedule.id,
          new Date(label === "bad" ? "2026-03-08T06:00:00.000Z" : "2026-03-09T06:00:00.000Z"),
        );
      }

      const mailer = recordingSender((to) => (to === "bad@example.com" ? "throw" : "ok"));
      const now = new Date("2026-03-10T06:00:00.000Z");
      const outcomes = await processDueReportSchedules(db, { now, sendEmail: mailer.send });

      const badOutcome = outcomes.find((o) => o.tenantId === bad.tenantId)!;
      const goodOutcome = outcomes.find((o) => o.tenantId === good.tenantId)!;
      assert.equal(badOutcome.status, "failed");
      assert.equal(badOutcome.failed, 1);
      assert.equal(goodOutcome.status, "delivered");
      assert.equal(goodOutcome.sent, 1);

      const goodCsv = mailer.calls.find((c) => c.tenantId === good.tenantId)!
        .attachments![0]!.content.toString("utf8");
      assert.ok(goodCsv.includes("Healthy deck"));

      // Both clocks advanced: a failing schedule must not be retried on every
      // tick forever, and last_run_at moving with nothing arriving is the
      // signal its owner needs.
      for (const id of Object.values(ids)) {
        const row = await client.query<{ last_run_at: Date; next_run_at: Date }>(
          "SELECT last_run_at, next_run_at FROM report_schedules WHERE id = $1", [id],
        );
        assert.equal(row.rows[0]!.last_run_at.toISOString(), now.toISOString());
        assert.equal(row.rows[0]!.next_run_at.toISOString(), "2026-03-11T06:00:00.000Z");
      }
    });
  });

  it("reports a send the transport rejected as failed rather than delivered", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "nosmtp", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Inventory", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "daily", recipients: ["a@example.com"],
      });
      await setDue(client, schedule.id, new Date("2026-03-09T06:00:00.000Z"));

      const mailer = recordingSender(() => "reject");
      const outcomes = await processDueReportSchedules(db, {
        now: new Date("2026-03-10T06:00:00.000Z"), sendEmail: mailer.send,
      });
      const mine = outcomes.find((o) => o.tenantId === fx.tenantId)!;
      assert.equal(mine.status, "failed");
      assert.equal(mine.sent, 0);
      assert.equal(mine.failed, 1);
    });
  });

  it("goes away with its report", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedTenant(client, "cascade", ["Alpha detail aid"]);
      const tdb = tdbFor(db, fx.tenantId);
      const report = await createSavedReport(tdb, fx.userId, "Doomed", DEFINITION, false);
      const schedule = await createReportSchedule(tdb, fx.userId, {
        savedReportId: report.id, frequency: "daily", recipients: ["a@example.com"],
      });
      await client.query("DELETE FROM saved_reports WHERE id = $1", [report.id]);
      const left = await client.query(
        "SELECT id FROM report_schedules WHERE id = $1", [schedule.id],
      );
      assert.equal(left.rowCount, 0, "a schedule must not outlive the report it names");
    });
  });
});
