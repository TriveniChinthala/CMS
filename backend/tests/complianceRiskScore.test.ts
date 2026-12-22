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
} from "./helpers/innovationFixture.js";
import {
  computeComplianceRiskScore,
  recomputeAndStoreRiskScore,
  getStoredRiskScore,
  getRiskDistribution,
  riskLevel,
  isComparativeClaim,
  normalizeCountry,
  documentCountries,
  ensureRiskScoreConfig,
  listRiskConfig,
  RISK_FACTOR_CODES,
  DEFAULT_FACTOR_WEIGHTS,
} from "../src/services/analytics/risk-scorer.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

describe("risk level banding", () => {
  it("maps scores onto the four bands at the documented boundaries", () => {
    assert.equal(riskLevel(0), "low");
    assert.equal(riskLevel(25), "low");
    assert.equal(riskLevel(26), "medium");
    assert.equal(riskLevel(50), "medium");
    assert.equal(riskLevel(51), "high");
    assert.equal(riskLevel(75), "high");
    assert.equal(riskLevel(76), "critical");
    assert.equal(riskLevel(100), "critical");
    assert.equal(riskLevel(null), null);
  });
});

describe("comparative-claim detection", () => {
  // claims.claim_type has NO 'comparative' value in this schema — the live
  // vocabulary is efficacy/safety/dosage/administration/clinical_evidence/
  // differentiator. These assertions pin the substitute signal.
  it("treats the differentiator claim_type as comparative", () => {
    assert.ok(isComparativeClaim({ claim_type: "differentiator", claim_text: "Alpha is unique." }));
  });

  it("catches head-to-head phrasing on any claim type", () => {
    assert.ok(isComparativeClaim({ claim_type: "efficacy", claim_text: "Alpha is superior to comparator." }));
    assert.ok(isComparativeClaim({ claim_type: "efficacy", claim_text: "Alpha versus placebo showed benefit." }));
    assert.ok(isComparativeClaim({ claim_type: "efficacy", claim_text: "Better than standard of care." }));
    assert.ok(isComparativeClaim({ claim_type: "clinical_evidence", claim_text: "Non-inferiority was demonstrated." }));
  });

  it("does not flag plain efficacy or safety claims", () => {
    assert.ok(!isComparativeClaim({ claim_type: "efficacy", claim_text: "Alpha achieves high cure rates." }));
    assert.ok(!isComparativeClaim({ claim_type: "safety", claim_text: "Alpha is generally well tolerated." }));
  });
});

describe("country normalisation", () => {
  // This tenant's data is alpha-2 ('IN','GB','US'); regulatory content is
  // written alpha-3 ('IND','GBR','USA'). Both must fold onto alpha-3.
  it("folds alpha-2 onto alpha-3 and passes alpha-3 through", () => {
    assert.equal(normalizeCountry("IN"), "IND");
    assert.equal(normalizeCountry("gb"), "GBR");
    assert.equal(normalizeCountry("US"), "USA");
    assert.equal(normalizeCountry("USA"), "USA");
    assert.equal(normalizeCountry(null), null);
    assert.equal(normalizeCountry(""), null);
  });

  it("merges target_country with countries_json and de-duplicates", () => {
    assert.deepEqual(
      documentCountries({ target_country: "IN", countries_json: '["IN","US"]' }).sort(),
      ["IND", "USA"],
    );
    assert.deepEqual(documentCountries({ target_country: null, countries_json: null }), []);
    // Malformed JSON is not fatal.
    assert.deepEqual(documentCountries({ target_country: "GB", countries_json: "{oops" }), ["GBR"]);
  });
});

