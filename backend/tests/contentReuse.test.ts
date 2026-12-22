import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import {
  withInnovationFixture,
  makeDocument,
  linkClaim,
  TENANT_ID,
  type InnovationFixture,
  type MakeDocumentOpts,
} from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import {
  findReusableContent,
  getStoredSuggestions,
  acceptSuggestion,
  dismissSuggestion,
  findContentGaps,
  getReuseRate,
  isApprovedPredicate,
  REUSE_SCORES,
  ReuseSuggestionError,
} from "../src/services/analytics/content-reuse-engine.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

/**
 * An APPROVED document: stage carries issues_approval_code = 1 and it is not
 * superseded / expired / disabled. There is no `documents.status` column in
 * this schema — this is the real predicate the engine uses.
 */
async function approvedDoc(
  tdb: TenantDb, fx: InnovationFixture, opts: Omit<MakeDocumentOpts, "stageId" | "createdBy">,
): Promise<number> {
  return makeDocument(tdb, fx, {
    ...opts,
    stageId: fx.stages.approved,
    createdBy: fx.users.author,
    approvedAt: opts.approvedAt ?? "2026-02-01 09:00:00",
  });
}

describe("the approved predicate (there is no documents.status column)", () => {
  it("counts only documents at an approval-code stage that are live", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const live = await approvedDoc(ctx.tdb, ctx, {
        title: "Live", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const inReview = await makeDocument(ctx.tdb, ctx, {
        title: "In review", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const superseded = await approvedDoc(ctx.tdb, ctx, {
        title: "Superseded", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await ctx.tdb.run("UPDATE documents SET superseded_at = '2026-03-01' WHERE id = ?", [superseded]);
      const expired = await approvedDoc(ctx.tdb, ctx, {
        title: "Expired", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await ctx.tdb.run("UPDATE documents SET is_expired = 1 WHERE id = ?", [expired]);
      const disabled = await approvedDoc(ctx.tdb, ctx, {
        title: "Disabled", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await ctx.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [disabled]);

      const rows = await ctx.tdb.all<{ id: number; title: string }>(
        `SELECT d.id, d.title FROM documents d WHERE ${isApprovedPredicate("d")}`,
      );
      assert.deepEqual(rows.map((r) => r.title), ["Live"]);
      assert.equal(rows[0]!.id, live);
      assert.ok(![inReview, superseded, expired, disabled].includes(rows[0]!.id));
    });
  });
});

describe("findReusableContent", () => {
  it("scores a same-brand same-format other-market document as a localization candidate", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        moleculeId: ctx.molecules.alpha, therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (US)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: ctx.molecules.alpha,
        therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });

      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0]!.suggested_document_id, source);
      assert.equal(suggestions[0]!.relevance_score, REUSE_SCORES.localization);
      assert.equal(suggestions[0]!.primary_factor, "localization");
      assert.equal(suggestions[0]!.brand_name, "Alpha");
      assert.equal(suggestions[0]!.content_type_label, "Brochure");
      assert.deepEqual(suggestions[0]!.countries, ["IND"]);
    });
  });

  it("scores a same-brand same-market other-format document as a repurposing candidate", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha social (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.socialMedia, targetCountry: "IN",
      });
      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(suggestions[0]!.suggested_document_id, source);
      assert.equal(suggestions[0]!.relevance_score, REUSE_SCORES.repurposing);
      assert.equal(suggestions[0]!.primary_factor, "repurposing");
    });
  });

  it("scores same-molecule and same-therapy matches below brand matches", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // A sibling brand on the SAME molecule, same format and market.
      const sibling = Number((await ctx.tdb.run(
        "INSERT INTO brands (name, status, molecule_id) VALUES ('AlphaSibling', 'active', ?)",
        [ctx.molecules.alpha],
      )).lastInsertRowid);
      const moleculeMatch = await approvedDoc(ctx.tdb, ctx, {
        title: "Sibling brochure", brandId: sibling, moleculeId: ctx.molecules.alpha,
        therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      // A different molecule in the same therapy area.
      const otherMol = Number((await ctx.tdb.run(
        "INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('gammazole', ?, 'active')",
        [ctx.therapyAreas.cardio],
      )).lastInsertRowid);
      const otherBrand = Number((await ctx.tdb.run(
        "INSERT INTO brands (name, status, molecule_id) VALUES ('Gamma', 'active', ?)", [otherMol],
      )).lastInsertRowid);
      const therapyMatch = await approvedDoc(ctx.tdb, ctx, {
        title: "Gamma brochure", brandId: otherBrand, moleculeId: otherMol,
        therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });

      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: ctx.molecules.alpha,
        therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });

      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      const byId = new Map(suggestions.map((s) => [s.suggested_document_id, s]));
      assert.equal(byId.get(moleculeMatch)!.relevance_score, REUSE_SCORES.molecule_reuse);
      assert.equal(byId.get(therapyMatch)!.relevance_score, REUSE_SCORES.therapy_reuse);
      // Strongest first.
      assert.equal(suggestions[0]!.suggested_document_id, moleculeMatch);
    });
  });

  it("suggests a document that shares three or more claims", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Different brand, different format, different market — the ONLY thing
      // in common is the claim set.
      const otherMol = Number((await ctx.tdb.run(
        "INSERT INTO molecules (inn_name, therapy_area_id, status) VALUES ('deltamab', ?, 'active')",
        [ctx.therapyAreas.onco],
      )).lastInsertRowid);
      const otherBrand = Number((await ctx.tdb.run(
        "INSERT INTO brands (name, status, molecule_id) VALUES ('Delta', 'active', ?)", [otherMol],
      )).lastInsertRowid);
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Delta presentation (UK)", brandId: otherBrand, moleculeId: otherMol,
        therapyAreaId: ctx.therapyAreas.onco,
        documentTypeId: ctx.contentTypes.presentation, targetCountry: "GB",
      });
      const shared = [ctx.claims.efficacyAlpha, ctx.claims.safetyAlpha, ctx.claims.dosageAlpha];
      for (const c of shared) await linkClaim(ctx.tdb, source, c, ctx.users.author);

      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: ctx.molecules.alpha,
        therapyAreaId: ctx.therapyAreas.cardio,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      for (const c of shared) await linkClaim(ctx.tdb, subject, c, ctx.users.author);

      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0]!.primary_factor, "claim_reuse");
      assert.equal(suggestions[0]!.relevance_score, REUSE_SCORES.claim_reuse);
      assert.match(suggestions[0]!.match_factors[0]!.detail, /3 claims in common/);
    });
  });

  it("NEVER suggests an unapproved, superseded or expired document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const draft = await makeDocument(ctx.tdb, ctx, {
        title: "Draft sibling", stageId: ctx.stages.medicalReview, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const expired = await approvedDoc(ctx.tdb, ctx, {
        title: "Expired sibling", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "GB",
      });
      await ctx.tdb.run("UPDATE documents SET is_expired = 1 WHERE id = ?", [expired]);

      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(suggestions.length, 0);
      assert.ok(!suggestions.some((s) => [draft, expired].includes(s.suggested_document_id)));
    });
  });

  it("takes the strongest relationship rather than summing overlapping ones", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Same brand + format + different market (localization, 0.95) AND
      // 3 shared claims (0.65). The score must be 0.95, not 1.6.
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (UK)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "GB",
      });
      const shared = [ctx.claims.efficacyAlpha, ctx.claims.safetyAlpha, ctx.claims.dosageAlpha];
      for (const c of shared) await linkClaim(ctx.tdb, source, c, ctx.users.author);

      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      for (const c of shared) await linkClaim(ctx.tdb, subject, c, ctx.users.author);

      const suggestions = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(suggestions[0]!.relevance_score, REUSE_SCORES.localization);
      assert.equal(suggestions[0]!.match_factors.length, 2, "both relationships are still reported");
      assert.ok(suggestions[0]!.relevance_score <= 1);
    });
  });
});

