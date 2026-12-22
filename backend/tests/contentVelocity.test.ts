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
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  computeVelocityMetrics,
  saveMonthlyVelocitySnapshot,
  getVelocityTrend,
  compareVelocity,
  previousWindow,
  mean,
  median,
  percentile,
  monthStart,
  monthEnd,
} from "../src/services/analytics/velocity-engine.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

// Every fixture date sits inside March 2026 and on weekdays, so working-day
// arithmetic is easy to reason about:
//   Mon 2026-03-02, Tue 03, Wed 04, Thu 05, Fri 06, Mon 09, Tue 10, Wed 11.
const FROM = "2026-03-01";
const TO = "2026-03-31";

/**
 * Walk a document all the way through Draft -> Brand -> Medical -> Regulatory
 * -> Approved, spending `days` working days in each stage, starting Mon 02.
 */
async function walkToApproval(
  tdb: TenantDb, fx: InnovationFixture, documentId: number,
  stamps: { toBrand: string; toMedical: string; toRegulatory: string; toApproved: string },
): Promise<void> {
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.draftToBrand,
    fromStageId: fx.stages.draft, toStageId: fx.stages.brandReview,
    performedBy: fx.users.author, performedAt: stamps.toBrand,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.brandToMedical,
    fromStageId: fx.stages.brandReview, toStageId: fx.stages.medicalReview,
    performedBy: fx.users.brandManager, performedAt: stamps.toMedical,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.medicalToRegulatory,
    fromStageId: fx.stages.medicalReview, toStageId: fx.stages.regulatoryReview,
    performedBy: fx.users.medical, performedAt: stamps.toRegulatory,
  });
  await makeTransition(tdb, {
    documentId, transitionId: fx.transitions.regulatoryToApproved,
    fromStageId: fx.stages.regulatoryReview, toStageId: fx.stages.approved,
    performedBy: fx.users.regulatory, performedAt: stamps.toApproved,
  });
  await tdb.run("UPDATE documents SET current_stage_id = ?, approved_at = ? WHERE id = ?",
    [fx.stages.approved, stamps.toApproved, documentId]);
}

describe("statistics helpers", () => {
  it("computes mean, median and p90 with linear interpolation", () => {
    assert.equal(mean([]), null);
    assert.equal(mean([2, 4, 6]), 4);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.equal(median([5]), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9.1);
    assert.equal(percentile([], 0.9), null);
  });
});

describe("period helpers", () => {
  it("derives month bounds and the immediately preceding window", () => {
    assert.equal(monthStart(new Date("2026-03-17T12:00:00Z")), "2026-03-01");
    assert.equal(monthEnd(new Date("2026-02-17T12:00:00Z")), "2026-02-28");
    assert.deepEqual(previousWindow("2026-03-01", "2026-03-31"), { from: "2026-01-29", to: "2026-02-28" });
  });
});

