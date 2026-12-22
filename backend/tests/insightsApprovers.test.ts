import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { getApproverStats } from "../src/services/approverStats.js";
import insightsRouter from "../src/routes/insights.js";

// CMS-267 — Insights "Approvers": who can approve documents and how many
// approvals each has made.

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

let hasColumn: (name: string) => boolean = () => false;
before(async () => {
  await ensurePgMigrations(pool);
  const { rows } = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'document_transitions'",
  );
  const cols = new Set(rows.map((r: { column_name: string }) => r.column_name));
  hasColumn = (name) => cols.has(name);
});
after(async () => { await pool.end(); });

// document_transitions is append-only, so tests commit and clean up with TRUNCATE.
const resetDb = () => pool.query("TRUNCATE TABLE tenants RESTART IDENTITY CASCADE");

/**
 * Draft -> Brand Review -> Medical Review -> Regulatory Review -> Approved.
 * Brand Review is NOT a review stage, Medical and Regulatory are, Approved issues the code.
 */
async function seed(tdb: TenantDb) {
  const id = async (sql: string, params: unknown[]) => Number((await tdb.run(sql, params)).lastInsertRowid);
  const role = (name: string, slug: string) =>
    id("INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug]);
  const roles = {
    author: await role("Author", "author"),
    brandManager: await role("Brand Manager", "brand-manager"),
    medical: await role("Medical Reviewer", "medical-reviewer"),
    regulatory: await role("Regulatory Reviewer", "regulatory-reviewer"),
    admin: await role("Tenant Admin", "tenant-admin"),
    viewer: await role("Viewer", "viewer"),
  };
  const user = async (key: string, roleId: number) => {
    const userId = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [`${key}@t.test`, key]);
    await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, roleId]);
    return userId;
  };
  const users = {
    author: await user("author", roles.author),
    brandManager: await user("brandManager", roles.brandManager),
    medical: await user("medical", roles.medical),
    regulatory: await user("regulatory", roles.regulatory),
    admin: await user("admin", roles.admin),
    outsider: await user("outsider", roles.viewer),
  };
  const objectTypeId = await id("INSERT INTO object_types (name, slug, id_prefix) VALUES ('Promo', 'promo', 'HET')", []);
  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)", [objectTypeId],
  );
  const stage = (name: string, order: number, flags: { medical?: 1; regulatory?: 1; code?: 1 } = {}) => id(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, is_medical_review, is_regulatory_review, issues_approval_code)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [lifecycleId, name, name.toLowerCase().replace(/ /g, "-"), order, flags.medical ?? 0, flags.regulatory ?? 0, flags.code ?? 0],
  );
  const stages = {
    draft: await stage("Draft", 0),
    brandReview: await stage("Brand Review", 1),
    medicalReview: await stage("Medical Review", 2, { medical: 1 }),
    regulatoryReview: await stage("Regulatory Review", 3, { regulatory: 1 }),
    approved: await stage("Approved", 4, { code: 1 }),
  };
  const transition = (from: number, to: number, type: string, roleId: number) => id(
    `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id)
     VALUES (?, ?, ?, 'Go', ?, ?)`,
    [lifecycleId, from, to, type, roleId],
  );
  const transitions = {
    draftToBrand: await transition(stages.draft, stages.brandReview, "forward", roles.author),
    brandToMedical: await transition(stages.brandReview, stages.medicalReview, "forward", roles.brandManager),
    medicalToRegulatory: await transition(stages.medicalReview, stages.regulatoryReview, "forward", roles.medical),
    medicalToBrand: await transition(stages.medicalReview, stages.brandReview, "send_back", roles.medical),
    regulatoryToApproved: await transition(stages.regulatoryReview, stages.approved, "forward", roles.regulatory),
  };
  return { objectTypeId, lifecycleId, roles, users, stages, transitions };
}

type Fx = Awaited<ReturnType<typeof seed>> & { tdb: TenantDb };

