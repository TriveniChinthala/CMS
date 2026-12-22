import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  TextAssetConflictError,
  TextAssetValidationError,
  createTextAsset,
  deleteTextAsset,
  getTextAsset,
  listDocumentTextAssetUsages,
  listTextAssetUsages,
  listTextAssets,
  recordTextAssetUsage,
  transitionTextAsset,
  updateTextAsset,
} from "../src/services/textAssets.js";

// ---------------------------------------------------------------------------
// Reusable Text Assets (Roadmap #27) — service-level tests.
//
// All copy in this file is obviously synthetic placeholder marketing text.
// None of it is, or resembles, real pharmaceutical promotional copy.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantA: number; let tenantB: number;
let userA: number; let userB: number;
let docA1: number; let docA2: number; let docB1: number;

async function bootstrap(slug: string): Promise<{
  tenantId: number; userId: number; docs: [number, number];
}> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id;
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, status) VALUES ($1,$2,'x','active') RETURNING id",
    [tenantId, `author@${slug}`],
  );
  const userId = u.rows[0].id;
  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter)
     VALUES ($1,'Promo',$2,'TXA',24,0) RETURNING id`,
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
  const docs: number[] = [];
  for (const n of [1, 2]) {
    const d = await pool.query(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
          created_at, updated_at, needs_re_review, expiry_notified_days, is_expired, version_number)
       VALUES ($1,$2,$3,$4,'Synthetic Document',
               (SELECT id FROM stages WHERE lifecycle_id = $3 ORDER BY order_index ASC LIMIT 1),
               $5,now(),now(),0,0,0,1)
       RETURNING id`,
      [tenantId, objectTypeId, lifecycleId, `${slug.toUpperCase()}-${n}`, userId],
    );
    docs.push(d.rows[0].id);
  }
  return { tenantId, userId, docs: [docs[0], docs[1]] };
}

/** Create an asset and drive it all the way to approved through the real
 *  lifecycle — there is deliberately no shortcut that mints an approved one. */
async function makeApproved(
  tenantId: number, userId: number, name: string, content: string, type = "headline",
): Promise<number> {
  const tdb = getTenantDb(db, tenantId);
  const id = await createTextAsset(tdb, { name, assetType: type, content }, userId);
  await transitionTextAsset(tdb, id, "under_review", userId);
  await transitionTextAsset(tdb, id, "approved", userId);
  return id;
}