describe("computeVelocityMetrics", () => {
  it("measures cycle time in working days from creation to approval", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
        createdAt: "2026-03-02 09:00:00",          // Monday
      });
      await walkToApproval(ctx.tdb, ctx, docId, {
        toBrand: "2026-03-03 09:00:00",            // Tue  (1 day in Draft)
        toMedical: "2026-03-05 09:00:00",          // Thu  (2 days in Brand)
        toRegulatory: "2026-03-10 09:00:00",       // Tue  (3 days in Medical)
        toApproved: "2026-03-11 09:00:00",         // Wed  (1 day in Regulatory)
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      assert.equal(m.totals.documents_created, 1);
      assert.equal(m.totals.documents_approved, 1);
      assert.equal(m.cycle_time.sample_size, 1);
      // Mon 02 -> Wed 11 with no weekends crossed twice = 7 working days.
      assert.equal(m.cycle_time.avg_days, 7);
      assert.equal(m.cycle_time.median_days, 7);
    });
  });

  it("builds per-stage durations from real entry/exit pairs", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
        createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, docId, {
        toBrand: "2026-03-03 09:00:00",
        toMedical: "2026-03-05 09:00:00",
        toRegulatory: "2026-03-10 09:00:00",
        toApproved: "2026-03-11 09:00:00",
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      const byName = new Map(m.stage_metrics.map((s) => [s.stage_name, s]));
      assert.equal(byName.get("Brand Review")!.avg_days, 2);
      assert.equal(byName.get("Medical Review")!.avg_days, 3);
      assert.equal(byName.get("Regulatory Review")!.avg_days, 1);
      // Draft has no measurable occupancy: the document was created in Draft,
      // it did not TRANSITION into it, so there is no entry row to measure from.
      assert.equal(byName.get("Draft")!.sample_size, 0);
      // Every stage on the path was entered exactly once.
      assert.equal(byName.get("Medical Review")!.throughput, 1);
    });
  });

  it("EXCLUDES parallel-review sub-decisions from stage entry/exit", async () => {
    // The bug class this whole feature had to be written around: a parallel
    // reviewer's individual decision is stored with from_stage_id ==
    // to_stage_id and a non-null parallel_assignment_id. Counting it as a
    // stage move injects a zero-day occupancy that halves the stage average.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
        createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.draftToBrand,
        fromStageId: ctx.stages.draft, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.author, performedAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-03 09:00:00",
      });

      const assignmentId = Number((await ctx.tdb.run(
        `INSERT INTO parallel_review_assignments (document_id, stage_id, reviewer_role_id, round, status)
         VALUES (?, ?, ?, 1, 'approved')`,
        [docId, ctx.stages.medicalReview, ctx.roles.medical],
      )).lastInsertRowid);
      // Reviewer signs off on day 1 of a 4-day medical review.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.medicalToRegulatory,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.medical, performedAt: "2026-03-04 09:00:00",
        parallelAssignmentId: assignmentId,
      });
      // The document actually leaves Medical Review on day 4.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.medicalToRegulatory,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.regulatoryReview,
        performedBy: ctx.users.medical, performedAt: "2026-03-09 09:00:00",
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      const medical = m.stage_metrics.find((s) => s.stage_name === "Medical Review")!;
      // Tue 03 -> Mon 09 = 4 working days. Counting the sub-decision would
      // produce TWO occupancies (1 day and 3 days) averaging 2.
      assert.equal(medical.sample_size, 1);
      assert.equal(medical.avg_days, 4);
      assert.equal(medical.throughput, 1, "the sub-decision must not count as a second entry");
    });
  });

  it("EXCLUDES emergency-bypass exits from stage durations but still counts them", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Normal document: 4 working days in Medical Review.
      const normal = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: normal, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-03 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: normal, transitionId: ctx.transitions.medicalToRegulatory,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.regulatoryReview,
        performedBy: ctx.users.medical, performedAt: "2026-03-09 09:00:00",
      });

      // Bypassed document: an admin force-advanced it out of Medical Review
      // the same morning it arrived. That says nothing about review speed.
      const bypassed = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: bypassed, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-03 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: bypassed, transitionId: ctx.transitions.medicalToRegulatory,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.regulatoryReview,
        performedBy: ctx.users.admin, performedAt: "2026-03-03 11:00:00",
        isEmergencyBypass: true,
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      const medical = m.stage_metrics.find((s) => s.stage_name === "Medical Review")!;
      assert.equal(medical.sample_size, 1, "only the genuinely reviewed occupancy is measured");
      assert.equal(medical.avg_days, 4, "a 0-day bypass must not drag the average down");
      assert.equal(medical.bypassed_exits, 1, "the bypass is still reported, not hidden");
      assert.equal(medical.throughput, 2, "both documents did enter the stage");
    });
  });

  it("identifies the slowest stage and the most-rejected stage", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.draftToBrand,
        fromStageId: ctx.stages.draft, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.author, performedAt: "2026-03-02 09:00:00",
      });
      // Brand Review holds it 1 day and sends it back.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToDraft,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.draft,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-03 09:00:00",
      });
      // Back to Brand Review, which this time sits on it for 5 working days.
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.draftToBrand,
        fromStageId: ctx.stages.draft, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.author, performedAt: "2026-03-04 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      assert.equal(m.bottleneck.slowest_stage?.stage_name, "Brand Review");
      assert.equal(m.bottleneck.most_rejected_stage?.stage_name, "Brand Review");
      const brand = m.stage_metrics.find((s) => s.stage_name === "Brand Review")!;
      // 2 exits, 1 of them a send-back.
      assert.equal(brand.rejection_rate, 50);
      assert.equal(brand.sample_size, 2);
      // Stage SLA is 3 days; the 5-day occupancy breached it, the 1-day did not.
      assert.equal(brand.sla_breach_rate, 50);
      assert.equal(m.totals.documents_rejected, 1);
    });
  });

  it("breaks cycle time down by brand, therapy, country and content type", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mk = async (brandId: number, taId: number, ctId: number, country: string, approvedOn: string) => {
        const docId = await makeDocument(ctx.tdb, ctx, {
          stageId: ctx.stages.draft, createdBy: ctx.users.author,
          brandId, therapyAreaId: taId, documentTypeId: ctId, targetCountry: country,
          createdAt: "2026-03-02 09:00:00",
        });
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.regulatoryToApproved,
          fromStageId: ctx.stages.regulatoryReview, toStageId: ctx.stages.approved,
          performedBy: ctx.users.regulatory, performedAt: approvedOn,
        });
        await ctx.tdb.run("UPDATE documents SET current_stage_id = ? WHERE id = ?", [ctx.stages.approved, docId]);
        return docId;
      };
      await mk(ctx.brands.alpha, ctx.therapyAreas.cardio, ctx.contentTypes.brochure, "IN", "2026-03-04 09:00:00");
      await mk(ctx.brands.beta, ctx.therapyAreas.onco, ctx.contentTypes.socialMedia, "US", "2026-03-11 09:00:00");

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      assert.equal(m.by_brand.length, 2);
      assert.equal(m.by_brand.find((b) => b.label === "Alpha")!.avg_cycle_days, 2);
      assert.equal(m.by_brand.find((b) => b.label === "Beta")!.avg_cycle_days, 7);
      assert.deepEqual(m.by_country.map((c) => c.key).sort(), ["IND", "USA"]);
      assert.deepEqual(m.by_therapy.map((t) => t.label).sort(), ["Cardiology", "Oncology"]);
      assert.deepEqual(m.by_content_type.map((c) => c.label).sort(), ["Brochure", "Social Media"]);
    });
  });

  it("applies brand / country / content-type filters", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const approve = async (docId: number, at: string) => {
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.regulatoryToApproved,
          fromStageId: ctx.stages.regulatoryReview, toStageId: ctx.stages.approved,
          performedBy: ctx.users.regulatory, performedAt: at,
        });
      };
      const alpha = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      const beta = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.beta,
        documentTypeId: ctx.contentTypes.socialMedia, targetCountry: "US", createdAt: "2026-03-02 09:00:00",
      });
      await approve(alpha, "2026-03-04 09:00:00");
      await approve(beta, "2026-03-11 09:00:00");

      const onlyAlpha = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO, { brandId: ctx.brands.alpha });
      assert.equal(onlyAlpha.totals.documents_approved, 1);
      assert.equal(onlyAlpha.cycle_time.avg_days, 2);

      // Country filter accepts either alpha-2 or alpha-3 — stored data is
      // alpha-2, regulatory content is usually written alpha-3.
      const onlyUsa = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO, { countryCode: "USA" });
      assert.equal(onlyUsa.totals.documents_approved, 1);
      const onlyUs2 = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO, { countryCode: "US" });
      assert.equal(onlyUs2.totals.documents_approved, 1);

      const onlySocial = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO, {
        documentTypeId: ctx.contentTypes.socialMedia,
      });
      assert.equal(onlySocial.totals.documents_approved, 1);
      assert.equal(onlySocial.cycle_time.avg_days, 7);
    });
  });

  it("attributes reviewer turnaround to whoever cleared the stage", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await walkToApproval(ctx.tdb, ctx, docId, {
        toBrand: "2026-03-02 09:00:00",
        toMedical: "2026-03-04 09:00:00",       // Bea held Brand Review 2 days
        toRegulatory: "2026-03-09 09:00:00",    // Dr. Mehta held Medical 3 days
        toApproved: "2026-03-10 09:00:00",      // Raj held Regulatory 1 day
      });

      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      const byName = new Map(m.by_reviewer.map((r) => [r.name, r]));
      assert.equal(byName.get("Bea Brand")!.avg_turnaround_days, 2);
      assert.equal(byName.get("Dr. Mehta")!.avg_turnaround_days, 3);
      assert.equal(byName.get("Raj Regulatory")!.avg_turnaround_days, 1);
      assert.equal(byName.get("Bea Brand")!.forwards, 1);
      assert.equal(byName.get("Bea Brand")!.send_backs, 0);
    });
  });

  it("reports the trend against the immediately preceding window", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const approveOn = async (createdAt: string, approvedAt: string) => {
        const docId = await makeDocument(ctx.tdb, ctx, {
          stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
          documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN", createdAt,
        });
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.regulatoryToApproved,
          fromStageId: ctx.stages.regulatoryReview, toStageId: ctx.stages.approved,
          performedBy: ctx.users.regulatory, performedAt: approvedAt,
        });
      };
      // February (previous window): 10 working days. March: 2 working days.
      await approveOn("2026-02-02 09:00:00", "2026-02-16 09:00:00");
      await approveOn("2026-03-02 09:00:00", "2026-03-04 09:00:00");

      const m = await computeVelocityMetrics(appDb, TENANT_ID, "2026-03-01", "2026-03-31");
      assert.equal(m.cycle_time.avg_days, 2);
      assert.equal(m.trend.previous_avg_cycle_days, 10);
      assert.equal(m.trend.direction, "improving");
      assert.equal(m.trend.change_pct, -80);
    });
  });
});