async function withFixture(fn: (fx: Fx) => Promise<void>): Promise<void> {
  await resetDb();
  const db = makeDb(pool);
  await db.run("INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')", [TENANT_ID]);
  const tdb = getTenantDb(db, TENANT_ID);
  try {
    await fn({ ...(await seed(tdb)), tdb });
  } finally {
    await resetDb();
  }
}

let docSeq = 0;
async function makeDocument(fx: Fx, stageId: number): Promise<{ id: number; versionId: number }> {
  const docId = Number((await fx.tdb.run(
    `INSERT INTO documents (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
     VALUES (?, ?, ?, 'Doc', ?, ?)`,
    [fx.objectTypeId, fx.lifecycleId, `HET-${++docSeq}`, stageId, fx.users.author],
  )).lastInsertRowid);
  const versionId = Number((await fx.tdb.run(
    "INSERT INTO document_versions (document_id, version_number, data_json, created_by) VALUES (?, 1, '{}', ?)",
    [docId, fx.users.author],
  )).lastInsertRowid);
  return { id: docId, versionId };
}

async function record(
  fx: Fx,
  doc: { id: number; versionId: number },
  t: { transitionId: number; from: number; to: number; by: number; at: string },
  extra: Record<string, unknown> = {},
): Promise<void> {
  const cols = ["document_id", "document_version_id", "transition_id", "from_stage_id", "to_stage_id", "performed_by", "performed_at", ...Object.keys(extra)];
  await fx.tdb.run(
    `INSERT INTO document_transitions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    [doc.id, doc.versionId, t.transitionId, t.from, t.to, t.by, t.at, ...Object.values(extra)],
  );
}

async function walkToApproval(fx: Fx, doc: { id: number; versionId: number }, day: string): Promise<void> {
  const { stages: s, transitions: tr, users: u } = fx;
  await record(fx, doc, { transitionId: tr.draftToBrand, from: s.draft, to: s.brandReview, by: u.author, at: `${day} 09:00:00` });
  await record(fx, doc, { transitionId: tr.brandToMedical, from: s.brandReview, to: s.medicalReview, by: u.brandManager, at: `${day} 10:00:00` });
  await record(fx, doc, { transitionId: tr.medicalToRegulatory, from: s.medicalReview, to: s.regulatoryReview, by: u.medical, at: `${day} 11:00:00` });
  await record(fx, doc, { transitionId: tr.regulatoryToApproved, from: s.regulatoryReview, to: s.approved, by: u.regulatory, at: `${day} 12:00:00` });
}

const row = (stats: Awaited<ReturnType<typeof getApproverStats>>, userId: number) => stats.approvers.find((a) => a.user_id === userId);

describe("approver stats — who has approval access", () => {
  it("lists users whose role can leave a review stage or enter the code-issuing stage; nobody else", async () => {
    await withFixture(async (fx) => {
      const stats = await getApproverStats(fx.tdb);
      assert.deepEqual(stats.approvers.map((a) => a.user_id).sort(), [fx.users.medical, fx.users.regulatory].sort());
      for (const a of stats.approvers) {
        assert.equal(a.has_approval_access, true);
        assert.equal(a.approvals, 0);
        assert.equal(a.last_approved_at, null);
      }
      assert.deepEqual(row(stats, fx.users.medical)!.roles, ["Medical Reviewer"]);
    });
  });

  it("an explicit stage permission grant gives approval access", async () => {
    await withFixture(async (fx) => {
      await fx.tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'transition', 1)",
        [fx.stages.medicalReview, fx.roles.viewer],
      );
      assert.equal(row(await getApproverStats(fx.tdb), fx.users.outsider)?.has_approval_access, true);
    });
  });

  it("a disabled user with access and no approvals is not listed", async () => {
    await withFixture(async (fx) => {
      await fx.tdb.run("UPDATE users SET status = 'disabled' WHERE id = ?", [fx.users.medical]);
      assert.equal(row(await getApproverStats(fx.tdb), fx.users.medical), undefined);
    });
  });
});

describe("approver stats — counting approvals", () => {
  it("counts each approve action, ignores non-review forwards and send-backs", async () => {
    await withFixture(async (fx) => {
      const d1 = await makeDocument(fx, fx.stages.draft);
      const d2 = await makeDocument(fx, fx.stages.draft);
      await walkToApproval(fx, d1, "2026-03-02");
      await walkToApproval(fx, d2, "2026-03-05");
      await record(fx, d2, { transitionId: fx.transitions.medicalToBrand, from: fx.stages.medicalReview, to: fx.stages.brandReview, by: fx.users.medical, at: "2026-03-06 09:00:00" });

      const stats = await getApproverStats(fx.tdb);
      assert.equal(row(stats, fx.users.medical)!.approvals, 2);
      assert.equal(row(stats, fx.users.regulatory)!.approvals, 2);
      assert.equal(row(stats, fx.users.regulatory)!.last_approved_at, "2026-03-05 12:00:00");
      assert.equal(row(stats, fx.users.brandManager), undefined, "brand review is not an approval stage");
      assert.equal(row(stats, fx.users.author), undefined);
    });
  });

  it("emergency bypasses are not counted", async (t) => {
    if (!hasColumn("is_emergency_bypass")) { t.skip("no emergency bypass on this schema"); return; }
    await withFixture(async (fx) => {
      const d = await makeDocument(fx, fx.stages.medicalReview);
      await record(fx, d, { transitionId: fx.transitions.medicalToRegulatory, from: fx.stages.medicalReview, to: fx.stages.regulatoryReview, by: fx.users.medical, at: "2026-03-07 09:00:00" }, { is_emergency_bypass: true });
      assert.equal(row(await getApproverStats(fx.tdb), fx.users.medical)!.approvals, 0);
    });
  });

  it("parallel review: each reviewer's approval counts once; the stage move under the last reviewer is not counted again", async (t) => {
    if (!hasColumn("parallel_assignment_id")) { t.skip("no parallel review on this schema"); return; }
    await withFixture(async (fx) => {
      const d = await makeDocument(fx, fx.stages.medicalReview);
      // One assignment per reviewer role per round. tenant_id is explicit: this
      // table is newer than main's TenantDb table list.
      const assignment = async (roleId: number) => Number((await makeDb(pool).run(
        `INSERT INTO parallel_review_assignments (tenant_id, document_id, stage_id, reviewer_role_id, round, status)
         VALUES (?, ?, ?, ?, 1, 'approved')`,
        [TENANT_ID, d.id, fx.stages.medicalReview, roleId],
      )).lastInsertRowid);
      const decide = async (by: number, at: string, parallelAssignmentId: number | null) => record(fx, d, {
        transitionId: fx.transitions.medicalToRegulatory, from: fx.stages.medicalReview,
        to: parallelAssignmentId ? fx.stages.medicalReview : fx.stages.regulatoryReview, by, at,
      }, { parallel_assignment_id: parallelAssignmentId });
      await decide(fx.users.medical, "2026-03-03 09:00:00", await assignment(fx.roles.medical));
      await decide(fx.users.regulatory, "2026-03-04 10:00:00", await assignment(fx.roles.regulatory));
      await decide(fx.users.regulatory, "2026-03-04 10:00:00", null); // the stage move, same user/transition/time

      const stats = await getApproverStats(fx.tdb);
      assert.equal(row(stats, fx.users.medical)!.approvals, 1);
      assert.equal(row(stats, fx.users.regulatory)!.approvals, 1, "the last reviewer is not credited twice");
    });
  });

  it("an inactive user who has approved stays listed, still flagged as an approver", async () => {
    await withFixture(async (fx) => {
      await walkToApproval(fx, await makeDocument(fx, fx.stages.draft), "2026-03-02");
      await fx.tdb.run("UPDATE users SET status = 'disabled' WHERE id = ?", [fx.users.medical]);
      const r = row(await getApproverStats(fx.tdb), fx.users.medical)!;
      assert.equal(r.active, false);
      assert.equal(r.has_approval_access, true);
      assert.equal(r.approvals, 1);
      assert.equal(r.approvals_via_delegation, 0);
    });
  });

  it("keeps someone who approved but no longer holds an approver role", async () => {
    await withFixture(async (fx) => {
      await walkToApproval(fx, await makeDocument(fx, fx.stages.draft), "2026-03-02");
      await fx.tdb.run("DELETE FROM user_roles WHERE user_id = ?", [fx.users.regulatory]);
      const r = row(await getApproverStats(fx.tdb), fx.users.regulatory)!;
      assert.equal(r.has_approval_access, false);
      assert.equal(r.approvals, 1);
    });
  });
});

describe("approver stats — filters", () => {
  it("filters by division and by several users; options ignore the filters", async () => {
    await withFixture(async (fx) => {
      await fx.tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'transition', 1)",
        [fx.stages.medicalReview, fx.roles.viewer],
      );
      const divId = Number((await fx.tdb.run("INSERT INTO divisions (name, slug) VALUES ('Biopharma', 'biopharma')", [])).lastInsertRowid);
      await fx.tdb.run("INSERT INTO user_divisions (user_id, division_id) VALUES (?, ?)", [fx.users.medical, divId]);

      const byDivision = await getApproverStats(fx.tdb, { divisionId: divId });
      assert.deepEqual(byDivision.approvers.map((a) => a.user_id), [fx.users.medical]);
      assert.deepEqual(byDivision.approvers[0].divisions, ["Biopharma"]);
      assert.equal(byDivision.options.users.length, 3, "user options are not narrowed by the division filter");
      assert.ok(byDivision.options.divisions.some((d) => d.id === divId));

      const byUsers = await getApproverStats(fx.tdb, { userIds: [fx.users.regulatory, fx.users.outsider] });
      assert.deepEqual(byUsers.approvers.map((a) => a.user_id).sort(), [fx.users.regulatory, fx.users.outsider].sort());
      assert.equal((await getApproverStats(fx.tdb, { userIds: [] })).approvers.length, 3, "no users selected = everyone");
    });
  });
});

describe("GET /api/insights/approvers", () => {
  let server: http.Server;
  let base = "";
  let actingUserId = 0;
  before(async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = {
        userType: "user", userId: actingUserId, tenantId: TENANT_ID, passwordChangedAt: null, destroy: (cb: () => void) => cb(),
      };
      (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
      next();
    });
    app.use("/api/insights", insightsRouter);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/insights/approvers`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it("is for tenant admins only and validates its filters", async () => {
    await withFixture(async (fx) => {
      actingUserId = fx.users.medical;
      assert.equal((await fetch(base)).status, 403);

      actingUserId = fx.users.admin;
      const ok = await fetch(base);
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as { approvers: unknown[] }).approvers.length, 2);

      for (const bad of ["?division_id=abc", "?user_id=-1", "?division_id=1.5", "?user_ids=1,x", "?user_ids=1,,2"]) {
        assert.equal((await fetch(base + bad)).status, 400, bad);
      }
      const ids = async (qs: string) =>
        ((await (await fetch(base + qs)).json()) as { approvers: Array<{ user_id: number }> }).approvers.map((a) => a.user_id).sort();
      assert.deepEqual(await ids(`?user_ids=${fx.users.medical}`), [fx.users.medical]);
      assert.deepEqual(await ids(`?user_ids=${fx.users.medical},${fx.users.regulatory}`), [fx.users.medical, fx.users.regulatory].sort());
      assert.deepEqual(await ids(`?user_id=${fx.users.regulatory}`), [fx.users.regulatory], "single user_id still works");
    });
  });
});
