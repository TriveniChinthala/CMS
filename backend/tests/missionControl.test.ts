import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  makeTransition,
  TENANT_ID,
} from "./helpers/innovationFixture.js";
import {
  logActivity,
  listActivity,
  purgeOldActivity,
  ACTIVITY_EVENT_TYPES,
  ACTIVITY_RETENTION_DAYS,
} from "../src/services/analytics/activity-logger.js";
import { getMissionControl, isPeriod } from "../src/services/analytics/mission-control.js";
import { recomputeAndStoreRiskScore } from "../src/services/analytics/risk-scorer.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

describe("activity logger", () => {
  it("writes a row and denormalises the actor and document names", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure", number: "HET-2026-9001",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
      });
      await logActivity(appDb, {
        tenantId: TENANT_ID,
        eventType: "document_created",
        actorUserId: ctx.users.author,
        documentId: docId,
        eventData: { object_type_id: ctx.objectTypeId },
      });

      const page = await listActivity(ctx.tdb);
      assert.equal(page.events.length, 1);
      const e = page.events[0]!;
      assert.equal(e.event_type, "document_created");
      assert.equal(e.actor_name, "Ann Author", "actor name is resolved and stored");
      assert.equal(e.document_title, "HET-2026-9001 — Alpha brochure");
      assert.deepEqual(e.event_data, { object_type_id: ctx.objectTypeId });
    });
  });

  it("keeps the denormalised names even after the user is renamed", async () => {
    // The feed is a historical record of what happened; a later rename must
    // not rewrite it.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await logActivity(appDb, {
        tenantId: TENANT_ID, eventType: "user_logged_in", actorUserId: ctx.users.medical,
      });
      await ctx.tdb.run("UPDATE users SET name = 'Dr. Renamed' WHERE id = ?", [ctx.users.medical]);
      const page = await listActivity(ctx.tdb);
      assert.equal(page.events[0]!.actor_name, "Dr. Mehta");
    });
  });

  it("NEVER throws, even on an impossible write", async () => {
    // The whole contract of this helper: a feed failure must not be able to
    // fail the login / upload / transition it is attached to.
    await withInnovationFixture(pool, appDb, async () => {
      await assert.doesNotReject(() => logActivity(appDb, {
        tenantId: 999999, // no such tenant — the FK will reject the insert
        eventType: "document_created",
        actorUserId: 1,
      }));
    });
  });

  it("pages with a keyset cursor rather than OFFSET", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      for (let i = 0; i < 7; i++) {
        await logActivity(appDb, {
          tenantId: TENANT_ID, eventType: "comment_added",
          actorUserId: ctx.users.author, eventData: { i },
        });
      }
      const first = await listActivity(ctx.tdb, { limit: 3 });
      assert.equal(first.events.length, 3);
      assert.equal(first.has_more, true);
      assert.ok(first.next_cursor);

      const second = await listActivity(ctx.tdb, { limit: 3, before: first.next_cursor });
      assert.equal(second.events.length, 3);
      // No overlap between pages.
      const firstIds = new Set(first.events.map((e) => e.id));
      assert.ok(second.events.every((e) => !firstIds.has(e.id)));

      const third = await listActivity(ctx.tdb, { limit: 3, before: second.next_cursor });
      assert.equal(third.events.length, 1);
      assert.equal(third.has_more, false);
      assert.equal(third.next_cursor, null);
    });
  });

  it("filters by event type and by document, and rejects unknown types", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docA = await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.draft, createdBy: ctx.users.author });
      const docB = await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.draft, createdBy: ctx.users.author });
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "document_created", documentId: docA });
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "comment_added", documentId: docA });
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "document_created", documentId: docB });

      const created = await listActivity(ctx.tdb, { eventTypes: ["document_created"] });
      assert.equal(created.events.length, 2);

      const forA = await listActivity(ctx.tdb, { documentId: docA });
      assert.equal(forA.events.length, 2);

      const bogus = await listActivity(ctx.tdb, { eventTypes: ["definitely_not_a_type"] });
      assert.equal(bogus.events.length, 0, "an unknown type must not fall through to 'no filter'");
    });
  });

  it("purges rows past the 30-day retention window and keeps the rest", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "document_created" });
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "comment_added" });
      await ctx.tdb.run(
        `UPDATE activity_feed SET created_at = now() - CAST('45 days' AS interval)
          WHERE event_type = 'document_created'`,
      );

      const removed = await purgeOldActivity(appDb, ACTIVITY_RETENTION_DAYS);
      assert.equal(removed, 1);
      const left = await listActivity(ctx.tdb);
      assert.equal(left.events.length, 1);
      assert.equal(left.events[0]!.event_type, "comment_added");
    });
  });

  it("declares every event type the spec names", () => {
    for (const t of [
      "document_created", "document_transitioned", "document_approved", "document_rejected",
      "document_withdrawn", "asset_uploaded", "claim_linked", "comment_added",
      "user_logged_in", "translation_created", "brief_submitted", "esignature_applied",
      "sla_breach",
    ]) {
      assert.ok((ACTIVITY_EVENT_TYPES as readonly string[]).includes(t), `missing event type ${t}`);
    }
    assert.equal(ACTIVITY_EVENT_TYPES.length, 13);
  });
});

