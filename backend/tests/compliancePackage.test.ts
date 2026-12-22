import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { PDFArray, PDFDocument, PDFRawStream, type PDFObject } from "pdf-lib";
import {
  OTHER_TENANT_ID, TENANT_ID, appDb, api, as, makeDoc, makeVersion, startHarness, stopHarness,
  withBinderFixture, type BinderFixture,
} from "./helpers/binderFixture.js";
import compliancePackagesRouter from "../src/routes/compliance-packages.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { getStorageDriver } from "../src/services/storageConfig.js";
import { waitForBulkJobsIdle, getBulkJob } from "../src/services/bulkJobs.js";
import {
  NOT_PROVIDED, PDF_DISCLAIMER, compareMaterialIds, generateForm,
} from "../src/services/compliancePackage.js";
import { addDocumentToBinder, createBinder } from "../src/services/documentBinder.js";
import { getUserRoleIds } from "../src/services/document.js";

// ---------------------------------------------------------------------------
// Group 4 — compliance package binders and the generated Form 2253 data sheet.
// ---------------------------------------------------------------------------

before(async () => { await startHarness([["/api/compliance-packages", compliancePackagesRouter]]); });
after(async () => { await stopHarness(); });

async function enable(fx: BinderFixture, on = true) {
  await fx.tdb.run("INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING");
  await fx.tdb.run("UPDATE tenant_settings SET compliance_package_enabled = ?", [on]);
}

/** An approved document of `brand` with a steady-state 1.0 version. */
async function approvedDoc(fx: BinderFixture, opts: { brand?: number; material?: string | null; title?: string } = {}) {
  const d = await makeDoc(fx, {
    brandId: opts.brand ?? fx.brandA, stage: fx.stageApproved, documentTypeId: fx.docTypeLeaflet,
    materialId: opts.material === undefined ? `M-${Math.random().toString(36).slice(2, 6)}` : opts.material,
    title: opts.title,
  });
  await makeVersion(fx, d, { major: 1, minor: 0, status: "steady_state" });
  return d;
}

async function packageBinder(fx: BinderFixture, docs: number[], pkgBody: Record<string, unknown> = {}) {
  const b = await createBinder(fx.tdb, { name: `Pkg ${Math.random().toString(36).slice(2, 6)}`, parentBinderId: null, createdBy: fx.admin });
  const roles = await getUserRoleIds(fx.tdb, fx.admin);
  for (const d of docs) await addDocumentToBinder(fx.tdb, { binderId: b.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
  as(fx.admin);
  const r = await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA, ...pkgBody });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { binder: b, pkg: r.body.package as { id: number } };
}

const FULL_FIELDS = {
  submission_date: "2026-09-28",
  application_number: "TEST-000000",
  professional_or_consumer: "professional",
  package_insert_label: "TEST-PI-LABEL",
  package_insert_date: "2026-01-01",
  applicant: { name: "Test Applicant (fixture)", address1: "Fixture line 1", city: "Fixture City", state: "FS", country: "US", zip: "00000" },
  official: { name: "Fixture Official", title: "Fixture Title", phone: "000-000-0000", email: "official@example.test" },
};

/** Text drawn on each page (pdf-lib writes hex strings: `<…> Tj`). */
async function pdfPagesText(buf: Buffer): Promise<string[]> {
  const doc = await PDFDocument.load(buf);
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    const streams: PDFObject[] = contents instanceof PDFArray
      ? contents.asArray().map((ref) => doc.context.lookup(ref)!)
      : contents ? [contents] : [];
    let text = "";
    for (const s of streams) {
      if (!(s instanceof PDFRawStream)) continue;
      let raw: Buffer;
      try { raw = zlib.inflateSync(Buffer.from(s.contents)); } catch { raw = Buffer.from(s.contents); }
      const str = raw.toString("latin1");
      for (const m of str.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) text += `${Buffer.from(m[1]!, "hex").toString("latin1")}\n`;
    }
    return text;
  });
}

async function readStored(path: string): Promise<Buffer> {
  return (await getStorageDriver(TENANT_ID, getTenantDb(appDb, TENANT_ID))).read(path);
}

