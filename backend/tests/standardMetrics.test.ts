/**
 * Standard Metrics Enhancement — Roadmap #70.
 *
 * Three metrics, three things worth pinning down:
 *
 *  1. REVIEWER WORKLOAD must agree with the team queue about what "assigned"
 *     means, and must count throughput under this codebase's transition rules —
 *     parallel sub-decisions and emergency bypasses excluded. Both are asserted
 *     directly, because the failure mode is a number that looks plausible and
 *     is wrong.
 *
 *  2. PERIOD COMPARISON is mostly date arithmetic, and date arithmetic is where
 *     a comparison goes quietly wrong: an off-by-one gives the previous period
 *     an extra day, or overlaps it with the current one. previousPeriodOf is
 *     tested on its own before it is tested through a query.
 *
 *  3. BENCHMARKING has to read the DIRECTION right. 8 days against a 12-day
 *     cycle-time target is on target; 8 approvals against a target of 12 is
 *     not. Both directions are asserted, as is meeting a target exactly.
 *
 * Plus tenant isolation on all three, since these are the numbers a tenant
 * would least like another tenant to see.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  withInnovationFixture,
  makeDocument,
  makeTransition,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import {
  BenchmarkError,
  comparePeriods,
  deleteBenchmark,
  evaluateBenchmarks,
  getReviewerWorkload,
  listBenchmarks,
  listMetrics,
  previousPeriodOf,
  setBenchmark,
  METRIC_KEYS,
} from "../src/services/analytics/standard-metrics.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

// March 2026, weekdays only, so working-day arithmetic is easy to follow:
// Mon 02, Tue 03, Wed 04, Thu 05, Fri 06, Mon 09, Tue 10, Wed 11.
const MARCH = { from: "2026-03-01", to: "2026-03-31" };
const FEBRUARY = { from: "2026-02-01", to: "2026-02-28" };
/** Far enough after the fixture dates that "days in stage" is large. */
const NOW = new Date("2026-03-20T09:00:00Z");

/** Draft -> Brand -> Medical -> Regulatory -> Approved. */
async function walkToApproval(
  tdb: TenantDb,
  fx: InnovationFixture,
  documentId: number,
  s: { toBrand: string; toMedical: string; toRegulatory: string; toApproved: string },
): Promise<void> {
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.draftToBrand,
    fromStageId: fx.stages.draft, toStageId: fx.stages.brandReview,
    performedBy: fx.users.author, performedAt: s.toBrand,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.brandToMedical,
    fromStageId: fx.stages.brandReview, toStageId: fx.stages.medicalReview,
    performedBy: fx.users.brandManager, performedAt: s.toMedical,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.medicalToRegulatory,
    fromStageId: fx.stages.medicalReview, toStageId: fx.stages.regulatoryReview,
    performedBy: fx.users.medical, performedAt: s.toRegulatory,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.regulatoryToApproved,
    fromStageId: fx.stages.regulatoryReview, toStageId: fx.stages.approved,
    performedBy: fx.users.regulatory, performedAt: s.toApproved,
  });
}

async function assignTo(tdb: TenantDb, documentId: number, userId: number): Promise<void> {
  await tdb.run("UPDATE documents SET assigned_user_id = ? WHERE id = ?", [userId, documentId]);
}

async function setPriority(tdb: TenantDb, documentId: number, priority: string): Promise<void> {
  await tdb.run("UPDATE documents SET priority = ? WHERE id = ?", [priority, documentId]);
}

