import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { PDFDocument } from "pdf-lib";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { seedInnovationFixture, makeDocument, type InnovationFixture } from "./helpers/innovationFixture.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { ensureBriefTypeGuidance } from "../src/services/briefTypeGuidance.js";
import { isOfficeConversionAvailable } from "../src/services/officeConversion.js";
import { BriefError, createBrief, updateBrief, type BriefRow } from "../src/services/briefs.js";
import { buildBriefHtml, buildBriefPdf, escapeHtml } from "../src/services/briefDocument.js";

// ---------------------------------------------------------------------------
// Roadmap #60 — the formatted brief document.
//
// The thing under test is that the output is READABLE BY SOMEONE OUTSIDE THIS
// SYSTEM: real claim text rather than ids, sections that reflect what the
// content type actually asked for, and a PDF that is a PDF.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 6, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let fx: InnovationFixture;
let tdb: TenantDb;
let tdbB: TenantDb;
let userB: number;
let coAuthorUserId: number;
let hostileClaimId: number;
let brief: BriefRow;

const AUTHOR = () => fx.users.author;

before(async () => {
  await ensurePgMigrations(pool);
  await truncateAllTenants(pool);
  fx = await seedInnovationFixture(db);
  tdb = getTenantDb(db, fx.tenantId);

  for (const typeId of [fx.contentTypes.brochure, fx.contentTypes.socialMedia]) {
    await tdb.run(
      "INSERT INTO object_type_document_types (object_type_id, document_type_id) VALUES (?, ?)",
      [fx.objectTypeId, typeId],
    );
  }

  coAuthorUserId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES ('doc-coauthor@h.com','x','Cody Coauthor','active')",
  )).lastInsertRowid);
  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [coAuthorUserId, fx.roles.author]);

  // A PI section linked to the fixture's efficacy claim, so the document has a
  // real reference to print rather than an em dash.
  const piDocId = Number((await tdb.run(
    "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IND', '1.0', 'active')",
    [fx.brands.alpha],
  )).lastInsertRowid);
  const piSectionId = Number((await tdb.run(
    "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Clinical Studies', 'Synthetic placeholder section body for tests.', 1)",
    [piDocId],
  )).lastInsertRowid);
  await tdb.run(
    "INSERT INTO claim_pi_sections (claim_id, pi_section_id) VALUES (?, ?)",
    [fx.claims.efficacyAlpha, piSectionId],
  );

  // A claim whose text carries characters that MUST be escaped. Obviously
  // synthetic — it is a markup test, not a medical statement.
  hostileClaimId = Number((await tdb.run(
    `INSERT INTO claims (claim_text, claim_type, brand_id, molecule_id, approval_status, created_by)
     VALUES ('Test-only synthetic string: <script>alert("x")</script> & "quoted" <b>markup</b>.', 'dosage', ?, ?, 'approved', ?)`,
    [fx.brands.alpha, fx.molecules.alpha, fx.users.medical],
  )).lastInsertRowid);

  await ensureBriefTypeGuidance(db);

  brief = await createBrief(tdb, AUTHOR(), {
    brand_id: fx.brands.alpha, country_code: "IND",
    object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    audience: { specialty: "Endocrinology", segment: "Hospital specialists", geography: "Metro cities" },
    key_messages: {
      primary: "Position the product as the once-daily option for this patient group.",
      supporting: ["Reinforce the dosing convenience message.", "Close on the access programme."],
    },
    // Order matters: the document must print them as chosen.
    claim_ids: [fx.claims.safetyAlpha, fx.claims.efficacyAlpha, hostileClaimId],
    creative_direction: "Clean clinical layout.\n\nSecond paragraph: cool palette, one hero chart per spread.",
    specs: { page_count: 4 },
  });

  const b = await pool.query(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (2,'bd-b','bd-b','active') RETURNING id",
  );
  tdbB = getTenantDb(db, b.rows[0].id);
  const ub = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'b@bd.com','x','Bee','active') RETURNING id",
    [b.rows[0].id],
  );
  userB = ub.rows[0].id;
});

