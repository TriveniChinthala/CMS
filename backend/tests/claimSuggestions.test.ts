import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  AUTO_ACCEPT_MIN_CONFIDENCE,
  ClaimSuggestionError,
  acceptClaimSuggestion,
  autoAcceptEligibleSuggestions,
  dismissClaimSuggestion,
  listStoredClaimSuggestions,
  persistClaimSuggestions,
  scanDocumentForClaimMatches,
  type ClaimPageMatch,
} from "../src/services/claimSuggestions.js";
import { DEFAULT_MIN_CONFIDENCE } from "../src/services/claimScan.js";

// ---------------------------------------------------------------------------
// Automated Claims Linking (Roadmap #26) — service-level tests.
//
// The deterministic TEXT MATCHING itself is already covered by
// claimScanMatching.test.ts and is not re-tested here. What is tested here is
// everything this feature added on top of it: the auto-accept threshold and
// its exact boundary, suggestion persistence, the "a dismissed suggestion
// never comes back" rule, the approved-only scope, and tenant isolation.
//
// Auto-accept is driven through autoAcceptEligibleSuggestions against
// persisted rows rather than through a real PDF, so the boundary can be
// exercised exactly (at, just below, and just above the threshold) instead of
// hoping a fixture document happens to score near it.
//
// Every claim text in this file is obviously synthetic.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number;
let tenantB: number;
let userA: number;
let userB: number;
let moleculeA: number;
let brandA: number;
let objectTypeA: number;
let lifecycleA: number;
let docA: number;
let docB: number;

async function bootstrapTenant(slug: string): Promise<{
  tenantId: number; userId: number; moleculeId: number; brandId: number;
  objectTypeId: number; lifecycleId: number;
}> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id;
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,$2,'x','active') RETURNING id",
    [tenantId, `author@${slug}`],
  );
  const userId = u.rows[0].id;
  const m = await pool.query(
    "INSERT INTO molecules (tenant_id, inn_name) VALUES ($1,$2) RETURNING id", [tenantId, `mol-${slug}`],
  );
  const moleculeId = m.rows[0].id;
  const b = await pool.query(
    "INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,$2,$3) RETURNING id",
    [tenantId, `Brand-${slug}`, moleculeId],
  );
  const brandId = b.rows[0].id;
  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter)
     VALUES ($1,'Promo',$2,'SUG',24,0) RETURNING id`,
    [tenantId, `promo-${slug}`],
  );
  const objectTypeId = ot.rows[0].id;
  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1,$2,'Std',$3,1,1) RETURNING id`,
    [tenantId, objectTypeId, `std-${slug}`],
  );
  const lifecycleId = lc.rows[0].id;
  await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1,$2,'Draft',$3,1,0,0,0,0)`,
    [tenantId, lifecycleId, `draft-${slug}`],
  );
  return { tenantId, userId, moleculeId, brandId, objectTypeId, lifecycleId };
}

async function makeDocument(
  tenantId: number, userId: number, objectTypeId: number, lifecycleId: number,
  brandId: number, moleculeId: number, number: string,
): Promise<number> {
  const doc = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, created_at, updated_at, needs_re_review, expiry_notified_days,
        is_expired, version_number)
     VALUES ($1,$2,$3,$4,'Synthetic Document',
             (SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),
             $5,$6,$7,now(),now(),0,0,0,1)
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, number, userId, brandId, moleculeId],
  );
  return doc.rows[0].id;
}

async function makeClaim(
  tenantId: number, userId: number, claimText: string,
  opts: { status?: string; brandId?: number | null; moleculeId?: number | null; type?: string } = {},
): Promise<number> {
  const c = await pool.query(
    `INSERT INTO claims (tenant_id, claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [tenantId, claimText, opts.type ?? "efficacy", opts.brandId ?? null, opts.moleculeId ?? null,
     opts.status ?? "approved", userId],
  );
  return c.rows[0].id;
}

/** A synthetic scan match. The matching engine's own correctness is covered by
 *  claimScanMatching.test.ts; here the confidence is the independent variable. */
