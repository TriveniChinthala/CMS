import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  seedInnovationFixture,
  resetDb,
  makeDocument,
  linkClaim,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import {
  ensureBaselineTerminologyRules,
  createTerminologyRule,
  updateTerminologyRule,
  deleteTerminologyRule,
  listTerminologyRules,
  getTerminologyRule,
  importTerminologyRulesCsv,
  parseCsv,
  loadEffectiveTerminology,
  scopeForDocument,
  findTermOccurrences,
  scanTextForTerms,
  runTerminologyScan,
  listTermScanResults,
  updateTermScanResultStatus,
  DuplicateTermError,
  type EffectiveTerm,
} from "../src/services/terminologyRules.js";

// ---------------------------------------------------------------------------
// AI Feature 1 — terminology rules.
//
// Everything here is deterministic: no model is involved in terminology
// matching by design, so this suite covers the matcher exhaustively (boundary
// behaviour is the difference between a usable panel and a false-positive
// flood) as well as the CRUD/scope/merge plumbing and the reconciliation with
// the two pre-existing term mechanisms.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(pool);
let fx: InnovationFixture;
let tdb: TenantDb;

const term = (over: Partial<EffectiveTerm>): EffectiveTerm => ({
  ruleId: 1,
  term: "safe",
  termType: "prohibited",
  preferredAlternative: null,
  category: null,
  reason: null,
  severity: "error",
  source: "terminology_rules",
  ...over,
});

// ---------------------------------------------------------------------------
// Pure functions — no DB
// ---------------------------------------------------------------------------

describe("parseCsv", () => {
  it("handles quoted fields, embedded commas and doubled quotes", () => {
    const rows = parseCsv(
      'term,term_type,preferred_alternative,category,reason,severity\n' +
      '"miracle drug",prohibited,,promotional,"Superlative, unsubstantiated",error\n' +
      'quoted,allowed,,,"He said ""hello""",info\n',
    );
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], ["miracle drug", "prohibited", "", "promotional", "Superlative, unsubstantiated", "error"]);
    assert.equal(rows[2]![4], 'He said "hello"');
  });

  it("drops blank lines and strips a BOM", () => {
    const rows = parseCsv("﻿term,term_type\n\n\ncure,prohibited\n");
    assert.deepEqual(rows, [["term", "term_type"], ["cure", "prohibited"]]);
  });
});

describe("findTermOccurrences — word boundaries", () => {
  it("does NOT flag 'safe' inside 'safety profile'", () => {
    assert.deepEqual(findTermOccurrences("A favorable safety profile.", "safe"), []);
  });

  it("flags 'safe' as its own word, preserving original casing in found text", () => {
    const hits = findTermOccurrences("This medicine is Safe for adults.", "safe");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.found, "Safe");
  });

  it("accepts a plural 's' so 'drug' catches 'drugs'", () => {
    const hits = findTermOccurrences("Two drugs were compared.", "drug");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.found, "drugs");
  });

  it("still refuses a non-plural suffix — 'best' never matches 'bestow'", () => {
    assert.deepEqual(findTermOccurrences("We bestow nothing.", "best"), []);
  });

  it("matches multi-word and punctuation-bearing terms", () => {
    assert.equal(findTermOccurrences("It is risk-free, they claim.", "risk-free").length, 1);
    assert.equal(findTermOccurrences("100% of patients responded.", "100%").length, 1);
    assert.equal(findTermOccurrences("There are no side effects at all.", "no side effects").length, 1);
  });

  it("finds every occurrence, not just the first", () => {
    assert.equal(findTermOccurrences("cure. cure? cure!", "cure").length, 3);
  });

  it("returns nothing for an empty or whitespace term", () => {
    assert.deepEqual(findTermOccurrences("anything", "   "), []);
  });
});