describe("accept and dismiss", () => {
  it("records a durable reuse metric and can copy the source's approved claims", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await linkClaim(ctx.tdb, source, ctx.claims.efficacyAlpha, ctx.users.author);
      await linkClaim(ctx.tdb, source, ctx.claims.safetyAlpha, ctx.users.author);

      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (US)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      await findReusableContent(appDb, subject, TENANT_ID);

      const result = await acceptSuggestion(appDb, TENANT_ID, subject, source, ctx.users.author, {
        copyClaims: true,
      });
      assert.equal(result.reuse_type, "localization");
      assert.equal(result.claims_copied, 2);

      const metric = await ctx.tdb.get<{ reuse_type: string }>(
        "SELECT reuse_type FROM content_reuse_metrics WHERE derived_document_id = ? AND source_document_id = ?",
        [subject, source],
      );
      assert.equal(metric?.reuse_type, "localization");

      const claims = await ctx.tdb.all<{ claim_id: number }>(
        "SELECT claim_id FROM document_claims WHERE document_id = ?", [subject],
      );
      assert.equal(claims.length, 2);

      // Accepting twice must not duplicate claims or the metric row.
      const again = await acceptSuggestion(appDb, TENANT_ID, subject, source, ctx.users.author, {
        copyClaims: true,
      });
      assert.equal(again.claims_copied, 0);
      const metricCount = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM content_reuse_metrics WHERE derived_document_id = ?", [subject],
      );
      assert.equal(Number(metricCount?.n), 1);
    });
  });

  it("keeps a dismissed suggestion dismissed across regeneration", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const subject = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (US)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      await findReusableContent(appDb, subject, TENANT_ID);
      await dismissSuggestion(ctx.tdb, subject, source);

      // Regeneration must not resurrect it as a fresh suggestion.
      const regenerated = await findReusableContent(appDb, subject, TENANT_ID);
      assert.equal(regenerated[0]!.status, "dismissed");
      const visible = await getStoredSuggestions(ctx.tdb, subject);
      assert.equal(visible.length, 0, "dismissed suggestions are hidden by default");
      const all = await getStoredSuggestions(ctx.tdb, subject, true);
      assert.equal(all.length, 1);
      assert.equal(all[0]!.status, "dismissed");
    });
  });

  it("rejects accepting or dismissing a suggestion that does not exist", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const subject = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const other = await approvedDoc(ctx.tdb, ctx, {
        brandId: ctx.brands.beta, documentTypeId: ctx.contentTypes.socialMedia, targetCountry: "GB",
      });
      await assert.rejects(
        () => acceptSuggestion(appDb, TENANT_ID, subject, other, ctx.users.author),
        (e: unknown) => e instanceof ReuseSuggestionError,
      );
      await assert.rejects(
        () => dismissSuggestion(ctx.tdb, subject, other),
        (e: unknown) => e instanceof ReuseSuggestionError,
      );
    });
  });
});