/** A second tenant with a user and a document, to prove the scoping. */
async function seedOtherTenant(client: pg.Pool): Promise<{
  tenantId: number; userId: number;
}> {
  const q = async (sql: string, params: unknown[] = []) =>
    (await client.query<{ id: number }>(sql, params)).rows[0]!.id;
  // An explicit id, OVERRIDING SYSTEM VALUE, exactly as seedInnovationFixture
  // creates tenant 1: that insert leaves the identity sequence still pointing
  // at 1, so a plain INSERT here would collide with the fixture's own tenant.
  const OTHER_TENANT_ID = 9001;
  const tenantId = await q(
    `INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE
     VALUES ($1, $2, $2, 'active') RETURNING id`,
    [OTHER_TENANT_ID, `metrics-other-${process.pid}-${Math.floor(Math.random() * 1e6)}`],
  );
  const userId = await q(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Other Reviewer', 'active') RETURNING id`,
    [tenantId, `other-${process.pid}-${Math.floor(Math.random() * 1e6)}@t.local`],
  );
  const objectTypeId = await q(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'OTH') RETURNING id",
    [tenantId],
  );
  const lifecycleId = await q(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1) RETURNING id`,
    [tenantId, objectTypeId],
  );
  const stageId = await q(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, sla_days, issues_approval_code)
     VALUES ($1, $2, 'Draft', 'draft', 0, 3, 0) RETURNING id`,
    [tenantId, lifecycleId],
  );
  const docId = await q(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, content_type, assigned_user_id, created_at)
     VALUES ($1,$2,$3,'OTH-0001','Other tenant piece',$4,$5,'promotional',$5,'2026-03-02 09:00:00')
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, stageId, userId],
  );
  assert.ok(docId);
  return { tenantId, userId };
}

// ---------------------------------------------------------------------------
// 1. Reviewer workload
// ---------------------------------------------------------------------------