function fakeMatch(claimId: number, confidence: number, overrides: Partial<ClaimPageMatch> = {}): ClaimPageMatch {
  return {
    claim_id: claimId,
    claim_text: "Synthetic claim text.",
    claim_type: "efficacy",
    matched_variation_id: null,
    matched_text: "Synthetic claim text.",
    asset_id: null as unknown as number,
    asset_file_name: "synthetic.pdf",
    page: 1,
    matched_snippet: "…synthetic matched snippet…",
    confidence,
    geometry: { kind: "rect", x: 0.1, y: 0.1, w: 0.2, h: 0.05 },
    regions: [],
    ...overrides,
  };
}

async function isLinked(tenantId: number, documentId: number, claimId: number): Promise<boolean> {
  const r = await pool.query(
    "SELECT 1 FROM document_claims WHERE tenant_id = $1 AND document_id = $2 AND claim_id = $3",
    [tenantId, documentId, claimId],
  );
  return r.rowCount === 1;
}

describe("Automated Claims Linking (Roadmap #26)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);

    const a = await bootstrapTenant("claimsug-a");
    tenantA = a.tenantId; userA = a.userId; moleculeA = a.moleculeId; brandA = a.brandId;
    objectTypeA = a.objectTypeId; lifecycleA = a.lifecycleId;

    const b = await bootstrapTenant("claimsug-b");
    tenantB = b.tenantId; userB = b.userId;
    docB = await makeDocument(b.tenantId, b.userId, b.objectTypeId, b.lifecycleId,
      b.brandId, b.moleculeId, "SUG-B-1");
  });

  beforeEach(async () => {
    // A fresh document per test keeps the UNIQUE (document_id, claim_id) key
    // from carrying state between cases.
    docA = await makeDocument(tenantA, userA, objectTypeA, lifecycleA, brandA, moleculeA,
      `SUG-A-${Math.random().toString(36).slice(2, 8)}`);
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  // -------------------------------------------------------------------------
  // The auto-accept threshold
  // -------------------------------------------------------------------------
  describe("auto-accept threshold", () => {
    it("is meaningfully above the suggestion floor", () => {
      // Guards the property the whole design rests on: the band between
      // "worth a human's attention" and "link it without asking" must be wide.
      assert.ok(
        AUTO_ACCEPT_MIN_CONFIDENCE > DEFAULT_MIN_CONFIDENCE + 0.5,
        `auto-accept (${AUTO_ACCEPT_MIN_CONFIDENCE}) must sit far above the suggestion floor (${DEFAULT_MIN_CONFIDENCE})`,
      );
      assert.ok(AUTO_ACCEPT_MIN_CONFIDENCE <= 1);
    });

    it("fires AT the threshold", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim at the threshold.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, AUTO_ACCEPT_MIN_CONFIDENCE)]);

      const accepted = await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(accepted.length, 1);
      assert.equal(accepted[0].claim_id, claimId);
      assert.equal(accepted[0].auto_accepted, true);
      assert.ok(await isLinked(tenantA, docA, claimId), "the document_claims link must exist");

      const [stored] = await listStoredClaimSuggestions(tdb, docA);
      assert.equal(stored.status, "accepted");
      assert.equal(stored.auto_accepted, true, "auto_accepted must record that no human decided this");
    });

    it("fires ABOVE the threshold", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic verbatim claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 1.0)]);
      const accepted = await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(accepted.length, 1);
      assert.ok(await isLinked(tenantA, docA, claimId));
    });

    it("does NOT fire just below the threshold — that stays a suggestion", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic near-miss claim.", { brandId: brandA });
      // One hundredth below. The boundary is the whole point of the number.
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, AUTO_ACCEPT_MIN_CONFIDENCE - 0.01)]);

      const accepted = await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(accepted.length, 0);
      assert.equal(await isLinked(tenantA, docA, claimId), false,
        "a sub-threshold match must never create a link on its own");

      const [stored] = await listStoredClaimSuggestions(tdb, docA);
      assert.equal(stored.status, "suggested");
      assert.equal(stored.auto_accepted, false);
    });

    it("does not auto-accept a mid-band paraphrase", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic paraphrased claim.", { brandId: brandA });
      // 0.6 is the dangerous middle — plenty of shared vocabulary, different claim.
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.6)]);
      assert.equal((await autoAcceptEligibleSuggestions(tdb, docA, userA)).length, 0);
      assert.equal(await isLinked(tenantA, docA, claimId), false);
    });
  });

  // -------------------------------------------------------------------------
  // Explicit accept
  // -------------------------------------------------------------------------
  describe("explicit accept", () => {
    it("links a sub-threshold suggestion only when a human accepts it", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim needing a human.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.55)]);

      await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(await isLinked(tenantA, docA, claimId), false);

      const result = await acceptClaimSuggestion(tdb, docA, claimId, userA);
      assert.equal(result.linked, true);
      assert.equal(result.auto_accepted, false, "a human accept is not an auto-accept");
      assert.ok(await isLinked(tenantA, docA, claimId));

      const [stored] = await listStoredClaimSuggestions(tdb, docA);
      assert.equal(stored.status, "accepted");
      assert.equal(stored.auto_accepted, false);
    });

    it("refuses to accept a claim that is no longer approved", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic claim withdrawn after the scan.", {
        brandId: brandA,
      });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.7)]);

      // Withdrawn between the scan and the accept — the exact race the
      // re-check at accept time exists for.
      await pool.query("UPDATE claims SET approval_status = 'withdrawn' WHERE id = $1", [claimId]);

      await assert.rejects(
        () => acceptClaimSuggestion(tdb, docA, claimId, userA),
        (err: unknown) => err instanceof ClaimSuggestionError && err.message === "claim_not_approved",
      );
      assert.equal(await isLinked(tenantA, docA, claimId), false);
    });

    it("does not auto-accept a claim withdrawn after the scan, and does not fail the scan", async () => {
      const tdb = getTenantDb(db, tenantA);
      const good = await makeClaim(tenantA, userA, "Synthetic still-approved claim.", { brandId: brandA });
      const gone = await makeClaim(tenantA, userA, "Synthetic withdrawn claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(good, 1.0), fakeMatch(gone, 1.0)]);
      await pool.query("UPDATE claims SET approval_status = 'withdrawn' WHERE id = $1", [gone]);

      const accepted = await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(accepted.length, 1, "the healthy claim is still auto-accepted");
      assert.equal(accepted[0].claim_id, good);
      assert.equal(await isLinked(tenantA, docA, gone), false);
    });

    it("refuses to accept a dismissed suggestion", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic dismissed claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.6)]);
      await dismissClaimSuggestion(tdb, docA, claimId, userA);

      await assert.rejects(
        () => acceptClaimSuggestion(tdb, docA, claimId, userA),
        (err: unknown) => err instanceof ClaimSuggestionError && err.message === "suggestion_dismissed",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Dismissal must stick across rescans
  // -------------------------------------------------------------------------
  describe("dismissal", () => {
    it("a dismissed suggestion does not resurface on a rescan", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic repeatedly-matching claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.62)]);
      await dismissClaimSuggestion(tdb, docA, claimId, userA);

      // Rescan finds the same claim again, with a different (higher) score.
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.80)]);

      const stored = await listStoredClaimSuggestions(tdb, docA);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].status, "dismissed", "a rescan must not revive a dismissed suggestion");
      assert.equal(stored[0].confidence, 0.62, "nor silently rewrite its evidence");
    });

    it("a dismissed suggestion is never auto-accepted, however strong the rematch", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic strong-but-rejected claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.7)]);
      await dismissClaimSuggestion(tdb, docA, claimId, userA);

      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 1.0)]);
      const accepted = await autoAcceptEligibleSuggestions(tdb, docA, userA);
      assert.equal(accepted.length, 0,
        "a human said no; a later verbatim match must not override that");
      assert.equal(await isLinked(tenantA, docA, claimId), false);
    });

    it("an accepted suggestion is not rewritten by a rescan either", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic accepted claim.", { brandId: brandA });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.66)]);
      await acceptClaimSuggestion(tdb, docA, claimId, userA);

      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.99)]);
      const [stored] = await listStoredClaimSuggestions(tdb, docA);
      assert.equal(stored.status, "accepted");
      assert.equal(stored.confidence, 0.66);
    });

    it("refuses to dismiss an already-accepted suggestion", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic accepted-then-dismissed claim.", {
        brandId: brandA,
      });
      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.6)]);
      await acceptClaimSuggestion(tdb, docA, claimId, userA);
      await assert.rejects(
        () => dismissClaimSuggestion(tdb, docA, claimId, userA),
        (err: unknown) => err instanceof ClaimSuggestionError && err.message === "suggestion_already_accepted",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Scope: only approved claims
  // -------------------------------------------------------------------------
  describe("candidate scope", () => {
    it("considers ONLY approved claims — never draft, under_review or withdrawn", async () => {
      const tdb = getTenantDb(db, tenantA);
      // A dedicated brand so this test's claims are the only ones in scope.
      const b = await pool.query(
        "INSERT INTO brands (tenant_id, name, molecule_id) VALUES ($1,'ScopeBrand',$2) RETURNING id",
        [tenantA, moleculeA],
      );
      const scopeBrand = b.rows[0].id;
      const scopeDoc = await makeDocument(tenantA, userA, objectTypeA, lifecycleA,
        scopeBrand, moleculeA, `SUG-SCOPE-${Math.random().toString(36).slice(2, 8)}`);

      await makeClaim(tenantA, userA, "Synthetic approved claim.", { status: "approved", brandId: scopeBrand });
      await makeClaim(tenantA, userA, "Synthetic draft claim.", { status: "draft", brandId: scopeBrand });
      await makeClaim(tenantA, userA, "Synthetic in-review claim.", { status: "under_review", brandId: scopeBrand });
      await makeClaim(tenantA, userA, "Synthetic withdrawn claim.", { status: "withdrawn", brandId: scopeBrand });

      // The document has no assets, so nothing can match; claims_considered
      // still reports exactly which claims the scanner was willing to test.
      const scan = await scanDocumentForClaimMatches({
        tenantId: tenantA, tdb, documentId: scopeDoc,
        brandId: scopeBrand, moleculeId: moleculeA,
      });
      assert.equal(scan.claims_considered, 1,
        "only the approved claim may ever be a candidate for suggestion");
      assert.equal(scan.matches.length, 0);
    });

    it("does not suggest a claim already linked to the document", async () => {
      const tdb = getTenantDb(db, tenantA);
      const claimId = await makeClaim(tenantA, userA, "Synthetic already-linked claim.", { brandId: brandA });
      await pool.query(
        "INSERT INTO document_claims (tenant_id, document_id, claim_id, added_by) VALUES ($1,$2,$3,$4)",
        [tenantA, docA, claimId, userA],
      );

      await persistClaimSuggestions(tdb, docA, [fakeMatch(claimId, 0.9)]);
      assert.equal((await listStoredClaimSuggestions(tdb, docA)).length, 0,
        "there is nothing to accept for a claim that is already linked");
    });
  });

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------
  describe("tenant isolation", () => {
    it("does not leak suggestions across tenants", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      const claimId = await makeClaim(tenantA, userA, "Tenant A synthetic claim.", { brandId: brandA });
      await persistClaimSuggestions(tdbA, docA, [fakeMatch(claimId, 0.7)]);

      assert.equal((await listStoredClaimSuggestions(tdbA, docA)).length, 1);
      assert.equal((await listStoredClaimSuggestions(tdbB, docA)).length, 0,
        "tenant B must not see tenant A's suggestions even given the document id");
    });

    it("tenant B cannot accept or dismiss tenant A's suggestion", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      const claimId = await makeClaim(tenantA, userA, "Tenant A synthetic claim for cross-accept.", {
        brandId: brandA,
      });
      await persistClaimSuggestions(tdbA, docA, [fakeMatch(claimId, 0.7)]);

      await assert.rejects(
        () => acceptClaimSuggestion(tdbB, docA, claimId, userB),
        (err: unknown) => err instanceof ClaimSuggestionError && err.message === "suggestion_not_found",
      );
      await assert.rejects(
        () => dismissClaimSuggestion(tdbB, docA, claimId, userB),
        (err: unknown) => err instanceof ClaimSuggestionError && err.message === "suggestion_not_found",
      );
      assert.equal(await isLinked(tenantA, docA, claimId), false);
    });

    it("never considers another tenant's claims as candidates", async () => {
      const tdbB = getTenantDb(db, tenantB);
      await makeClaim(tenantA, userA, "Tenant A synthetic approved claim.", { status: "approved" });
      // Tenant B scanning its own document must not see tenant A's global
      // (brand-less) approved claim, which would otherwise be "in scope".
      const scan = await scanDocumentForClaimMatches({
        tenantId: tenantB, tdb: tdbB, documentId: docB, brandId: null, moleculeId: null,
      });
      assert.equal(scan.claims_considered, 0);
    });
  });
});
