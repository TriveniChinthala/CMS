// ---------------------------------------------------------------------------
// Roadmap #57 — MLR Export / Compliance Report.
//
// Every assertion here reads REAL DATA back out of the produced artefact. A
// test that only checked "didn't throw" would pass against an exporter that
// wrote a header row and nothing else, and the entire value of a compliance
// report is what an auditor finds in it.
//
// The PDF assertions parse the bytes with pdf-lib rather than sniffing the
// magic number, the same way briefDocument.test.ts and
// embeddedPdfMetadata.test.ts already verify PDFs in this suite.
//
// Builds its own tenants rather than truncating, so it coexists with the rest
// of the suite — the shape mlrChecklist.test.ts uses for the same tables.
// ---------------------------------------------------------------------------

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { PDFDocument } from "pdf-lib";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { isOfficeConversionAvailable } from "../src/services/officeConversion.js";
import { updateCheckResult } from "../src/services/mlrChecklist.js";
import {
  MlrExportError,
  buildChecklistCsv,
  buildChecklistHtml,
  buildChecklistPdf,
  buildMlrExportContext,
  escapeHtml,
  renderChecklistCsv,
} from "../src/services/mlrChecklistExport.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 6, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let otherTenantId: number;
let tdb: TenantDb;
let otherTdb: TenantDb;
let reviewerId: number;
let adminId: number;
let outsiderId: number;
let otherTenantUserId: number;
let documentId: number;
const items: Record<string, number> = {};
/** Enough items that the typeset report genuinely runs past one page. */
const BULK_ITEM_COUNT = 90;
const bulkItemIds: number[] = [];

const rid = Math.random().toString(36).slice(2, 8);

before(async () => {
  await ensurePgMigrations(pool);

  const t = await pool.query(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [`mlrx-${rid}`],
  );
  tenantId = t.rows[0].id;
  const t2 = await pool.query(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [`mlrx-b-${rid}`],
  );
  otherTenantId = t2.rows[0].id;
  tdb = getTenantDb(db, tenantId);
  otherTdb = getTenantDb(db, otherTenantId);

  const mkUser = async (tid: number, email: string, name: string) => {
    const r = await pool.query(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,$2,'x',$3,'active') RETURNING id",
      [tid, email, name],
    );
    return r.rows[0].id as number;
  };
  reviewerId = await mkUser(tenantId, `rev@${rid}.test`, "Dr. Rita Reviewer");
  adminId = await mkUser(tenantId, `adm@${rid}.test`, "Ada Admin");
  outsiderId = await mkUser(tenantId, `out@${rid}.test`, "Otto Outsider");
  otherTenantUserId = await mkUser(otherTenantId, `b@${rid}.test`, "Bee");

  // Roles: a tenant-admin (who can read anything) and a plain viewer role with
  // no stage ownership (who cannot).
  const adminRole = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Tenant Admin', ?, '', 1)",
    [`tenant-admin`],
  )).lastInsertRowid);
  const viewerRole = Number((await tdb.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES ('Viewer', 'viewer', '', 0)",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [adminId, adminRole]);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [outsiderId, viewerRole]);

  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES ('Promo Material', ?, 'MXP', 24, 0)",
    [`promo-${rid}`],
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Std', ?, 1, 1)",
    [objectTypeId, `std-${rid}`],
  )).lastInsertRowid);
  const stageId = Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, layout_x, layout_y,
                         requires_assets_before_entry, requires_claims_before_entry)
     VALUES (?, 'Medical Review', ?, 1, 0, 0, 0, 0)`,
    [lifecycleId, `med-${rid}`],
  )).lastInsertRowid);

  const moleculeId = Number((await tdb.run(
    "INSERT INTO molecules (inn_name, status) VALUES ('alphacillin', 'active')",
  )).lastInsertRowid);
  const brandId = Number((await tdb.run(
    "INSERT INTO brands (name, status, molecule_id, registered_countries) VALUES ('Alpha', 'active', ?, '[]')",
    [moleculeId],
  )).lastInsertRowid);
  await tdb.run(
    "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES ('IN', 'India', 1)",
  );
  const taxonomyId = Number((await tdb.run(
    `INSERT INTO content_taxonomy (type_code, type_label, category, display_order, is_active, is_standard)
     VALUES (?, 'Brochure', 'Material', 1, 1, 1)`,
    [`brochure-${rid}`],
  )).lastInsertRowid);

  // Four items, one per review area, so the report's Medical/Legal/Marketing/
  // Regulatory split can be checked end to end. Item text is deliberately
  // synthetic; the hostile one is a MARKUP test, not a medical statement.
  const mkItem = async (
    n: number, area: string, section: string, sub: string, text: string,
  ) => Number((await tdb.run(
    `INSERT INTO mlr_checklist_items
       (item_number, review_area, section, sub_section, checklist_item, needs_ground_truth, validation_type, priority)
     VALUES (?, ?, ?, ?, ?, 0, 'RULE-BASED', 'HIGH')`,
    [n, area, section, sub, text],
  )).lastInsertRowid);

  items.medical = await mkItem(
    9101, "Medical", "Claim Substantiation", "Efficacy",
    "Is every efficacy claim substantiated by a referenced PI section?",
  );
  items.legal = await mkItem(
    9102, "Legal", "Intellectual Property", "Trademarks",
    'Test-only synthetic string: <script>alert("x")</script> & "quoted" <b>markup</b>.',
  );
  items.marketing = await mkItem(
    9103, "Marketing", "Brand Standards", "Logo Usage",
    "Does the piece use the approved brand lockup at the minimum clear space?",
  );
  items.regulatory = await mkItem(
    9104, "Regulatory", "Local Requirements", "Filing",
    "Has the piece been filed with the local regulator where filing is required?",
  );

  for (let i = 0; i < BULK_ITEM_COUNT; i += 1) {
    bulkItemIds.push(await mkItem(
      9200 + i, "Medical", "Bulk Section", "Bulk Sub",
      `Synthetic bulk checklist item ${i + 1} — present only to make the typeset report run past a single page.`,
    ));
  }

  await tdb.run(
    "INSERT INTO mlr_checklist_profiles (subtype_code, checklist_item_ids) VALUES (?, ?)",
    [`brochure-${rid}`, JSON.stringify([
      items.medical, items.legal, items.marketing, items.regulatory, ...bulkItemIds,
    ])],
  );

  documentId = Number((await tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, molecule_id, document_type_id, target_country, content_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN', 'promotional')`,
    [
      objectTypeId, lifecycleId, `MXP-2026-0001`,
      'Alpha detail aid — "spring" campaign & refresh',
      stageId, reviewerId, brandId, moleculeId, taxonomyId,
    ],
  )).lastInsertRowid);

  // Real reviewer determinations: one of each status that matters.
  await updateCheckResult(tdb, documentId, items.medical, {
    status: "pass", checkedBy: reviewerId, notes: "PI section 5.1 cited on page 2.",
  });
  await updateCheckResult(tdb, documentId, items.legal, {
    status: "fail", checkedBy: reviewerId, notes: 'Missing (R) mark next to "Alpha" on the back cover.',
  });
  await updateCheckResult(tdb, documentId, items.marketing, {
    status: "waived", checkedBy: reviewerId, notes: "Waived for this reprint.",
  });
  // items.regulatory is deliberately LEFT UNTOUCHED — an unchecked item is a
  // finding and must appear in the export.
});