describe("mission control aggregate", () => {
  it("validates the period selector", () => {
    assert.ok(isPeriod("today"));
    assert.ok(isPeriod("week"));
    assert.ok(isPeriod("month"));
    assert.ok(!isPeriod("year"));
    assert.ok(!isPeriod(7));
  });

  it("returns a complete, well-formed payload for an empty tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mc = await getMissionControl(ctx.tdb, "today");
      assert.equal(mc.period, "today");
      assert.equal(mc.live_stats.length, 8, "eight live-stat cards");
      for (const s of mc.live_stats) {
        assert.ok(typeof s.label === "string" && s.label.length > 0);
        assert.equal(s.value, 0);
        assert.ok(["up", "down", "flat"].includes(s.direction));
      }
      assert.deepEqual(mc.stage_distribution, []);
      assert.equal(mc.sla_health.total, 0);
      assert.equal(mc.sla_health.on_time_pct, 100);
      assert.equal(mc.sla_health.chart.length, 30, "a 30-day chart even with no data");
      assert.deepEqual(mc.recent_activity, []);
      assert.deepEqual(mc.alerts, []);
      assert.equal(mc.risk_summary.length, 4);
    });
  });

  it("counts in-flight documents by stage and excludes approved and disabled ones", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.medicalReview, createdBy: ctx.users.author });
      await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.medicalReview, createdBy: ctx.users.author });
      await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.approved, createdBy: ctx.users.author });
      const disabled = await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.draft, createdBy: ctx.users.author });
      await ctx.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [disabled]);

      const mc = await getMissionControl(ctx.tdb, "today");
      const byStage = new Map(mc.stage_distribution.map((s) => [s.stage_name, s.document_count]));
      assert.equal(byStage.get("Medical Review"), 2);
      assert.equal(byStage.get("Approved"), 1, "the distribution shows every stage, including Approved");
      assert.ok(!byStage.has("Draft"), "a disabled document contributes nothing");

      const inFlight = mc.live_stats.find((s) => s.key === "in_flight")!;
      assert.equal(inFlight.value, 2, "only non-approval stages count as in flight");
    });
  });

  it("flags SLA breaches and EXCLUDES parallel sub-decisions from the stage clock", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Stuck in medical", number: "HET-2026-9100",
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        createdAt: "2026-01-05 09:00:00",
      });
      // Entered Medical Review (SLA 5 days) months ago.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-01-05 09:00:00",
      });
      // A parallel sub-decision recorded TODAY. If this were treated as a
      // stage entry it would reset the clock and hide the breach entirely.
      const assignmentId = Number((await ctx.tdb.run(
        `INSERT INTO parallel_review_assignments (document_id, stage_id, reviewer_role_id, round, status)
         VALUES (?, ?, ?, 1, 'approved')`,
        [docId, ctx.stages.medicalReview, ctx.roles.medical],
      )).lastInsertRowid);
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.medicalToRegulatory,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.medical,
        performedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
        parallelAssignmentId: assignmentId,
      });

      const mc = await getMissionControl(ctx.tdb, "today");
      assert.equal(mc.sla_health.breached, 1, "the breach must not be hidden by the sub-decision");
      const medical = mc.stage_distribution.find((s) => s.stage_name === "Medical Review")!;
      assert.equal(medical.overdue_count, 1);

      const breach = mc.alerts.find((a) => a.kind === "sla_breach");
      assert.ok(breach, "an SLA breach alert is raised");
      assert.equal(breach!.document_id, docId);
      assert.equal(breach!.severity, "critical");
      assert.match(breach!.title, /HET-2026-9100/);
    });
  });

  it("derives reviewer status from activity recency and counts their queue", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
      });
      await ctx.tdb.run("UPDATE documents SET assigned_user_id = ? WHERE id = ?", [ctx.users.medical, docId]);

      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "comment_added", actorUserId: ctx.users.medical });
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "comment_added", actorUserId: ctx.users.regulatory });
      // Age the regulatory reviewer's last action past the idle threshold.
      await ctx.tdb.run(
        "UPDATE activity_feed SET created_at = now() - CAST('4 days' AS interval) WHERE actor_user_id = ?",
        [ctx.users.regulatory],
      );

      const mc = await getMissionControl(ctx.tdb, "today");
      const byName = new Map(mc.reviewer_status.map((r) => [r.name, r]));
      assert.equal(byName.get("Dr. Mehta")!.status, "active");
      assert.equal(byName.get("Dr. Mehta")!.open_tasks, 1);
      assert.equal(byName.get("Raj Regulatory")!.status, "offline");
      // Ann Author owns the Draft stage, so she is a reviewer for this panel,
      // but has never acted.
      assert.equal(byName.get("Ann Author")!.status, "offline");
      assert.ok(byName.get("Dr. Mehta")!.role_names.includes("Medical Reviewer"));
    });
  });

  it("raises an overloaded-reviewer alert past the threshold", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      for (let i = 0; i < 12; i++) {
        const docId = await makeDocument(ctx.tdb, ctx, {
          stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        });
        await ctx.tdb.run("UPDATE documents SET assigned_user_id = ? WHERE id = ?", [ctx.users.medical, docId]);
      }
      const mc = await getMissionControl(ctx.tdb, "today");
      const overload = mc.alerts.find((a) => a.kind === "overloaded_reviewer");
      assert.ok(overload);
      assert.equal(overload!.user_id, ctx.users.medical);
      assert.match(overload!.title, /12 open documents/);
    });
  });

  it("raises an expiring-asset alert inside the warning window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, { stageId: ctx.stages.draft, createdBy: ctx.users.author });
      await ctx.tdb.run(
        `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, expiry_date)
         VALUES (?, 'artwork.pdf', 'application/pdf', '/x/a.pdf', 10, CURRENT_DATE + CAST('10 days' AS interval))`,
        [docId],
      );
      await ctx.tdb.run(
        `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, expiry_date)
         VALUES (?, 'far-future.pdf', 'application/pdf', '/x/b.pdf', 10, CURRENT_DATE + CAST('200 days' AS interval))`,
        [docId],
      );

      const mc = await getMissionControl(ctx.tdb, "today");
      const expiring = mc.alerts.filter((a) => a.kind === "expiring_asset");
      assert.equal(expiring.length, 1);
      assert.match(expiring[0]!.title, /artwork\.pdf/);
    });
  });

  it("surfaces the live activity feed and the compliance risk spread", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.beta, documentTypeId: ctx.contentTypes.printAdvertising,
        targetCountry: "US",
      });
      await recomputeAndStoreRiskScore(appDb, docId, TENANT_ID);
      await logActivity(appDb, {
        tenantId: TENANT_ID, eventType: "document_created",
        actorUserId: ctx.users.author, documentId: docId,
      });

      const mc = await getMissionControl(ctx.tdb, "today");
      assert.equal(mc.recent_activity.length, 1);
      assert.equal(mc.recent_activity[0]!.event_type, "document_created");
      assert.equal(mc.risk_summary.reduce((s, r) => s + r.count, 0), 1);
      assert.deepEqual(
        mc.risk_summary.map((r) => r.level),
        ["low", "medium", "high", "critical"],
      );
    });
  });

  it("compares the period against the immediately preceding one for the trend arrows", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Two approvals today, one in the equivalent window a week back.
      for (let i = 0; i < 2; i++) {
        await logActivity(appDb, { tenantId: TENANT_ID, eventType: "document_approved", actorUserId: ctx.users.regulatory });
      }
      await logActivity(appDb, { tenantId: TENANT_ID, eventType: "document_approved", actorUserId: ctx.users.regulatory });
      await ctx.tdb.run(
        `UPDATE activity_feed SET created_at = now() - CAST('10 days' AS interval)
          WHERE id = (SELECT MAX(id) FROM activity_feed)`,
      );

      const weekly = await getMissionControl(ctx.tdb, "week");
      const approved = weekly.live_stats.find((s) => s.key === "approved")!;
      assert.equal(approved.value, 2, "this week");
      assert.equal(approved.previous, 1, "the week before");
      assert.equal(approved.direction, "up");
      assert.equal(approved.higher_is_better, true);

      const rejected = weekly.live_stats.find((s) => s.key === "rejected")!;
      assert.equal(rejected.higher_is_better, false, "more send-backs is not good news");
    });
  });
});