after(async () => {
  await truncateAllTenants(pool);
  await pool.end();
});

describe("briefDocument — HTML output", () => {
  it("renders a standalone, self-contained document", async () => {
    const { filename, html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    assert.equal(filename, `brief-${brief.id}.html`);
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /<\/html>\s*$/);
    // Everything inline — no server to fetch from once it has been emailed.
    assert.match(html, /<style>/);
    assert.ok(!/<link\b/i.test(html), "no external stylesheet");
    assert.ok(!/<script\b/i.test(html), "no script tags of its own");
    assert.ok(!/src=["']https?:/i.test(html), "no remote resources");
  });

  it("carries every section the feature asks for", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    for (const heading of [
      "Basics", "Audience", "Key messages", "Approved claims",
      "Creative direction", "Specifications",
    ]) {
      assert.ok(html.includes(`>${heading}<`), `missing section: ${heading}`);
    }
  });

  it("resolves every id to the thing it names", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    assert.match(html, /Alpha/, "the brand name, not brand_id");
    assert.match(html, /Brochure/, "the content subtype label, not document_type_id");
    assert.match(html, /Promo Material/, "the object type name");
    assert.match(html, /IND/, "the country name, not just the code");
    assert.match(html, /Ann Author/, "who prepared it");
  });

  it("prints the actual claim text, in the order the author chose them", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());

    assert.match(html, /Alpha has a well-characterised safety profile\./);
    assert.match(html, /Alpha achieves high clinical cure rates\./);

    // Selected safety-first, so safety must be printed first — not whatever
    // order Postgres returned the rows in.
    const safetyAt = html.indexOf("well-characterised safety profile");
    const efficacyAt = html.indexOf("achieves high clinical cure rates");
    assert.ok(safetyAt > -1 && efficacyAt > -1);
    assert.ok(safetyAt < efficacyAt, "claims should appear in the author's chosen order");

    // Never a bare id standing in for a claim.
    assert.ok(!html.includes(`claim ${fx.claims.efficacyAlpha}`));
    assert.match(html, /Clinical Studies/, "the PI reference should be resolved and shown");
  });

  it("escapes markup in author and claims-library text", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    // The hostile claim's text must appear, escaped, and never as live markup.
    assert.ok(!html.includes("<script>alert"), "claim text must not become a live script tag");
    assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
    assert.match(html, /&lt;b&gt;markup&lt;\/b&gt;/);
    assert.match(html, /&amp; &quot;quoted&quot;/);
  });

  it("escapes the five characters that matter, and nothing else", () => {
    assert.equal(escapeHtml(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
    assert.equal(escapeHtml("plain text"), "plain text");
    assert.equal(escapeHtml(null), "");
    assert.equal(escapeHtml(4), "4");
  });

  it("keeps the paragraph breaks an author typed into creative direction", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    assert.match(html, /<p>Clean clinical layout\.<\/p>/);
    assert.match(html, /<p>Second paragraph: cool palette/);
  });

  it("carries the tenant's own channel guidance and compliance reminders onto the page", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, AUTHOR());
    assert.ok(html.includes(">Guidance for this format<"));
    assert.match(html, /Compliance reminders/);
    // The seeded brochure guidance, so an agency reading the PDF sees the same
    // context the author saw in the wizard.
    assert.match(html, /multi-page piece with a hierarchical message structure/);
  });

  it("omits a section the content type hides instead of printing it empty", async () => {
    // social_media hides supporting_messages and page count.
    const social = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.socialMedia,
      audience: { segment: "Hospital specialists" },
      key_messages: { primary: "One message only.", supporting: ["Should never appear."] },
      claim_ids: [fx.claims.efficacyAlpha],
      creative_direction: "Single striking visual.",
    });

    const { html } = await buildBriefHtml(tdb, social.id, AUTHOR());
    assert.match(html, /One message only\./);
    assert.ok(!html.includes("Should never appear."),
      "a hidden field's value must not reappear in the export");
    assert.ok(!html.includes("No supporting messages."),
      "a hidden field should be omitted, not reported as absent");
    // Audience specialty is optional-but-empty here, so it still shows as a row
    // with an em dash — absent is different from not-asked-for.
    assert.match(html, />Audience</);
  });
});