describe("Reusable Text Assets (Roadmap #27)", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    const a = await bootstrap("txa-a");
    tenantA = a.tenantId; userA = a.userId; [docA1, docA2] = a.docs;
    const b = await bootstrap("txa-b");
    tenantB = b.tenantId; userB = b.userId; [docB1] = b.docs;
  });

  after(async () => {
    await truncateAllTenants(pool);
    await pool.end();
  });

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  describe("lifecycle", () => {
    it("always creates in draft", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Headline A", assetType: "headline",
        content: "A synthetic placeholder headline.",
      }, userA);
      const asset = await getTextAsset(tdb, id);
      assert.equal(asset!.approval_status, "draft");
      assert.equal(asset!.approved_at, null);
    });

    it("runs draft -> under_review -> approved -> withdrawn", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Copy Block A", assetType: "copy_block",
        content: "A synthetic placeholder copy block for testing.",
      }, userA);

      assert.equal((await transitionTextAsset(tdb, id, "under_review", userA)).approval_status, "under_review");
      const approved = await transitionTextAsset(tdb, id, "approved", userA);
      assert.equal(approved.approval_status, "approved");
      assert.notEqual(approved.approved_at, null);
      assert.equal(approved.approved_by, userA);

      const withdrawn = await transitionTextAsset(tdb, id, "withdrawn", userA, "Synthetic retirement reason.");
      assert.equal(withdrawn.approval_status, "withdrawn");
      assert.equal(withdrawn.withdrawn_reason, "Synthetic retirement reason.");
    });

    it("rejects back to draft from under_review", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Rejected Asset", assetType: "cta",
        content: "A synthetic call to action.",
      }, userA);
      await transitionTextAsset(tdb, id, "under_review", userA);
      assert.equal((await transitionTextAsset(tdb, id, "draft", userA)).approval_status, "draft");
    });

    it("refuses illegal moves", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Illegal Move Asset", assetType: "headline",
        content: "A synthetic headline.",
      }, userA);
      // draft -> approved must go through review.
      await assert.rejects(
        () => transitionTextAsset(tdb, id, "approved", userA),
        (e: unknown) => e instanceof TextAssetConflictError && /Cannot move/.test((e as Error).message),
      );
      // A withdrawn asset is terminal.
      await transitionTextAsset(tdb, id, "under_review", userA);
      await transitionTextAsset(tdb, id, "approved", userA);
      await transitionTextAsset(tdb, id, "withdrawn", userA, "Synthetic reason.");
      await assert.rejects(
        () => transitionTextAsset(tdb, id, "under_review", userA),
        TextAssetConflictError,
      );
    });

    it("requires a reason to withdraw", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Withdraw Reason Asset",
        "A synthetic headline requiring a reason.");
      await assert.rejects(
        () => transitionTextAsset(tdb, id, "withdrawn", userA, "   "),
        (e: unknown) => e instanceof TextAssetValidationError && /reason is required/.test((e as Error).message),
      );
    });

    it("refuses to edit an approved asset", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Immutable Asset", assetType: "headline",
        content: "Original synthetic wording.",
      }, userA);
      // Editable while draft.
      await updateTextAsset(tdb, id, { content: "Revised synthetic wording." });
      assert.equal((await getTextAsset(tdb, id))!.content, "Revised synthetic wording.");

      await transitionTextAsset(tdb, id, "under_review", userA);
      await transitionTextAsset(tdb, id, "approved", userA);
      await assert.rejects(
        () => updateTextAsset(tdb, id, { content: "Post-approval synthetic wording." }),
        (e: unknown) => e instanceof TextAssetConflictError && /Cannot edit/.test((e as Error).message),
      );
      assert.equal((await getTextAsset(tdb, id))!.content, "Revised synthetic wording.");
    });

    it("validates the asset type and rejects empty content", async () => {
      const tdb = getTenantDb(db, tenantA);
      await assert.rejects(
        () => createTextAsset(tdb, {
          name: "Synthetic Bad Type", assetType: "not_a_type", content: "text",
        }, userA),
        (e: unknown) => e instanceof TextAssetValidationError && /asset_type must be one of/.test((e as Error).message),
      );
      await assert.rejects(
        () => createTextAsset(tdb, {
          name: "Synthetic Empty", assetType: "headline", content: "   ",
        }, userA),
        (e: unknown) => e instanceof TextAssetValidationError && /content is required/.test((e as Error).message),
      );
    });

    it("refuses a duplicate name within a tenant but allows it across tenants", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      await createTextAsset(tdbA, {
        name: "Shared Synthetic Name", assetType: "headline", content: "Tenant A synthetic copy.",
      }, userA);
      await assert.rejects(
        () => createTextAsset(tdbA, {
          name: "Shared Synthetic Name", assetType: "headline", content: "Another tenant A synthetic copy.",
        }, userA),
        (e: unknown) => e instanceof TextAssetValidationError && /already exists/.test((e as Error).message),
      );
      // The UNIQUE key is (tenant_id, name), so tenant B is unaffected.
      await createTextAsset(tdbB, {
        name: "Shared Synthetic Name", assetType: "headline", content: "Tenant B synthetic copy.",
      }, userB);
    });
  });

  // -------------------------------------------------------------------------
  // Usage tracking — the point of the feature
  // -------------------------------------------------------------------------
  describe("usage tracking", () => {
    it("writes a ROW PER USE, not an incremented counter, across two documents", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Reused Headline",
        "A synthetic headline used more than once.");

      await recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA1, usageContext: "headline" }, userA);
      await recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA2, usageContext: "headline" }, userA);

      const usages = await listTextAssetUsages(tdb, id);
      assert.equal(usages.length, 2, "two uses must be two rows");
      assert.deepEqual(
        new Set(usages.map((u) => u.document_id)),
        new Set([docA1, docA2]),
      );

      const asset = await getTextAsset(tdb, id);
      assert.equal(asset!.usage_count, 2);
      assert.equal(asset!.document_count, 2);
    });

    it("records the SAME document twice as two rows — it is not idempotent", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Twice-In-One-Doc Headline",
        "A synthetic headline used twice in one piece.");

      // The DAM's asset_usage would collapse these into one row. This table
      // deliberately does not: a headline really can appear twice in a layout,
      // and the number the feature exists to produce is a count of USES.
      await recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA1, usageContext: "headline" }, userA);
      await recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA1, usageContext: "subheadline" }, userA);

      const usages = await listTextAssetUsages(tdb, id);
      assert.equal(usages.length, 2);
      const asset = await getTextAsset(tdb, id);
      assert.equal(asset!.usage_count, 2, "two uses");
      assert.equal(asset!.document_count, 1, "...in one document");
      assert.deepEqual(
        new Set(usages.map((u) => u.usage_context)),
        new Set(["headline", "subheadline"]),
      );
    });

    it("records who used it and where", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Attributed Headline",
        "A synthetic headline with attribution.");
      const usage = await recordTextAssetUsage(
        tdb, { textAssetId: id, documentId: docA1, usageContext: "body_text" }, userA,
      );
      assert.equal(usage.used_by, userA);
      assert.equal(usage.document_id, docA1);
      assert.equal(usage.usage_context, "body_text");
      assert.ok(usage.used_at);
    });

    it("exposes the document-side view of which snippets a document uses", async () => {
      const tdb = getTenantDb(db, tenantA);
      const a = await makeApproved(tenantA, userA, "Synthetic Doc-View Headline",
        "A synthetic headline.", "headline");
      const b = await makeApproved(tenantA, userA, "Synthetic Doc-View Boilerplate",
        "A synthetic boilerplate block.", "boilerplate");
      await recordTextAssetUsage(tdb, { textAssetId: a, documentId: docA2 }, userA);
      await recordTextAssetUsage(tdb, { textAssetId: b, documentId: docA2 }, userA);

      const rows = await listDocumentTextAssetUsages(tdb, docA2);
      const names = new Set(rows.map((r) => r.name));
      assert.ok(names.has("Synthetic Doc-View Headline"));
      assert.ok(names.has("Synthetic Doc-View Boilerplate"));
    });

    it("refuses to use an asset that is not approved", async () => {
      const tdb = getTenantDb(db, tenantA);
      const draftId = await createTextAsset(tdb, {
        name: "Synthetic Unapproved Headline", assetType: "headline",
        content: "A synthetic headline that never cleared review.",
      }, userA);

      await assert.rejects(
        () => recordTextAssetUsage(tdb, { textAssetId: draftId, documentId: docA1 }, userA),
        (e: unknown) =>
          e instanceof TextAssetConflictError && /Only approved text assets/.test((e as Error).message),
      );
      assert.equal((await listTextAssetUsages(tdb, draftId)).length, 0);
    });

    it("refuses to use a withdrawn asset", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Retired Headline",
        "A synthetic headline later retired.");
      await transitionTextAsset(tdb, id, "withdrawn", userA, "Synthetic retirement reason.");
      await assert.rejects(
        () => recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA1 }, userA),
        TextAssetConflictError,
      );
    });

    it("keeps usage history when the asset is withdrawn, and blocks deletion", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Used-Then-Retired Headline",
        "A synthetic headline used and then retired.");
      await recordTextAssetUsage(tdb, { textAssetId: id, documentId: docA1 }, userA);
      await transitionTextAsset(tdb, id, "withdrawn", userA, "Synthetic reason.");

      // Withdrawing must not erase where it was used.
      assert.equal((await listTextAssetUsages(tdb, id)).length, 1);

      // ...and it cannot be deleted out from under that record.
      await assert.rejects(
        () => deleteTextAsset(tdb, id),
        (e: unknown) => e instanceof TextAssetConflictError && /cannot be deleted/.test((e as Error).message),
      );
      assert.notEqual(await getTextAsset(tdb, id), undefined);
    });

    it("allows deleting an unused asset", async () => {
      const tdb = getTenantDb(db, tenantA);
      const id = await createTextAsset(tdb, {
        name: "Synthetic Never-Used Asset", assetType: "headline",
        content: "A synthetic headline nobody used.",
      }, userA);
      await deleteTextAsset(tdb, id);
      assert.equal(await getTextAsset(tdb, id), undefined);
    });
  });

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------
  describe("tenant isolation", () => {
    it("does not list another tenant's text assets", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      await createTextAsset(tdbB, {
        name: "Tenant B Only Synthetic Headline", assetType: "headline",
        content: "Tenant B synthetic copy.",
      }, userB);

      const aNames = new Set((await listTextAssets(tdbA)).map((t) => t.name));
      assert.equal(aNames.has("Tenant B Only Synthetic Headline"), false);
      const bNames = new Set((await listTextAssets(tdbB)).map((t) => t.name));
      assert.ok(bNames.has("Tenant B Only Synthetic Headline"));
    });

    it("does not let one tenant read, transition or use another's asset", async () => {
      const tdbB = getTenantDb(db, tenantB);
      const id = await makeApproved(tenantA, userA, "Tenant A Cross-Access Headline",
        "Tenant A synthetic copy.");

      assert.equal(await getTextAsset(tdbB, id), undefined);
      await assert.rejects(
        () => transitionTextAsset(tdbB, id, "withdrawn", userB, "Synthetic reason."),
        (e: unknown) => e instanceof TextAssetValidationError && /not found/.test((e as Error).message),
      );
      await assert.rejects(
        () => recordTextAssetUsage(tdbB, { textAssetId: id, documentId: docB1 }, userB),
        (e: unknown) => e instanceof TextAssetValidationError && /not found/.test((e as Error).message),
      );
    });

    it("does not let a usage point at another tenant's document", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const id = await makeApproved(tenantA, userA, "Synthetic Cross-Doc Headline",
        "Tenant A synthetic copy for a cross-tenant document test.");
      // docB1 belongs to tenant B — the document lookup is tenant-scoped.
      await assert.rejects(
        () => recordTextAssetUsage(tdbA, { textAssetId: id, documentId: docB1 }, userA),
        (e: unknown) => e instanceof TextAssetValidationError && /Document not found/.test((e as Error).message),
      );
    });

    it("does not leak usage rows across tenants", async () => {
      const tdbA = getTenantDb(db, tenantA);
      const tdbB = getTenantDb(db, tenantB);
      const id = await makeApproved(tenantA, userA, "Synthetic Usage-Isolation Headline",
        "Tenant A synthetic copy.");
      await recordTextAssetUsage(tdbA, { textAssetId: id, documentId: docA1 }, userA);

      assert.equal((await listTextAssetUsages(tdbA, id)).length, 1);
      assert.equal((await listTextAssetUsages(tdbB, id)).length, 0);
    });
  });
});
