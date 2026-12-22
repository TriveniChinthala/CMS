// Roadmap #87 — "Write approval code, brand, country into file XMP/PDF
// metadata on approval."
//
// Every assertion here READS THE METADATA BACK OUT OF THE SAVED BYTES. A test
// that only checked "didn't throw" would pass against a function that wrote
// nothing at all, and the whole point of the feature is what ends up in the
// file after it leaves the system.
//
// Runs against the app pool and the real local storage driver, so the bytes
// are really written to disk and really re-read — not stubbed.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/services/assetStorage.js";
import {
  KEYWORD_PREFIX,
  buildPdfMetadata,
  embedApprovalMetadata,
  resolvePdfPath,
} from "../src/services/embeddedPdfMetadata.js";

let tenantId: number;
let objectTypeId: number;
let lifecycleId: number;
let stageId: number;
let userId: number;
let rid: string;
const writtenPaths: string[] = [];

before(async () => {
  await ensurePgMigrations(pool);
  rid = Math.random().toString(36).slice(2, 10);
  const slug = `pdfmeta-${rid}`;

  const t = await pool.query(
    "INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id",
    [slug, slug],
  );
  tenantId = t.rows[0].id;

  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, name) VALUES ($1, $2, 'x', 'A') RETURNING id",
    [tenantId, `a@${slug}.test`],
  );
  userId = u.rows[0].id;

  const ot = await pool.query(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter)
     VALUES ($1, 'Promo', $2, 'PDM', 24, 0) RETURNING id`,
    [tenantId, `promo-${slug}`],
  );
  objectTypeId = ot.rows[0].id;

  const lc = await pool.query(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active)
     VALUES ($1, $2, 'Std', $3, 1, 1) RETURNING id`,
    [tenantId, objectTypeId, `std-${slug}`],
  );
  lifecycleId = lc.rows[0].id;

  const st = await pool.query(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id,
                         layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
     VALUES ($1, $2, 'Draft', $3, 1, NULL, 0, 0, 0, 0) RETURNING id`,
    [tenantId, lifecycleId, `draft-${slug}`],
  );
  stageId = st.rows[0].id;
});

after(async () => {
  for (const rel of writtenPaths) {
    try { fs.rmSync(path.join(UPLOADS_ROOT, rel), { force: true }); } catch { /* ignore */ }
  }
  const TABLES = [
    "assets", "document_versions", "document_transitions", "documents",
    "stage_permissions", "stages", "lifecycles", "object_types",
    "user_roles", "user_divisions", "users", "roles", "divisions",
    "countries_in_scope", "brands",
  ];
  for (const table of TABLES) {
    await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
  }
  await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]).catch(() => undefined);
  await pool.end().catch(() => undefined);
});

/** A real, minimal, valid PDF on disk at the driver's local path. */
async function writePdfFixture(relPath: string): Promise<void> {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 300]);
  const abs = path.join(UPLOADS_ROOT, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(await pdf.save()));
  writtenPaths.push(relPath);
}

async function readPdfMeta(relPath: string) {
  const bytes = fs.readFileSync(path.join(UPLOADS_ROOT, relPath));
  // updateMetadata:false on the READ too. pdf-lib runs updateInfoDict() during
  // load by default, which overwrites Producer in memory before getProducer()
  // is ever called — so a reader using the default would report pdf-lib's own
  // string no matter what the file on disk actually says.
  const pdf = await PDFDocument.load(bytes, {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  return {
    title: pdf.getTitle(),
    subject: pdf.getSubject(),
    keywords: pdf.getKeywords(),
    producer: pdf.getProducer(),
  };
}

let docSeq = 0;

/** Document + one asset, with the brand / country / mime the caller wants. */
async function makeDocWithAsset(opts: {
  brandName?: string | null;
  countryCode?: string | null;
  countryName?: string | null;
  mimeType?: string;
  fileName?: string;
  /** When false, no file is written — used to force a read failure. */
  createFile?: boolean;
}): Promise<{ documentId: number; relPath: string; documentNumber: string; title: string }> {
  docSeq += 1;
  let brandId: number | null = null;
  if (opts.brandName) {
    const b = await pool.query(
      "INSERT INTO brands (tenant_id, name) VALUES ($1, $2) RETURNING id",
      [tenantId, opts.brandName],
    );
    brandId = b.rows[0].id;
  }
  if (opts.countryCode) {
    await pool.query(
      // DO UPDATE, not DO NOTHING: an earlier case in this file may already
      // have inserted the same code with a NULL name, and DO NOTHING would
      // silently leave it NULL — which made a later assertion fail against
      // the raw code instead of the country name.
      `INSERT INTO countries_in_scope (tenant_id, country_code, country_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, country_code)
       DO UPDATE SET country_name = COALESCE(EXCLUDED.country_name, countries_in_scope.country_name)`,
      [tenantId, opts.countryCode, opts.countryName ?? null],
    );
  }

  const documentNumber = `PDM-${rid}-${docSeq}`;
  const title = `Doc ${docSeq}`;
  const d = await pool.query(
    `INSERT INTO documents
       (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
        created_by, brand_id, target_country, content_type, created_at, updated_at,
        needs_re_review, expiry_notified_days, is_expired, version_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'promotional','2026-01-01 00:00:00','2026-01-01 00:00:00',0,0,0,1)
     RETURNING id`,
    [tenantId, objectTypeId, lifecycleId, documentNumber, title, stageId, userId,
     brandId, opts.countryCode ?? null],
  );
  const documentId = d.rows[0].id as number;

  const fileName = opts.fileName ?? "artwork.pdf";
  const mimeType = opts.mimeType ?? "application/pdf";
  const ext = fileName.split(".").pop();
  const relPath = `${tenantId}/${documentId}/asset-${docSeq}.${ext}`;

  if (opts.createFile !== false && mimeType === "application/pdf") {
    await writePdfFixture(relPath);
  }

  await pool.query(
    `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path,
                         file_size, storage_provider)
     VALUES ($1,$2,$3,$4,$5,1024,'local')`,
    [tenantId, documentId, fileName, mimeType, relPath],
  );

  return { documentId, relPath, documentNumber, title };
}

// ---------------------------------------------------------------------------

describe("buildPdfMetadata", () => {
  it("puts the code, brand and country into subject and keywords", () => {
    const m = buildPdfMetadata({
      approvalCode: "WCK-PROMO-2026-0001",
      brandName: "Empazox",
      country: "India",
      documentNumber: "WCK-2026-0007",
      title: "Visual Aid",
    });
    assert.equal(m.title, "WCK-2026-0007 — Visual Aid");
    assert.match(m.subject, /WCK-PROMO-2026-0001/);
    assert.match(m.subject, /Empazox/);
    assert.match(m.subject, /India/);
    assert.deepEqual(m.keywords, [
      "approval-code:WCK-PROMO-2026-0001",
      "brand:Empazox",
      "country:India",
      "document-number:WCK-2026-0007",
    ]);
  });

  it("writes a placeholder rather than omitting an absent brand or country", () => {
    const m = buildPdfMetadata({
      approvalCode: "C1", brandName: null, country: null,
      documentNumber: "D1", title: "T",
    });
    // Same keyword SHAPE on every approved file, so a consumer can tell
    // "no brand" apart from "an older file that predates this feature".
    assert.ok(m.keywords.some((k) => k.startsWith(KEYWORD_PREFIX.brand)));
    assert.ok(m.keywords.some((k) => k.startsWith(KEYWORD_PREFIX.country)));
    assert.equal(m.keywords.length, 4);
  });
});

describe("resolvePdfPath", () => {
  const base = {
    id: 1, file_name: "a.pdf", mime_type: "application/pdf", file_path: "t/d/a.pdf",
    is_locked: 0, watermarked_file_path: null, converted_pdf_path: null,
    conversion_status: null, storage_provider: "local",
  };

  it("uses the original for an unlocked PDF", () => {
    assert.equal(resolvePdfPath({ ...base }), "t/d/a.pdf");
  });

  it("prefers the WATERMARKED copy once the asset is locked", () => {
    // This is the ordering fix: the watermark pass rewrites the bytes, so the
    // distributed file is the watermarked one and that is what must carry the
    // metadata.
    assert.equal(
      resolvePdfPath({ ...base, is_locked: 1, watermarked_file_path: "t/d/a_watermarked.pdf" }),
      "t/d/a_watermarked.pdf",
    );
  });

  it("prefers the CONVERTED pdf for an Office source", () => {
    assert.equal(
      resolvePdfPath({
        ...base,
        file_name: "a.docx",
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        file_path: "t/d/a.docx",
        conversion_status: "completed",
        converted_pdf_path: "t/d/a_converted.pdf",
      }),
      "t/d/a_converted.pdf",
    );
  });

  it("returns null for a non-PDF with no conversion", () => {
    assert.equal(
      resolvePdfPath({ ...base, file_name: "a.png", mime_type: "image/png", file_path: "t/d/a.png" }),
      null,
    );
  });

  it("returns null for an Office source whose conversion has not finished", () => {
    assert.equal(
      resolvePdfPath({
        ...base, file_name: "a.pptx", mime_type: "application/vnd.ms-powerpoint",
        file_path: "t/d/a.pptx", conversion_status: "pending", converted_pdf_path: null,
      }),
      null,
    );
  });
});

describe("embedApprovalMetadata — the approved PDF carries its own identity", () => {
  it("writes the code, brand and country into the real file", async () => {
    const d = await makeDocWithAsset({
      brandName: "Empazox", countryCode: "IN", countryName: "India",
    });

    const before = await readPdfMeta(d.relPath);
    assert.equal(before.title, undefined, "fixture starts with no title");

    const res = await embedApprovalMetadata(tenantId, d.documentId, "WCK-PROMO-2026-0042");
    assert.deepEqual(res, { written: 1, skipped: 0, failed: 0 });

    // Read the bytes back off disk — this is the assertion that matters.
    const after = await readPdfMeta(d.relPath);
    assert.equal(after.title, `${d.documentNumber} — ${d.title}`);
    assert.match(after.subject!, /WCK-PROMO-2026-0042/);
    assert.match(after.subject!, /Empazox/);
    assert.match(after.subject!, /India/);
    assert.match(after.keywords!, /approval-code:WCK-PROMO-2026-0042/);
    assert.match(after.keywords!, /brand:Empazox/);
    assert.match(after.keywords!, /country:India/);
    assert.equal(after.producer, "Sciagen CMS");
  });

  it("falls back to the country CODE when no country name is configured", async () => {
    const d = await makeDocWithAsset({ brandName: "Brandy", countryCode: "KH" });
    await embedApprovalMetadata(tenantId, d.documentId, "C-KH-1");
    const after = await readPdfMeta(d.relPath);
    assert.match(after.keywords!, /country:KH/);
  });

  it("still produces a valid, openable PDF", async () => {
    const d = await makeDocWithAsset({ brandName: "Valid", countryCode: "IN", countryName: "India" });
    await embedApprovalMetadata(tenantId, d.documentId, "C-VALID-1");
    const bytes = fs.readFileSync(path.join(UPLOADS_ROOT, d.relPath));
    const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
    assert.equal(pdf.getPageCount(), 1, "the page content must survive the rewrite");
  });

  it("is idempotent — running twice leaves the same metadata", async () => {
    const d = await makeDocWithAsset({ brandName: "Twice", countryCode: "IN", countryName: "India" });
    await embedApprovalMetadata(tenantId, d.documentId, "C-TWICE-1");
    const first = await readPdfMeta(d.relPath);
    await embedApprovalMetadata(tenantId, d.documentId, "C-TWICE-1");
    const second = await readPdfMeta(d.relPath);
    assert.equal(second.title, first.title);
    assert.equal(second.subject, first.subject);
    assert.equal(second.keywords, first.keywords);
  });

  it("re-approval overwrites with the NEW code rather than appending", async () => {
    const d = await makeDocWithAsset({ brandName: "Again", countryCode: "IN", countryName: "India" });
    await embedApprovalMetadata(tenantId, d.documentId, "C-OLD-1");
    await embedApprovalMetadata(tenantId, d.documentId, "C-NEW-2");
    const after = await readPdfMeta(d.relPath);
    assert.match(after.keywords!, /approval-code:C-NEW-2/);
    assert.ok(!after.keywords!.includes("C-OLD-1"), "the superseded code must not linger");
  });
});

describe("embedApprovalMetadata — skips and failures are contained", () => {
  it("skips a non-PDF asset cleanly, without throwing and without writing", async () => {
    const d = await makeDocWithAsset({
      brandName: "Imagey", countryCode: "IN", countryName: "India",
      mimeType: "image/png", fileName: "artwork.png",
    });
    const res = await embedApprovalMetadata(tenantId, d.documentId, "C-PNG-1");
    assert.deepEqual(res, { written: 0, skipped: 1, failed: 0 });
    assert.ok(
      !fs.existsSync(path.join(UPLOADS_ROOT, d.relPath)),
      "no file should be created for a skipped asset",
    );
  });

  it("a missing file is reported as failed and does NOT reject", async () => {
    const d = await makeDocWithAsset({
      brandName: "Ghost", countryCode: "IN", countryName: "India", createFile: false,
    });
    // The asset row points at a PDF path with no bytes behind it — the
    // realistic shape of a storage outage.
    const res = await embedApprovalMetadata(tenantId, d.documentId, "C-GHOST-1");
    assert.deepEqual(res, { written: 0, skipped: 0, failed: 1 });
  });

  it("a write failure leaves the underlying approval state untouched", async () => {
    const d = await makeDocWithAsset({
      brandName: "Safe", countryCode: "IN", countryName: "India", createFile: false,
    });
    // Stand in for the committed transition: the document is already approved
    // when the fire-and-forget metadata pass runs.
    await pool.query(
      "UPDATE documents SET approved_at = '2026-05-05 00:00:00' WHERE id = $1",
      [d.documentId],
    );

    const res = await embedApprovalMetadata(tenantId, d.documentId, "C-SAFE-1");
    assert.equal(res.failed, 1);

    const row = await pool.query(
      "SELECT approved_at, current_stage_id FROM documents WHERE id = $1",
      [d.documentId],
    );
    assert.equal(row.rows.length, 1, "the document must still exist");
    assert.ok(row.rows[0].approved_at, "approval must survive a metadata failure");
    assert.equal(Number(row.rows[0].current_stage_id), stageId);
  });

  it("one broken asset does not stop a sibling from being written", async () => {
    const d = await makeDocWithAsset({ brandName: "Mixed", countryCode: "IN", countryName: "India" });
    // Second asset on the SAME document, pointing nowhere.
    await pool.query(
      `INSERT INTO assets (tenant_id, document_id, file_name, mime_type, file_path, file_size, storage_provider)
       VALUES ($1,$2,'broken.pdf','application/pdf',$3,1024,'local')`,
      [tenantId, d.documentId, `${tenantId}/${d.documentId}/missing.pdf`],
    );

    const res = await embedApprovalMetadata(tenantId, d.documentId, "C-MIXED-1");
    assert.equal(res.written, 1);
    assert.equal(res.failed, 1);
    const after = await readPdfMeta(d.relPath);
    assert.match(after.keywords!, /approval-code:C-MIXED-1/);
  });

  it("a document that does not exist resolves with zeroes rather than throwing", async () => {
    const res = await embedApprovalMetadata(tenantId, 99_999_999, "C-NOPE-1");
    assert.deepEqual(res, { written: 0, skipped: 0, failed: 0 });
  });
});

describe("embedApprovalMetadata — no cross-document leakage", () => {
  it("each file gets ITS OWN code, brand and country", async () => {
    const a = await makeDocWithAsset({
      brandName: "AlphaBrand", countryCode: "IN", countryName: "India",
    });
    const b = await makeDocWithAsset({
      brandName: "BetaBrand", countryCode: "KH", countryName: "Cambodia",
    });

    await embedApprovalMetadata(tenantId, a.documentId, "CODE-ALPHA");
    await embedApprovalMetadata(tenantId, b.documentId, "CODE-BETA");

    const metaA = await readPdfMeta(a.relPath);
    const metaB = await readPdfMeta(b.relPath);

    assert.match(metaA.keywords!, /approval-code:CODE-ALPHA/);
    assert.match(metaA.keywords!, /brand:AlphaBrand/);
    assert.match(metaA.keywords!, /country:India/);
    assert.equal(metaA.title, `${a.documentNumber} — ${a.title}`);

    assert.match(metaB.keywords!, /approval-code:CODE-BETA/);
    assert.match(metaB.keywords!, /brand:BetaBrand/);
    assert.match(metaB.keywords!, /country:Cambodia/);
    assert.equal(metaB.title, `${b.documentNumber} — ${b.title}`);

    // The explicit negatives: neither file may contain any of the other's
    // values. This is the assertion the brief asked for by name.
    for (const needle of ["CODE-BETA", "BetaBrand", "Cambodia", b.documentNumber]) {
      assert.ok(!metaA.keywords!.includes(needle), `A must not contain ${needle}`);
      assert.ok(!metaA.subject!.includes(needle), `A subject must not contain ${needle}`);
      assert.ok(!metaA.title!.includes(needle), `A title must not contain ${needle}`);
    }
    for (const needle of ["CODE-ALPHA", "AlphaBrand", "India", a.documentNumber]) {
      assert.ok(!metaB.keywords!.includes(needle), `B must not contain ${needle}`);
      assert.ok(!metaB.subject!.includes(needle), `B subject must not contain ${needle}`);
      assert.ok(!metaB.title!.includes(needle), `B title must not contain ${needle}`);
    }
  });

  it("embedding one document does not touch another document's file", async () => {
    const a = await makeDocWithAsset({ brandName: "Untouched", countryCode: "IN", countryName: "India" });
    const b = await makeDocWithAsset({ brandName: "Target", countryCode: "IN", countryName: "India" });

    const aBefore = fs.readFileSync(path.join(UPLOADS_ROOT, a.relPath));
    await embedApprovalMetadata(tenantId, b.documentId, "CODE-ONLY-B");
    const aAfter = fs.readFileSync(path.join(UPLOADS_ROOT, a.relPath));

    assert.ok(aBefore.equals(aAfter), "the other document's bytes must be byte-identical");
  });
});