describe("compliance packages — feature flag and fields", () => {
  it("is hidden and refused (403) while the tenant setting is off", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx, false);
      as(fx.admin);
      assert.deepEqual((await api("GET", "/api/compliance-packages/settings")).body, { enabled: false });
      const b = await createBinder(fx.tdb, { name: "X", parentBinderId: null, createdBy: fx.admin });
      assert.equal((await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA })).status, 403);
      assert.equal((await api("GET", `/api/compliance-packages/by-binder/${b.id}`)).status, 403);
      assert.equal((await api("POST", "/api/compliance-packages/bulk-create", { document_ids: [1], binder_name: "x", package: { brand_id: fx.brandA } })).status, 403);
    });
  });

  it("validates fields: country must be US; unknown applicant keys and primary-as-secondary are refused; blanks stay blank", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const b = await createBinder(fx.tdb, { name: "Pkg", parentBinderId: null, createdBy: fx.admin });
      as(fx.admin);
      const uk = await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA, country_code: "GB" });
      assert.equal(uk.body.error, "country_must_be_us");
      assert.equal((await api("POST", "/api/compliance-packages", { binder_id: b.id, applicant: { phone: "1" } })).status, 400);
      assert.equal((await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA, secondary_brand_ids: [fx.brandA] })).status, 400);
      const ok = await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA });
      assert.equal(ok.status, 201);
      assert.equal(ok.body.package.country_code, "US");
      assert.equal(ok.body.package.application_number, null, "nothing is defaulted");
      assert.deepEqual(ok.body.package.applicant_json, {});
      assert.equal((await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA })).status, 409, "one package per binder");
    });
  });
});