after(async () => {
  // Deliberately no tenant delete. `roles.tenant_id` has no ON DELETE CASCADE,
  // so a DELETE here fails on its own fixture; and this suite creates its own
  // randomly-named tenants precisely so it does not have to TRUNCATE, which
  // would destroy whatever another suite in the same run is holding. The rows
  // are inert and the next suite that truncates clears them. Same shape as
  // mlrChecklist.test.ts, which owns the same tables.
  await pool.end();
});

// ---------------------------------------------------------------------------

describe("mlrChecklistExport — CSV", () => {
  it("writes one row per applicable item, with the reviewers' real determinations", async () => {
    const { filename, csv } = await buildChecklistCsv(tdb, documentId, reviewerId);
    assert.equal(filename, "mlr-checklist-MXP-2026-0001.csv");

    const lines = csv.split("\n");
    assert.match(lines[0]!, /^document_number,item_number,review_area,section,sub_section,checklist_item,/);
    // Header + every applicable item, including the never-checked one.
    assert.equal(lines.length, 1 + 4 + BULK_ITEM_COUNT);

    // Real item text, not a placeholder or an id.
    assert.ok(
      csv.includes("Is every efficacy claim substantiated by a referenced PI section?"),
      "the checklist item's own text must be in the CSV",
    );
    assert.ok(csv.includes("Claim Substantiation"), "the section must be in the CSV");
    assert.ok(csv.includes("Efficacy"), "the sub-section must be in the CSV");
    // The reviewer by NAME, resolved, not checked_by = 7.
    assert.ok(csv.includes("Dr. Rita Reviewer"), "the reviewer's name, not their id");
    assert.ok(!csv.includes(`,${reviewerId},`), "no bare user id standing in for a reviewer");
  });

  it("carries every status, including the items nobody checked", async () => {
    const { csv } = await buildChecklistCsv(tdb, documentId, reviewerId);
    const rowFor = (n: number) => csv.split("\n").find((l) => l.startsWith(`MXP-2026-0001,${n},`))!;

    assert.ok(rowFor(9101).includes("Pass"));
    assert.ok(rowFor(9102).includes("Fail"));
    assert.ok(rowFor(9103).includes("Waived"));
    // The finding: an item nobody has looked at is PRESENT and says so.
    const untouched = rowFor(9104);
    assert.ok(untouched, "an unchecked item must still have a row");
    assert.ok(untouched.includes("Not checked"));
    assert.ok(untouched.includes("Has the piece been filed with the local regulator"));
  });

  it("carries the reviewers' notes verbatim, quoting only what needs quoting", async () => {
    const { csv } = await buildChecklistCsv(tdb, documentId, reviewerId);
    assert.ok(csv.includes("PI section 5.1 cited on page 2."));
    // A note containing a double quote is escaped by doubling, RFC-4180 style.
    assert.ok(csv.includes('"Missing (R) mark next to ""Alpha"" on the back cover."'));
    // And a value with no comma/quote/newline is NOT quoted.
    assert.ok(csv.includes(",Medical,"), "plain values should be unquoted");
  });

  it("keeps an embedded comma or newline inside one field", () => {
    const csv = renderChecklistCsv({
      document: { id: 1, document_number: "D-1", title: "T", content_type: null, target_country: null },
      brandName: null, countryName: null, objectTypeName: null, documentTypeLabel: null, stageName: null,
      summary: { total_applicable: 0, checked: 0, passed: 0, failed: 0, na: 0, waived: 0, not_checked: 0, by_area: {} },
      generatedAt: new Date(),
      entries: [{
        id: 1, item_number: 1, review_area: "Medical", section: "S,ec", sub_section: "sub",
        checklist_item: "line one\nline two", needs_ground_truth: 0, ground_truth_category: null,
        validation_type: "RULE-BASED", priority: "HIGH", is_active: 1,
        result: {
          checklist_item_id: 1, status: "pass", checked_by: null, checked_by_name: null,
          checked_at: null, notes: null, evidence: null, ai_suggestion: null,
        },
      }],
    });
    assert.ok(csv.includes('"S,ec"'));
    assert.ok(csv.includes('"line one\nline two"'));
  });
});

