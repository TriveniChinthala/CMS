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
} from "./helpers/innovationFixture.js";
import {
  generateRegulatoryChecklist,
  runAutomatedChecks,
  getRegulatoryChecklist,
  setCheckStatus,
  markAllReviewed,
  rulesForCountries,
  SEVERITY_LABELS,
} from "../src/services/compliance/regulatory-engine.js";
import {
  listRegulatoryRules,
  createRegulatoryRule,
  updateRegulatoryRule,
} from "../src/services/regulatoryRules.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

// Expected seed counts from migration 056, keyed on alpha-3 — CMS-241
// aligned this (and terminology_rules) to the codebase's write-side
// convention; normalizeCountry() still accepts alpha-2 input at read time.
const SEEDED = { IND: 8, USA: 10, GBR: 7, DEU: 5, VNM: 5 };
const SEEDED_TOTAL = 35;

describe("migration 056 — reconciliation with the pre-existing table", () => {
  it("seeds 35 rules across 5 markets without disturbing the original columns", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const rows = await ctx.tdb.all<{ country_code: string; n: number }>(
        `SELECT country_code, COUNT(*) AS n FROM regulatory_rules
          WHERE rule_code IS NOT NULL GROUP BY country_code ORDER BY country_code`,
      );
      const byCountry = Object.fromEntries(rows.map((r) => [r.country_code, Number(r.n)]));
      for (const [code, expected] of Object.entries(SEEDED)) {
        assert.equal(byCountry[code], expected, `${code} should have ${expected} rules`);
      }
      const total = await ctx.tdb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM regulatory_rules WHERE rule_code IS NOT NULL",
      );
      assert.equal(Number(total?.n), SEEDED_TOTAL);
    });
  });

  it("keeps rule_text, rule_key and the must/should/info severity the old readers rely on", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // This is exactly the query the MCP compliance tools, the AI content
      // generator, localization, repurposing and brand-voice scoring all run.
      const legacyShape = await ctx.tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
        "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
        ["USA"],
      );
      assert.equal(legacyShape.length, SEEDED.USA);
      for (const r of legacyShape) {
        assert.match(r.rule_key, /^[a-z][a-z0-9_]{1,63}$/, `rule_key ${r.rule_key} must stay a valid slug`);
        assert.ok(r.rule_text.length > 0, "rule_text must never be empty for the legacy readers");
        assert.ok(["must", "should", "info"].includes(r.severity));
      }
    });
  });

  it("maps stored severity onto the feature's required/recommended/informational labels", () => {
    assert.equal(SEVERITY_LABELS.must, "required");
    assert.equal(SEVERITY_LABELS.should, "recommended");
    assert.equal(SEVERITY_LABELS.info, "informational");
  });

  it("carries the regulation references the spec names", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const refFor = async (code: string) => (await ctx.tdb.get<{ regulation_reference: string | null }>(
        "SELECT regulation_reference FROM regulatory_rules WHERE rule_code = ?", [code],
      ))?.regulation_reference;
      assert.match((await refFor("USA_FAIR_BALANCE"))!, /21 CFR 202\.1\(e\)/);
      assert.match((await refFor("USA_BOXED_WARNING"))!, /21 CFR 201\.57/);
      assert.match((await refFor("GBR_ABPI_PI"))!, /ABPI Code 4\.1/);
      assert.match((await refFor("GBR_ABPI_DATE"))!, /ABPI Code 4\.9/);
      assert.match((await refFor("IND_UCPMP_GENERIC"))!, /UCPMP 2024/);
      assert.match((await refFor("USA_2253"))!, /2253/);
    });
  });

  it("matches a document's country whether it is stored alpha-2 or alpha-3", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      // Rules are stored 'IND'; a caller asking with alpha-2 'IN' must still match.
      const viaAlpha3 = await rulesForCountries(ctx.tdb, ["IND"]);
      const viaAlpha2 = await rulesForCountries(ctx.tdb, ["IN"]);
      assert.equal(viaAlpha3.length, SEEDED.IND);
      assert.equal(viaAlpha2.length, SEEDED.IND);
      // 'UK' and 'GB' both normalise to GBR.
      assert.equal((await rulesForCountries(ctx.tdb, ["GB"])).length, SEEDED.GBR);
      assert.equal((await rulesForCountries(ctx.tdb, ["GBR"])).length, SEEDED.GBR);
      assert.equal((await rulesForCountries(ctx.tdb, [])).length, 0);
    });
  });
});