describe("risk_score_config", () => {
  it("seeds all 8 factors per tenant at their default weights", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await ensureRiskScoreConfig(ctx.db);
      const rows = await listRiskConfig(ctx.tdb);
      assert.equal(rows.length, RISK_FACTOR_CODES.length);
      for (const code of RISK_FACTOR_CODES) {
        const row = rows.find((r) => r.factor_code === code);
        assert.ok(row, `missing factor ${code}`);
        assert.equal(Number(row!.weight), DEFAULT_FACTOR_WEIGHTS[code]);
        assert.equal(row!.is_active, true);
      }
    });
  });

  it("re-normalises rather than deflating when a factor is deactivated", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft,
        createdBy: ctx.users.author,
        brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.printAdvertising,
        targetCountry: "US",
      });
      await ctx.tdb.run("UPDATE risk_score_config SET is_active = false WHERE factor_code = 'country_tier'");
      const after = await computeComplianceRiskScore(ctx.db, docId, TENANT_ID);

      // A deactivated factor drops out of BOTH the numerator and the
      // denominator. The remaining factors' weighted average must be exactly
      // what comes back — not the same average with a hole in it, which is
      // what a naive "skip the numerator only" implementation would give.
      assert.equal(after.breakdown.country_tier?.weight, 0);
      let weighted = 0;
      let totalWeight = 0;
      for (const code of RISK_FACTOR_CODES) {
        const f = after.breakdown[code]!;
        if (f.weight <= 0) continue;
        weighted += f.score * f.weight;
        totalWeight += f.weight;
      }
      assert.equal(totalWeight, 100 - DEFAULT_FACTOR_WEIGHTS.country_tier);
      assert.equal(after.score, Math.round(weighted / totalWeight));

      // Doubling a factor's weight must move the total toward that factor.
      const withoutBoost = after.score;
      await ctx.tdb.run("UPDATE risk_score_config SET weight = 60 WHERE factor_code = 'claims_density'");
      const boosted = await computeComplianceRiskScore(ctx.db, docId, TENANT_ID);
      // claims_density scores 0 here (no claims linked), so up-weighting it
      // must pull the overall score DOWN.
      assert.equal(boosted.breakdown.claims_density!.score, 0);
      assert.ok(boosted.score < withoutBoost, `${boosted.score} should be below ${withoutBoost}`);
    });
  });
});

