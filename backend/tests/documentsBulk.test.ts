import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import {
  bulkArchive,
  bulkTransition,
  bulkUpdateMetadata,
  BulkUpdateRejectedError,
  parseDocumentIds,
} from "../src/services/documentBulk.js";
import { buildDocumentZip } from "../src/services/documentExport.js";
import {
  createExportJob,
  getExportJob,
  readExportOutput,
  runDocumentZipExportJob,
} from "../src/services/dam/export-engine.js";

// Every bulk test goes through performTransition, which opens its own
// transaction on the APP pool — so these fixtures must be committed, not rolled
// back, exactly as documentEngine.test.ts does it.
const TENANT_ID = 1;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

interface Fixture {
  objectTypeId: number;
  lifecycleId: number;
  stageDraft: number;
  stageReview: number;
  stageSigned: number;
  roleAdmin: number;
  roleSpoc: number;
  userAdmin: number;
  userSpoc: number;
  userOutsider: number;
  brandId: number;
  divisionA: number;
  divisionB: number;
  txReview: number;
  txSigned: number;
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
  const id = async (sql: string, params: unknown[]) =>
    Number((await tdb.run(sql, params)).lastInsertRowid);

  const roleAdmin = await id(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Tenant Admin", "tenant-admin"],
  );
  const roleSpoc = await id(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, '', 0)",
    ["Country SPOC", "country-spoc"],
  );
  const userAdmin = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["admin@h.com", "Admin"],
  );
  const userSpoc = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["spoc@h.com", "Spoc"],
  );
  const userOutsider = await id(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
    ["outsider@h.com", "Outsider"],
  );
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userAdmin, roleAdmin]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userSpoc, roleSpoc]);

  const brandId = await id("INSERT INTO brands (name) VALUES (?)", ["Glycomet"]);
  const divisionA = await id("INSERT INTO divisions (name, slug, status) VALUES (?, ?, 'active')", ["Alpha", "alpha"]);
  const divisionB = await id("INSERT INTO divisions (name, slug, status) VALUES (?, ?, 'active')", ["Beta", "beta"]);

  const objectTypeId = await id(
    "INSERT INTO object_types (name, slug, id_prefix) VALUES (?, ?, ?)",
    ["Promo Material", "promo", "HET"],
  );
  const lifecycleId = await id(
    "INSERT INTO lifecycles (object_type_id, name, slug, is_active) VALUES (?, ?, ?, 1)",
    [objectTypeId, "Default", "default"],
  );
  // Neither destination stage has an owner_role_id, so listTransitionCandidates
  // returns nothing and no assignee is required — keeping these tests about
  // bulk behaviour rather than about per-person assignment.
  const stageDraft = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index, owner_role_id) VALUES (?, 'Draft', 'draft', 0, ?)",
    [lifecycleId, roleSpoc],
  );
  const stageReview = await id(
    "INSERT INTO stages (lifecycle_id, name, slug, order_index) VALUES (?, 'Review', 'review', 1)",
    [lifecycleId],
  );
  const stageSigned = await id(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, requires_esignature)
     VALUES (?, 'Signed Review', 'signed-review', 2, 1)`,
    [lifecycleId],
  );
  const txReview = await id(
    `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id)
     VALUES (?, ?, ?, 'Submit', ?)`,
    [lifecycleId, stageDraft, stageReview, roleSpoc],
  );
  const txSigned = await id(
    `INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, required_role_id)
     VALUES (?, ?, ?, 'Submit for signed review', ?)`,
    [lifecycleId, stageDraft, stageSigned, roleSpoc],
  );

  return {
    objectTypeId, lifecycleId, stageDraft, stageReview, stageSigned,
    roleAdmin, roleSpoc, userAdmin, userSpoc, userOutsider, brandId,
    divisionA, divisionB, txReview, txSigned,
  };
}

let docCounter = 0;
/**
 * Asset files land under the real UPLOADS_ROOT, which the database rollback
 * cannot undo — and `uploads/1` also holds committed seed PDFs, so cleanup
 * removes exactly the files this file wrote and nothing else.
 */
const writtenFiles: string[] = [];
/** Generated export archives, same rationale. */
const exportArtifacts: string[] = [];

/** A promotional document in Draft, optionally with the content-gate rows
 *  (exactly one asset family + one linked claim) that leaving Draft requires. */
async function seedDocument(
  fx: Fixture,
  options: { title?: string; withContent?: boolean; assetBytes?: Buffer; divisionId?: number | null } = {},
): Promise<number> {
  docCounter += 1;
  const tdb = getTenantDb(appDb, TENANT_ID);
  const documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        content_type, brand_id, division_id)
     VALUES (?, ?, ?, ?, ?, ?, 'promotional', ?, ?)`,
    [
      fx.objectTypeId, fx.lifecycleId, `HET-2026-${String(docCounter).padStart(4, "0")}`,
      options.title ?? `Glycomet leave-behind ${docCounter}`, fx.stageDraft, fx.userSpoc,
      fx.brandId, options.divisionId ?? null,
    ],
  )).lastInsertRowid);
  const versionId = Number((await tdb.run(
    `INSERT INTO document_versions (document_id, version_number, data_json, major_version, minor_version, created_by)
     VALUES (?, 1, '{}', 0, 1, ?)`,
    [documentId, fx.userSpoc],
  )).lastInsertRowid);
  await tdb.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [versionId, documentId]);

  if (options.withContent) {
    const relPath = `${TENANT_ID}/${documentId}/leave-behind.pdf`;
    if (options.assetBytes) {
      const abs = path.join(UPLOADS_ROOT, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, options.assetBytes);
      writtenFiles.push(abs);
    }
    await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size, asset_version, is_locked, storage_provider, uploaded_by)
       VALUES (?, 'leave-behind.pdf', 'application/pdf', ?, ?, 1, 0, 'local', ?)`,
      [documentId, relPath, options.assetBytes?.length ?? 1024, fx.userSpoc],
    );
    const claimId = Number((await tdb.run(
      `INSERT INTO claims (claim_text, claim_type, approval_status, version, created_by)
       VALUES (?, 'efficacy', 'approved', 1, ?)`,
      ["Glycomet reduces HbA1c by 1.2% at 24 weeks.", fx.userSpoc],
    )).lastInsertRowid);
    await tdb.run(
      "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
      [documentId, claimId, fx.userSpoc],
    );
  }
  return documentId;
}

/**
 * system_audit_log is append-only (pg-migrations/002) and is NOT cleared by
 * TRUNCATE tenants CASCADE, so rows survive between tests — and document ids
 * restart from 1 each time, which makes target_id alone ambiguous. Watermark
 * the log instead and only look at rows written after this point.
 */
async function auditWatermark(): Promise<number> {
  const row = await appDb.get<{ max: string | null }>("SELECT MAX(id) AS max FROM system_audit_log");
  return Number(row?.max ?? 0);
}

async function auditSince(watermark: number, action: string): Promise<number[]> {
  const rows = await appDb.all<{ target_id: number }>(
    "SELECT target_id FROM system_audit_log WHERE id > ? AND action = ? AND tenant_id = ? ORDER BY target_id",
    [watermark, action, TENANT_ID],
  );
  return rows.map((r) => r.target_id);
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  docCounter = 0;
  const fx = await seedFixture(makeDb(pool));
  try {
    return await fn(fx);
  } finally {
    await resetDb();
  }
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
});

after(async () => {
  await resetDb().catch(() => undefined);
  for (const abs of [...writtenFiles, ...exportArtifacts]) {
    try { fs.rmSync(abs, { force: true }); } catch { /* best effort */ }
    try { fs.rmdirSync(path.dirname(abs)); } catch { /* only if now empty */ }
  }
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("parseDocumentIds", () => {
  it("keeps positive integers, drops junk, and de-duplicates", () => {
    assert.deepEqual(parseDocumentIds([3, "4", 3, 0, -1, "x", null, 4]), [3, 4]);
    assert.deepEqual(parseDocumentIds("nope"), []);
  });
});

describe("bulkTransition", () => {
  it("partially succeeds: transitions what it can and reports each failure", async () => {
    await withFixture(async (fx) => {
      const ready = await seedDocument(fx, { withContent: true });
      const noContent = await seedDocument(fx, { withContent: false });

      const result = await bulkTransition(appDb, TENANT_ID, fx.userSpoc, {
        documentIds: [ready, noContent, 999_999],
        targetStageId: fx.stageReview,
        comment: "bulk submit",
      });

      assert.equal(result.succeeded, 1);
      assert.equal(result.failed, 2);
      assert.deepEqual(result.succeeded_ids, [ready]);

      const byId = Object.fromEntries(result.errors.map((e) => [e.document_id, e]));
      assert.equal(byId[noContent].error, "pre_transition_validation_failed");
      assert.equal(byId[999_999].error, "not_found");

      const tdb = getTenantDb(appDb, TENANT_ID);
      const moved = await tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [ready],
      );
      assert.equal(moved?.current_stage_id, fx.stageReview);
      const stuck = await tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [noContent],
      );
      assert.equal(stuck?.current_stage_id, fx.stageDraft);
    });
  });

  it("writes a real per-document audit row through performTransition", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { withContent: true });
      await bulkTransition(appDb, TENANT_ID, fx.userSpoc, {
        documentIds: [docId],
        targetStageId: fx.stageReview,
      });
      const tdb = getTenantDb(appDb, TENANT_ID);
      const rows = await tdb.all<{ id: number; to_stage_id: number; performed_by: number }>(
        "SELECT id, to_stage_id, performed_by FROM document_transitions WHERE document_id = ?",
        [docId],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].to_stage_id, fx.stageReview);
      assert.equal(rows[0].performed_by, fx.userSpoc);
    });
  });

  it("NEVER transitions into a signature-gated stage without a signature", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { withContent: true });
      const result = await bulkTransition(appDb, TENANT_ID, fx.userSpoc, {
        documentIds: [docId],
        targetStageId: fx.stageSigned,
      });

      assert.equal(result.succeeded, 0);
      assert.equal(result.failed, 1);
      assert.match(result.errors[0].error, /esignature required/i);

      const tdb = getTenantDb(appDb, TENANT_ID);
      // Not moved, no signature fabricated, no approval code issued.
      const doc = await tdb.get<{ current_stage_id: number }>(
        "SELECT current_stage_id FROM documents WHERE id = ?", [docId],
      );
      assert.equal(doc?.current_stage_id, fx.stageDraft);
      const sigs = await tdb.get<{ n: string }>(
        "SELECT COUNT(*) AS n FROM esignatures WHERE document_id = ?", [docId],
      );
      assert.equal(Number(sigs?.n), 0);
      const codes = await tdb.get<{ n: string }>(
        "SELECT COUNT(*) AS n FROM approval_codes WHERE document_id = ?", [docId],
      );
      assert.equal(Number(codes?.n), 0);
    });
  });

  it("refuses a user with no grant on the source stage", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { withContent: true });
      const result = await bulkTransition(appDb, TENANT_ID, fx.userOutsider, {
        documentIds: [docId],
        targetStageId: fx.stageReview,
      });
      assert.equal(result.succeeded, 0);
      // The outsider holds no role at all, so the read gate fires before the
      // transition gate — either way nothing moves.
      assert.ok(["forbidden", "transition_not_available"].includes(result.errors[0].error));
    });
  });

  it("rejects a target stage with no transition from where the document is", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { withContent: true });
      await bulkTransition(appDb, TENANT_ID, fx.userSpoc, {
        documentIds: [docId], targetStageId: fx.stageReview,
      });
      // Now in Review, which has no outgoing transition back to Draft.
      const result = await bulkTransition(appDb, TENANT_ID, fx.userSpoc, {
        documentIds: [docId], targetStageId: fx.stageDraft,
      });
      assert.equal(result.failed, 1);
      assert.equal(result.errors[0].error, "transition_not_available");
    });
  });
});

describe("bulkUpdateMetadata", () => {
  it("rejects any field outside the single-document PATCH allowlist", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx);
      for (const field of ["tenant_id", "lifecycle_id", "current_stage_id", "id", "title", "is_disabled"]) {
        await assert.rejects(
          bulkUpdateMetadata(appDb, TENANT_ID, fx.userAdmin, {
            documentIds: [docId],
            updates: { [field]: 7 },
          }),
          (e: Error) => e instanceof BulkUpdateRejectedError && (e as BulkUpdateRejectedError).fields.includes(field),
        );
      }
      // And nothing was written.
      const tdb = getTenantDb(appDb, TENANT_ID);
      const doc = await tdb.get<{ current_stage_id: number; title: string }>(
        "SELECT current_stage_id, title FROM documents WHERE id = ?", [docId],
      );
      assert.equal(doc?.current_stage_id, fx.stageDraft);
    });
  });

  it("applies an allowed division change per document and audits it", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx, { divisionId: fx.divisionA });
      const b = await seedDocument(fx, { divisionId: null });
      const mark = await auditWatermark();

      const result = await bulkUpdateMetadata(appDb, TENANT_ID, fx.userAdmin, {
        documentIds: [a, b],
        updates: { division_id: fx.divisionB },
      });
      assert.equal(result.succeeded, 2);
      assert.equal(result.failed, 0);

      const tdb = getTenantDb(appDb, TENANT_ID);
      for (const docId of [a, b]) {
        const row = await tdb.get<{ division_id: number }>(
          "SELECT division_id FROM documents WHERE id = ?", [docId],
        );
        assert.equal(row?.division_id, fx.divisionB);
      }
      assert.deepEqual(
        await auditSince(mark, "document.division_change"),
        [a, b].sort((x, y) => x - y),
      );
    });
  });

  it("rejects an inactive or unknown division outright, before touching any row", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { divisionId: fx.divisionA });
      await assert.rejects(
        bulkUpdateMetadata(appDb, TENANT_ID, fx.userAdmin, {
          documentIds: [docId], updates: { division_id: 999_999 },
        }),
        (e: Error) => e instanceof BulkUpdateRejectedError,
      );
      const tdb = getTenantDb(appDb, TENANT_ID);
      const row = await tdb.get<{ division_id: number }>(
        "SELECT division_id FROM documents WHERE id = ?", [docId],
      );
      assert.equal(row?.division_id, fx.divisionA);
    });
  });

  it("refuses a document the caller cannot edit", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, { divisionId: fx.divisionA });
      // The outsider is not the creator, holds no role, and is not an admin.
      const result = await bulkUpdateMetadata(appDb, TENANT_ID, fx.userOutsider, {
        documentIds: [docId], updates: { division_id: fx.divisionB },
      });
      assert.equal(result.succeeded, 0);
      assert.equal(result.errors[0].error, "forbidden");
    });
  });
});

describe("bulkArchive", () => {
  it("soft-disables each document and writes an audit row", async () => {
    await withFixture(async (fx) => {
      const a = await seedDocument(fx);
      const b = await seedDocument(fx);
      const mark = await auditWatermark();
      const result = await bulkArchive(appDb, TENANT_ID, fx.userAdmin, { documentIds: [a, b] });
      assert.equal(result.succeeded, 2);

      const tdb = getTenantDb(appDb, TENANT_ID);
      for (const docId of [a, b]) {
        const row = await tdb.get<{ is_disabled: number }>(
          "SELECT is_disabled FROM documents WHERE id = ?", [docId],
        );
        assert.equal(row?.is_disabled, 1);
      }
      assert.deepEqual(
        await auditSince(mark, "document.disable"),
        [a, b].sort((x, y) => x - y),
      );
    });
  });

  it("BLOCKS a document under an active legal hold, and only that one", async () => {
    await withFixture(async (fx) => {
      const held = await seedDocument(fx);
      const free = await seedDocument(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      const holdId = Number((await tdb.run(
        "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Litigation', 'preserve', 'active', ?)",
        [fx.userAdmin],
      )).lastInsertRowid);
      await tdb.run(
        "INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)",
        [holdId, held],
      );

      const result = await bulkArchive(appDb, TENANT_ID, fx.userAdmin, { documentIds: [held, free] });
      assert.equal(result.succeeded, 1);
      assert.equal(result.failed, 1);
      assert.equal(result.errors[0].document_id, held);
      assert.equal(result.errors[0].error, "legal_hold");
      assert.equal(result.errors[0].status, 423);

      const heldRow = await tdb.get<{ is_disabled: number }>(
        "SELECT is_disabled FROM documents WHERE id = ?", [held],
      );
      assert.equal(heldRow?.is_disabled, 0, "a document under legal hold must stay visible");
      const freeRow = await tdb.get<{ is_disabled: number }>(
        "SELECT is_disabled FROM documents WHERE id = ?", [free],
      );
      assert.equal(freeRow?.is_disabled, 1);
    });
  });

  it("lets a released hold through, and can un-archive", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx);
      const tdb = getTenantDb(appDb, TENANT_ID);
      const holdId = Number((await tdb.run(
        "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('Old matter', 'preserve', 'released', ?)",
        [fx.userAdmin],
      )).lastInsertRowid);
      await tdb.run(
        "INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)",
        [holdId, docId],
      );

      assert.equal((await bulkArchive(appDb, TENANT_ID, fx.userAdmin, { documentIds: [docId] })).succeeded, 1);
      assert.equal(
        (await tdb.get<{ is_disabled: number }>("SELECT is_disabled FROM documents WHERE id = ?", [docId]))?.is_disabled,
        1,
      );
      assert.equal(
        (await bulkArchive(appDb, TENANT_ID, fx.userAdmin, { documentIds: [docId], archive: false })).succeeded,
        1,
      );
      assert.equal(
        (await tdb.get<{ is_disabled: number }>("SELECT is_disabled FROM documents WHERE id = ?", [docId]))?.is_disabled,
        0,
      );
    });
  });
});

describe("buildDocumentZip", () => {
  it("produces a real ZIP with the document's asset and a metadata.csv", async () => {
    await withFixture(async (fx) => {
      const bytes = Buffer.from("%PDF-1.4 fixture leave-behind\n");
      const withAsset = await seedDocument(fx, { withContent: true, assetBytes: bytes, title: "Zipped leave-behind" });
      const withoutAsset = await seedDocument(fx, { title: "No asset here" });

      const result = await buildDocumentZip(appDb, TENANT_ID, [withAsset, withoutAsset, 999_999]);
      assert.equal(result.included, 1);
      // The ZIP is streamed to a file on disk now, never built in memory.
      const buffer = fs.readFileSync(result.zipPath);
      result.cleanup();
      assert.ok(buffer.length > 0);
      assert.equal(result.size, buffer.length);
      // PK\x03\x04 — a genuine ZIP local file header.
      assert.equal(buffer.subarray(0, 2).toString("latin1"), "PK");

      const text = buffer.toString("latin1");
      assert.match(text, /metadata\.csv/);
      // Default naming rule: the document number (Veeva's default).
      assert.match(text, /documents\/HET-2026-0001\.pdf/);
      assert.match(text, /export-summary\.csv/);

      const reasons = Object.fromEntries(result.skipped.map((s) => [s.document_id, s.reason]));
      assert.equal(reasons[withoutAsset], "no_asset");
      assert.equal(reasons[999_999], "not_found");
    });
  });

  it("refuses to ship the clean original of a locked (approved) asset", async () => {
    await withFixture(async (fx) => {
      const docId = await seedDocument(fx, {
        withContent: true,
        assetBytes: Buffer.from("%PDF-1.4 clean original\n"),
      });
      const tdb = getTenantDb(appDb, TENANT_ID);
      // Locked with no watermarked file — the fail-closed case.
      await tdb.run("UPDATE assets SET is_locked = 1 WHERE document_id = ?", [docId]);

      const result = await buildDocumentZip(appDb, TENANT_ID, [docId]);
      assert.equal(result.included, 0);
      assert.deepEqual(result.skipped, [{ document_id: docId, reason: "watermark_pending" }]);
      assert.doesNotMatch(fs.readFileSync(result.zipPath).toString("latin1"), /clean original/);
      result.cleanup();
    });
  });
});

describe("document bulk export job (export_jobs reuse)", () => {
  it("runs end to end: pending -> complete, with retrievable bytes and a skip note", async () => {
    await withFixture(async (fx) => {
      const withAsset = await seedDocument(fx, {
        withContent: true,
        assetBytes: Buffer.from("%PDF-1.4 job runner fixture\n"),
      });
      const withoutAsset = await seedDocument(fx);

      const jobId = await createExportJob(appDb, TENANT_ID, {
        exportType: "document_zip",
        parameters: {
          document_ids: [withAsset, withoutAsset],
          include_assets: true,
          include_metadata_csv: true,
        },
        totalItems: 2,
        requestedBy: fx.userAdmin,
      });
      const queued = await getExportJob(appDb, TENANT_ID, jobId);
      assert.equal(queued?.status, "pending");
      assert.equal(queued?.export_type, "document_zip");

      await runDocumentZipExportJob(appDb, TENANT_ID, jobId);

      const done = await getExportJob(appDb, TENANT_ID, jobId);
      assert.equal(done?.status, "complete", done?.error_message ?? "");
      assert.equal(done?.processed_items, 2);
      assert.equal(done?.mime_type, "application/zip");
      assert.match(done!.output_file_name!, /^documents-export-\d{4}-\d{2}-\d{2}\.zip$/);
      assert.match(done?.note ?? "", /no_asset/);

      const bytes = await readExportOutput(appDb, TENANT_ID, done!);
      assert.ok(bytes.length > 0);
      assert.equal(bytes.subarray(0, 2).toString("latin1"), "PK");
      if (done?.output_file_path) {
        exportArtifacts.push(path.join(UPLOADS_ROOT, done.output_file_path));
      }
    });
  });
});