describe("Form 2253 data sheet generation", () => {
  it("enforces approved (steady-state) pieces; ignores other products; orders by material ID", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const a = await approvedDoc(fx, { material: "10" });
      const b = await approvedDoc(fx, { material: "2" });
      const c = await approvedDoc(fx, { material: "B-7" });
      const d = await approvedDoc(fx, { material: "A-1" });
      const draft = await makeDoc(fx, { brandId: fx.brandA, materialId: "1" });
      const other = await approvedDoc(fx, { brand: fx.brandB, material: "0" });
      const { pkg } = await packageBinder(fx, [a, b, c, d, draft, other], FULL_FIELDS);
      as(fx.admin);
      const refused = await api("GET", `/api/compliance-packages/${pkg.id}/checklist`);
      assert.equal(refused.body.can_generate, false);
      assert.deepEqual(refused.body.blocking.map((x: { document_id: number; reason: string }) => [x.document_id, x.reason]), [[draft, "not_approved"]]);
      assert.deepEqual(refused.body.ignored.map((x: { document_id: number; reason: string }) => [x.document_id, x.reason]), [[other, "product_mismatch"]]);
      await assert.rejects(() => generateForm(appDb, TENANT_ID, fx.admin, pkg.id), (e: Error & { code?: string }) => e.code === "unapproved_pieces");

      // Remove the draft: generation proceeds, in material-ID order.
      await fx.tdb.run("DELETE FROM document_binder_members WHERE document_id = ?", [draft]);
      const out = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      assert.deepEqual(out.included.map((p) => p.material_id), ["2", "10", "A-1", "B-7"]);
      assert.deepEqual(out.ignored.map((x) => x.document_id), [other]);
      assert.equal(out.form.version_no, 1);
      assert.equal(out.form.status, "generated");
      assert.equal(compareMaterialIds("9", "10") < 0, true);
      assert.equal(compareMaterialIds("10", "A") < 0, true);
    });
  });

  it("with enforcement off, a draft piece is transmitted at its current version", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const draft = await makeDoc(fx, { brandId: fx.brandA, materialId: "1" });
      await makeVersion(fx, draft, { major: 0, minor: 2, status: "draft" });
      const { pkg } = await packageBinder(fx, [draft], { enforce_steady_state: false });
      const out = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      assert.equal(out.included[0]!.version_label, "0.2");
      assert.equal(out.included[0]!.approved, false);
    });
  });

  it("more than 8 pieces → continuation pages; secondary products → supplementary sheet; disclaimer on EVERY page", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const docs: number[] = [];
      for (let i = 1; i <= 11; i++) docs.push(await approvedDoc(fx, { material: String(i) }));
      docs.push(await approvedDoc(fx, { brand: fx.brandB, material: "99" }));
      await fx.tdb.run("UPDATE brands SET molecule_id = ? WHERE id = ?", [fx.moleculeA, fx.brandA]);
      const { pkg } = await packageBinder(fx, docs, { ...FULL_FIELDS, secondary_brand_ids: [fx.brandB] });
      const out = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      assert.equal(out.form.document_count, 12);
      const pages = await pdfPagesText(await readStored(out.form.pdf_path!));
      assert.equal(pages.length, 3, "main sheet + one continuation page + supplementary sheet");
      for (const [i, p] of pages.entries()) {
        assert.ok(p.replace(/\n/g, " ").includes("not the official FDA Form 2253 (XFA)"), `page ${i + 1} lacks the disclaimer`);
        assert.ok(p.includes(`Page ${i + 1} of 3`));
      }
      assert.ok(pages[0]!.includes("Main sheet"));
      assert.ok(pages[1]!.includes("Continuation sheet") && pages[1]!.includes("materials 9"));
      assert.ok(pages[2]!.includes("Supplementary sheet") && pages[2]!.includes("Cardace"));
      assert.ok(pages[0]!.includes("Glycomet") && pages[0]!.includes("Metformin"), "3/4 from brand + molecule");
      assert.ok(pages[0]!.includes("TEST-000000"));
    });
  });

  it("missing user-entered fields print as NOT PROVIDED (PDF and XML) — nothing is invented", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const d = await approvedDoc(fx, { material: null });
      const { pkg } = await packageBinder(fx, [d]);
      const out = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      const text = (await pdfPagesText(await readStored(out.form.pdf_path!))).join("\n");
      assert.ok(text.includes(NOT_PROVIDED));
      const xml = (await readStored(out.form.xml_path)).toString("utf8");
      assert.match(xml, /<Field number="2" label="NDA \/ ANDA \/ BLA number" required="true" status="not_provided"><\/Field>/);
      assert.match(xml, /<MaterialId status="not_provided"><\/MaterialId>/);
      assert.match(xml, /<DisseminationDate><\/DisseminationDate>/, "no publication record → blank, not invented");
      assert.ok(xml.includes(PDF_DISCLAIMER.replace(/'/g, "&apos;")));
      as(fx.admin);
      const cl = await api("GET", `/api/compliance-packages/${pkg.id}/checklist`);
      assert.ok(cl.body.missing_fields.some((f: { no: string }) => f.no === "1"));
      assert.ok(cl.body.missing_piece_fields.some((f: { field: string }) => f.field === "7d Material ID"));
    });
  });

  it("falls back to the XML data file when PDF rendering fails", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const d = await approvedDoc(fx);
      const { pkg } = await packageBinder(fx, [d], FULL_FIELDS);
      const out = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id, { pdfRenderer: async () => { throw new Error("simulated renderer failure"); } });
      assert.equal(out.form.status, "xml_only");
      assert.equal(out.form.pdf_path, null);
      assert.match(out.form.error_message ?? "", /simulated renderer failure/);
      const xml = (await readStored(out.form.xml_path)).toString("utf8");
      assert.match(xml, /<Pieces count="1">/);
      as(fx.admin);
      assert.equal((await api("GET", `/api/compliance-packages/${pkg.id}/forms/${out.form.id}/pdf`)).status, 404);
      assert.equal((await api("GET", `/api/compliance-packages/${pkg.id}/forms/${out.form.id}/xml`)).status, 200);
    });
  });

  it("each regeneration is a new version; prior versions are immutable (trigger) and still downloadable; reads are audited", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      await enable(fx);
      const d = await approvedDoc(fx);
      const { pkg } = await packageBinder(fx, [d], FULL_FIELDS);
      const v1 = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      as(fx.admin);
      await api("PATCH", `/api/compliance-packages/${pkg.id}`, { comments: "Second pass" });
      const v2 = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      assert.deepEqual([v1.form.version_no, v2.form.version_no], [1, 2]);
      assert.notEqual(v1.form.pdf_path, v2.form.pdf_path);
      await assert.rejects(() => fx.tdb.run("UPDATE compliance_package_forms SET status = 'xml_only' WHERE id = ?", [v1.form.id]), /append-only/);
      await assert.rejects(() => fx.tdb.run("DELETE FROM compliance_package_forms WHERE id = ?", [v1.form.id]), /append-only/);
      const list = await api("GET", `/api/compliance-packages/${pkg.id}/forms`);
      assert.deepEqual(list.body.forms.map((f: { version_no: number }) => f.version_no), [2, 1]);
      const dl = await api("GET", `/api/compliance-packages/${pkg.id}/forms/${v1.form.id}/pdf`);
      assert.equal(dl.status, 200);
      assert.equal(dl.headers.get("content-type"), "application/pdf");
      assert.equal(dl.raw!.subarray(0, 4).toString(), "%PDF");
      const audits = await appDb.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE tenant_id = ? AND target_type = 'compliance_package' AND target_id = ? AND created_at >= ?",
        [TENANT_ID, pkg.id, testStart]);
      assert.equal(audits.filter((a) => a.action === "compliance_package.form_generated").length, 2);
      assert.equal(audits.filter((a) => a.action === "compliance_package.form_downloaded").length, 1);
    });
  });

  it("only a tenant admin or the binder creator who can read every piece may generate or download", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const d = await approvedDoc(fx);
      const { pkg } = await packageBinder(fx, [d], FULL_FIELDS);
      const v1 = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      await assert.rejects(() => generateForm(appDb, TENANT_ID, fx.spoc, pkg.id), (e: Error & { code?: string }) => e.code === "forbidden");
      as(fx.spoc);
      assert.equal((await api("GET", `/api/compliance-packages/${pkg.id}/forms/${v1.form.id}/xml`)).status, 403);
      // The SPOC creates their own package binder around a document they cannot read? Not possible (filing needs
      // canRead) — so make the SPOC the binder creator and file an admin-only document into it as the admin.
      const b2 = await createBinder(fx.tdb, { name: "SPOC pkg", parentBinderId: null, createdBy: fx.spoc });
      await addDocumentToBinder(fx.tdb, { binderId: b2.id, documentId: d, addedBy: fx.admin, userRoleIds: await getUserRoleIds(fx.tdb, fx.admin) });
      const p2 = await api("POST", "/api/compliance-packages", { binder_id: b2.id, brand_id: fx.brandA });
      assert.equal(p2.status, 201);
      await assert.rejects(() => generateForm(appDb, TENANT_ID, fx.spoc, p2.body.package.id), (e: Error & { code?: string }) => e.code === "forbidden");
    });
  });

  it("Create Compliance Package Binder from a selection: adds approved same-product documents, reports the rest, generates", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      const ok1 = await approvedDoc(fx, { material: "1" });
      const ok2 = await approvedDoc(fx, { material: "2" });
      const draft = await makeDoc(fx, { brandId: fx.brandA });
      const other = await approvedDoc(fx, { brand: fx.brandB });
      as(fx.admin);
      const r = await api("POST", "/api/compliance-packages/bulk-create", {
        document_ids: [ok1, ok2, draft, other], binder_name: "ZZ package", package: { brand_id: fx.brandA, ...FULL_FIELDS }, generate: true,
      });
      assert.equal(r.status, 202);
      await waitForBulkJobsIdle();
      const job = (await getBulkJob(appDb, TENANT_ID, r.body.job_id))!;
      const byDoc = new Map(job.results.map((e) => [e.document_id, e]));
      assert.equal(byDoc.get(ok1)!.ok, true);
      assert.equal(byDoc.get(draft)!.error, "not_approved");
      assert.equal(byDoc.get(other)!.error, "product_mismatch");
      const binderId = Number(job.summary!.binder_id);
      const members = await fx.tdb.all<{ document_id: number }>("SELECT document_id FROM document_binder_members WHERE binder_id = ? ORDER BY document_id", [binderId]);
      assert.deepEqual(members.map((m) => Number(m.document_id)), [ok1, ok2].sort((a, b) => a - b));
      assert.deepEqual(job.summary!.generated, { version_no: 1, status: "generated" });
      const note = await fx.tdb.get<{ message: string; link_url: string }>("SELECT message, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1", [fx.admin]);
      assert.match(note!.message, /Compliance package binder created: 2 document\(s\) added, 2 not added\. Form 2253 data sheet version 1 generated\./);
      assert.equal(note!.link_url, `/app/binders/${binderId}`);
    });
  });

  it("tenant isolation: another tenant sees no package, form or file", async () => {
    await withBinderFixture(async (fx) => {
      await enable(fx);
      await fx.otherTdb.run("INSERT INTO tenant_settings (restrict_source_download, compliance_package_enabled) VALUES (1, true) ON CONFLICT DO NOTHING");
      const d = await approvedDoc(fx);
      const { binder, pkg } = await packageBinder(fx, [d], FULL_FIELDS);
      const v1 = await generateForm(appDb, TENANT_ID, fx.admin, pkg.id);
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("GET", `/api/compliance-packages/${pkg.id}`)).status, 404);
      assert.equal((await api("GET", `/api/compliance-packages/by-binder/${binder.id}`)).status, 404);
      assert.equal((await api("GET", `/api/compliance-packages/${pkg.id}/forms/${v1.form.id}/pdf`)).status, 404);
      assert.equal((await fx.otherTdb.all("SELECT id FROM compliance_package_forms")).length, 0);
    });
  });
});