describe("computeComplianceRiskScore — factor behaviour", () => {
  it("scores a low-risk internal presentation well below a high-risk US journal ad", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const lowRisk = await makeDocument(ctx.tdb, ctx, {
        title: "Internal deck",
        stageId: ctx.stages.draft,
        createdBy: ctx.users.author,
        brandId: ctx.brands.alpha,
        moleculeId: ctx.molecules.alpha,
        documentTypeId: ctx.contentTypes.presentation,
        targetCountry: null,
        contentType: "non_promotional",
      });
      const highRisk = await makeDocument(ctx.tdb, ctx, {
        title: "US journal ad",
        stageId: ctx.stages.draft,
        createdBy: ctx.users.author,
        brandId: ctx.brands.beta,          // brand-new brand
        moleculeId: ctx.molecules.beta,
        documentTypeId: ctx.contentTypes.printAdvertising,
        targetCountry: "US",
      });
      // Eight claims including a comparative one, and no safety claim at all.
      for (const c of [
        ctx.claims.efficacyAlpha, ctx.claims.dosageAlpha, ctx.claims.differentiatorAlpha,
        ctx.claims.clinicalAlpha, ctx.claims.adminAlpha,
      ]) {
        await linkClaim(ctx.tdb, highRisk, c, ctx.users.author);
      }

      const low = await computeComplianceRiskScore(ctx.db, lowRisk, TENANT_ID);
      const high = await computeComplianceRiskScore(ctx.db, highRisk, TENANT_ID);

      assert.ok(low.score < high.score, `low ${low.score} should be under high ${high.score}`);
      assert.equal(riskLevel(low.score), "low");
      assert.ok(high.score >= 51, `expected at least High, got ${high.score}`);
    });
  });

  it("produces a breakdown entry with score/weight/detail for every factor", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const { breakdown } = await computeComplianceRiskScore(ctx.db, docId, TENANT_ID);
      for (const code of RISK_FACTOR_CODES) {
        const f = breakdown[code];
        assert.ok(f, `missing breakdown for ${code}`);
        assert.ok(Number.isFinite(f!.score) && f!.score >= 0 && f!.score <= 100, `${code} score out of range`);
        assert.equal(f!.weight, DEFAULT_FACTOR_WEIGHTS[code]);
        assert.ok(typeof f!.detail === "string" && f!.detail.length > 0, `${code} has no detail`);
      }
    });
  });

  it("factor 1: claims density steps 0/20/50/80 and adds 20 for a comparative claim", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const mk = async () => makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const none = await mk();
      assert.equal((await computeComplianceRiskScore(ctx.db, none, TENANT_ID)).breakdown.claims_density!.score, 0);

      const few = await mk();
      await linkClaim(ctx.tdb, few, ctx.claims.efficacyAlpha, ctx.users.author);
      await linkClaim(ctx.tdb, few, ctx.claims.safetyAlpha, ctx.users.author);
      assert.equal((await computeComplianceRiskScore(ctx.db, few, TENANT_ID)).breakdown.claims_density!.score, 20);

      const comparative = await mk();
      await linkClaim(ctx.tdb, comparative, ctx.claims.efficacyAlpha, ctx.users.author);
      await linkClaim(ctx.tdb, comparative, ctx.claims.differentiatorAlpha, ctx.users.author);
      // 2 claims = base 20, +20 for the comparative one.
      assert.equal((await computeComplianceRiskScore(ctx.db, comparative, TENANT_ID)).breakdown.claims_density!.score, 40);

      const many = await mk();
      for (const c of [
        ctx.claims.efficacyAlpha, ctx.claims.safetyAlpha, ctx.claims.dosageAlpha,
        ctx.claims.clinicalAlpha, ctx.claims.adminAlpha,
      ]) await linkClaim(ctx.tdb, many, c, ctx.users.author);
      assert.equal((await computeComplianceRiskScore(ctx.db, many, TENANT_ID)).breakdown.claims_density!.score, 50);
    });
  });

  it("factor 3: takes the strictest market when the document is multi-country", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", countriesJson: '["IN","US"]',   // India 50, USA 95
      });
      const { breakdown } = await computeComplianceRiskScore(ctx.db, docId, TENANT_ID);
      assert.equal(breakdown.country_tier!.score, 95);
      assert.match(breakdown.country_tier!.detail, /USA/);
    });
  });

  it("factor 4: safety ratio is 0 with no efficacy claims and 90 when efficacy dominates", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const safetyOnly = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await linkClaim(ctx.tdb, safetyOnly, ctx.claims.safetyAlpha, ctx.users.author);
      assert.equal((await computeComplianceRiskScore(ctx.db, safetyOnly, TENANT_ID)).breakdown.safety_ratio!.score, 0);

      const unbalanced = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await linkClaim(ctx.tdb, unbalanced, ctx.claims.efficacyAlpha, ctx.users.author);
      assert.equal((await computeComplianceRiskScore(ctx.db, unbalanced, TENANT_ID)).breakdown.safety_ratio!.score, 90);

      const balanced = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await linkClaim(ctx.tdb, balanced, ctx.claims.efficacyAlpha, ctx.users.author);
      await linkClaim(ctx.tdb, balanced, ctx.claims.safetyAlpha, ctx.users.author);
      assert.equal((await computeComplianceRiskScore(ctx.db, balanced, TENANT_ID)).breakdown.safety_ratio!.score, 10);
    });
  });

  it("factor 5: EXCLUDES parallel-review sub-decisions from the rejection history", async () => {
    // This is the exact bug class already fixed in insights.ts / my-tasks.ts /
    // expiry.ts: a parallel reviewer's individual approve/reject is recorded
    // with from_stage_id == to_stage_id and a non-null parallel_assignment_id.
    // It is NOT a stage move and must never count as a send-back.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const historical = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      // One clean forward move — no send-back in this document's history.
      await makeTransition(ctx.tdb, {
        documentId: historical, transitionId: ctx.transitions.draftToBrand,
        fromStageId: ctx.stages.draft, toStageId: ctx.stages.brandReview,
        performedBy: ctx.users.author, performedAt: "2026-01-06 09:00:00",
      });
      // A parallel sub-decision at Medical Review that happens to point at a
      // send_back transition row. Same-stage + parallel_assignment_id set.
      const assignmentId = Number((await ctx.tdb.run(
        `INSERT INTO parallel_review_assignments
           (document_id, stage_id, reviewer_role_id, round, status)
         VALUES (?, ?, ?, 1, 'rejected')`,
        [historical, ctx.stages.medicalReview, ctx.roles.medical],
      )).lastInsertRowid);
      await makeTransition(ctx.tdb, {
        documentId: historical, transitionId: ctx.transitions.medicalToBrand,
        fromStageId: ctx.stages.medicalReview, toStageId: ctx.stages.medicalReview,
        performedBy: ctx.users.medical, performedAt: "2026-01-07 09:00:00",
        parallelAssignmentId: assignmentId,
      });

      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const { breakdown } = await computeComplianceRiskScore(ctx.db, subject, TENANT_ID);
      // 0 of 1 prior documents rejected -> <10% -> score 20.
      assert.equal(breakdown.historical_rejection!.score, 20);
      assert.match(breakdown.historical_rejection!.detail, /0 of 1/);
    });
  });

  it("factor 5: a real send-back DOES count against the brand + content-type history", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const historical = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.approved, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await makeTransition(ctx.tdb, {
        documentId: historical, transitionId: ctx.transitions.brandToDraft,
        fromStageId: ctx.stages.brandReview, toStageId: ctx.stages.draft,
        performedBy: ctx.users.brandManager, performedAt: "2026-01-07 09:00:00",
      });

      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const { breakdown } = await computeComplianceRiskScore(ctx.db, subject, TENANT_ID);
      // 1 of 1 rejected -> >50% -> score 80.
      assert.equal(breakdown.historical_rejection!.score, 80);
    });
  });

  it("factor 6: a brand created today scores riskier than one three years old", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const oldBrandDoc = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const newBrandDoc = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.beta,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      assert.equal((await computeComplianceRiskScore(ctx.db, oldBrandDoc, TENANT_ID)).breakdown.product_age!.score, 20);
      assert.equal((await computeComplianceRiskScore(ctx.db, newBrandDoc, TENANT_ID)).breakdown.product_age!.score, 80);
    });
  });

  it("factor 8: counts only 'fail' MLR check results", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const mkItem = async (n: number) => Number((await ctx.tdb.run(
        `INSERT INTO mlr_checklist_items
           (item_number, review_area, section, sub_section, checklist_item, validation_type)
         VALUES (?, 'Medical', 'Claims', 'Substantiation', ?, 'RULE-BASED')`,
        [n, `Item ${n}`],
      )).lastInsertRowid);
      for (let i = 1; i <= 4; i++) {
        const itemId = await mkItem(i);
        await ctx.tdb.run(
          "INSERT INTO mlr_check_results (document_id, checklist_item_id, status) VALUES (?, ?, ?)",
          [docId, itemId, i <= 2 ? "fail" : "pass"],
        );
      }
      // 2 fails -> 1-3 band -> 40.
      assert.equal((await computeComplianceRiskScore(ctx.db, docId, TENANT_ID)).breakdown.mlr_failures!.score, 40);
    });
  });
});