describe("scanTextForTerms", () => {
  it("separates prohibited violations from non-preferred forms", () => {
    const result = scanTextForTerms(
      "This drug is safe and eliminates every side effect.",
      {
        prohibited: [term({ ruleId: 1, term: "safe" }), term({ ruleId: 2, term: "drug", severity: "info" })],
        preferred: [term({ ruleId: 3, term: "side effect", termType: "preferred", preferredAlternative: "adverse reaction", severity: "info" })],
      },
    );
    assert.deepEqual(result.violations.map((v) => v.foundText).sort(), ["drug", "safe"]);
    assert.deepEqual(result.nonPreferred.map((v) => v.foundText), ["side effect"]);
  });

  it("prefers the longest overlapping rule — 'no side effects' wins over 'side effect'", () => {
    const result = scanTextForTerms("There are no side effects.", {
      prohibited: [
        term({ ruleId: 1, term: "no side effects" }),
        term({ ruleId: 2, term: "side effect" }),
      ],
      preferred: [],
    });
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]!.term.ruleId, 1);
  });

  it("finds nothing in clean copy", () => {
    const result = scanTextForTerms("Ask your doctor whether this treatment is right for you.", {
      prohibited: [term({ term: "cure" }), term({ term: "miracle" })],
      preferred: [],
    });
    assert.equal(result.violations.length, 0);
  });
});

// ---------------------------------------------------------------------------
// DB-backed
// ---------------------------------------------------------------------------