describe("standard-metrics — reviewer workload", () => {
  it("counts what is currently assigned, per reviewer", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const a = await makeDocument(ctx.tdb, ctx, {
        title: "Assigned one", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, createdAt: "2026-03-02 09:00:00",
      });
      const b = await makeDocument(ctx.tdb, ctx, {
        title: "Assigned two", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, createdAt: "2026-03-02 09:00:00",
      });
      const c = await makeDocument(ctx.tdb, ctx, {
        title: "Someone else's", stageId: ctx.stages.brandReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, createdAt: "2026-03-02 09:00:00",
      });
      await assignTo(ctx.tdb, a, ctx.users.medical);
      await assignTo(ctx.tdb, b, ctx.users.medical);
      await assignTo(ctx.tdb, c, ctx.users.brandManager);

      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      const byId = new Map(report.reviewers.map((r) => [r.user_id, r]));
      assert.equal(byId.get(ctx.users.medical)!.assigned_count, 2);
      assert.equal(byId.get(ctx.users.brandManager)!.assigned_count, 1);
      assert.equal(report.totals.assigned_count, 3);
      // Heaviest desk first.
      assert.equal(report.reviewers[0]!.user_id, ctx.users.medical);
    });
  });

  it("ignores unassigned, disabled and approval-code-issuing documents", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const assigned = await makeDocument(ctx.tdb, ctx, {
        title: "Counts", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      const disabled = await makeDocument(ctx.tdb, ctx, {
        title: "Disabled", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      const approved = await makeDocument(ctx.tdb, ctx, {
        title: "Already approved", stageId: ctx.stages.approved, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      // Unassigned entirely.
      await makeDocument(ctx.tdb, ctx, {
        title: "Nobody's", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      for (const id of [assigned, disabled, approved]) {
        await assignTo(ctx.tdb, id, ctx.users.medical);
      }
      await ctx.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [disabled]);

      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      const med = report.reviewers.find((r) => r.user_id === ctx.users.medical)!;
      // Exactly the taskPriority definition: the approved stage issues an
      // approval code, so it is no longer somebody's queue.
      assert.equal(med.assigned_count, 1, "only the live, enabled, in-review document counts");
    });
  });

  it("flags overdue against the PRIORITY-ADJUSTED stage SLA", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Medical Review carries sla_days = 5 in the fixture. effectiveSlaDays
      // ceils the urgent multiplier (ceil(5 x 0.5) = 3 days), so both documents
      // entering on the same day and checked four days later leaves the urgent
      // one (3-day effective SLA) late while the medium one (5 days) is fine.
      const stamp = "2026-03-10 09:00:00";
      const normal = await makeDocument(ctx.tdb, ctx, {
        title: "Medium", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      const urgent = await makeDocument(ctx.tdb, ctx, {
        title: "Urgent", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      for (const id of [normal, urgent]) {
        await makeTransition(ctx.tdb, {
          documentId: id, transitionId: ctx.transitions.brandToMedical,
          fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
          performedBy: ctx.users.brandManager, performedAt: stamp,
        });
        await assignTo(ctx.tdb, id, ctx.users.medical);
      }
      await setPriority(ctx.tdb, urgent, "urgent");

      // 2026-03-14: four days after entry. Medium (5-day effective SLA) is
      // fine, urgent (3-day effective SLA) is late.
      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {},
        new Date("2026-03-14T09:00:00Z"),
      );
      const med = report.reviewers.find((r) => r.user_id === ctx.users.medical)!;
      assert.equal(med.assigned_count, 2);
      assert.equal(med.urgent_count, 1);
      assert.equal(med.overdue_count, 1, "the priority multiplier must make the urgent one late");
      assert.ok(med.oldest_assigned_days! >= 3);
    });
  });

  it("reports throughput from real transitions only", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Walked", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, docId, {
        toBrand: "2026-03-03 09:00:00",
        toMedical: "2026-03-05 09:00:00",
        toRegulatory: "2026-03-10 09:00:00",
        toApproved: "2026-03-11 09:00:00",
      });

      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      const byId = new Map(report.reviewers.map((r) => [r.user_id, r]));
      // Each actor cleared exactly one stage occupancy.
      assert.equal(byId.get(ctx.users.brandManager)!.throughput, 1);
      assert.equal(byId.get(ctx.users.medical)!.throughput, 1);
      assert.equal(byId.get(ctx.users.regulatory)!.throughput, 1);
      // Brand Review held it Tue 03 -> Thu 05 = 2 working days.
      assert.equal(byId.get(ctx.users.brandManager)!.avg_turnaround_days, 2);
      assert.equal(report.totals.throughput, 3);
      // A reviewer with throughput but nothing on their desk still appears.
      assert.equal(byId.get(ctx.users.medical)!.assigned_count, 0);
    });
  });

  it("excludes parallel sub-decisions and emergency bypasses from throughput", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Parallel + bypass", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.draftToBrand,
        fromStageId: ctx.stages.draft, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.author, performedAt: "2026-03-03 09:00:00",
      });
      // A parallel reviewer's individual vote: same stage in and out, with an
      // assignment id. Not a stage move, and must not be counted as throughput.
      const assignmentId = Number((await ctx.tdb.run(
        `INSERT INTO parallel_review_assignments
           (document_id, stage_id, reviewer_role_id, round, status)
         VALUES (?, ?, ?, 1, 'approved')`,
        [docId, ctx.stages.brandReview, ctx.roles.medical],
      )).lastInsertRowid);
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.medical, performedAt: "2026-03-04 09:00:00",
        parallelAssignmentId: assignmentId,
      });
      // An admin force-advance: a real move, but the elapsed time says nothing
      // about review speed, so it is counted in volume and never measured.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.admin, performedAt: "2026-03-05 09:00:00",
        isEmergencyBypass: true,
      });

      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      const byId = new Map(report.reviewers.map((r) => [r.user_id, r]));
      assert.equal(
        byId.get(ctx.users.medical)?.throughput ?? 0, 0,
        "a parallel sub-decision is not a stage move",
      );
      assert.equal(
        byId.get(ctx.users.admin)?.throughput ?? 0, 0,
        "an emergency bypass is counted in volume but never measured as review work",
      );
    });
  });

  it("reports how lopsided the queue is", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // 3 documents on one reviewer, 1 on another: not even.
      for (let i = 0; i < 3; i++) {
        const id = await makeDocument(ctx.tdb, ctx, {
          title: `Med ${i}`, stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
          createdAt: "2026-03-02 09:00:00",
        });
        await assignTo(ctx.tdb, id, ctx.users.medical);
      }
      const one = await makeDocument(ctx.tdb, ctx, {
        title: "Brand 0", stageId: ctx.stages.brandReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      await assignTo(ctx.tdb, one, ctx.users.brandManager);

      const lopsided = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      assert.ok(lopsided.assignment_imbalance! > 0, "an uneven split must not read as balanced");

      // Even it out: two each.
      await assignTo(ctx.tdb, one, ctx.users.brandManager);
      const balancedDocs = await ctx.tdb.all<{ id: number }>(
        "SELECT id FROM documents WHERE assigned_user_id = ? ORDER BY id", [ctx.users.medical],
      );
      await assignTo(ctx.tdb, balancedDocs[0]!.id, ctx.users.brandManager);
      const balanced = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      assert.ok(
        balanced.assignment_imbalance! < lopsided.assignment_imbalance!,
        "evening the queue out must reduce the imbalance",
      );
    });
  });

  it("never counts another tenant's assignments or transitions", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const other = await seedOtherTenant(pool);
      const mine = await makeDocument(ctx.tdb, ctx, {
        title: "Mine", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-03-02 09:00:00",
      });
      await assignTo(ctx.tdb, mine, ctx.users.medical);

      const report = await getReviewerWorkload(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to, {}, NOW,
      );
      assert.equal(report.totals.assigned_count, 1);
      assert.ok(
        !report.reviewers.some((r) => r.user_id === other.userId),
        "another tenant's reviewer must not appear",
      );

      // And the other tenant sees only its own.
      const theirs = await getReviewerWorkload(
        appDb, getTenantDb(appDb, other.tenantId) as unknown as TenantDb, other.tenantId,
        MARCH.from, MARCH.to, {}, NOW,
      );
      assert.equal(theirs.totals.assigned_count, 1);
      assert.equal(theirs.reviewers[0]!.user_id, other.userId);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Period comparison
// ---------------------------------------------------------------------------

describe("standard-metrics — period comparison", () => {
  it("computes the equal-length previous window with no gap and no overlap", () => {
    // Seven days: 01..07 March -> 22..28 February.
    assert.deepEqual(
      previousPeriodOf("2026-03-01", "2026-03-07"),
      { from: "2026-02-22", to: "2026-02-28" },
    );
    // A whole month: 31 days of March -> the 31 days ending 28 February.
    assert.deepEqual(
      previousPeriodOf("2026-03-01", "2026-03-31"),
      { from: "2026-01-29", to: "2026-02-28" },
    );
    // A single day.
    assert.deepEqual(
      previousPeriodOf("2026-03-10", "2026-03-10"),
      { from: "2026-03-09", to: "2026-03-09" },
    );
    // The previous window must END the day before the current one STARTS.
    const prev = previousPeriodOf("2026-03-01", "2026-03-07");
    assert.ok(prev.to < "2026-03-01", "no overlap");
    assert.equal(
      Date.parse(`${prev.to}T00:00:00Z`) + 86_400_000,
      Date.parse("2026-03-01T00:00:00Z"),
      "no gap",
    );
  });

  it("produces correct deltas across two seeded periods", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // February: one document approved, slow (Mon 02 Feb -> Fri 13 Feb).
      const feb = await makeDocument(ctx.tdb, ctx, {
        title: "February piece", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-02-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, feb, {
        toBrand: "2026-02-04 09:00:00",
        toMedical: "2026-02-06 09:00:00",
        toRegulatory: "2026-02-11 09:00:00",
        toApproved: "2026-02-13 09:00:00",
      });
      // March: two documents approved, faster.
      for (const [i, stamps] of [
        { toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
          toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00" },
        { toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
          toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00" },
      ].entries()) {
        const id = await makeDocument(ctx.tdb, ctx, {
          title: `March piece ${i}`, stageId: ctx.stages.draft, createdBy: ctx.users.author,
          brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
        });
        await walkToApproval(ctx.tdb, ctx, id, stamps);
      }

      const cmp = await comparePeriods(appDb, TENANT_ID, MARCH, FEBRUARY);
      assert.deepEqual(cmp.current, MARCH);
      assert.deepEqual(cmp.previous, FEBRUARY);

      const byKey = new Map(cmp.metrics.map((m) => [m.key, m]));
      assert.deepEqual([...byKey.keys()].sort(), [...METRIC_KEYS].sort());

      const approved = byKey.get("documents_approved")!;
      assert.equal(approved.current, 2);
      assert.equal(approved.previous, 1);
      assert.equal(approved.change, 1);
      assert.equal(approved.change_pct, 100);
      assert.equal(approved.verdict, "improved", "more approvals is better");

      const cycle = byKey.get("avg_cycle_days")!;
      // Mon 02 Mar -> Fri 06 Mar = 4 working days; Mon 02 Feb -> Fri 13 Feb = 9.
      assert.equal(cycle.current, 4);
      assert.equal(cycle.previous, 9);
      assert.equal(cycle.change, -5);
      assert.equal(cycle.verdict, "improved", "a shorter cycle time is better");

      const created = byKey.get("documents_created")!;
      assert.equal(created.current, 2);
      assert.equal(created.previous, 1);
    });
  });

  it("calls an unmeasurable period unknown rather than zero", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const id = await makeDocument(ctx.tdb, ctx, {
        title: "March only", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, id, {
        toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
        toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00",
      });

      const cmp = await comparePeriods(appDb, TENANT_ID, MARCH, FEBRUARY);
      const cycle = cmp.metrics.find((m) => m.key === "avg_cycle_days")!;
      assert.equal(cycle.previous, null, "February approved nothing, so it has no cycle time");
      assert.equal(cycle.change, null);
      assert.equal(cycle.verdict, "unknown", "no data is not the same as no change");

      // A count, by contrast, is legitimately zero.
      const approved = cmp.metrics.find((m) => m.key === "documents_approved")!;
      assert.equal(approved.previous, 0);
      assert.equal(approved.verdict, "improved");
    });
  });

  it("reports an unchanged metric as unchanged", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const cmp = await comparePeriods(appDb, TENANT_ID, MARCH, FEBRUARY);
      const approved = cmp.metrics.find((m) => m.key === "documents_approved")!;
      assert.equal(approved.current, 0);
      assert.equal(approved.previous, 0);
      assert.equal(approved.change, 0);
      assert.equal(approved.verdict, "unchanged");
    });
  });

  it("never mixes another tenant's documents into either period", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const other = await seedOtherTenant(pool);
      const id = await makeDocument(ctx.tdb, ctx, {
        title: "Mine", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, id, {
        toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
        toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00",
      });

      const mine = await comparePeriods(appDb, TENANT_ID, MARCH, FEBRUARY);
      assert.equal(mine.metrics.find((m) => m.key === "documents_created")!.current, 1);

      const theirs = await comparePeriods(appDb, other.tenantId, MARCH, FEBRUARY);
      assert.equal(
        theirs.metrics.find((m) => m.key === "documents_created")!.current, 1,
        "the other tenant sees only its own one document",
      );
      assert.equal(theirs.metrics.find((m) => m.key === "documents_approved")!.current, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Benchmarking
// ---------------------------------------------------------------------------

describe("standard-metrics — benchmarking", () => {
  it("publishes a metric registry with a direction for every metric", () => {
    const metrics = listMetrics();
    assert.ok(metrics.length >= 6);
    for (const m of metrics) {
      assert.ok(m.key && m.label);
      assert.ok(["lower_is_better", "higher_is_better"].includes(m.direction));
    }
    assert.equal(
      metrics.find((m) => m.key === "avg_cycle_days")!.direction, "lower_is_better",
    );
    assert.equal(
      metrics.find((m) => m.key === "documents_approved")!.direction, "higher_is_better",
    );
  });

  it("refuses an unknown metric and a nonsensical target", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await assert.rejects(
        () => setBenchmark(ctx.tdb, ctx.users.admin, "made_up_metric", 5),
        (e: unknown) => e instanceof BenchmarkError && e.code === "unknown_metric",
      );
      await assert.rejects(
        () => setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", "soon"),
        (e: unknown) => e instanceof BenchmarkError && e.code === "invalid_target",
      );
      await assert.rejects(
        () => setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", -3),
        (e: unknown) => e instanceof BenchmarkError && e.code === "invalid_target",
      );
    });
  });

  it("stores, replaces and deletes a target", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const first = await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 12);
      assert.equal(first.target_value, 12);
      assert.equal(first.comparison, "lower_is_better", "defaults to the registry's direction");
      assert.equal(first.updated_by, ctx.users.admin);
      assert.equal(first.unknown_metric, false);

      const replaced = await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 9);
      assert.equal(replaced.target_value, 9);
      assert.equal((await listBenchmarks(ctx.tdb)).length, 1, "one row per metric, replaced in place");

      await deleteBenchmark(ctx.tdb, "avg_cycle_days");
      assert.equal((await listBenchmarks(ctx.tdb)).length, 0);
      await assert.rejects(
        () => deleteBenchmark(ctx.tdb, "avg_cycle_days"),
        (e: unknown) => e instanceof BenchmarkError && e.code === "not_found",
      );
    });
  });

  it("flags over and under target, reading the direction correctly", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // One document, Mon 02 -> Fri 06 March = 4 working days.
      const id = await makeDocument(ctx.tdb, ctx, {
        title: "Fast piece", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, id, {
        toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
        toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00",
      });

      // Cycle time: lower is better. 4 days against a 12-day target is good;
      // against a 2-day target it is not.
      await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 12);
      // Approvals: higher is better. 1 against a target of 5 is NOT good, even
      // though 1 is the smaller number — this is the case a direction-blind
      // implementation gets backwards.
      await setBenchmark(ctx.tdb, ctx.users.admin, "documents_approved", 5);

      const { benchmarks } = await evaluateBenchmarks(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to,
      );
      const byKey = new Map(benchmarks.map((b) => [b.metric_key, b]));

      const cycle = byKey.get("avg_cycle_days")!;
      assert.equal(cycle.actual, 4);
      assert.equal(cycle.target_value, 12);
      assert.equal(cycle.variance, -8);
      assert.equal(cycle.status, "on_target");

      const approved = byKey.get("documents_approved")!;
      assert.equal(approved.actual, 1);
      assert.equal(approved.variance, -4);
      assert.equal(approved.status, "off_target", "fewer approvals than the target is off target");

      // Tighten the cycle-time target below the actual and it flips.
      await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 2);
      const tightened = await evaluateBenchmarks(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to,
      );
      assert.equal(
        tightened.benchmarks.find((b) => b.metric_key === "avg_cycle_days")!.status,
        "off_target",
      );
    });
  });

  it("treats meeting a target exactly as on target", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const id = await makeDocument(ctx.tdb, ctx, {
        title: "Exact", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, id, {
        toBrand: "2026-03-03 09:00:00", toMedical: "2026-03-04 09:00:00",
        toRegulatory: "2026-03-05 09:00:00", toApproved: "2026-03-06 09:00:00",
      });
      await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 4);
      await setBenchmark(ctx.tdb, ctx.users.admin, "documents_approved", 1);

      const { benchmarks } = await evaluateBenchmarks(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to,
      );
      for (const b of benchmarks) {
        assert.equal(b.variance, 0);
        assert.equal(b.status, "on_target", `${b.metric_key} met exactly must be on target`);
      }
    });
  });

  it("reports no_data rather than a false verdict when the period is empty", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 12);
      const { benchmarks } = await evaluateBenchmarks(
        appDb, ctx.tdb, TENANT_ID, MARCH.from, MARCH.to,
      );
      assert.equal(benchmarks[0]!.actual, null);
      assert.equal(benchmarks[0]!.status, "no_data");
    });
  });

  it("honours an explicitly overridden direction", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const b = await setBenchmark(
        ctx.tdb, ctx.users.admin, "documents_rejected", 3, "higher_is_better",
      );
      assert.equal(b.comparison, "higher_is_better");
    });
  });

  it("keeps one tenant's targets away from another's", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const other = await seedOtherTenant(pool);
      await setBenchmark(ctx.tdb, ctx.users.admin, "avg_cycle_days", 12);

      const otherTdb = getTenantDb(appDb, other.tenantId) as unknown as TenantDb;
      assert.equal((await listBenchmarks(otherTdb)).length, 0);

      await setBenchmark(otherTdb, other.userId, "avg_cycle_days", 30);
      const mine = await listBenchmarks(ctx.tdb);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.target_value, 12, "the other tenant's target must not overwrite ours");
      const theirs = await listBenchmarks(otherTdb);
      assert.equal(theirs[0]!.target_value, 30);
    });
  });
});