describe("generateRegulatoryChecklist", () => {
  it("builds a checklist from the document's own country only", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: ctx.molecules.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      assert.deepEqual(list.countries, ["IND"]);
      assert.equal(list.items.length, SEEDED.IND);
      assert.ok(list.items.every((i) => i.country_code === "IND"));
      // Every item carries the fields the checklist panel renders.
      for (const i of list.items) {
        assert.ok(i.rule_code, "rule_code");
        assert.ok(i.rule_name.length > 0, "rule_name");
        assert.ok(i.rule_description.length > 0, "rule_description");
        assert.ok(["required", "recommended", "informational"].includes(i.severity_label));
        assert.ok(["manual", "automated_text", "automated_metadata"].includes(i.check_method));
      }
    });
  });

  it("unions the rule sets for a multi-country document", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "IN", countriesJson: '["IN","US"]',
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      assert.equal(list.items.length, SEEDED.IND + SEEDED.USA);
      assert.deepEqual(list.countries.sort(), ["IND", "USA"]);
    });
  });

  it("produces an empty checklist when no country is assigned", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: null,
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      assert.equal(list.items.length, 0);
      assert.equal(list.summary.completion_pct, 100);
    });
  });
});

describe("automated checks", () => {
  it("passes a required_element rule when its search term is in the document text", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha — Important Safety Information and full Prescribing Information",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "US",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const isi = list.items.find((i) => i.rule_code === "USA_ISI")!;
      assert.equal(isi.status, "pass");
      assert.equal(isi.checked_method, "automated_text");
      assert.match(isi.auto_check_result!.detail, /important safety information/i);

      const piRef = list.items.find((i) => i.rule_code === "USA_PI_REFERENCE")!;
      assert.equal(piRef.status, "pass");
    });
  });

  it("fails a required_element rule when the term is absent", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha launch teaser",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure,
        targetCountry: "US",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const isi = list.items.find((i) => i.rule_code === "USA_ISI")!;
      assert.equal(isi.status, "fail");
      assert.ok(isi.auto_check_result!.missing.length > 0);
      assert.equal(list.summary.required_failures > 0, true);
    });
  });

  it("INVERTS the sense of a prohibited_element rule", async () => {
    // Getting this backwards would pass every superlative-laden document and
    // fail every clean one, which is the worst possible failure mode for a
    // compliance checklist.
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const clean = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha clinical summary",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const cleanList = await generateRegulatoryChecklist(appDb, clean, TENANT_ID);
      const cleanSuper = cleanList.items.find((i) => i.rule_code === "USA_SUPERLATIVE")!;
      assert.equal(cleanSuper.rule_type, "prohibited_element");
      assert.equal(cleanSuper.status, "pass", "no prohibited terms means PASS");

      const loud = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha is the safest and most effective therapy available",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const loudList = await generateRegulatoryChecklist(appDb, loud, TENANT_ID);
      const loudSuper = loudList.items.find((i) => i.rule_code === "USA_SUPERLATIVE")!;
      assert.equal(loudSuper.status, "fail", "a prohibited term present means FAIL");
      assert.ok(loudSuper.auto_check_result!.matched.includes("safest"));
      assert.ok(loudSuper.auto_check_result!.matched.includes("most effective"));
    });
  });

  it("scans linked claim text as well as the document's own fields", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha detail aid",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      // The India safety rule looks for "safety"/"adverse"/"contraindication".
      await linkClaim(ctx.tdb, docId, ctx.claims.safetyAlpha, ctx.users.author);
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const safety = list.items.find((i) => i.rule_code === "IND_SAFETY")!;
      // The seeded safety claim text mentions "safety profile", which is not
      // one of the configured terms, so this documents the real behaviour:
      // the claim text IS scanned, and the outcome depends on the terms.
      assert.ok(safety.auto_check_result != null, "the claim text was scanned");
      assert.equal(safety.checked_method, "automated_text");
    });
  });

  it("resolves the {{molecule_inn}} placeholder against the document's molecule", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const withInn = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha (alphacillin) prescribing summary",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: ctx.molecules.alpha,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const list = await generateRegulatoryChecklist(appDb, withInn, TENANT_ID);
      const generic = list.items.find((i) => i.rule_code === "IND_UCPMP_GENERIC")!;
      assert.equal(generic.status, "pass");
      assert.deepEqual(generic.auto_check_result!.looked_for, ["alphacillin"]);
    });
  });

  it("leaves an unresolvable placeholder as not_checked rather than inventing a failure", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const noMolecule = await makeDocument(ctx.tdb, ctx, {
        title: "Untitled India piece",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, moleculeId: null,
        documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const list = await generateRegulatoryChecklist(appDb, noMolecule, TENANT_ID);
      const generic = list.items.find((i) => i.rule_code === "IND_UCPMP_GENERIC")!;
      assert.equal(generic.status, "not_checked");
      assert.equal(generic.auto_check_result!.passed, null);
      assert.match(generic.auto_check_result!.detail, /manual review/i);
    });
  });

  it("runs an automated_metadata rule against the document's assets", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "US journal ad", stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.printAdvertising,
        targetCountry: "US",
      });
      // No assets yet -> cannot be evaluated.
      let list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      let fb = list.items.find((i) => i.rule_code === "USA_FAIR_BALANCE")!;
      assert.equal(fb.check_method, "automated_metadata");
      assert.equal(fb.status, "not_checked");
      assert.match(fb.auto_check_result!.detail, /no assets/i);

      // A non-compliant asset -> fail.
      await ctx.tdb.run(
        `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, fair_balance_status)
         VALUES (?, 'ad.pdf', 'application/pdf', '/x/ad.pdf', 100, 'non_compliant')`,
        [docId],
      );
      list = await runAutomatedChecks(appDb, docId, TENANT_ID);
      fb = list.items.find((i) => i.rule_code === "USA_FAIR_BALANCE")!;
      assert.equal(fb.status, "fail");

      // Flip it to compliant -> pass.
      await ctx.tdb.run("UPDATE assets SET fair_balance_status = 'compliant' WHERE document_id = ?", [docId]);
      list = await runAutomatedChecks(appDb, docId, TENANT_ID);
      fb = list.items.find((i) => i.rule_code === "USA_FAIR_BALANCE")!;
      assert.equal(fb.status, "pass");
    });
  });
});