describe("findContentGaps", () => {
  it("marks a market with no approved content as a gap and names the nearest match", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const indiaApproved = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });

      const report = await findContentGaps(ctx.tdb);
      assert.deepEqual(report.countries.sort(), ["GBR", "IND", "USA"]);
      assert.equal(report.matrix.length, 1);
      const row = report.matrix[0]!;
      assert.equal(row.brand_name, "Alpha");
      assert.equal(row.content_type_label, "Brochure");

      const byCountry = new Map(row.cells.map((c) => [c.country_code, c]));
      assert.equal(byCountry.get("IND")!.gap_type, "covered");
      assert.equal(byCountry.get("IND")!.document_id, indiaApproved);

      const usCell = byCountry.get("USA")!;
      assert.equal(usCell.gap_type, "no_content");
      assert.equal(usCell.nearest_match?.document_id, indiaApproved);
      assert.equal(usCell.nearest_match?.country_code, "IND");

      assert.equal(report.summary.covered, 1);
      assert.equal(report.summary.no_content, 2);
      assert.equal(report.summary.coverage_pct, 33);
    });
  });

  it("distinguishes draft_only and expired_only from no_content", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (US) draft", stageId: ctx.stages.medicalReview,
        createdBy: ctx.users.author, brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const expired = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (UK) expired", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "GB",
      });
      await ctx.tdb.run("UPDATE documents SET is_expired = 1 WHERE id = ?", [expired]);

      const report = await findContentGaps(ctx.tdb);
      const byCountry = new Map(report.matrix[0]!.cells.map((c) => [c.country_code, c]));
      assert.equal(byCountry.get("IND")!.gap_type, "covered");
      assert.equal(byCountry.get("USA")!.gap_type, "draft_only");
      assert.equal(byCountry.get("GBR")!.gap_type, "expired_only");
      assert.equal(report.summary.draft_only, 1);
      assert.equal(report.summary.expired_only, 1);
    });
  });

  it("restricts the matrix to the requested markets", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      await approvedDoc(ctx.tdb, ctx, {
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const report = await findContentGaps(ctx.tdb, ["IN", "US"]);
      assert.deepEqual(report.countries.sort(), ["IND", "USA"]);
      assert.equal(report.matrix[0]!.cells.length, 2);
    });
  });

  it("returns an empty matrix for a tenant with no documents", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const report = await findContentGaps(ctx.tdb);
      assert.equal(report.matrix.length, 0);
      assert.equal(report.summary.coverage_pct, 100);
    });
  });
});

describe("reuse rate", () => {
  it("reports the share of new documents derived from existing approved content", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const now = new Date().toISOString().slice(0, 19).replace("T", " ");
      const source = await approvedDoc(ctx.tdb, ctx, {
        title: "Alpha brochure (India)", brandId: ctx.brands.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN", createdAt: now,
      });
      const derived = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha brochure (US)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "US", createdAt: now,
      });
      const fromScratch = await makeDocument(ctx.tdb, ctx, {
        title: "Beta social (UK)", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.beta, documentTypeId: ctx.contentTypes.socialMedia,
        targetCountry: "GB", createdAt: now,
      });

      await findReusableContent(appDb, derived, TENANT_ID);
      await acceptSuggestion(appDb, TENANT_ID, derived, source, ctx.users.author);

      const report = await getReuseRate(ctx.tdb);
      assert.equal(report.documents_created, 3);
      assert.equal(report.documents_reused, 1);
      assert.equal(report.reuse_rate_pct, 33);
      assert.deepEqual(report.by_type, [{ reuse_type: "localization", count: 1 }]);
      assert.equal(report.recent[0]!.derived_document_id, derived);
      assert.equal(report.recent[0]!.source_document_id, source);
      assert.ok(fromScratch > 0);

      assert.ok(report.suggestions.total >= 1);
      assert.equal(report.suggestions.accepted, 1);
      assert.equal(report.suggestions.acceptance_rate_pct > 0, true);
    });
  });

  it("reports a zero rate rather than dividing by zero on an empty tenant", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const report = await getReuseRate(ctx.tdb);
      assert.equal(report.documents_created, 0);
      assert.equal(report.reuse_rate_pct, 0);
      assert.equal(report.suggestions.acceptance_rate_pct, 0);
      assert.deepEqual(report.recent, []);
    });
  });
});