// ---------------------------------------------------------------------------

describe("mlrChecklistExport — formatted report", () => {
  it("renders a standalone, self-contained document", async () => {
    const { filename, html } = await buildChecklistHtml(tdb, documentId, reviewerId);
    assert.equal(filename, "mlr-checklist-MXP-2026-0001.html");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /<\/html>\s*$/);
    assert.match(html, /<style>/);
    assert.ok(!/<link\b/i.test(html), "no external stylesheet");
    assert.ok(!/<script\b/i.test(html), "no script tags of its own");
    assert.ok(!/src=["']https?:/i.test(html), "no remote resources");
  });

  it("groups by the checklist's own four review areas", async () => {
    const { html } = await buildChecklistHtml(tdb, documentId, reviewerId);
    for (const area of ["Medical", "Legal", "Marketing", "Regulatory"]) {
      assert.ok(html.includes(`>${area} review<`), `missing review-area heading: ${area}`);
    }
    // In the checklist's own order, not whatever order Postgres returned.
    const at = (s: string) => html.indexOf(`>${s} review<`);
    assert.ok(at("Medical") < at("Legal"));
    assert.ok(at("Legal") < at("Marketing"));
    assert.ok(at("Marketing") < at("Regulatory"));
    // And the sections within an area.
    assert.ok(html.includes(">Claim Substantiation<"));
    assert.ok(html.includes(">Intellectual Property<"));
  });

  it("resolves every id to the thing it names", async () => {
    const { html } = await buildChecklistHtml(tdb, documentId, reviewerId);
    assert.match(html, /MXP-2026-0001/, "the document number");
    assert.match(html, /Alpha/, "the brand name, not brand_id");
    assert.match(html, /Brochure/, "the content subtype label, not document_type_id");
    assert.match(html, /India \(IN\)/, "the country name, not just the code");
    assert.match(html, /Medical Review/, "the stage name, not current_stage_id");
    assert.match(html, /Dr\. Rita Reviewer/, "the reviewer's name, not checked_by");
  });

  it("prints each reviewer's determination and note against its own item", async () => {
    const { html } = await buildChecklistHtml(tdb, documentId, reviewerId);
    assert.ok(html.includes("Is every efficacy claim substantiated by a referenced PI section?"));
    assert.ok(html.includes("PI section 5.1 cited on page 2."));
    assert.ok(html.includes(">Pass<"));
    assert.ok(html.includes(">Fail<"));
    assert.ok(html.includes(">Waived<"));
    assert.ok(html.includes(">Not checked<"), "an unchecked item is a finding and is printed");
  });

  it("carries a summary that agrees with the rows it prints", async () => {
    const ctx = await buildMlrExportContext(tdb, documentId, reviewerId);
    assert.equal(ctx.summary.total_applicable, 4 + BULK_ITEM_COUNT);
    assert.equal(ctx.summary.passed, 1);
    assert.equal(ctx.summary.failed, 1);
    assert.equal(ctx.summary.waived, 1);
    assert.equal(ctx.summary.not_checked, 1 + BULK_ITEM_COUNT);
    assert.equal(ctx.entries.length, ctx.summary.total_applicable);
  });

  it("escapes markup in admin-authored item text and reviewer notes", async () => {
    const { html } = await buildChecklistHtml(tdb, documentId, reviewerId);
    assert.ok(!html.includes("<script>alert"), "item text must not become a live script tag");
    assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
    assert.match(html, /&lt;b&gt;markup&lt;\/b&gt;/);
    // The document title carries a quote and an ampersand too.
    assert.match(html, /&quot;spring&quot; campaign &amp; refresh/);
  });

  it("escapes the five characters that matter, and nothing else", () => {
    assert.equal(escapeHtml(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
    assert.equal(escapeHtml("plain text"), "plain text");
    assert.equal(escapeHtml(null), "");
    assert.equal(escapeHtml(7), "7");
  });
});

// ---------------------------------------------------------------------------

describe("mlrChecklistExport — PDF", () => {
  it("produces a real, parseable, multi-page PDF through the soffice pipeline", async (t) => {
    if (!isOfficeConversionAvailable()) {
      t.skip("LibreOffice not installed in this environment");
      return;
    }

    const { filename, pdf } = await buildChecklistPdf(tdb, documentId, reviewerId);
    assert.equal(filename, "mlr-checklist-MXP-2026-0001.pdf");

    // Magic bytes — necessary, nowhere near sufficient.
    assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.ok(pdf.length > 1000, `suspiciously small PDF: ${pdf.length} bytes`);

    // Actually parse it: a file that merely starts with %PDF- proves nothing.
    const parsed = await PDFDocument.load(pdf);
    // 94 items cannot fit on one page; a one-page result would mean the
    // renderer silently dropped the body.
    assert.ok(
      parsed.getPageCount() > 1,
      `expected the report to flow onto multiple pages, got ${parsed.getPageCount()}`,
    );
    const [page] = parsed.getPages();
    const { width, height } = page!.getSize();
    assert.ok(width > 100 && height > 100, `implausible page size ${width}x${height}`);
    assert.ok(height > width, "the report should typeset portrait");
  });

  it("leaves no temp files behind", async (t) => {
    if (!isOfficeConversionAvailable()) { t.skip("LibreOffice not installed"); return; }
    const os = await import("node:os");
    const fs = await import("node:fs");
    const count = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("mlr-export-")).length;
    const before = count();
    await buildChecklistPdf(tdb, documentId, reviewerId);
    assert.equal(count(), before, "the working directory should be removed on the way out");
  });
});

// ---------------------------------------------------------------------------

describe("mlrChecklistExport — authorization and tenant isolation", () => {
  it("allows the export to someone who can read the document", async () => {
    const { csv } = await buildChecklistCsv(tdb, documentId, reviewerId);
    assert.ok(csv.includes("MXP-2026-0001"));
    const { html } = await buildChecklistHtml(tdb, documentId, adminId);
    assert.match(html, /MXP-2026-0001/);
  });

  it("refuses every format to someone who cannot read the document", async () => {
    const forbidden = (e: unknown) => e instanceof MlrExportError && e.code === "forbidden";
    await assert.rejects(() => buildChecklistCsv(tdb, documentId, outsiderId), forbidden);
    await assert.rejects(() => buildChecklistHtml(tdb, documentId, outsiderId), forbidden);
    await assert.rejects(() => buildChecklistPdf(tdb, documentId, outsiderId), forbidden);
  });

  it("authorizes before it looks at the environment", async () => {
    // The PDF path must report the access failure, never leak that (or whether)
    // LibreOffice is configured on this server to a caller who may not read the
    // document at all.
    await assert.rejects(
      () => buildChecklistPdf(tdb, documentId, outsiderId),
      (e: unknown) => e instanceof MlrExportError && e.code === "forbidden",
    );
  });

  it("does not export another tenant's document", async () => {
    const notFound = (e: unknown) => e instanceof MlrExportError && e.code === "document_not_found";
    await assert.rejects(() => buildChecklistCsv(otherTdb, documentId, otherTenantUserId), notFound);
    await assert.rejects(() => buildChecklistHtml(otherTdb, documentId, otherTenantUserId), notFound);
    await assert.rejects(() => buildChecklistPdf(otherTdb, documentId, otherTenantUserId), notFound);
  });
});
