import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  effectiveSlaDays,
  PRIORITY_RANK,
  isPriority,
  createTeam,
  addTeamMember,
  removeTeamMember,
  listTeamMembers,
  teamsManagedBy,
  getTeamQueue,
  reassignTask,
  canReassign,
  TaskAssignmentError,
} from "../src/services/taskPriority.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  roleAuthor: number;
  roleMedical: number;
  roleAdmin: number;
  userAuthor: number;
  userMedicalA: number;
  userMedicalB: number;
  userManager: number;
  userAdmin: number;
  userOutsider: number;
  documentId: number;
}

async function resetDb(): Promise<void> {
  await truncateAllTenants(pool);
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const role = async (name: string, slug: string) =>
    Number((await tdb.run(
      "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)", [name, slug],
    )).lastInsertRowid);
  const roleAuthor = await role("Author", "author");
  const roleMedical = await role("Medical", "medical-reviewer");
  const roleAdmin = await role("Admin", "tenant-admin");

  const user = async (email: string, name: string) =>
    Number((await tdb.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, name],
    )).lastInsertRowid);
  const userAuthor = await user("author@h.com", "Ann Author");
  const userMedicalA = await user("meda@h.com", "Dr. A");
  const userMedicalB = await user("medb@h.com", "Dr. B");
  const userManager = await user("mgr@h.com", "Mia Manager");
  const userAdmin = await user("admin@h.com", "Ada Admin");
  const userOutsider = await user("out@h.com", "Otto Outsider");

  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAuthor, roleAuthor]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userMedicalA, roleMedical]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userMedicalB, roleMedical]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  // userOutsider holds only the Author role — it can never act at Medical Review.
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userOutsider, roleAuthor]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (name: string, slug: string, order: number, owner: number | null, sla: number | null) =>
    Number((await tdb.run(
      `INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id, sla_days)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [lifecycleId, name, slug, order, owner, sla],
    )).lastInsertRowid);
  const stageDraft = await stage("Draft", "draft", 0, roleAuthor, null);
  const stageReview = await stage("Medical Review", "review", 1, roleMedical, 8);

  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, assigned_user_id)
     VALUES (?, ?, 'HET-2026-0001', 'Priority doc', ?, ?, ?)`,
    [objectTypeId, lifecycleId, stageReview, userAuthor, userMedicalA],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [documentId, userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);

  return {
    lifecycleId, stageDraft, stageReview,
    roleAuthor, roleMedical, roleAdmin,
    userAuthor, userMedicalA, userMedicalB, userManager, userAdmin, userOutsider,
    documentId,
  };
}

async function withFixture<T>(
  fn: (ctx: Fixture & { tdb: ReturnType<typeof getTenantDb> }) => Promise<T>,
): Promise<T> {
  await resetDb();
  const db = makeDb(pool);
  const fixture = await seedFixture(db);
  try {
    return await fn({ ...fixture, tdb: getTenantDb(appDb, TENANT_ID) });
  } finally {
    await resetDb();
  }
}

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

describe("priority-driven SLA (migration 051)", () => {
  it("compresses the deadline for urgent and high, and leaves medium/low alone", () => {
    const stage = { sla_days: 8, sla_urgent_multiplier: 0.5, sla_high_multiplier: 0.75 };
    assert.equal(effectiveSlaDays(stage, "urgent"), 4);
    assert.equal(effectiveSlaDays(stage, "high"), 6);
    assert.equal(effectiveSlaDays(stage, "medium"), 8);
    assert.equal(effectiveSlaDays(stage, "low"), 8);
    assert.equal(effectiveSlaDays(stage, null), 8);
  });

  it("rounds up and never produces a zero-day deadline", () => {
    const stage = { sla_days: 3, sla_urgent_multiplier: 0.5, sla_high_multiplier: 0.75 };
    assert.equal(effectiveSlaDays(stage, "urgent"), 2); // ceil(1.5)
    assert.equal(effectiveSlaDays(stage, "high"), 3);   // ceil(2.25)
    // A 1-day stage cannot compress to nothing — that would mean every urgent
    // document is born already breached.
    assert.equal(effectiveSlaDays({ sla_days: 1, sla_urgent_multiplier: 0.5, sla_high_multiplier: 0.75 }, "urgent"), 1);
    // Stages with no SLA stay unbounded.
    assert.equal(effectiveSlaDays({ sla_days: null }, "urgent"), null);
  });

  it("honours per-stage multipliers rather than hardcoded ratios", () => {
    assert.equal(effectiveSlaDays({ sla_days: 10, sla_urgent_multiplier: 0.2, sla_high_multiplier: 0.9 }, "urgent"), 2);
    assert.equal(effectiveSlaDays({ sla_days: 10, sla_urgent_multiplier: 0.2, sla_high_multiplier: 0.9 }, "high"), 9);
    // Null multipliers fall back to the documented defaults.
    assert.equal(effectiveSlaDays({ sla_days: 10, sla_urgent_multiplier: null, sla_high_multiplier: null }, "urgent"), 5);
  });

  it("ranks priorities urgent > high > medium > low and validates the value", () => {
    assert.ok(PRIORITY_RANK.urgent < PRIORITY_RANK.high);
    assert.ok(PRIORITY_RANK.high < PRIORITY_RANK.medium);
    assert.ok(PRIORITY_RANK.medium < PRIORITY_RANK.low);
    assert.ok(isPriority("urgent"));
    assert.ok(!isPriority("critical"));
    assert.ok(!isPriority(3));
  });

  it("defaults every existing document to medium, and the stage multipliers to 0.5 / 0.75", async () => {
    await withFixture(async (ctx) => {
      const doc = await ctx.tdb.get<{ priority: string }>(
        "SELECT priority FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.priority, "medium");
      const stage = await ctx.tdb.get<{ sla_urgent_multiplier: number; sla_high_multiplier: number }>(
        "SELECT sla_urgent_multiplier, sla_high_multiplier FROM stages WHERE id = ?", [ctx.stageReview],
      );
      assert.equal(stage?.sla_urgent_multiplier, 0.5);
      assert.equal(stage?.sla_high_multiplier, 0.75);
    });
  });

  it("rejects a priority outside the allowed set at the database level", async () => {
    await withFixture(async (ctx) => {
      await assert.rejects(
        () => ctx.tdb.run("UPDATE documents SET priority = ? WHERE id = ?", ["critical", ctx.documentId]),
      );
    });
  });
});

describe("reviewer teams + team queue (migration 051)", () => {
  it("creates a team, manages membership, and lists it for its manager", async () => {
    await withFixture(async (ctx) => {
      const teamId = await createTeam(ctx.tdb, {
        name: "Medical Review Pod",
        managerUserId: ctx.userManager,
        description: "India promotional medical reviewers",
      });
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalA);
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalB);
      // Adding twice is a no-op, not an error.
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalB);

      const members = await listTeamMembers(ctx.tdb, teamId);
      assert.equal(members.length, 2);
      assert.deepEqual(members.map((m) => m.name).sort(), ["Dr. A", "Dr. B"]);

      const managed = await teamsManagedBy(ctx.tdb, ctx.userManager);
      assert.equal(managed.length, 1);
      assert.equal(managed[0].name, "Medical Review Pod");
      assert.equal((await teamsManagedBy(ctx.tdb, ctx.userOutsider)).length, 0);

      await removeTeamMember(ctx.tdb, teamId, ctx.userMedicalB);
      assert.equal((await listTeamMembers(ctx.tdb, teamId)).length, 1);
    });
  });

  it("aggregates per-member load, counting overdue against the PRIORITY-adjusted SLA", async () => {
    await withFixture(async (ctx) => {
      const teamId = await createTeam(ctx.tdb, { name: "Pod", managerUserId: ctx.userManager });
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalA);
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalB);

      // Document entered its stage 5 days ago; the stage SLA is 8 days.
      const enteredAt = new Date(Date.now() - 5 * 86_400_000).toISOString();
      const txId = Number((await ctx.tdb.run(
        `INSERT INTO transitions
           (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
         VALUES (?, ?, ?, 'Submit', 'forward', NULL, 0, 0)`,
        [ctx.lifecycleId, ctx.stageDraft, ctx.stageReview],
      )).lastInsertRowid);
      const ver = await ctx.tdb.get<{ current_version_id: number }>(
        "SELECT current_version_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      await ctx.tdb.run(
        `INSERT INTO document_transitions
           (document_id, document_version_id, transition_id, from_stage_id, to_stage_id, performed_by, performed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [ctx.documentId, ver!.current_version_id, txId, ctx.stageDraft, ctx.stageReview, ctx.userAuthor, enteredAt],
      );

      // At 'medium', 5 days into an 8-day SLA — not overdue.
      let queue = await getTeamQueue(ctx.tdb, teamId);
      assert.ok(queue);
      assert.equal(queue!.summary.member_count, 2);
      assert.equal(queue!.summary.pending_count, 1);
      assert.equal(queue!.summary.overdue_count, 0);
      const a = queue!.members.find((m) => m.user_id === ctx.userMedicalA)!;
      assert.equal(a.pending_count, 1);
      assert.equal(a.tasks[0].effective_sla_days, 8);
      assert.equal(a.tasks[0].is_overdue, false);
      assert.equal(queue!.members.find((m) => m.user_id === ctx.userMedicalB)!.pending_count, 0);

      // Same 5 days, now 'urgent' — the deadline compresses to 4 days, so it
      // is overdue. This is the whole point of the multipliers.
      await ctx.tdb.run("UPDATE documents SET priority = 'urgent' WHERE id = ?", [ctx.documentId]);
      queue = await getTeamQueue(ctx.tdb, teamId);
      const aUrgent = queue!.members.find((m) => m.user_id === ctx.userMedicalA)!;
      assert.equal(aUrgent.tasks[0].effective_sla_days, 4);
      assert.equal(aUrgent.tasks[0].is_overdue, true);
      assert.equal(queue!.summary.overdue_count, 1);
      assert.equal(queue!.summary.urgent_count, 1);
    });
  });
});

describe("task reassignment (migration 051)", () => {
  it("moves assigned_user_id directly, logs it, and writes NO workflow transition", async () => {
    await withFixture(async (ctx) => {
      const teamId = await createTeam(ctx.tdb, { name: "Pod", managerUserId: ctx.userManager });
      await addTeamMember(ctx.tdb, teamId, ctx.userMedicalA);

      const txnsBefore = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM document_transitions WHERE document_id = ?", [ctx.documentId],
      );

      const result = await reassignTask(
        appDb, TENANT_ID, ctx.userManager, ctx.documentId, ctx.userMedicalB,
        "Dr. A is on leave for two weeks.",
      );
      assert.equal(result.fromUserId, ctx.userMedicalA);
      assert.equal(result.toUserId, ctx.userMedicalB);

      const doc = await ctx.tdb.get<{ assigned_user_id: number; current_stage_id: number }>(
        "SELECT assigned_user_id, current_stage_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.assigned_user_id, ctx.userMedicalB, "assigned_user_id moved");
      assert.equal(doc?.current_stage_id, ctx.stageReview, "the stage did NOT change");

      const txnsAfter = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM document_transitions WHERE document_id = ?", [ctx.documentId],
      );
      assert.equal(
        txnsAfter.length, txnsBefore.length,
        "a reassignment is not a workflow event and must not appear in the lifecycle trail",
      );

      const log = await ctx.tdb.get<{
        from_user_id: number | null; to_user_id: number; reassigned_by: number; reason: string | null; stage_id: number;
      }>(
        "SELECT from_user_id, to_user_id, reassigned_by, reason, stage_id FROM task_reassignments WHERE id = ?",
        [result.reassignmentId],
      );
      assert.equal(log?.from_user_id, ctx.userMedicalA);
      assert.equal(log?.to_user_id, ctx.userMedicalB);
      assert.equal(log?.reassigned_by, ctx.userManager);
      assert.equal(log?.stage_id, ctx.stageReview);
      assert.match(log?.reason ?? "", /on leave/);

      const audit = await appDb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM system_audit_log WHERE action = 'document.task_reassigned' AND target_id = ?",
        [ctx.documentId],
      );
      assert.ok((audit?.n ?? 0) >= 1);
    });
  });

  it("refuses a target who cannot act at the document's current stage", async () => {
    await withFixture(async (ctx) => {
      await createTeam(ctx.tdb, { name: "Pod", managerUserId: ctx.userManager });
      await assert.rejects(
        () => reassignTask(appDb, TENANT_ID, ctx.userManager, ctx.documentId, ctx.userOutsider, null),
        (e: Error) => e instanceof TaskAssignmentError && /does not hold a role that can act/.test(e.message),
      );
      const doc = await ctx.tdb.get<{ assigned_user_id: number }>(
        "SELECT assigned_user_id FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.assigned_user_id, ctx.userMedicalA, "assignment unchanged after a refusal");
    });
  });

  it("gates on team-manager / tenant-admin / compliance-officer authority", async () => {
    await withFixture(async (ctx) => {
      assert.equal(await canReassign(ctx.tdb, ctx.userOutsider), false);
      assert.equal(await canReassign(ctx.tdb, ctx.userAdmin), true, "tenant admins may reassign");
      assert.equal(await canReassign(ctx.tdb, ctx.userManager), false, "not a manager until a team exists");
      await createTeam(ctx.tdb, { name: "Pod", managerUserId: ctx.userManager });
      assert.equal(await canReassign(ctx.tdb, ctx.userManager), true);

      await assert.rejects(
        () => reassignTask(appDb, TENANT_ID, ctx.userOutsider, ctx.documentId, ctx.userMedicalB, null),
        (e: Error) => e instanceof TaskAssignmentError && /may reassign tasks/.test(e.message),
      );
    });
  });

  it("refuses a no-op reassignment and an inactive target", async () => {
    await withFixture(async (ctx) => {
      await createTeam(ctx.tdb, { name: "Pod", managerUserId: ctx.userManager });
      await assert.rejects(
        () => reassignTask(appDb, TENANT_ID, ctx.userManager, ctx.documentId, ctx.userMedicalA, null),
        (e: Error) => e instanceof TaskAssignmentError && /already assigned/.test(e.message),
      );
      await ctx.tdb.run("UPDATE users SET status = 'inactive' WHERE id = ?", [ctx.userMedicalB]);
      await assert.rejects(
        () => reassignTask(appDb, TENANT_ID, ctx.userManager, ctx.documentId, ctx.userMedicalB, null),
        (e: Error) => e instanceof TaskAssignmentError && /not an active user/.test(e.message),
      );
    });
  });
});
