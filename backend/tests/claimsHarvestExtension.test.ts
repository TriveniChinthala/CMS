import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { harvestClaimsFromDocument, chunkSegments } from "../src/services/ai/claims-harvest.js";
import {
  contentTokens,
  locateSource,
  suggestPiSections,
  type PiSectionRow,
} from "../src/services/ai/claims-harvest-enrich.js";
import { createHarvestBatch, parseBatchItems, MAX_HARVEST_BATCH } from "../src/services/ai/claims-harvest-batch.js";
import type { DocumentText } from "../src/services/ai/document-content.js";

// ---------------------------------------------------------------------------
// Harvest extension (Wockhardt): chunked extraction, PI-section + safety-pair
// suggestions, source page, and reviewed bulk creation.
//
// The model is replaced by an injected fake, so this runs without an API key
// and checks everything AROUND the model: that suggestions are drawn only from
// real, brand-compatible rows, that a batch lands as drafts and never as
// approved, that the submit gate is the real one, and that tenants cannot reach
// each other's PI sections. Every claim text is obviously synthetic.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number; let tenantB: number;
let userA: number;
let brandA: number; let moleculeA: number;
let docA: number;
let piClinical: number; let piAdverse: number; let piBlank: number; let piTenantB: number;
let safetyApproved: number;

async function bootstrap(slug: string) {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id;
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,$2,'x','active') RETURNING id",
    [tenantId, `author@${slug}`],
  );
  const userId = u.rows[0].id;
  const m = await pool.query("INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,$2) RETURNING id", [tenantId, `mol-${slug}`]);
  const moleculeId = m.rows[0].id;
  const b = await pool.query(
    "INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,$2,$3) RETURNING id", [tenantId, `Brand-${slug}`, moleculeId],
  );
  const brandId = b.rows[0].id;
  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter)
     VALUES ($1,'Promo',$2,'HRX',24,0) RETURNING id`, [tenantId, `promo-${slug}`],
  );
  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1,$2,'Std',$3,1,1) RETURNING id`, [tenantId, ot.rows[0].id, `std-${slug}`],
  );
  await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1,$2,'Draft',$3,1,0,0,0,0)`, [tenantId, lc.rows[0].id, `draft-${slug}`],
  );
  const d = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, created_at, updated_at, needs_re_review, expiry_notified_days, is_expired, version_number)
     VALUES ($1,$2,$3,$4,'Synthetic Source Document',
             (SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),
             $5,$6,$7,now(),now(),0,0,0,1) RETURNING id`,
    [tenantId, ot.rows[0].id, lc.rows[0].id, `${slug.toUpperCase()}-1`, userId, brandId, moleculeId],
  );
  const pd = await pool.query(
    "INSERT INTO pi_documents (tenant_id, brand_id, version, status) VALUES ($1,$2,'1.0','active') RETURNING id", [tenantId, brandId],
  );
  return { tenantId, userId, brandId, moleculeId, documentId: d.rows[0].id, piDocId: pd.rows[0].id as number };
}

async function addSection(tenantId: number, piDocId: number, name: string, content: string | null): Promise<number> {
  const r = await pool.query(
    "INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, content) VALUES ($1,$2,$3,$4) RETURNING id",
    [tenantId, piDocId, name, content],
  );
  return r.rows[0].id;
}

const SEG_CLINICAL = "At Week 12, symptom scores were reduced by 35% versus placebo in adults with moderate disease (Study ABC-301).";
const SEG_SAFETY = "The most common adverse reactions seen were headache and nausea, generally mild and transient.";

function fakeGather(segments: { page: number; text: string }[]): () => Promise<DocumentText> {
  return async () => {
    let off = 0;
    const segs = segments.map((s) => {
      const marker = `[ASSET:7 p${s.page}]`;
      const start = off + marker.length + 1;
      off = start + s.text.length + 2;
      return {
        marker, location: `Source.pdf, page ${s.page}`, source: "asset" as const,
        text: s.text, start, end: start + s.text.length, assetId: 7, page: s.page,
      };
    });
    return {
      combined: segs.map((s) => `${s.marker}\n${s.text}`).join("\n\n"),
      segments: segs, assetsScanned: ["Source.pdf"], assetsSkipped: [],
    };
  };
}