describe("briefDocument — PDF output", () => {
  it("produces a real PDF through the existing soffice pipeline", async (t) => {
    if (!isOfficeConversionAvailable()) {
      t.skip("LibreOffice not installed in this environment");
      return;
    }

    const { filename, pdf } = await buildBriefPdf(tdb, brief.id, AUTHOR());
    assert.equal(filename, `brief-${brief.id}.pdf`);

    // Magic bytes — necessary but nowhere near sufficient.
    assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.ok(pdf.length > 1000, `suspiciously small PDF: ${pdf.length} bytes`);

    // Actually parse it: a file that merely starts with %PDF- proves nothing.
    const parsed = await PDFDocument.load(pdf);
    assert.ok(parsed.getPageCount() >= 1, "the PDF should have at least one real page");
    const [page] = parsed.getPages();
    const { width, height } = page!.getSize();
    assert.ok(width > 100 && height > 100, `implausible page size ${width}x${height}`);
    assert.ok(height > width, "the brief should typeset portrait");
  });

  it("leaves no temp files behind", async (t) => {
    if (!isOfficeConversionAvailable()) { t.skip("LibreOffice not installed"); return; }
    const os = await import("node:os");
    const fs = await import("node:fs");
    const before = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("brief-pdf-")).length;
    await buildBriefPdf(tdb, brief.id, AUTHOR());
    const after = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("brief-pdf-")).length;
    assert.equal(after, before, "the working directory should be removed on the way out");
  });
});

describe("briefDocument — authorization", () => {
  it("refuses the export to someone who cannot read the brief", async () => {
    await assert.rejects(
      () => buildBriefHtml(tdb, brief.id, coAuthorUserId),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
    await assert.rejects(
      () => buildBriefPdf(tdb, brief.id, coAuthorUserId),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
  });

  it("allows it to a tenant admin", async () => {
    const { html } = await buildBriefHtml(tdb, brief.id, fx.users.admin);
    assert.match(html, /Alpha/);
  });

  it("allows it to whoever can read the document the brief generated", async () => {
    const documentId = await makeDocument(tdb, fx, {
      number: "HET-2026-8001",
      stageId: fx.stages.draft, createdBy: AUTHOR(),
      brandId: fx.brands.alpha, documentTypeId: fx.contentTypes.brochure,
    });
    await tdb.run(
      "UPDATE briefs SET status = 'submitted', submitted_at = NOW(), resulting_document_id = ? WHERE id = ?",
      [documentId, brief.id],
    );

    // coAuthor holds the Author role, which owns the Draft stage.
    const { html } = await buildBriefHtml(tdb, brief.id, coAuthorUserId);
    assert.match(html, /HET-2026-8001/, "the generated document number should be on the brief");

    // The outsider still cannot.
    await assert.rejects(
      () => buildBriefHtml(tdb, brief.id, fx.users.outsider),
      (e: unknown) => e instanceof BriefError && e.code === "brief_forbidden",
    );
  });

  it("does not export another tenant's brief", async () => {
    await assert.rejects(
      () => buildBriefHtml(tdbB, brief.id, userB),
      (e: unknown) => e instanceof BriefError && e.code === "brief_not_found",
    );
    await assert.rejects(
      () => buildBriefPdf(tdbB, brief.id, userB),
      (e: unknown) => e instanceof BriefError && e.code === "brief_not_found",
    );
  });

  it("exports a still-editable draft as well as a submitted brief", async () => {
    const draft = await createBrief(tdb, AUTHOR(), {
      brand_id: fx.brands.alpha, country_code: "IND",
      object_type_id: fx.objectTypeId, document_type_id: fx.contentTypes.brochure,
    });
    await updateBrief(tdb, draft.id, AUTHOR(), { key_messages: { primary: "Work in progress." } });

    const { html } = await buildBriefHtml(tdb, draft.id, AUTHOR());
    assert.match(html, /Work in progress\./);
    assert.match(html, />Draft</, "a draft should say so on the page");
  });
});
