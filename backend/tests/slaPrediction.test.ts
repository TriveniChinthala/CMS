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
  linkClaim,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  predictSLAOutcome,
  storePrediction,
  getLatestPrediction,
  getSlaForecast,
  getAtRiskForecast,
  listInFlightDocumentIds,
  predictAllInFlightDocuments,
  prunePredictions,
  classifyRisk,
} from "../src/services/analytics/sla-predictor.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

// "Now" for every deterministic assertion: Wednesday 2026-03-11, 09:00 UTC.
const NOW = new Date("2026-03-11T09:00:00Z");

/**
 * Seed `count` historical documents that each spent `days` working days in
 * `stageId`, so the predictor has a population to draw a median from.
 */
async function seedHistory(
  tdb: TenantDb, fx: InnovationFixture,
  opts: {
    count: number;
    stageId: number;
    enterTransitionId: number;
    enterFromStageId: number;
    exitTransitionId: number;
    exitToStageId: number;
    /**
     * Calendar-day offset between entry and exit. Every interval starts on a
     * Monday and stays inside the same week, so an offset of N is also N
     * working days for N <= 4.
     */
    days: number;
    brandId?: number | null;
    documentTypeId?: number | null;
    targetCountry?: string | null;
    bypassExit?: boolean;
  },
): Promise<void> {
  for (let i = 0; i < opts.count; i++) {
    const docId = await makeDocument(tdb, fx, {
      stageId: fx.stages.approved, createdBy: fx.users.author,
      brandId: opts.brandId ?? fx.brands.alpha,
      documentTypeId: opts.documentTypeId ?? fx.contentTypes.brochure,
      targetCountry: opts.targetCountry ?? "IN",
      createdAt: "2026-01-05 09:00:00",
    });
    // Mon 2026-01-05 + i weeks, so every interval sits inside one week and
    // never crosses a weekend.
    const base = new Date(Date.UTC(2026, 0, 5 + i * 7));
    const enter = base.toISOString().slice(0, 10);
    const exit = new Date(Date.UTC(2026, 0, 5 + i * 7 + opts.days)).toISOString().slice(0, 10);
    await makeTransition(tdb, {
      documentId: docId, transitionId: opts.enterTransitionId,
      fromStageId: opts.enterFromStageId, toStageId: opts.stageId,
      performedBy: fx.users.author, performedAt: `${enter} 09:00:00`,
    });
    await makeTransition(tdb, {
      documentId: docId, transitionId: opts.exitTransitionId,
      fromStageId: opts.stageId, toStageId: opts.exitToStageId,
      performedBy: fx.users.medical, performedAt: `${exit} 09:00:00`,
      isEmergencyBypass: opts.bypassExit ?? false,
    });
  }
}

describe("risk banding", () => {
  it("classifies slack into the four bands", () => {
    assert.equal(classifyRisk(5), "on_track");
    assert.equal(classifyRisk(2), "on_track");
    assert.equal(classifyRisk(1), "at_risk");
    assert.equal(classifyRisk(0), "at_risk");
    assert.equal(classifyRisk(-1), "likely_miss");
    assert.equal(classifyRisk(-3), "likely_miss");
    assert.equal(classifyRisk(-4), "will_miss");
    assert.equal(classifyRisk(null), "unknown");
  });
});