describe("Harvest extension — pure helpers", () => {
  it("tokenises to content words and numbers, dropping stopwords", () => {
    const t = contentTokens("The score was reduced by 35% versus placebo");
    assert.ok(t.includes("score") && t.includes("reduced") && t.includes("35") && t.includes("placebo"));
    assert.ok(!t.includes("the") && !t.includes("was") && !t.includes("versus"));
  });

  it("suggests PI sections by shared key terms and explains why", () => {
    const sections: PiSectionRow[] = [
      { pi_section_id: 1, pi_document_id: 1, section_name: "Clinical Studies", section_code: null, pi_version: "1.0", has_content: true, content: SEG_CLINICAL },
      { pi_section_id: 2, pi_document_id: 1, section_name: "Dosage", section_code: null, pi_version: "1.0", has_content: true, content: "Take one tablet daily with water." },
    ];
    const s = suggestPiSections("Reduced symptom score by 35% versus placebo at Week 12.", "efficacy", sections);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.pi_section_id, 1);
    assert.match(s[0]!.reason, /key terms appear in this section/);
  });

  it("falls back to the section name only when a section has no text, and says so", () => {
    const sections: PiSectionRow[] = [
      { pi_section_id: 5, pi_document_id: 1, section_name: "Adverse Reactions", section_code: null, pi_version: "1.0", has_content: false, content: null },
      { pi_section_id: 6, pi_document_id: 1, section_name: "How Supplied", section_code: null, pi_version: "1.0", has_content: false, content: null },
    ];
    const s = suggestPiSections("Most common reactions were headache and nausea.", "safety", sections);
    assert.deepEqual(s.map((x) => x.pi_section_id), [5]);
    assert.match(s[0]!.reason, /no text to compare/);
  });

  it("never suggests a section whose text shares too little with the claim", () => {
    const sections: PiSectionRow[] = [
      { pi_section_id: 9, pi_document_id: 1, section_name: "Storage", section_code: null, pi_version: "1.0", has_content: true, content: "Store below 25 degrees." },
    ];
    assert.deepEqual(suggestPiSections("Reduced symptom score by 35% versus placebo.", "efficacy", sections), []);
  });

  it("locates the page from the extracted text, not from the model", () => {
    const g = [
      { source: "asset" as const, text: "Intro text only.", assetId: 7, page: 1, location: "Source.pdf, page 1" },
      { source: "asset" as const, text: SEG_CLINICAL, assetId: 7, page: 4, location: "Source.pdf, page 4" },
    ];
    // Verbatim quote -> found directly.
    const exact = locateSource("symptom scores were reduced by 35% versus placebo in adults", null, g);
    assert.equal(exact.page, 4);
    assert.equal(exact.asset_id, 7);
    // Paraphrase with no usable quote -> found only because the page holds
    // essentially every key term (the strict fallback).
    const para = locateSource("Reduced symptom scores by 35% versus placebo", null, g);
    assert.equal(para.page, 4);
    // A claim sharing only some terms with any page is NOT given a page: an
    // unverifiable page number would be worse than none.
    const weak = locateSource("Reduced symptom scores and improved sleep quality versus placebo", null, g);
    assert.equal(weak.page, null);
    assert.equal(weak.asset_id, null);
  });

  it("still finds the page when PDF extraction glues or splits words", () => {
    const g = [
      { source: "asset" as const, text: "Cover text.", assetId: 7, page: 1, location: "Source.pdf, page 1" },
      // Real pdf.js output for "type 2 diabetes" and a split word:
      { source: "asset" as const, text: "Heterostat is indicated for adults with type2diabetes and established cardio vascular disease.", assetId: 7, page: 2, location: "Source.pdf, page 2" },
    ];
    const loc = locateSource(
      "Heterostat is indicated for adults with type 2 diabetes and established cardiovascular disease.", null, g,
    );
    assert.equal(loc.page, 2);
  });

  it("does not let the spacing-insensitive pass invent a page from a short fragment", () => {
    const g = [{ source: "asset" as const, text: "Take daily. Store dry.", assetId: 7, page: 1, location: "p1" }];
    assert.equal(locateSource("Take daily", null, g).page, null, "needle too short to trust");
  });

  it("chunks on segment boundaries and keeps each marker", () => {
    const segs = [
      { marker: "[ASSET:7 p1]", text: "a".repeat(9000) },
      { marker: "[ASSET:7 p2]", text: "b".repeat(9000) },
      { marker: "[ASSET:7 p3]", text: "c".repeat(100) },
    ];
    const chunks = chunkSegments(segs, 14_000);
    assert.equal(chunks.length, 2);
    assert.ok(chunks[0]!.startsWith("[ASSET:7 p1]"));
    assert.ok(chunks[1]!.includes("[ASSET:7 p2]") && chunks[1]!.includes("[ASSET:7 p3]"));
  });

  it("cuts one over-long segment into several chunks rather than one oversized call", () => {
    const para = (n: number) => `Paragraph ${n}. ` + "x".repeat(3000);
    const text = [1, 2, 3, 4, 5, 6].map(para).join("\n\n");
    const chunks = chunkSegments([{ marker: "[ASSET:7 p1]", text }], 14_000);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) assert.ok(c.length <= 14_500, `chunk of ${c.length} chars is too big`);
  });
});

