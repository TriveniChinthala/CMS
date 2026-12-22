import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { performTransition, type SigningContext } from "../src/services/document.js";
import {
  revokeApprovalCode,
  runApprovalCodeExpiry,
  searchApprovalCodes,
  getApprovalCodeDetail,
  ApprovalCodeValidationError,
} from "../src/services/approvalCodeRegistry.js";

const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  stageReview: number;
  stageApproved: number;
  userAuthor: number;
  userMedical: number;
  userAdmin: number;
  txApprove: number;
  documentId: number;
  brandId: number;
}

async function resetDb(): Promise<void> {
  await truncateAllTenants(pool);
}

async function seedFixture(db: ReturnType<typeof makeDb>): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(db, TENANT_ID);

  const roleAuthor = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Author', 'author', '', 0)",
  )).lastInsertRowid);
  const roleMedical = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Medical', 'medical-reviewer', '', 0)",
  )).lastInsertRowid);
  const roleAdmin = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Admin', 'tenant-admin', '', 0)",
  )).lastInsertRowid);
  const userAuthor = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('a@h.com', 'x', 'Ann', 'active')",
  )).lastInsertRowid);
  const userMedical = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('m@h.com', 'x', 'Dr. Suresh', 'active')",
  )).lastInsertRowid);
  const userAdmin = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('ad@h.com', 'x', 'Ada', 'active')",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAuthor, roleAuthor]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userMedical, roleMedical]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);

  await db.run(
    "INSERT INTO brands (id, tenant_id, name, status, registered_countries) OVERRIDING SYSTEM VALUE VALUES (1, ?, 'Glycomet', 'active', '[]')",
    [TENANT_ID],
  );
  const brandId = 1;

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo', 'promo', 'HET', 24)",
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', 'std', 1, 1)",
    [objectTypeId],
  )).lastInsertRowid);

  const stage = async (name: string, slug: string, order: number, owner: number | null, esign = 0, code = 0) =>
    Number((await tdb.run(
      `INSERT INTO stages
         (lifecycle_id, name, slug, order_index, owner_role_id, requires_esignature, esign_meaning_required, issues_approval_code)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [lifecycleId, name, slug, order, owner, esign, code],
    )).lastInsertRowid);
  // Draft sits at order_index 0 so the fixture document, parked on Review,
  // never trips the CMS-79 "leaving the initial stage" asset/claim gate — a
  // separate feature with its own coverage in documentEngine.test.ts.
  await stage("Draft", "draft", 0, roleAuthor);
  const stageReview = await stage("Review", "review", 1, roleMedical);
  const stageApproved = await stage("Approved", "approved", 2, null, 1, 1);

  const txApprove = Number((await tdb.run(
    `INSERT INTO transitions
       (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature)
     VALUES (?, ?, ?, 'Approve', 'forward', NULL, 0, 1)`,
    [lifecycleId, stageReview, stageApproved],
  )).lastInsertRowid);

  await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, 'def', '{TENANT_PREFIX}-{BRAND:3}-{SEQ:4}', 1, 0)",
    [objectTypeId],
  );

  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by, brand_id, target_country)
     VALUES (?, ?, 'HET-2026-0001', 'Glycomet leave-behind', ?, ?, ?, 'IND')`,
    [objectTypeId, lifecycleId, stageReview, userAuthor, brandId],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions
       (document_id, version_number, major_version, minor_version, version_status, change_reason, data_json, created_by)
     VALUES (?, 1, 0, 1, 'draft', 'init', '{}', ?)`,
    [documentId, userAuthor],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);
  await tdb.run("UPDATE object_types SET sequence_counter = 1 WHERE id = ?", [objectTypeId]);

  return {
    objectTypeId, stageReview, stageApproved,
    userAuthor, userMedical, userAdmin, txApprove, documentId, brandId,
  };
}

async function withFixture<T>(
  fn: (ctx: Fixture & { tdb: ReturnType<typeof getTenantDb> }) => Promise<T>,
): Promise<T> {
  await resetDb();
  const db = makeDb(pool);
  const fixture = await seedFixture(db);
  try {
    return await fn({ ...fixture, tdb: getTenantDb(appDb, TENANT_ID) });
  } finally {
    await resetDb();
  }
}

const signing: SigningContext = {
  meaning: "general",
  statementText: "I approve this content.",
  intent: "approve",
};

async function approve(ctx: Fixture): Promise<string> {
  const res = await performTransition(appDb, TENANT_ID, ctx.userMedical, {
    documentId: ctx.documentId, transitionId: ctx.txApprove, signing,
  });
  assert.ok(res.approvalCode);
  return res.approvalCode!;
}

before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

describe("approval code revocation (migration 050)", () => {
  it("revokes an active code and cascades a re-review flag downstream", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);

      // Something downstream: a translation and a citing document.
      const transId = Number((await ctx.tdb.run(
        `INSERT INTO document_translations
           (source_document_id, target_language_code, target_language_label, target_country_code, created_by)
         VALUES (?, 'hi', 'Hindi', 'IND', ?)`,
        [ctx.documentId, ctx.userAuthor],
      )).lastInsertRowid);
      const citingId = Number((await ctx.tdb.run(
        `INSERT INTO documents
           (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by)
         SELECT object_type_id, lifecycle_id, 'HET-2026-0099', 'Citing doc', current_stage_id, created_by
           FROM documents WHERE id = ?`,
        [ctx.documentId],
      )).lastInsertRowid);
      await ctx.tdb.run(
        "INSERT INTO document_references (source_document_id, target_document_id, reference_type) VALUES (?, ?, 'cites')",
        [citingId, ctx.documentId],
      );

      const result = await revokeApprovalCode(
        appDb, TENANT_ID, ctx.userAdmin, code,
        "Substantiation for the primary efficacy claim was retracted by the journal.",
      );
      assert.equal(result.code, code);
      assert.ok(result.flaggedDocumentIds.includes(ctx.documentId));
      assert.ok(result.flaggedDocumentIds.includes(citingId));
      assert.deepEqual(result.flaggedTranslationIds, [transId]);
      // Owner + signer are told.
      assert.ok(result.notifiedUserIds.includes(ctx.userAuthor));
      assert.ok(result.notifiedUserIds.includes(ctx.userMedical));

      const row = await ctx.tdb.get<{
        status: string; revoked_at: string | null; revoked_by: number | null; revocation_reason: string | null;
      }>(
        "SELECT status, revoked_at, revoked_by, revocation_reason FROM approval_codes WHERE code = ?", [code],
      );
      assert.equal(row?.status, "revoked");
      assert.ok(row?.revoked_at);
      assert.equal(row?.revoked_by, ctx.userAdmin);
      assert.match(row?.revocation_reason ?? "", /retracted by the journal/);

      const doc = await ctx.tdb.get<{ needs_re_review: number; re_review_reason: string | null }>(
        "SELECT needs_re_review, re_review_reason FROM documents WHERE id = ?", [ctx.documentId],
      );
      assert.equal(doc?.needs_re_review, 1);
      assert.match(doc?.re_review_reason ?? "", new RegExp(code));

      const trans = await ctx.tdb.get<{ requires_update: boolean; update_reason: string | null }>(
        "SELECT requires_update, update_reason FROM document_translations WHERE id = ?", [transId],
      );
      assert.equal(trans?.requires_update, true);

      const audit = await appDb.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM system_audit_log WHERE action = 'approval_code.revoked' AND entity_label = ?",
        [code],
      );
      assert.ok((audit?.n ?? 0) >= 1);
    });
  });

  it("refuses a short reason, an unknown code, and a double revoke", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);
      await assert.rejects(
        () => revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, code, "nope"),
        (e: Error) => e instanceof ApprovalCodeValidationError && /at least 10 characters/.test(e.message),
      );
      await assert.rejects(
        () => revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, "NO-SUCH-CODE", "A perfectly valid long reason."),
        (e: Error) => e instanceof ApprovalCodeValidationError && /not found/.test(e.message),
      );
      await revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, code, "A perfectly valid long reason.");
      await assert.rejects(
        () => revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, code, "Another perfectly valid long reason."),
        (e: Error) => e instanceof ApprovalCodeValidationError && /is revoked, not active/.test(e.message),
      );
    });
  });

  it("leaves the code itself immutable — only the status columns move", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);
      const before = await ctx.tdb.get<{ code: string; issued_by: number; document_id: number }>(
        "SELECT code, issued_by, document_id FROM approval_codes WHERE code = ?", [code],
      );
      await revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, code, "Regulator instructed withdrawal of this piece.");
      const after = await ctx.tdb.get<{ code: string; issued_by: number; document_id: number }>(
        "SELECT code, issued_by, document_id FROM approval_codes WHERE code = ?", [code],
      );
      assert.deepEqual(after, before);
    });
  });
});

describe("approval code auto-expiry (migration 050)", () => {
  it("flips only past-due ACTIVE codes and is idempotent", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);
      // Approval sets a ~1-year expiry; drag it into the past.
      // expiry_date is otherwise immutable — open the audit guard the same way
      // the existing backfillApprovalCodeExpiry does.
      await appDb.run("UPDATE audit_guard SET enabled = 0 WHERE id = 1");
      await appDb.run(
        "UPDATE approval_codes SET expiry_date = ? WHERE code = ?",
        ["2020-01-01T00:00:00.000Z", code],
      );
      await appDb.run("UPDATE audit_guard SET enabled = 1 WHERE id = 1");

      const n = await runApprovalCodeExpiry(appDb);
      assert.ok(n >= 1);

      const row = await ctx.tdb.get<{ status: string; expired_at: string | null }>(
        "SELECT status, expired_at FROM approval_codes WHERE code = ?", [code],
      );
      assert.equal(row?.status, "expired");
      assert.ok(row?.expired_at);

      // Second run is a no-op for this code (expired_at is already set).
      const again = await runApprovalCodeExpiry(appDb);
      assert.equal(again, 0);
    });
  });

  it("does not touch a code whose expiry is still in the future", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);
      await runApprovalCodeExpiry(appDb);
      const row = await ctx.tdb.get<{ status: string; expired_at: string | null }>(
        "SELECT status, expired_at FROM approval_codes WHERE code = ?", [code],
      );
      assert.equal(row?.status, "active");
      assert.equal(row?.expired_at, null);
    });
  });
});

describe("approval code registry (migration 050)", () => {
  it("returns document / brand / molecule context and honours every filter", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);

      const all = await searchApprovalCodes(ctx.tdb, {});
      assert.equal(all.total, 1);
      const row = all.rows[0];
      assert.equal(row.code, code);
      assert.equal(row.document_number, "HET-2026-0001");
      assert.equal(row.document_title, "Glycomet leave-behind");
      assert.equal(row.brand_name, "Glycomet");
      assert.equal(row.country_code, "IND");
      assert.equal(row.issued_by_name, "Dr. Suresh");
      assert.equal(row.status, "active");

      assert.equal((await searchApprovalCodes(ctx.tdb, { q: "Glycomet" })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { q: code })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { q: "nothing-matches" })).total, 0);
      assert.equal((await searchApprovalCodes(ctx.tdb, { status: "active" })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { status: "revoked" })).total, 0);
      assert.equal((await searchApprovalCodes(ctx.tdb, { brandId: ctx.brandId })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { brandId: 9999 })).total, 0);
      assert.equal((await searchApprovalCodes(ctx.tdb, { countryCode: "IND" })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { countryCode: "USA" })).total, 0);
      assert.equal((await searchApprovalCodes(ctx.tdb, { dateFrom: "2000-01-01" })).total, 1);
      assert.equal((await searchApprovalCodes(ctx.tdb, { dateTo: "2000-01-01" })).total, 0);

      const paged = await searchApprovalCodes(ctx.tdb, { page: 2, pageSize: 10 });
      assert.equal(paged.rows.length, 0);
      assert.equal(paged.total, 1);
    });
  });

  it("reflects revocation and shows signers plus downstream material in detail", async () => {
    await withFixture(async (ctx) => {
      const code = await approve(ctx);
      await ctx.tdb.run(
        `INSERT INTO document_translations
           (source_document_id, target_language_code, target_language_label, target_country_code, created_by)
         VALUES (?, 'hi', 'Hindi', 'IND', ?)`,
        [ctx.documentId, ctx.userAuthor],
      );

      const detail = await getApprovalCodeDetail(ctx.tdb, code);
      assert.ok(detail);
      assert.equal(detail!.code.code, code);
      assert.equal(detail!.signatures.length, 1);
      assert.equal(detail!.signatures[0].signer_name_snapshot, "Dr. Suresh");
      assert.equal(detail!.downstream.translations.length, 1);

      await revokeApprovalCode(appDb, TENANT_ID, ctx.userAdmin, code, "Withdrawn at the regulator's instruction.");
      const after = await getApprovalCodeDetail(ctx.tdb, code);
      assert.equal(after!.code.status, "revoked");
      assert.equal(after!.code.revoked_by_name, "Ada");
      assert.equal(after!.downstream.translations[0].requires_update, true);
      assert.equal((await searchApprovalCodes(ctx.tdb, { status: "revoked" })).total, 1);

      assert.equal(await getApprovalCodeDetail(ctx.tdb, "NO-SUCH-CODE"), null);
    });
  });
});
