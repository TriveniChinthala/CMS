/**
 * SCORM export — Roadmap #80
 *
 * The manifest assertions here deliberately PARSE `imsmanifest.xml` back with a
 * real XML parser and walk the tree, rather than regex-matching the string this
 * repository just produced. A string check would pass just as happily on a
 * manifest that is well-formed and wrong — a dangling `identifierref`, the
 * SCORM 2004 spelling of `scormType`, a `<schemaversion>` of 2004 — which are
 * exactly the defects that turn into "the LMS imported it but the course is
 * empty" weeks later, in somebody else's system, where nobody can debug it.
 *
 * The ZIP is likewise unpacked with yauzl (already a dependency, used by
 * services/documentBulkUpload.ts) and its entries inspected, so "is a real,
 * valid zip" is tested by reading it as one.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import yauzl from "yauzl";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import { localDiskDriver } from "../src/services/storageConfig.js";
import {
  buildScormManifest,
  buildScormPackage,
  buildScormApiJs,
  buildScormLaunchPage,
  scormPackageFileName,
  safeEntryName,
  toXmlId,
  xmlEscape,
  SCORM_VERSION,
  IMSCP_NS,
  ADLCP_NS,
  MANIFEST_ENTRY,
  LAUNCH_ENTRY,
  API_ENTRY,
} from "../src/services/scormExport.js";

const TENANT_A = 1;
const TENANT_B = 2;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db: Db = makeDb(pool);

// ---------------------------------------------------------------------------
// ZIP + XML helpers
// ---------------------------------------------------------------------------

/** Unpack a ZIP buffer into { entryName -> bytes }, proving it is a real ZIP. */
function unzip(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error("no zipfile"));
      const out = new Map<string, Buffer>();
      zip.on("entry", (entry) => {
        if (/\/$/.test(entry.fileName)) { zip.readEntry(); return; }
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e ?? new Error("no stream"));
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => { out.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
          stream.on("error", reject);
        });
      });
      zip.on("end", () => resolve(out));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

// preserveOrder off, attributes kept with an "@_" prefix — the shape the
// assertions below walk.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
});

interface ParsedManifest {
  manifest: {
    "@_identifier": string;
    "@_version": string;
    "@_xmlns": string;
    "@_xmlns:adlcp": string;
    metadata: { schema: string; schemaversion: string; "imsmd:lom"?: unknown };
    organizations: {
      "@_default": string;
      organization: {
        "@_identifier": string;
        title: string;
        item: { "@_identifier": string; "@_identifierref": string; title: string };
      };
    };
    resources: {
      resource: {
        "@_identifier": string;
        "@_type": string;
        "@_adlcp:scormtype": string;
        "@_href": string;
        file: Array<{ "@_href": string }> | { "@_href": string };
      };
    };
  };
}

function parseManifest(xml: string): ParsedManifest {
  const validity = XMLValidator.validate(xml);
  assert.equal(validity, true, `imsmanifest.xml is not well-formed: ${JSON.stringify(validity)}`);
  return parser.parse(xml) as ParsedManifest;
}

function fileHrefs(resource: ParsedManifest["manifest"]["resources"]["resource"]): string[] {
  const f = resource.file;
  return (Array.isArray(f) ? f : [f]).map((x) => x["@_href"]);
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

interface Fixture {
  tdb: TenantDb;
  approvedDocId: number;
  draftDocId: number;
  noAssetDocId: number;
  lockedPendingDocId: number;
  otherTenantDocId: number;
}

async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await truncateAllTenants(pool); return; }
    catch (e) { if (attempt >= 40) throw e; await new Promise((r) => setTimeout(r, 150)); }
  }
}

const PDF_BYTES = Buffer.from(
  // A tiny but genuinely-structured PDF, so the content entry is not a string
  // pretending to be a file.
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
  "utf8",
);