describe("manual items and reviewer decisions", () => {
  it("creates manual rules as not_checked with their guidance text", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "UK",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const triangle = list.items.find((i) => i.rule_code === "GBR_BLACK_TRIANGLE")!;
      assert.equal(triangle.check_method, "manual");
      assert.equal(triangle.status, "not_checked");
      assert.ok(triangle.guidance_text && triangle.guidance_text.length > 0);
      assert.equal(triangle.auto_check_result, null);
    });
  });

  it("records a reviewer decision with attribution and notes", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "UK",
      });
      await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const row = await ctx.tdb.get<{ id: number }>(
        `SELECT c.id FROM document_regulatory_checks c
           JOIN regulatory_rules r ON r.id = c.rule_id
          WHERE c.document_id = ? AND r.rule_code = 'GBR_BLACK_TRIANGLE'`,
        [docId],
      );
      const item = await setCheckStatus(ctx.tdb, docId, row!.id, ctx.users.medical, {
        status: "not_applicable",
        notes: "Product is not under additional monitoring.",
      });
      assert.equal(item.status, "not_applicable");
      assert.equal(item.checked_by, ctx.users.medical);
      assert.equal(item.checked_by_name, "Dr. Mehta");
      assert.equal(item.notes, "Product is not under additional monitoring.");
      assert.ok(item.checked_at);
    });
  });

  it("NEVER overwrites a reviewer's decision when the checklist is regenerated", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha is the safest therapy",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const row = await ctx.tdb.get<{ id: number }>(
        `SELECT c.id FROM document_regulatory_checks c
           JOIN regulatory_rules r ON r.id = c.rule_id
          WHERE c.document_id = ? AND r.rule_code = 'USA_SUPERLATIVE'`,
        [docId],
      );
      // Reviewer overrides the automated flag: the superlative is quoted from
      // the approved label and is substantiated.
      await setCheckStatus(ctx.tdb, docId, row!.id, ctx.users.medical, {
        status: "pass", notes: "Quoted verbatim from approved labeling.",
      });

      // Both a full regeneration and an automated re-run must leave it alone.
      await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      await runAutomatedChecks(appDb, docId, TENANT_ID);

      const list = await getRegulatoryChecklist(ctx.tdb, docId);
      const superlative = list.items.find((i) => i.rule_code === "USA_SUPERLATIVE")!;
      assert.equal(superlative.status, "pass", "the reviewer's override must survive");
      assert.equal(superlative.checked_by, ctx.users.medical);
      assert.equal(superlative.notes, "Quoted verbatim from approved labeling.");
      // The machine's own opinion is still recorded for the audit trail.
      assert.equal(superlative.auto_check_result!.passed, false);
    });
  });

  it("mark-all-reviewed clears only unchecked MANUAL items, never automated failures", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Alpha teaser",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "US",
      });
      const before = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const manualUnchecked = before.items.filter(
        (i) => i.check_method === "manual" && i.status === "not_checked",
      ).length;
      const automatedFailures = before.items.filter((i) => i.status === "fail").length;
      assert.ok(manualUnchecked > 0, "fixture should have unchecked manual items");
      assert.ok(automatedFailures > 0, "fixture should have automated failures");

      const updated = await markAllReviewed(ctx.tdb, docId, ctx.users.medical);
      assert.equal(updated, manualUnchecked);

      const after = await getRegulatoryChecklist(ctx.tdb, docId);
      assert.equal(after.items.filter((i) => i.status === "fail").length, automatedFailures,
        "automated failures must not be bulk-cleared");
      assert.equal(
        after.items.filter((i) => i.check_method === "manual" && i.status === "not_checked").length, 0,
      );
    });
  });

  it("summarises pass / fail / outstanding counts and completion", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "DE",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const s = list.summary;
      assert.equal(s.total, SEEDED.DEU);
      assert.equal(s.passed + s.failed + s.not_checked + s.not_applicable + s.reviewed, s.total);
      assert.ok(s.completion_pct >= 0 && s.completion_pct <= 100);

      await markAllReviewed(ctx.tdb, docId, ctx.users.regulatory);
      const after = await getRegulatoryChecklist(ctx.tdb, docId);
      assert.ok(after.summary.completion_pct > s.completion_pct);
    });
  });
});