describe("predictSLAOutcome", () => {
  it("projects a completion date from historical stage medians", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Six comparable documents each took 2 working days in Medical Review.
      await seedHistory(ctx.tdb, ctx, {
        count: 6, stageId: ctx.stages.medicalReview,
        enterTransitionId: ctx.transitions.brandToMedical, enterFromStageId: ctx.stages.brandReview,
        exitTransitionId: ctx.transitions.medicalToRegulatory, exitToStageId: ctx.stages.regulatoryReview,
        days: 2,
      });
      // …and 2 working days in Regulatory Review.
      await seedHistory(ctx.tdb, ctx, {
        count: 6, stageId: ctx.stages.regulatoryReview,
        enterTransitionId: ctx.transitions.medicalToRegulatory, enterFromStageId: ctx.stages.medicalReview,
        exitTransitionId: ctx.transitions.regulatoryToApproved, exitToStageId: ctx.stages.approved,
        days: 2,
      });

      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-09 09:00:00",
      });
      // Entered Medical Review on Tue 2026-03-10; "now" is Wed 2026-03-11,
      // so one working day has been served.
      await makeTransition(ctx.tdb, {
        documentId: subject, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-10 09:00:00",
      });

      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      assert.equal(p.current_stage_name, "Medical Review");
      assert.equal(p.days_in_current_stage, 1);
      // Medical: median 2 - 1 already served = 1. Regulatory: 2. Total 3.
      assert.equal(p.predicted_days_remaining, 3);
      assert.deepEqual(
        p.remaining_stages.map((s) => [s.stage_name, s.estimated_days]),
        [["Medical Review", 1], ["Regulatory Review", 2]],
      );
      // 3 working days from Wed 11 -> Mon 16 (Sat 14 / Sun 15 skipped).
      assert.equal(p.predicted_completion_date, "2026-03-16");
      assert.equal(p.confidence, 0.6, "6 samples falls in the medium band");
      assert.equal(p.risk_level, "on_track");
    });
  });

  it("EXCLUDES emergency-bypass occupancies from the training data", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Five genuine reviews at 4 working days each…
      await seedHistory(ctx.tdb, ctx, {
        count: 5, stageId: ctx.stages.medicalReview,
        enterTransitionId: ctx.transitions.brandToMedical, enterFromStageId: ctx.stages.brandReview,
        exitTransitionId: ctx.transitions.medicalToRegulatory, exitToStageId: ctx.stages.regulatoryReview,
        days: 4,
      });
      // …and twenty admin force-advances that took 0 days. If those entered
      // the model the median would collapse to 0 and the forecast would
      // promise same-day approval on a stage that really takes four days.
      await seedHistory(ctx.tdb, ctx, {
        count: 20, stageId: ctx.stages.medicalReview,
        enterTransitionId: ctx.transitions.brandToMedical, enterFromStageId: ctx.stages.brandReview,
        exitTransitionId: ctx.transitions.medicalToRegulatory, exitToStageId: ctx.stages.regulatoryReview,
        days: 0, bypassExit: true,
      });

      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: subject, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
      });

      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      const medical = p.remaining_stages.find((s) => s.stage_name === "Medical Review")!;
      assert.equal(medical.estimated_days, 4, "bypassed occupancies must not pull the median to 0");
      assert.equal(medical.sample_size, 5);
    });
  });

  it("EXCLUDES parallel sub-decisions when measuring stage occupancy", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // One historical document whose Medical Review really took 4 days, with
      // a parallel reviewer signing off on day 1.
      for (let i = 0; i < 6; i++) {
        const docId = await makeDocument(ctx.tdb, ctx, {
          stageId: ctx.stages.approved, createdBy: ctx.users.author,
          brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
          targetCountry: "IN", createdAt: "2026-01-05 09:00:00",
        });
        const base = 5 + i * 7;
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.brandToMedical,
          fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
          performedBy: ctx.users.brandManager,
          performedAt: `${new Date(Date.UTC(2026, 0, base)).toISOString().slice(0, 10)} 09:00:00`,
        });
        const assignmentId = Number((await ctx.tdb.run(
          `INSERT INTO parallel_review_assignments (document_id, stage_id, reviewer_role_id, round, status)
           VALUES (?, ?, ?, 1, 'approved')`,
          [docId, ctx.stages.medicalReview, ctx.roles.medical],
        )).lastInsertRowid);
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.medicalToRegulatory,
          fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.medicalReview,
          performedBy: ctx.users.medical,
          performedAt: `${new Date(Date.UTC(2026, 0, base + 1)).toISOString().slice(0, 10)} 09:00:00`,
          parallelAssignmentId: assignmentId,
        });
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.medicalToRegulatory,
          fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.regulatoryReview,
          performedBy: ctx.users.medical,
          performedAt: `${new Date(Date.UTC(2026, 0, base + 4)).toISOString().slice(0, 10)} 09:00:00`,
        });
      }

      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: subject, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
      });

      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      const medical = p.remaining_stages.find((s) => s.stage_name === "Medical Review")!;
      // A sub-decision counted as an exit would yield a 1-day median.
      assert.equal(medical.estimated_days, 4);
      assert.equal(medical.sample_size, 6);
    });
  });

  it("falls back to the stage SLA, then to a default, when there is no history", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-11 09:00:00",
      });
      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      const byName = new Map(p.remaining_stages.map((s) => [s.stage_name, s]));
      // Medical Review has sla_days = 5, Regulatory Review has 4.
      assert.equal(byName.get("Medical Review")!.basis, "sla");
      assert.equal(byName.get("Medical Review")!.estimated_days, 5);
      assert.equal(byName.get("Regulatory Review")!.estimated_days, 4);
      assert.equal(p.confidence, 0.3, "no history means low confidence");
    });
  });

  it("flags a document that has already blown its stage SLA as missing", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-01-05 09:00:00",
      });
      // Entered Medical Review on 2026-01-05 and has been sitting there for
      // over two months against a 5-day SLA.
      await makeTransition(ctx.tdb, {
        documentId: subject, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-01-05 09:00:00",
      });

      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      assert.equal(p.risk_level, "will_miss");
      assert.ok(p.slack_days != null && p.slack_days < -3);
      const codes = p.risk_factors.map((f) => f.code);
      assert.ok(codes.includes("stage_sla_breached"), `expected stage_sla_breached in ${codes.join(",")}`);
    });
  });

  it("explains the prediction with concrete risk factors", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: subject, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
      });
      // A comparative claim is one of the documented risk signals.
      await linkClaim(ctx.tdb, subject, ctx.claims.differentiatorAlpha, ctx.users.author);

      const p = await predictSLAOutcome(appDb, subject, TENANT_ID, NOW);
      const codes = p.risk_factors.map((f) => f.code);
      assert.ok(codes.includes("comparative_claims"));
      for (const f of p.risk_factors) {
        assert.ok(["info", "warning", "critical"].includes(f.severity));
        assert.ok(f.detail.length > 0);
      }
    });
  });

  it("returns a terminal on_track result for an already-approved document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const p = await predictSLAOutcome(appDb, docId, TENANT_ID, NOW);
      assert.equal(p.risk_level, "on_track");
      assert.equal(p.predicted_completion_date, null);
      assert.equal(p.risk_factors[0]!.code, "already_approved");
    });
  });

  it("uses the priority-adjusted SLA for the deadline", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mk = async (priority: string) => {
        const docId = await makeDocument(ctx.tdb, ctx, {
          stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
          brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
          targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
        });
        await ctx.tdb.run("UPDATE documents SET priority = ? WHERE id = ?", [priority, docId]);
        await makeTransition(ctx.tdb, {
          documentId: docId, transitionId: ctx.transitions.brandToMedical,
          fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
          performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
        });
        return predictSLAOutcome(appDb, docId, TENANT_ID, NOW);
      };
      const medium = await mk("medium");
      const urgent = await mk("urgent");
      // Medical 5 + Regulatory 4 = 9 days at medium; ceil(5*.5)+ceil(4*.5) = 5
      // at urgent, so the urgent document's deadline must come sooner.
      assert.ok(urgent.sla_deadline! < medium.sla_deadline!,
        `${urgent.sla_deadline} should precede ${medium.sla_deadline}`);
    });
  });
});