async function seedTenant(tenantId: number, slug: string) {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'active')",
    [tenantId, `Tenant ${slug}`, slug],
  );
  const tdb = getTenantDb(db, tenantId);
  const userId = Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', 'Owner', 'active')",
    [`owner-${slug}@example.com`],
  )).lastInsertRowid);
  const objectTypeId = Number((await tdb.run(
    "INSERT INTO object_types (name, slug, id_prefix, default_expiry_months) VALUES ('Promo Material', ?, ?, 24)",
    [`promo-${slug}`, slug.toUpperCase().slice(0, 4)],
  )).lastInsertRowid);
  const lifecycleId = Number((await tdb.run(
    "INSERT INTO lifecycles (object_type_id, name, slug, version, is_active) VALUES (?, 'Standard MLR', ?, 1, 1)",
    [objectTypeId, `mlr-${slug}`],
  )).lastInsertRowid);
  const draftStage = Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code)
     VALUES (?, 'Draft', 'draft', 0, 0)`,
    [lifecycleId],
  )).lastInsertRowid);
  // issues_approval_code = 1 is what this application means by "final approved
  // state" — see services/crmDistribution.ts's isDocumentEligible.
  const approvedStage = Number((await tdb.run(
    `INSERT INTO stages (lifecycle_id, name, slug, order_index, issues_approval_code)
     VALUES (?, 'Approved', 'approved', 1, 1)`,
    [lifecycleId],
  )).lastInsertRowid);
  const brandId = Number((await tdb.run(
    "INSERT INTO brands (name, status) VALUES (?, 'active')",
    [`Brand ${slug} & Co`],
  )).lastInsertRowid);
  // approval_codes.template_id is NOT NULL — a code always comes from a
  // template in this schema.
  const templateId = Number((await tdb.run(
    `INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default)
     VALUES (?, 'Default', 'APV/{YYYY}/{SEQ}', 1)`,
    [objectTypeId],
  )).lastInsertRowid);
  return { tdb, userId, objectTypeId, lifecycleId, draftStage, approvedStage, brandId, templateId };
}

let seq = 0;

async function seedDocument(
  tenantId: number,
  env: Awaited<ReturnType<typeof seedTenant>>,
  opts: {
    title: string;
    stageId: number;
    approvedAt: string | null;
    withAsset?: boolean;
    isLocked?: boolean;
    watermarked?: boolean;
    fileName?: string;
    approvalCode?: string | null;
  },
): Promise<number> {
  seq += 1;
  const number = `DOC-${tenantId}-${seq}`;
  const docId = Number((await env.tdb.run(
    `INSERT INTO documents
       (object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by,
        brand_id, content_type, created_at, approved_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'promotional', '2026-01-05 09:00:00', ?, ?)`,
    [
      env.objectTypeId, env.lifecycleId, number, opts.title, opts.stageId, env.userId,
      env.brandId, opts.approvedAt, opts.approvedAt ? "2027-01-05" : null,
    ],
  )).lastInsertRowid);

  if (opts.approvalCode) {
    await env.tdb.run(
      `INSERT INTO approval_codes (document_id, template_id, code, issued_at)
       VALUES (?, ?, ?, '2026-02-01 10:00:00')`,
      [docId, env.templateId, opts.approvalCode],
    );
  }

  if (opts.withAsset !== false) {
    const fileName = opts.fileName ?? "approved-leave-behind.pdf";
    const assetId = Number((await env.tdb.run(
      `INSERT INTO assets
         (document_id, file_name, mime_type, file_path, file_size, asset_version,
          storage_provider, is_locked, watermarked_file_path, uploaded_by)
       VALUES (?, ?, 'application/pdf', ?, ?, 1, 'local', ?, ?, ?)`,
      [
        docId, fileName, `${tenantId}/${docId}/original.pdf`, PDF_BYTES.length,
        opts.isLocked ? 1 : 0,
        opts.isLocked && opts.watermarked !== false ? `${tenantId}/${docId}/watermarked.pdf` : null,
        env.userId,
      ],
    )).lastInsertRowid);
    void assetId;
    await localDiskDriver.write(`${tenantId}/${docId}/original.pdf`, PDF_BYTES);
    if (opts.isLocked && opts.watermarked !== false) {
      await localDiskDriver.write(`${tenantId}/${docId}/watermarked.pdf`, PDF_BYTES);
    }
  }
  return docId;
}

// ---------------------------------------------------------------------------
// Pure manifest / helper unit tests
// ---------------------------------------------------------------------------

describe("SCORM manifest", () => {
  const baseInput = {
    identifier: "SCIAGEN-PROMO-2026-0041-7",
    title: "Alpha 10mg — Efficacy Leave-Behind",
    description: "Approved promotional material.",
    version: "1.0",
    keywords: ["Alpha", "Leave-Behind"],
    files: [LAUNCH_ENTRY, API_ENTRY, "content/leave-behind.pdf"],
    launchHref: LAUNCH_ENTRY,
  };

  it("is well-formed XML", () => {
    assert.equal(XMLValidator.validate(buildScormManifest(baseInput)), true);
  });

  it("declares the SCORM 1.2 profile in the required place", () => {
    const m = parseManifest(buildScormManifest(baseInput)).manifest;
    // An LMS importer reads these two to pick a runtime. Getting them wrong is
    // the most common cause of "imported but will not launch".
    assert.equal(m.metadata.schema, "ADL SCORM");
    assert.equal(String(m.metadata.schemaversion), "1.2");
    assert.equal(SCORM_VERSION, "1.2");
  });

  it("binds the IMS CP and ADL CP namespaces correctly", () => {
    const m = parseManifest(buildScormManifest(baseInput)).manifest;
    assert.equal(m["@_xmlns"], IMSCP_NS);
    assert.equal(m["@_xmlns:adlcp"], ADLCP_NS);
    assert.equal(m["@_identifier"], baseInput.identifier);
    assert.ok(m["@_version"], "manifest is missing its version attribute");
  });

  it("points <organizations default> at an organization that exists", () => {
    const m = parseManifest(buildScormManifest(baseInput)).manifest;
    assert.equal(m.organizations["@_default"], m.organizations.organization["@_identifier"]);
    assert.equal(m.organizations.organization.title, baseInput.title);
  });

  it("points the item's identifierref at a resource that exists", () => {
    // A dangling IDREF is what produces "package imported, course is empty".
    const m = parseManifest(buildScormManifest(baseInput)).manifest;
    assert.equal(
      m.organizations.organization.item["@_identifierref"],
      m.resources.resource["@_identifier"],
    );
    assert.equal(m.organizations.organization.item.title, baseInput.title);
    assert.equal(m.organizations.organization.item["@_identifier"] !== "", true);
  });

  it("marks the resource as a SCO using the SCORM 1.2 attribute spelling", () => {
    const xml = buildScormManifest(baseInput);
    const m = parseManifest(xml).manifest;
    assert.equal(m.resources.resource["@_type"], "webcontent");
    assert.equal(m.resources.resource["@_adlcp:scormtype"], "sco");
    // SCORM 2004 spells it `scormType`. Emitting that here produces a package
    // that imports and then silently never records completion.
    assert.ok(!xml.includes("scormType"), "used the SCORM 2004 attribute spelling");
  });

  it("gives the resource an href that is also listed as a file", () => {
    const r = parseManifest(buildScormManifest(baseInput)).manifest.resources.resource;
    assert.equal(r["@_href"], LAUNCH_ENTRY);
    assert.ok(fileHrefs(r).includes(LAUNCH_ENTRY));
  });

  it("lists every packaged file", () => {
    const r = parseManifest(buildScormManifest(baseInput)).manifest.resources.resource;
    assert.deepEqual(fileHrefs(r).sort(), [...baseInput.files].sort());
  });

  it("carries LOM metadata with the title", () => {
    const m = parseManifest(buildScormManifest(baseInput)).manifest;
    assert.ok(m.metadata["imsmd:lom"], "no LOM metadata block");
  });

  it("escapes XML-significant characters in a title", () => {
    // Document titles routinely contain "&" — unescaped, the whole manifest is
    // non-well-formed and the LMS rejects the package with an opaque error.
    const xml = buildScormManifest({
      ...baseInput,
      title: `Alpha & Beta <10mg> "special" 'quoted'`,
    });
    assert.equal(XMLValidator.validate(xml), true);
    const m = parseManifest(xml).manifest;
    assert.equal(m.organizations.organization.title, `Alpha & Beta <10mg> "special" 'quoted'`);
  });

  it("stays well-formed with a Hindi title and no description or keywords", () => {
    const xml = buildScormManifest({
      identifier: "SCIAGEN-X-1",
      title: "दस्तावेज़ — स्वीकृत सामग्री",
      description: null,
      version: null,
      keywords: [],
      files: [LAUNCH_ENTRY],
      launchHref: LAUNCH_ENTRY,
    });
    assert.equal(XMLValidator.validate(xml), true);
    const m = parseManifest(xml).manifest;
    assert.equal(m.organizations.organization.title, "दस्तावेज़ — स्वीकृत सामग्री");
  });
});

describe("SCORM helpers", () => {
  it("escapes every XML-significant character", () => {
    assert.equal(xmlEscape(`&<>"'`), "&amp;&lt;&gt;&quot;&apos;");
    assert.equal(xmlEscape(null), "");
    assert.equal(xmlEscape(undefined), "");
  });

  it("produces identifiers that are legal XML IDs", () => {
    // ID/IDREF may not contain spaces and may not start with a digit.
    for (const raw of ["PROMO 2026 0041", "2026-0041", "a/b\\c", "—"]) {
      const id = toXmlId(raw);
      assert.ok(/^[A-Za-z_][A-Za-z0-9._-]*$/.test(id), `"${raw}" -> "${id}" is not a legal XML ID`);
    }
  });

  it("makes entry names safe and portable", () => {
    assert.equal(safeEntryName("../../etc/passwd"), "passwd");
    assert.equal(safeEntryName("a b:c*d?.pdf"), "a_b_c_d_.pdf");
    assert.equal(safeEntryName("...."), "content");
    assert.equal(safeEntryName(""), "content");
    assert.ok(!safeEntryName("x".repeat(400) + ".pdf").includes("/"));
  });

  it("produces a download filename that cannot inject a header", () => {
    const name = scormPackageFileName(`PROMO"2026\r\nX-Evil: 1`);
    assert.ok(!/["\r\n]/.test(name), `unsafe filename: ${JSON.stringify(name)}`);
    assert.ok(name.endsWith("-scorm12.zip"));
  });

  it("emits a runtime adapter that walks parent and opener for the LMS API", () => {
    const js = buildScormApiJs();
    // SCORM 1.2 specifies both branches; LMS vendors differ about which they
    // use, so skipping one means working on some systems and not others.
    assert.ok(js.includes("win.API"));
    assert.ok(js.includes("opener"));
    for (const fn of ["LMSInitialize", "LMSSetValue", "LMSGetValue", "LMSCommit", "LMSFinish"]) {
      assert.ok(js.includes(fn), `runtime adapter never calls ${fn}`);
    }
    assert.ok(js.includes("cmi.core.lesson_status"));
  });

  it("renders the approval code and expiry on the launch page", () => {
    // Regulatory: approved material carries its approval code wherever shown.
    const html = buildScormLaunchPage({
      title: "Alpha & Co",
      documentNumber: "PROMO-2026-0041",
      approvalCode: "APV/2026/0041",
      expiresAt: "2027-01-05",
      brandName: "Alpha",
      documentType: "Leave-Behind",
      contentHref: "content/x.pdf",
      contentFileName: "x.pdf",
      isPdf: true,
    });
    assert.ok(html.includes("APV/2026/0041"));
    assert.ok(html.includes("2027-01-05"));
    assert.ok(html.includes("PROMO-2026-0041"));
    assert.ok(html.includes("Alpha &amp; Co"), "title was not escaped into the HTML");
    assert.ok(html.includes(`src="${API_ENTRY}"`));
  });

  it("offers a download instead of an iframe for a non-PDF", () => {
    const html = buildScormLaunchPage({
      title: "Deck", documentNumber: "D-1", approvalCode: null, expiresAt: null,
      brandName: null, documentType: null,
      contentHref: "content/deck.pptx", contentFileName: "deck.pptx", isPdf: false,
    });
    assert.ok(html.includes("download"));
    assert.ok(!html.includes("<iframe"));
  });
});