describe("terminology rules — seed, CRUD, scope and scan", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    // The fixture truncates and recreates the tenant, so migration 060's
    // CROSS JOIN seed no longer covers it — exactly the situation a tenant
    // onboarded after the migration is in. This is the real backfill path.
    await ensureBaselineTerminologyRules(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
  });

  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  it("seeds the baseline rulebook for a tenant created after the migration ran", async () => {
    const { rules, total } = await listTerminologyRules(tdb, { pageSize: 500 });
    assert.ok(total >= 20, `expected the baseline seed, got ${total}`);
    const byTerm = new Map(rules.map((r) => [r.term.toLowerCase(), r]));

    const cure = byTerm.get("cure")!;
    assert.equal(cure.term_type, "prohibited");
    assert.equal(cure.severity, "error");
    assert.match(cure.reason ?? "", /guaranteed outcome/);

    const safe = byTerm.get("safe")!;
    assert.equal(safe.preferred_alternative, "well-tolerated");

    const sideEffect = byTerm.get("side effect")!;
    assert.equal(sideEffect.term_type, "preferred");
    assert.equal(sideEffect.preferred_alternative, "adverse reaction");
    assert.equal(sideEffect.severity, "info");
  });

  it("scopes the competitor names to the tenant's first brand", async () => {
    const { rules } = await listTerminologyRules(tdb, { category: "competitor", pageSize: 500 });
    assert.deepEqual(rules.map((r) => r.term).sort(), ["Farxiga", "Invokana", "Jardiance"]);
    for (const r of rules) {
      assert.equal(r.scope_brand_id, fx.brands.alpha, `${r.term} should be scoped to the first brand`);
      assert.equal(r.severity, "error");
    }
  });

  it("seeds the India rule with the codebase's alpha-3 write-side convention ('IND')", async () => {
    const { rules } = await listTerminologyRules(tdb, { q: "tablet", pageSize: 50 });
    const tablet = rules.find((r) => r.term === "tablet")!;
    assert.equal(tablet.scope_country_code, "IND");
    assert.equal(tablet.preferred_alternative, "film-coated tablet");
  });

  it("carries forward compliance_screening_terms without touching that table", async () => {
    // Stand in for a tenant whose admin has curated the existing flagged-term
    // list (migration 040 / Admin → Compliance Terms). 'safest' and 'completely
    // safe' exist ONLY there; 'cure' exists in both lists.
    for (const t of ["safest", "completely safe", "cure"]) {
      await tdb.run("INSERT INTO compliance_screening_terms (term) VALUES (?)", [t]);
    }
    await ensureBaselineTerminologyRules(appDb);

    const { rules } = await listTerminologyRules(tdb, { category: "compliance_screening", pageSize: 500 });
    const terms = rules.map((r) => r.term.toLowerCase());
    assert.ok(terms.includes("safest"), `carry-forward missed 'safest': ${terms.join(", ")}`);
    assert.ok(terms.includes("completely safe"));
    for (const r of rules) {
      assert.equal(r.term_type, "prohibited");
      assert.match(r.reason ?? "", /Carried forward/);
    }

    // The original list is still intact and still the live screening gate —
    // the carry-forward is a copy, not a migration-and-delete.
    const screening = await tdb.all<{ term: string }>("SELECT term FROM compliance_screening_terms ORDER BY term");
    assert.deepEqual(screening.map((r) => r.term), ["completely safe", "cure", "safest"]);

    // ...and a word present in BOTH lists was not duplicated into a second rule.
    const { rules: cures } = await listTerminologyRules(tdb, { q: "cure", includeInactive: true, pageSize: 50 });
    assert.equal(cures.filter((r) => r.term.toLowerCase() === "cure").length, 1);
  });

  it("is idempotent — re-running the backfill adds nothing", async () => {
    const before = (await listTerminologyRules(tdb, { pageSize: 500 })).total;
    await ensureBaselineTerminologyRules(appDb);
    const after = (await listTerminologyRules(tdb, { pageSize: 500 })).total;
    assert.equal(after, before);
  });

  it("creates, updates and soft-deletes a rule", async () => {
    const created = await createTerminologyRule(
      tdb,
      { term: "wonder pill", termType: "prohibited", category: "promotional", reason: "Superlative", severity: "warning" },
      fx.users.admin,
    );
    assert.equal(created.is_active, true);
    assert.equal(created.created_by, fx.users.admin);
    assert.equal(created.scope_language, "en");

    const updated = await updateTerminologyRule(tdb, created.id, {
      term: "wonder pill",
      termType: "prohibited",
      category: "promotional",
      reason: "Unsubstantiable superlative",
      severity: "error",
    });
    assert.equal(updated!.severity, "error");
    assert.match(updated!.reason!, /Unsubstantiable/);

    assert.equal(await deleteTerminologyRule(tdb, created.id), true);
    const gone = await getTerminologyRule(tdb, created.id);
    assert.equal(gone!.is_active, false, "delete is a soft delete so scan history still joins");
    const active = await listTerminologyRules(tdb, { q: "wonder", pageSize: 50 });
    assert.equal(active.total, 0);
    const withInactive = await listTerminologyRules(tdb, { q: "wonder", includeInactive: true, pageSize: 50 });
    assert.equal(withInactive.total, 1);
  });

  it("rejects a duplicate term in the SAME scope but allows it in a different one", async () => {
    const a = await createTerminologyRule(tdb, { term: "dupe-check", termType: "prohibited" }, fx.users.admin);
    await assert.rejects(
      () => createTerminologyRule(tdb, { term: "Dupe-Check", termType: "prohibited" }, fx.users.admin),
      DuplicateTermError,
    );
    // Same term, brand-scoped instead of tenant-wide — a legitimately distinct rule.
    const b = await createTerminologyRule(
      tdb,
      { term: "dupe-check", termType: "prohibited", scopeBrandId: fx.brands.beta },
      fx.users.admin,
    );
    assert.notEqual(a.id, b.id);
    // Same term, different type — also distinct.
    const c = await createTerminologyRule(tdb, { term: "dupe-check", termType: "allowed" }, fx.users.admin);
    assert.ok(c.id);
    await deleteTerminologyRule(tdb, a.id);
    await deleteTerminologyRule(tdb, b.id);
    await deleteTerminologyRule(tdb, c.id);
  });

  it("imports a CSV, reporting per-row problems instead of aborting", async () => {
    const result = await importTerminologyRulesCsv(
      tdb,
      [
        "term,term_type,preferred_alternative,category,reason,severity",
        "csv-alpha,prohibited,,promotional,Imported reason,warning",
        "csv-beta,preferred,csv-beta-alt,medical,Use the precise term,info",
        ",prohibited,,,,",
        "csv-gamma,not-a-type,,,,",
        "cure,prohibited,,promotional,Duplicate of the seed,error",
        "csv-delta,allowed,,,,nonsense-severity",
      ].join("\n"),
      fx.users.admin,
    );
    assert.equal(result.imported, 3);
    assert.deepEqual(
      result.skipped.map((s) => s.reason).sort(),
      ["duplicate", "invalid_term_type", "missing_term"],
    );
    const delta = (await listTerminologyRules(tdb, { q: "csv-delta", pageSize: 10 })).rules[0]!;
    assert.equal(delta.severity, "error", "an unrecognised severity falls back to 'error'");
    for (const t of ["csv-alpha", "csv-beta", "csv-delta"]) {
      const r = (await listTerminologyRules(tdb, { q: t, pageSize: 10 })).rules[0]!;
      await deleteTerminologyRule(tdb, r.id);
    }
  });

  it("applies brand and country scoping when loading effective terminology", async () => {
    const wide = await loadEffectiveTerminology(tdb, { brandId: null, countryCodes: [], language: "en" });
    assert.equal(
      wide.prohibited.some((t) => t.term === "Jardiance"),
      false,
      "a brand-scoped competitor rule must not apply to a document with no brand",
    );
    assert.equal(
      wide.preferred.some((t) => t.term === "tablet"),
      false,
      "an India-scoped rule must not apply to a document with no country",
    );

    const alphaIndia = await loadEffectiveTerminology(tdb, {
      brandId: fx.brands.alpha,
      countryCodes: ["IN"],
      language: "en",
    });
    assert.ok(alphaIndia.prohibited.some((t) => t.term === "Jardiance"));
    assert.ok(alphaIndia.preferred.some((t) => t.term === "tablet"));

    // Alpha-3 spelling of the same country still matches (normalizeCountry).
    const alphaInd = await loadEffectiveTerminology(tdb, {
      brandId: fx.brands.alpha,
      countryCodes: ["IND"],
      language: "en",
    });
    assert.ok(alphaInd.preferred.some((t) => t.term === "tablet"));

    // A different brand does not inherit brand-scoped rules.
    const beta = await loadEffectiveTerminology(tdb, { brandId: fx.brands.beta, countryCodes: ["IN"] });
    assert.equal(beta.prohibited.some((t) => t.term === "Jardiance"), false);
  });

  it("merges brand_voice_guidelines terms into the effective terminology", async () => {
    await tdb.run(
      `INSERT INTO brand_voice_guidelines (brand_id, tone, preferred_terms, prohibited_terms)
       VALUES (?, 'clinical', CAST(? AS jsonb), CAST(? AS jsonb))`,
      [fx.brands.beta, JSON.stringify(["alphacillin", "once-daily"]), JSON.stringify(["wonder", "cure"])],
    );
    const eff = await loadEffectiveTerminology(tdb, { brandId: fx.brands.beta, countryCodes: ["IN"] });

    const wonder = eff.prohibited.find((t) => t.term === "wonder")!;
    assert.equal(wonder.source, "brand_voice_guidelines");
    assert.equal(wonder.ruleId, null, "a brand-voice term has no terminology_rules row");
    assert.equal(wonder.severity, "warning");
    assert.match(wonder.reason!, /voice guidelines/);

    // "cure" is in BOTH sources; the richer terminology_rules version wins and
    // it is not double-reported.
    assert.equal(eff.prohibited.filter((t) => t.term.toLowerCase() === "cure").length, 1);
    assert.equal(eff.prohibited.find((t) => t.term.toLowerCase() === "cure")!.source, "terminology_rules");

    assert.ok(eff.allowed.some((t) => t.term === "alphacillin" && t.source === "brand_voice_guidelines"));
    assert.ok(eff.counts.brand_voice_guidelines >= 3);

    await tdb.run("DELETE FROM brand_voice_guidelines WHERE brand_id = ?", [fx.brands.beta]);
  });

  it("derives the scope from a document row", () => {
    const scope = scopeForDocument({
      brand_id: 7,
      target_country: "IN",
      countries_json: JSON.stringify(["US"]),
      languages_json: JSON.stringify(["en-GB"]),
    });
    assert.equal(scope.brandId, 7);
    assert.equal(scope.language, "en");
    assert.deepEqual([...(scope.countryCodes ?? [])].sort(), ["IND", "USA"]);
  });

  it("runs an end-to-end document scan and persists rule-backed findings", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha: the safe, 100% effective cure",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      targetCountry: "IN",
    });
    await tdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({ headline: "No side effects reported.", body: "Jardiance is the alternative." }), docId],
    );
    // A linked claim contributes text too — this one contains "cure".
    await linkClaim(tdb, docId, fx.claims.efficacyAlpha, fx.users.author);

    const scan = await runTerminologyScan(tdb, TENANT_ID, docId, { includeAssets: false });
    const found = new Set(scan.results.map((r) => r.term!.toLowerCase()));
    assert.ok(found.has("safe"), "title 'safe' not flagged");
    assert.ok(found.has("100%"));
    assert.ok(found.has("cure"));
    assert.ok(found.has("no side effects"));
    assert.ok(found.has("jardiance"), "brand-scoped competitor rule not applied");
    assert.ok(scan.summary.total_findings > 0);
    assert.ok(scan.summary.severity_breakdown.error > 0);
    assert.ok(scan.summary.terms_considered > 20);

    // Locations come from the source markers, not from a guess.
    const titleHit = scan.results.find((r) => r.term?.toLowerCase() === "safe")!;
    assert.equal(titleHit.location, "Title");
    const claimHit = scan.results.find((r) => r.location?.startsWith("Claim #"))!;
    assert.ok(claimHit, "no finding was attributed to a linked claim");
    assert.ok(titleHit.context_snippet && titleHit.context_snippet.length > 0);

    // 'safety' inside the linked safety claim must NOT have produced a hit.
    assert.equal(
      scan.results.filter((r) => r.found_text.toLowerCase() === "safety").length,
      0,
    );
  });

  it("re-scanning preserves a reviewer's decision and does not re-flag it", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A miracle in cardiology",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const first = await runTerminologyScan(tdb, TENANT_ID, docId, { includeAssets: false });
    const miracle = first.results.find((r) => r.term === "miracle")!;
    assert.equal(miracle.status, "flagged");

    const decided = await updateTermScanResultStatus(
      tdb, docId, miracle.id, "false_positive", fx.users.medical, "Quoting a journal title",
    );
    assert.equal(decided!.status, "false_positive");
    assert.equal(decided!.resolved_by, fx.users.medical);

    const second = await runTerminologyScan(tdb, TENANT_ID, docId, { includeAssets: false });
    assert.equal(second.summary.carried_over, 1);
    const after = await listTermScanResults(tdb, docId);
    const miracles = after.filter((r) => r.term === "miracle");
    assert.equal(miracles.length, 1, "the resolved row was duplicated by the re-scan");
    assert.equal(miracles[0]!.status, "false_positive");
  });

  it("returns brand-voice hits separately because term_scan_results.rule_id is NOT NULL", async () => {
    await tdb.run(
      `INSERT INTO brand_voice_guidelines (brand_id, tone, preferred_terms, prohibited_terms)
       VALUES (?, 'clinical', CAST(? AS jsonb), CAST(? AS jsonb))`,
      [fx.brands.beta, JSON.stringify([]), JSON.stringify(["revolutionary"])],
    );
    const docId = await makeDocument(tdb, fx, {
      title: "A revolutionary approach",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.beta,
    });
    const scan = await runTerminologyScan(tdb, TENANT_ID, docId, { includeAssets: false });
    assert.equal(scan.brand_voice_findings.length, 1);
    assert.equal(scan.brand_voice_findings[0]!.term, "revolutionary");
    assert.equal(scan.brand_voice_findings[0]!.source, "brand_voice_guidelines");
    assert.equal(
      scan.results.some((r) => r.found_text.toLowerCase() === "revolutionary"),
      false,
      "a brand-voice hit must not be persisted against a nonexistent rule id",
    );
    await tdb.run("DELETE FROM brand_voice_guidelines WHERE brand_id = ?", [fx.brands.beta]);
  });

  it("flags a non-preferred form as an advisory finding, not an error", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Managing blood sugar after a heart attack",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const scan = await runTerminologyScan(tdb, TENANT_ID, docId, { includeAssets: false });
    const sugar = scan.results.find((r) => r.term === "sugar")!;
    assert.equal(sugar.term_type, "preferred");
    assert.equal(sugar.preferred_alternative, "glucose");
    const heartAttack = scan.results.find((r) => r.term === "heart attack")!;
    assert.equal(heartAttack.preferred_alternative, "myocardial infarction");
  });
});