describe("Harvest extension — batch input parsing", () => {
  it("rejects empty, oversized and duplicate-id batches", () => {
    assert.ok("error" in (parseBatchItems([]) as object));
    assert.ok("error" in (parseBatchItems(Array.from({ length: MAX_HARVEST_BATCH + 1 }, (_, i) => ({ client_id: String(i) }))) as object));
    assert.ok("error" in (parseBatchItems([{ client_id: "a" }, { client_id: "a" }]) as object));
  });

  it("dedupes PI links and pair ids so the DB never sees duplicates", () => {
    const r = parseBatchItems([{
      client_id: "a", claim_text: "x", claim_type: "safety",
      pi_section_links: [{ pi_section_id: 3 }, { pi_section_id: 3 }, { pi_section_id: 4, page_reference: "p9" }],
      paired_claim_ids: [1, 1, 2],
    }]);
    assert.ok(Array.isArray(r));
    assert.equal(r[0]!.pi_section_links.length, 2);
    assert.deepEqual(r[0]!.paired_claim_ids, [1, 2]);
  });
});

describe("Harvest extension — extraction and bulk create", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const a = await bootstrap("hx-a");
    tenantA = a.tenantId; userA = a.userId; brandA = a.brandId; moleculeA = a.moleculeId; docA = a.documentId;
    piClinical = await addSection(tenantA, a.piDocId, "Clinical Studies", SEG_CLINICAL);
    piAdverse = await addSection(tenantA, a.piDocId, "Adverse Reactions", SEG_SAFETY);
    piBlank = await addSection(tenantA, a.piDocId, "Warnings and Precautions", null);
    const b = await bootstrap("hx-b");
    tenantB = b.tenantId;
    piTenantB = await addSection(tenantB, b.piDocId, "Clinical Studies", SEG_CLINICAL);

    const sc = await pool.query(
      `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
       VALUES ($1,'Synthetic approved safety claim.','safety',$2,$3,'approved',$4) RETURNING id`,
      [tenantA, brandA, moleculeA, userA],
    );
    safetyApproved = sc.rows[0].id;
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  const runInTx = (tenantId: number) => <T>(fn: (tdb: ReturnType<typeof getTenantDb>) => Promise<T>) =>
    pool.connect().then(async (client) => {
      try {
        await client.query("BEGIN");
        const out = await fn(getTenantDb(makeDb(client as unknown as pg.Pool), tenantId));
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    });

  async function claim(id: number) {
    return (await pool.query("SELECT * FROM claims WHERE id = $1", [id])).rows[0];
  }

  it("reads a long document in chunks, dedupes across them, and enriches each proposal", async () => {
    // Three 9k-char pages -> three model calls.
    const pad = "z".repeat(9000);
    let call = 0;
    const out = await harvestClaimsFromDocument(getTenantDb(db, tenantA), tenantA, docA, {
      deps: {
        gather: fakeGather([
          { page: 1, text: SEG_CLINICAL + " " + pad },
          { page: 2, text: SEG_SAFETY + " " + pad },
          { page: 3, text: "Closing page. " + pad },
        ]),
        complete: (async () => {
          call++;
          const value = call === 1
            ? [{ claim_text: "Symptom scores were reduced by 35% versus placebo in adults with moderate disease", claim_type: "efficacy", source_excerpt: "reduced by 35% versus placebo", confidence: 0.9 }]
            : call === 2
              ? [
                  { claim_text: "The most common adverse reactions seen were headache and nausea", claim_type: "safety", source_excerpt: "headache and nausea", confidence: 0.85 },
                  // The model repeats a claim from the previous chunk:
                  { claim_text: "Symptom scores were reduced by 35% versus placebo in adults with moderate disease", claim_type: "efficacy", confidence: 0.8 },
                ]
              : [];
          return { value, attempts: 1, parsed: true };
        }) as never,
      },
    });

    assert.equal(call, 3, "one model call per chunk");
    assert.equal(out.chunks_read, 3);
    assert.equal(out.proposals.length, 2, "the cross-chunk duplicate is dropped");
    assert.equal(out.truncated, false);
    assert.equal(out.model_unparseable, false);

    const [eff, saf] = out.proposals;
    assert.equal(eff!.claim_type, "efficacy");
    assert.equal(eff!.source_page, 1, "page is derived from the extracted text");
    assert.equal(saf!.source_page, 2);

    // PI suggestions: only real sections of THIS brand's active PI.
    assert.equal(eff!.pi_suggestions[0]!.pi_section_id, piClinical);
    assert.equal(saf!.pi_suggestions[0]!.pi_section_id, piAdverse);
    assert.ok(![...eff!.pi_suggestions, ...saf!.pi_suggestions].some((s) => s.pi_section_id === piTenantB),
      "another tenant's PI section is never offered");

    // Pairing: library safety claim + the safety proposal from the same batch.
    assert.deepEqual(eff!.pairing_suggestions.map((p) => p.claim_id), [safetyApproved]);
    assert.deepEqual(eff!.batch_pair_candidates, [1]);
    assert.deepEqual(saf!.pairing_suggestions, [], "only efficacy claims get pairing suggestions");

    // The picker lists the brand's PI sections, including the empty one.
    const optionIds = out.pi_options.map((o) => o.pi_section_id).sort();
    assert.deepEqual(optionIds, [piClinical, piAdverse, piBlank].sort());
  });

  it("raises the proposal cap above 25 and reports truncation honestly", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      claim_text: `Synthetic distinct claim number ${i} about ingredient alpha${i}.`, claim_type: "mechanism",
    }));
    const out = await harvestClaimsFromDocument(getTenantDb(db, tenantA), tenantA, docA, {
      deps: { gather: fakeGather([{ page: 1, text: "Synthetic text." }]), complete: (async () => ({ value: many, attempts: 1, parsed: true })) as never },
    });
    assert.equal(out.proposals.length, 40, "a 25-claim cap would have dropped 15");

    const capped = await harvestClaimsFromDocument(getTenantDb(db, tenantA), tenantA, docA, {
      maxProposals: 10,
      deps: { gather: fakeGather([{ page: 1, text: "Synthetic text." }]), complete: (async () => ({ value: many, attempts: 1, parsed: true })) as never },
    });
    assert.equal(capped.proposals.length, 10);
    assert.equal(capped.truncated, true);
  });

  it("flags an unreadable model reply only when EVERY chunk failed", async () => {
    const out = await harvestClaimsFromDocument(getTenantDb(db, tenantA), tenantA, docA, {
      deps: { gather: fakeGather([{ page: 1, text: "Synthetic text." }]), complete: (async () => ({ value: [], attempts: 2, parsed: false })) as never },
    });
    assert.equal(out.model_unparseable, true);
    assert.equal(out.proposals.length, 0);
  });

  it("creates a reviewed batch as DRAFTS with PI links, library pairing and in-batch pairing", async () => {
    const results = await createHarvestBatch({
      userId: userA,
      document: { id: docA, brand_id: brandA, molecule_id: moleculeA },
      runInTx: runInTx(tenantA),
      items: [
        { client_id: "eff", claim_text: "Synthetic efficacy claim for the batch.", claim_type: "efficacy",
          pi_section_links: [{ pi_section_id: piClinical, page_reference: "p.4" }],
          paired_claim_ids: [safetyApproved], paired_with_client_ids: [], source_page: 4 },
        { client_id: "saf", claim_text: "Synthetic safety claim for the batch.", claim_type: "safety",
          pi_section_links: [{ pi_section_id: piAdverse }], paired_claim_ids: [], paired_with_client_ids: ["eff"] },
      ],
    });
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    const eff = await claim(results[0]!.claim_id!);
    const saf = await claim(results[1]!.claim_id!);
    assert.equal(eff.approval_status, "draft", "a batch can never create an approved claim");
    assert.equal(saf.approval_status, "draft");
    assert.equal(eff.brand_id, brandA);
    assert.equal(eff.created_by, userA);

    const links = await pool.query("SELECT pi_section_id, page_reference FROM claim_pi_sections WHERE claim_id = $1", [eff.id]);
    assert.deepEqual(links.rows.map((r) => [r.pi_section_id, r.page_reference]), [[piClinical, "p.4"]]);

    const pairs = await pool.query("SELECT safety_claim_id FROM claim_pairings WHERE efficacy_claim_id = $1 ORDER BY 1", [eff.id]);
    assert.deepEqual(pairs.rows.map((r) => r.safety_claim_id).sort(), [safetyApproved, saf.id].sort());

    const ref = await pool.query("SELECT ref_document_id, version_label FROM claim_references WHERE claim_id = $1", [eff.id]);
    assert.equal(ref.rows[0].ref_document_id, docA);
    assert.equal(ref.rows[0].version_label, "harvested from p.4", "provenance records the source page");
  });

  it("submits through the real gate: clears with PI+pairing, refuses without — per item, not per batch", async () => {
    const results = await createHarvestBatch({
      userId: userA,
      document: { id: docA, brand_id: brandA, molecule_id: moleculeA },
      runInTx: runInTx(tenantA),
      items: [
        { client_id: "ok", claim_text: "Synthetic submit-ready efficacy claim.", claim_type: "efficacy",
          pi_section_links: [{ pi_section_id: piClinical }], paired_claim_ids: [safetyApproved], paired_with_client_ids: [], submit: true },
        { client_id: "nopair", claim_text: "Synthetic efficacy claim lacking a pairing.", claim_type: "efficacy",
          pi_section_links: [{ pi_section_id: piClinical }], paired_claim_ids: [], paired_with_client_ids: [], submit: true },
        { client_id: "nopi", claim_text: "Synthetic safety claim lacking PI substantiation.", claim_type: "safety",
          pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [], submit: true },
        { client_id: "keep", claim_text: "Synthetic claim left as a draft on purpose.", claim_type: "mechanism",
          pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [] },
      ],
    });
    const by = Object.fromEntries(results.map((r) => [r.client_id, r]));
    assert.equal(by.ok!.submitted, true);
    assert.equal((await claim(by.ok!.claim_id!)).approval_status, "under_review");

    assert.equal(by.nopair!.ok, true, "the claim is still created");
    assert.equal(by.nopair!.submitted, undefined);
    assert.match(by.nopair!.submit_error!, /paired safety claim/);
    assert.equal((await claim(by.nopair!.claim_id!)).approval_status, "draft");

    assert.match(by.nopi!.submit_error!, /PI section link/);
    assert.equal((await claim(by.nopi!.claim_id!)).approval_status, "draft");
    assert.equal((await claim(by.keep!.claim_id!)).approval_status, "draft");
  });

  it("one bad item fails alone and rolls back only itself", async () => {
    const before = Number((await pool.query("SELECT COUNT(*) n FROM claims WHERE tenant_id = $1", [tenantA])).rows[0].n);
    const results = await createHarvestBatch({
      userId: userA,
      document: { id: docA, brand_id: brandA, molecule_id: moleculeA },
      runInTx: runInTx(tenantA),
      items: [
        { client_id: "good", claim_text: "Synthetic good claim.", claim_type: "mechanism", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [] },
        { client_id: "badtype", claim_text: "Synthetic claim with a bad type.", claim_type: "miracle", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [] },
        { client_id: "empty", claim_text: "   ", claim_type: "safety", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [] },
      ],
    });
    assert.deepEqual(results.map((r) => r.ok), [true, false, false]);
    assert.match(results[1]!.error!, /invalid claim_type/);
    assert.match(results[2]!.error!, /claim_text is required/);
    const after = Number((await pool.query("SELECT COUNT(*) n FROM claims WHERE tenant_id = $1", [tenantA])).rows[0].n);
    assert.equal(after, before + 1);
  });

  it("refuses another tenant's PI section, an unapproved or wrong-type pair, and a non-couple in-batch pair", async () => {
    const draftSafety = (await pool.query(
      `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, approval_status, created_by)
       VALUES ($1,'Synthetic UNAPPROVED safety claim.','safety',$2,'draft',$3) RETURNING id`, [tenantA, brandA, userA],
    )).rows[0].id;
    const results = await createHarvestBatch({
      userId: userA,
      document: { id: docA, brand_id: brandA, molecule_id: moleculeA },
      runInTx: runInTx(tenantA),
      items: [
        { client_id: "xt", claim_text: "Synthetic claim citing another tenant's section.", claim_type: "efficacy",
          pi_section_links: [{ pi_section_id: piTenantB }], paired_claim_ids: [], paired_with_client_ids: [] },
        { client_id: "unappr", claim_text: "Synthetic claim pairing an unapproved claim.", claim_type: "efficacy",
          pi_section_links: [], paired_claim_ids: [draftSafety], paired_with_client_ids: [] },
        { client_id: "wrongtype", claim_text: "Synthetic efficacy paired with an efficacy.", claim_type: "efficacy",
          pi_section_links: [], paired_claim_ids: [(await pool.query("SELECT id FROM claims WHERE tenant_id=$1 AND claim_type='efficacy' LIMIT 1", [tenantA])).rows[0].id], paired_with_client_ids: [] },
        { client_id: "m1", claim_text: "Synthetic mechanism one.", claim_type: "mechanism", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: ["m2"] },
        { client_id: "m2", claim_text: "Synthetic mechanism two.", claim_type: "mechanism", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: ["m1"] },
      ],
    });
    const by = Object.fromEntries(results.map((r) => [r.client_id, r]));
    assert.equal(by.xt!.ok, false);
    assert.match(by.xt!.error!, /not found/);
    assert.equal(by.unappr!.ok, false);
    assert.match(by.unappr!.error!, /must be approved/);
    assert.equal(by.wrongtype!.ok, false);
    assert.match(by.wrongtype!.error!, /must be of type 'safety'/);
    assert.equal(by.m1!.ok && by.m2!.ok, true);
    assert.equal(by.m1!.paired_with, undefined, "two mechanism claims are not an efficacy/safety couple");
  });
});
