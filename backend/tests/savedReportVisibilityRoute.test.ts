import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { requireTenant } from "../src/middleware/tenant.js";
import reportsRouter from "../src/routes/reports.js";
import reportSchedulesRouter from "../src/routes/report-schedules.js";
import { processDueReportSchedules, type ReportEmailSender } from "../src/services/reportSchedule.js";

// CMS-303 (dev-server R14/R15, D-303-6/7, D-303-3): a private report that is
// not yours is invisible to everybody, tenant admins included, for every verb:
// view, run, export, update (incl. is_shared), delete, and scheduling. The
// answer is the same 404 body a missing id gets, so existence does not leak.
// Shared reports stay viewable/runnable by all, editable by the owner (and,
// as before, a tenant admin). A schedule stops delivering a report its owner
// can no longer see.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

interface Fx { owner: number; admin: number; other: number; priv: number; shared: number }
let fx: Fx;
let actor = { userId: 0 };
let server: http.Server;
let baseUrl = "";

const DEF = { entity: "documents", fields: ["document_number", "title"], filters: [], groupBy: null, sort: [] };

async function seed(): Promise<Fx> {
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wockhardt', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  const id = async (sql: string, p: unknown[] = []) => Number((await tdb.run(sql, p)).lastInsertRowid);
  const role = (name: string, slug: string) =>
    id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug]);
  const user = async (email: string, roleId: number) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, roleId]);
    return u;
  };
  const author = await role("Author", "author");
  const owner = await user("owner@w.com", author);
  const other = await user("other@w.com", author);
  const admin = await user("admin@w.com", await role("Tenant Admin", "tenant-admin"));
  const report = (name: string, shared: boolean) => id(
    `INSERT INTO saved_reports (name, created_by, entity, fields, filters, group_by, sort, is_shared)
     VALUES (?, ?, 'documents', ?, '[]', NULL, '[]', ?)`,
    [name, owner, JSON.stringify(DEF.fields), shared],
  );
  return { owner, admin, other, priv: await report("Private one", false), shared: await report("Shared one", true) };
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user", userId: actor.userId, tenantId: TENANT_ID, passwordChangedAt: null,
      id: `s-${Math.random()}`, destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/reports/schedules", requireTenant, reportSchedulesRouter);
  app.use("/api/reports", requireTenant, reportsRouter);
  return app;
}

async function call(as: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  actor = { userId: as };
  const res = await fetch(`${baseUrl}/api/reports${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const reportRow = async (id: number) =>
  (await pool.query("SELECT name, is_shared, fields FROM saved_reports WHERE id = $1", [id])).rows[0];

describe("saved reports: someone else's private report is invisible to everyone (CMS-303)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    fx = await seed();
    server = http.createServer(buildApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    await truncateAllTenants(pool).catch(() => undefined);
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  it("view, run, export, update, share and delete answer exactly like a missing id, for admin and non-admin", async () => {
    const before = await reportRow(fx.priv);
    const verbs: Array<[string, string, unknown?]> = [
      ["GET", ""], ["GET", "/run"], ["GET", "/export?format=csv"],
      ["PATCH", "", { is_shared: true }], ["PATCH", "", { name: "Renamed" }],
      ["PATCH", "", { definition: DEF }], ["DELETE", ""],
    ];
    for (const who of [fx.admin, fx.other]) {
      for (const [method, suffix, body] of verbs) {
        const hidden = await call(who, method, `/${fx.priv}${suffix}`, body);
        const missing = await call(who, method, `/99999999${suffix}`, body);
        assert.equal(hidden.status, 404, `${who} ${method} ${suffix}`);
        assert.deepEqual(hidden.body, missing.body, `${who} ${method} ${suffix}`);
      }
    }
    assert.deepEqual(await reportRow(fx.priv), before);
    // The owner still sees and edits it.
    assert.equal((await call(fx.owner, "GET", `/${fx.priv}`)).status, 200);
  });

  it("a shared report is viewable and runnable by all, editable by owner and (as before) a tenant admin only", async () => {
    assert.equal((await call(fx.other, "GET", `/${fx.shared}`)).status, 200);
    assert.equal((await call(fx.other, "GET", `/${fx.shared}/run`)).status, 200);
    assert.equal((await call(fx.other, "PATCH", `/${fx.shared}`, { name: "Hijack" })).status, 403);
    assert.equal((await call(fx.other, "DELETE", `/${fx.shared}`)).status, 403);
    const byAdmin = await call(fx.admin, "PATCH", `/${fx.shared}`, { name: "Shared one (admin)" });
    assert.equal(byAdmin.status, 200);
    assert.equal(byAdmin.body.report.created_by, fx.owner);
  });

  it("schedules: nobody else can schedule, list or change schedules of a private report", async () => {
    const sched = { saved_report_id: fx.priv, frequency: "daily", recipient_emails: ["x@example.com"] };
    for (const who of [fx.admin, fx.other]) {
      const hidden = await call(who, "POST", "/schedules", sched);
      const missing = await call(who, "POST", "/schedules", { ...sched, saved_report_id: 99999999 });
      assert.equal(hidden.status, 404);
      assert.deepEqual(hidden.body, missing.body);
    }
    const own = await call(fx.owner, "POST", "/schedules", sched);
    assert.equal(own.status, 201);
    const sid = own.body.schedule.id;

    for (const who of [fx.admin, fx.other]) {
      const list = await call(who, "GET", `/schedules?saved_report_id=${fx.priv}`);
      assert.deepEqual(list.body.schedules, []);
      const patch = await call(who, "PATCH", `/schedules/${sid}`, { recipient_emails: ["me@evil.example"] });
      const patchMissing = await call(who, "PATCH", "/schedules/99999999", { recipient_emails: ["me@evil.example"] });
      assert.equal(patch.status, 404, `patch as ${who}`);
      assert.deepEqual(patch.body, patchMissing.body);
      const del = await call(who, "DELETE", `/schedules/${sid}`);
      assert.equal(del.status, 404, `delete as ${who}`);
    }
    const stored = (await pool.query("SELECT recipient_emails FROM report_schedules WHERE id = $1", [sid])).rows[0];
    assert.deepEqual(stored.recipient_emails, ["x@example.com"]);
  });

  it("delivery: unsharing a report stops another user's schedule from mailing it (D-303-3)", async () => {
    const sub = await call(fx.other, "POST", "/schedules", {
      saved_report_id: fx.shared, frequency: "daily", recipient_emails: ["other@example.com"],
    });
    assert.equal(sub.status, 201);
    assert.equal((await call(fx.owner, "PATCH", `/${fx.shared}`, { is_shared: false })).status, 200);

    const sent: string[] = [];
    const sender: ReportEmailSender = async (o) => { sent.push(o.to); return { sent: true }; };
    const outcomes = await processDueReportSchedules(makeDb(pool), {
      now: new Date(Date.now() + 60_000), sendEmail: sender,
    });
    const mine = outcomes.find((o) => o.scheduleId === sub.body.schedule.id);
    assert.ok(mine, "the subscriber's schedule was due");
    assert.equal(mine!.status, "skipped");
    assert.equal(mine!.reason, "report_not_visible");
    assert.ok(!sent.includes("other@example.com"));
  });
});