// ---------------------------------------------------------------------------
// End-to-end package build
// ---------------------------------------------------------------------------

describe("SCORM package build", () => {
  let fx: Fixture;
  let envA: Awaited<ReturnType<typeof seedTenant>>;

  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb();
    envA = await seedTenant(TENANT_A, "hetero-scorm");
    const envB = await seedTenant(TENANT_B, "wock-scorm");

    fx = {
      tdb: envA.tdb,
      approvedDocId: await seedDocument(TENANT_A, envA, {
        title: "Alpha 10mg — Efficacy & Safety Leave-Behind",
        stageId: envA.approvedStage,
        approvedAt: "2026-02-01 10:00:00",
        approvalCode: "APV/2026/0041",
      }),
      draftDocId: await seedDocument(TENANT_A, envA, {
        title: "Draft Brochure",
        stageId: envA.draftStage,
        approvedAt: null,
      }),
      noAssetDocId: await seedDocument(TENANT_A, envA, {
        title: "Approved, No Asset",
        stageId: envA.approvedStage,
        approvedAt: "2026-02-01 10:00:00",
        withAsset: false,
      }),
      lockedPendingDocId: await seedDocument(TENANT_A, envA, {
        title: "Approved, Watermark Pending",
        stageId: envA.approvedStage,
        approvedAt: "2026-02-01 10:00:00",
        isLocked: true,
        watermarked: false,
      }),
      otherTenantDocId: await seedDocument(TENANT_B, envB, {
        title: "Other Tenant Approved Doc",
        stageId: envB.approvedStage,
        approvedAt: "2026-02-01 10:00:00",
      }),
    };
  });

  after(async () => {
    await resetDb();
    await pool.end();
  });

  it("produces a real ZIP with the manifest at the archive root", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;

    const entries = await unzip(built.result.buffer);
    // A manifest one directory down is the commonest reason an LMS rejects an
    // otherwise-correct package.
    assert.ok(entries.has(MANIFEST_ENTRY), `no ${MANIFEST_ENTRY} at the archive root`);
    assert.ok(entries.has(LAUNCH_ENTRY));
    assert.ok(entries.has(API_ENTRY));
    assert.ok(entries.has(built.result.contentEntry));
    assert.equal(built.result.contentEntry.startsWith("content/"), true);
  });

  it("packages the actual asset bytes", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const entries = await unzip(built.result.buffer);
    const content = entries.get(built.result.contentEntry)!;
    assert.deepEqual(content, PDF_BYTES);
    assert.ok(content.subarray(0, 5).toString() === "%PDF-");
  });

  it("ships a manifest whose file list matches the ZIP exactly", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;

    const entries = await unzip(built.result.buffer);
    const xml = entries.get(MANIFEST_ENTRY)!.toString("utf8");
    const m = parseManifest(xml).manifest;

    const declared = fileHrefs(m.resources.resource).sort();
    // Everything in the archive except the manifest itself must be declared,
    // and nothing may be declared that is not in the archive.
    const packaged = [...entries.keys()].filter((k) => k !== MANIFEST_ENTRY).sort();
    assert.deepEqual(declared, packaged);
  });

  it("carries the document's real title, brand and approval code through", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;

    const m = parseManifest(built.result.manifestXml).manifest;
    assert.equal(
      m.organizations.organization.title,
      "Alpha 10mg — Efficacy & Safety Leave-Behind",
    );
    const entries = await unzip(built.result.buffer);
    const html = entries.get(LAUNCH_ENTRY)!.toString("utf8");
    assert.ok(html.includes("APV/2026/0041"), "approval code not on the launch page");
    assert.ok(html.includes("Brand hetero-scorm &amp; Co"), "brand not on the launch page");
  });

  it("names the download after the document number", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.ok(built.result.fileName.endsWith("-scorm12.zip"));
    assert.ok(built.result.fileName.startsWith(`DOC-${TENANT_A}-`));
  });

  // -------------------------------------------------------------------------
  // Refusals
  // -------------------------------------------------------------------------

  it("refuses a document that is not approved", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.draftDocId);
    assert.equal(built.ok, false);
    if (built.ok) return;
    assert.equal(built.error, "DOCUMENT_NOT_APPROVED");
  });

  it("refuses an approved document that has been superseded", async () => {
    await envA.tdb.run(
      "UPDATE documents SET superseded_at = '2026-06-01 09:00:00' WHERE id = ?",
      [fx.approvedDocId],
    );
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "DOCUMENT_NOT_APPROVED");
    await envA.tdb.run("UPDATE documents SET superseded_at = NULL WHERE id = ?", [fx.approvedDocId]);
  });

  it("refuses an approved document that has been disabled", async () => {
    await envA.tdb.run("UPDATE documents SET is_disabled = 1 WHERE id = ?", [fx.approvedDocId]);
    const built = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "DOCUMENT_NOT_APPROVED");
    await envA.tdb.run("UPDATE documents SET is_disabled = 0 WHERE id = ?", [fx.approvedDocId]);
  });

  it("refuses an approved document with no asset", async () => {
    const built = await buildScormPackage(db, TENANT_A, fx.noAssetDocId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "NO_ASSET");
  });

  it("fails closed when an approved asset's watermark is still pending", async () => {
    // The rule that matters most here: a locked asset ships its watermarked
    // file or NOTHING. A SCORM package must never become a route to the clean
    // bytes of approved material.
    const built = await buildScormPackage(db, TENANT_A, fx.lockedPendingDocId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "WATERMARK_PENDING");
  });

  it("ships the WATERMARKED file, not the original, for a locked asset", async () => {
    const docId = await seedDocument(TENANT_A, envA, {
      title: "Approved and Watermarked",
      stageId: envA.approvedStage,
      approvedAt: "2026-02-01 10:00:00",
      isLocked: true,
      watermarked: true,
      fileName: "locked-original.pdf",
    });
    const marked = Buffer.from("%PDF-1.4 WATERMARKED\n%%EOF\n", "utf8");
    await localDiskDriver.write(`${TENANT_A}/${docId}/watermarked.pdf`, marked);

    const built = await buildScormPackage(db, TENANT_A, docId);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const entries = await unzip(built.result.buffer);
    assert.deepEqual(entries.get(built.result.contentEntry), marked);
    assert.notDeepEqual(entries.get(built.result.contentEntry), PDF_BYTES);
  });

  it("reports a missing file on disk rather than throwing", async () => {
    const docId = await seedDocument(TENANT_A, envA, {
      title: "Approved, File Gone",
      stageId: envA.approvedStage,
      approvedAt: "2026-02-01 10:00:00",
    });
    await localDiskDriver.delete(`${TENANT_A}/${docId}/original.pdf`);
    const built = await buildScormPackage(db, TENANT_A, docId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "FILE_MISSING");
  });

  it("returns not_found for an id that does not exist", async () => {
    const built = await buildScormPackage(db, TENANT_A, 999_999);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "not_found");
  });

  // -------------------------------------------------------------------------
  // Tenant isolation
  // -------------------------------------------------------------------------

  it("will not export another tenant's document", async () => {
    // Tenant A asking for tenant B's approved document id must get "not found",
    // not a package — and not a "not approved" that would confirm it exists.
    const built = await buildScormPackage(db, TENANT_A, fx.otherTenantDocId);
    assert.equal(built.ok, false);
    if (!built.ok) assert.equal(built.error, "not_found");
  });

  it("exports that same document fine for its own tenant", async () => {
    // Proves the refusal above was tenant scoping, not an unrelated defect.
    const built = await buildScormPackage(db, TENANT_B, fx.otherTenantDocId);
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const m = parseManifest(built.result.manifestXml).manifest;
    assert.equal(m.organizations.organization.title, "Other Tenant Approved Doc");
  });

  it("gives packages from different tenants distinct identifiers", async () => {
    const a = await buildScormPackage(db, TENANT_A, fx.approvedDocId);
    const b = await buildScormPackage(db, TENANT_B, fx.otherTenantDocId);
    assert.equal(a.ok && b.ok, true);
    if (!a.ok || !b.ok) return;
    assert.notEqual(a.result.identifier, b.result.identifier);
  });
});