describe("snapshots and trend", () => {
  it("stores a monthly snapshot idempotently and reads it back in the trend", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.regulatoryToApproved,
        fromStageId: ctx.stages.regulatoryReview, toStageId: ctx.stages.approved,
        performedBy: ctx.users.regulatory, performedAt: "2026-03-11 09:00:00",
      });

      const march = new Date("2026-03-15T00:00:00Z");
      const first = await saveMonthlyVelocitySnapshot(appDb, TENANT_ID, march);
      assert.equal(first.total_documents_approved, 1);
      assert.equal(first.avg_cycle_days, 7);

      // Re-running the same month overwrites rather than duplicating, so a
      // manual catch-up after a missed cron night is safe.
      const second = await saveMonthlyVelocitySnapshot(appDb, TENANT_ID, march);
      assert.equal(second.avg_cycle_days, 7);
      const count = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM velocity_snapshots WHERE period_type = 'monthly'",
      );
      assert.equal(Number(count?.n), 1);

      // The trend prefers the stored snapshot and labels live months as such.
      const trend = await getVelocityTrend(appDb, TENANT_ID, 3, new Date("2026-05-10T00:00:00Z"));
      assert.equal(trend.length, 3);
      assert.deepEqual(trend.map((p) => p.month), ["2026-03-01", "2026-04-01", "2026-05-01"]);
      assert.equal(trend[0]!.source, "snapshot");
      assert.equal(trend[0]!.avg_cycle_days, 7);
      assert.equal(trend[1]!.source, "live");
    });
  });

  it("compareVelocity returns the requested dimension's rows", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN", createdAt: "2026-03-02 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: docId, transitionId: ctx.transitions.regulatoryToApproved,
        fromStageId: ctx.stages.regulatoryReview, toStageId: ctx.stages.approved,
        performedBy: ctx.users.regulatory, performedAt: "2026-03-04 09:00:00",
      });

      const byBrand = await compareVelocity(appDb, TENANT_ID, "brand", FROM, TO);
      assert.equal(byBrand.dimension, "brand");
      assert.equal(byBrand.rows.length, 1);

      const byReviewer = await compareVelocity(appDb, TENANT_ID, "reviewer", FROM, TO);
      assert.equal(byReviewer.dimension, "reviewer");
    });
  });

  it("returns an all-zero shape for a tenant with no documents", async () => {
    await withInnovationFixture(pool, appDb, async () => {
      const m = await computeVelocityMetrics(appDb, TENANT_ID, FROM, TO);
      assert.equal(m.totals.documents_created, 0);
      assert.equal(m.cycle_time.avg_days, null);
      assert.equal(m.bottleneck.slowest_stage, null);
      assert.equal(m.trend.direction, "unknown");
      // Stages are still listed so the waterfall chart renders an empty frame
      // rather than collapsing to nothing.
      assert.equal(m.stage_metrics.length, 5);
    });
  });
});