describe("persistence, batch and forecast", () => {
  it("stores and reads back the latest prediction", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
      });
      const p = await predictSLAOutcome(appDb, docId, TENANT_ID, NOW);
      await storePrediction(appDb, TENANT_ID, p);

      const stored = await getLatestPrediction(ctx.tdb, docId);
      assert.ok(stored);
      assert.equal(stored!.document_id, docId);
      assert.equal(stored!.risk_level, p.risk_level);
      assert.equal(stored!.predicted_completion_date, p.predicted_completion_date);
      assert.equal(Number(stored!.confidence), p.confidence);
      assert.ok(Array.isArray(stored!.risk_factors));
    });
  });

  it("batches every in-flight document and excludes approved ones", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const inFlight = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const approved = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const disabled = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await ctx.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [disabled]);

      const ids = await listInFlightDocumentIds(ctx.tdb);
      assert.deepEqual(ids, [inFlight]);
      assert.ok(!ids.includes(approved));
      assert.ok(!ids.includes(disabled));

      const written = await predictAllInFlightDocuments(appDb, NOW);
      assert.equal(written, 1);
      assert.ok(await getLatestPrediction(ctx.tdb, inFlight));
    });
  });

  it("summarises the forecast and sorts the at-risk list by urgency", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Six comparable documents cleared Medical and Regulatory Review in one
      // working day each, so a freshly arrived document is genuinely forecast
      // to finish well inside its 9-day SLA budget.
      await seedHistory(ctx.tdb, ctx, {
        count: 6, stageId: ctx.stages.medicalReview,
        enterTransitionId: ctx.transitions.brandToMedical, enterFromStageId: ctx.stages.brandReview,
        exitTransitionId: ctx.transitions.medicalToRegulatory, exitToStageId: ctx.stages.regulatoryReview,
        days: 1,
      });
      await seedHistory(ctx.tdb, ctx, {
        count: 6, stageId: ctx.stages.regulatoryReview,
        enterTransitionId: ctx.transitions.medicalToRegulatory, enterFromStageId: ctx.stages.medicalReview,
        exitTransitionId: ctx.transitions.regulatoryToApproved, exitToStageId: ctx.stages.approved,
        days: 1,
      });

      // On track: just arrived at Medical Review.
      const healthy = await makeDocument(ctx.tdb, ctx, {
        title: "Healthy", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-03-10 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: healthy, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-03-11 09:00:00",
      });
      // Badly overdue.
      const doomed = await makeDocument(ctx.tdb, ctx, {
        title: "Doomed", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", createdAt: "2026-01-05 09:00:00",
      });
      await makeTransition(ctx.tdb, {
        documentId: doomed, transitionId: ctx.transitions.brandToMedical,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.brandManager, performedAt: "2026-01-05 09:00:00",
      });

      await predictAllInFlightDocuments(appDb, NOW);

      const forecast = await getSlaForecast(ctx.tdb);
      // The 12 seeded history documents all finish at the Approved stage and
      // are therefore not in flight; only the two subjects are forecast.
      assert.equal(forecast.total, 2);
      assert.equal(forecast.counts.on_track, 1);
      assert.equal(forecast.counts.will_miss, 1);
      // Most urgent first.
      assert.equal(forecast.predictions[0]!.title, "Doomed");
      assert.equal(forecast.predictions[0]!.current_stage_name, "Medical Review");

      const atRisk = await getAtRiskForecast(ctx.tdb);
      assert.equal(atRisk.length, 1);
      assert.equal(atRisk[0]!.title, "Doomed");
    });
  });

  it("keeps only the newest prediction per document when pruning", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const p = await predictSLAOutcome(appDb, docId, TENANT_ID, NOW);
      await storePrediction(appDb, TENANT_ID, p);
      await storePrediction(appDb, TENANT_ID, p);
      // Age the first row past the retention window.
      await ctx.tdb.run(
        `UPDATE sla_predictions SET computed_at = now() - CAST('200 days' AS interval)
          WHERE id = (SELECT MIN(id) FROM sla_predictions WHERE document_id = ?)`,
        [docId],
      );

      const removed = await prunePredictions(appDb, TENANT_ID, 90);
      assert.equal(removed, 1);
      const left = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sla_predictions WHERE document_id = ?", [docId],
      );
      assert.equal(Number(left?.n), 1);
    });
  });
});