describe("persistence and distribution", () => {
  it("stores the score, level and breakdown on the document and reads them back", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.printAdvertising, targetCountry: "US",
      });
      const before = await getStoredRiskScore(ctx.tdb, docId);
      assert.equal(before?.score, null);

      const stored = await recomputeAndStoreRiskScore(ctx.db, docId, TENANT_ID);
      assert.ok(stored.score > 0);
      assert.equal(stored.level, riskLevel(stored.score));
      assert.ok(stored.computed_at);

      const readBack = await getStoredRiskScore(ctx.tdb, docId);
      assert.equal(readBack?.score, stored.score);
      assert.equal(readBack?.level, stored.level);
      assert.equal(
        Object.keys(readBack!.breakdown).sort().join(","),
        [...RISK_FACTOR_CODES].sort().join(","),
      );
    });
  });

  it("buckets the tenant's documents by risk band and lists the riskiest first", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const lowDoc = await makeDocument(ctx.tdb, ctx, {
        title: "Low", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.presentation,
        targetCountry: null, contentType: "non_promotional",
      });
      const highDoc = await makeDocument(ctx.tdb, ctx, {
        title: "High", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.beta, documentTypeId: ctx.contentTypes.printAdvertising,
        targetCountry: "US",
      });
      await linkClaim(ctx.tdb, highDoc, ctx.claims.efficacyAlpha, ctx.users.author);
      await linkClaim(ctx.tdb, highDoc, ctx.claims.differentiatorAlpha, ctx.users.author);
      await recomputeAndStoreRiskScore(ctx.db, lowDoc, TENANT_ID);
      await recomputeAndStoreRiskScore(ctx.db, highDoc, TENANT_ID);

      const dist = await getRiskDistribution(ctx.tdb);
      assert.equal(dist.total, 2);
      assert.equal(dist.scored, 2);
      assert.equal(dist.unscored, 0);
      assert.ok(dist.average != null);
      assert.equal(dist.buckets.length, 4);
      assert.equal(dist.buckets.reduce((s, b) => s + b.count, 0), 2);
      assert.equal(dist.top_risk_documents[0]!.title, "High");
    });
  });
});