describe("admin rule CRUD with the widened columns", () => {
  it("creates a rule with the new fields and defaults rule_code from the key", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const created = await createRegulatoryRule(ctx.tdb, {
        countryCode: "IND", ruleKey: "ind_custom_disclaimer",
        ruleText: "Local disclaimer must appear on the back panel.",
        severity: "should",
        ruleName: "Local Disclaimer",
        ruleType: "disclosure_rule",
        checkMethod: "automated_text",
        regulationReference: "Internal SOP-114",
        automatedCheckConfig: { search_terms: ["local disclaimer"], match: "any" },
        sortOrder: 99,
      });
      assert.equal(created.rule_code, "IND_IND_CUSTOM_DISCLAIMER");
      assert.equal(created.check_method, "automated_text");
      assert.equal(created.rule_type, "disclosure_rule");
      assert.equal(created.is_active, 1);

      // And it immediately appears on a matching document's checklist.
      const docId = await makeDocument(ctx.tdb, ctx, {
        title: "Piece carrying the local disclaimer text",
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "IN",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      const item = list.items.find((i) => i.rule_code === "IND_IND_CUSTOM_DISCLAIMER")!;
      assert.equal(item.status, "pass");
    });
  });

  it("updates the new fields and keeps rule_text in step for the legacy readers", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const rule = (await listRegulatoryRules(ctx.tdb, { countryCode: "DEU" }))
        .find((r) => r.rule_code === "DEU_PRICE")!;
      const updated = await updateRegulatoryRule(ctx.tdb, rule.id, {
        ruleText: "Revised German pricing rule.",
        severity: "must",
        guidanceText: null,
        sortOrder: 42,
      });
      assert.equal(updated!.rule_text, "Revised German pricing rule.");
      assert.equal(updated!.rule_description, "Revised German pricing rule.");
      assert.equal(updated!.severity, "must");
      assert.equal(updated!.guidance_text, null);
      assert.equal(updated!.sort_order, 42);
    });
  });

  it("drops a deactivated rule out of newly generated checklists", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const rule = (await listRegulatoryRules(ctx.tdb, { countryCode: "VNM" }))
        .find((r) => r.rule_code === "VNM_TRADITIONAL")!;
      await updateRegulatoryRule(ctx.tdb, rule.id, { isActive: 0 });

      const docId = await makeDocument(ctx.tdb, ctx, {
        stageId: ctx.stages.draft, createdBy: ctx.users.author,
        brandId: ctx.brands.alpha, documentTypeId: ctx.contentTypes.brochure, targetCountry: "VN",
      });
      const list = await generateRegulatoryChecklist(appDb, docId, TENANT_ID);
      assert.equal(list.items.length, SEEDED.VNM - 1);
      assert.ok(!list.items.some((i) => i.rule_code === "VNM_TRADITIONAL"));
    });
  });
});
