import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { withInnovationFixture, makeDocument, type InnovationFixture } from "./helpers/innovationFixture.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";
import { setProductsEnabled } from "./helpers/productsFixture.js";
import { ensureSimpleCrmWorkflow } from "./helpers/crmWorkflowFixture.js";
import { deleteProduct, productUsage, ProductError } from "../src/services/products.js";
import {
  applyDistributedSource,
  buildCrmPayload,
  buildCrmTemplateFile,
  CrmEmailTemplateServiceError,
  evaluatePublishReadiness,
  listDistributedDocuments,
  previewCrmPayload,
  productRequiredForTemplate,
  submitTemplateForCrmApproval,
  updateCrmMetadata,
  verifyPublishedPayload,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";

// The Approved Email takes its product name and code from the document chosen for the template: the document's product
// row, else the product of its primary SKU; with several rows the author picks one. The server derives them; a client
// value is ignored. productSkuCode and the hashed template file are unchanged.
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(pool);
before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end(); });

interface Setup {
  products: Record<string, number>;
  skus: Record<string, number>;
  doc: (number: string, opts?: { productId?: number | null; skuId?: number | null; skuList?: number[] }) => Promise<number>;
}

async function setup(ctx: InnovationFixture & { tdb: TenantDb }): Promise<Setup> {
  const { tdb } = ctx;
  await setProductsEnabled(tdb.raw, tdb.tenantId, true);
  // Submitting needs an active CRM Email workflow.
  await ensureSimpleCrmWorkflow(tdb, { holders: [ctx.users.author] });
  const product = async (name: string, code: string, variant: string) =>
    Number((await tdb.run(
      "INSERT INTO products (brand_id, therapy_area_id, molecule_id, name, code, sku_variant) VALUES (?, ?, ?, ?, ?, ?)",
      [ctx.brands.alpha, ctx.therapyAreas.cardio, ctx.molecules.alpha, name, code, variant],
    )).lastInsertRowid);
  const products = { AB: await product("ACAROID DF", "VI00374", "AB"), ABB: await product("ACAROID DF", "VI00375", "ABB") };
  const sku = async (code: string, productId: number | null) =>
    Number((await tdb.run("INSERT INTO skus (brand_id, code, label, product_id) VALUES (?, ?, ?, ?)", [ctx.brands.alpha, code, code, productId])).lastInsertRowid);
  const skus = { ab: await sku("ALP-AB", products.AB), abb: await sku("ALP-ABB", products.ABB), plain: await sku("ALP-1", null) };
  const tplId = Number((await tdb.run(
    "INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES (?, 'Default', 'MLR-{SEQ}')",
    [ctx.objectTypeId],
  )).lastInsertRowid);
  let n = 0;
  const doc = async (number: string, opts: { productId?: number | null; skuId?: number | null; skuList?: number[] } = {}) => {
    const id = await makeDocument(tdb, ctx, {
      number, stageId: ctx.stages.approved, createdBy: ctx.users.author, brandId: ctx.brands.alpha, approvedAt: "2026-01-06 09:00:00",
    });
    await tdb.run("UPDATE documents SET product_id = ?, sku_id = ? WHERE id = ?", [opts.productId ?? null, opts.skuId ?? null, id]);
    if (opts.skuList) await tdb.run("UPDATE document_versions SET data_json = ? WHERE document_id = ?", [JSON.stringify({ sku: opts.skuList }), id]);
    n += 1;
    await tdb.run("INSERT INTO approval_codes (template_id, document_id, code) VALUES (?, ?, ?)", [tplId, id, `MLR-2026-${n}`]);
    await tdb.run("INSERT INTO crm_distribution_log (document_id, initiated_by, status) VALUES (?, ?, 'success')", [id, ctx.users.admin]);
    return id;
  };
  await tdb.run(
    `INSERT INTO email_templates (event_type, is_custom, label, subject_template, body_html_template, enabled)
     VALUES ('rep_followup', 1, 'Follow-up', 'Follow-up on {{Product Name}}', '<p>Dear Dr. {{HCP Name}}, thank you.</p>', 1)`,
  );
  return { products, skus, doc };
}

const fieldError = (field: string, re?: RegExp) => (err: unknown) =>
  err instanceof CrmEmailTemplateServiceError && err.code === "invalid_crm_metadata"
  && field in (err.details as { fields: Record<string, string> }).fields
  && (!re || re.test((err.details as { fields: Record<string, string> }).fields[field]!));

describe("Approved Email: the product comes from the document", () => {
  it("takes the document's product row, else its primary SKU's; client values are ignored", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const s = await setup(ctx);
      const own = await s.doc("Allergo_P-2026-0001", { productId: s.products.AB, skuId: s.skus.plain });
      const viaSku = await s.doc("Allergo_P-2026-0002", { productId: null, skuId: s.skus.abb });
      const listed = await listDistributedDocuments(ctx.tdb, ctx.tenantId);
      assert.deepEqual(listed.find((d) => d.id === own)!.products.map((p) => p.code), ["VI00374"]);
      assert.deepEqual(listed.find((d) => d.id === viaSku)!.products.map((p) => p.code), ["VI00375"]);

      const a = await applyDistributedSource(ctx.tdb, ctx.tenantId, {
        sourceDocumentId: own, productName: "FORGED", productCode: "FORGED", productId: s.products.ABB,
      }, { requireProduct: true });
      assert.deepEqual([a.crm.productId, a.crm.productName, a.crm.productCode], [s.products.AB, "ACAROID DF", "VI00374"]);
      assert.equal(a.crm.productSkuCode, "ALP-1", "productSkuCode stays the code of the SKU the document holds");
      const b = await applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: viaSku }, { requireProduct: true });
      assert.deepEqual([b.crm.productName, b.crm.productCode, b.crm.productSkuCode], ["ACAROID DF", "VI00375", "ALP-ABB"]);
    });
  });

  it("asks the author to pick when the document holds several product rows", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const s = await setup(ctx);
      const several = await s.doc("Allergo_P-2026-0003", { productId: s.products.AB, skuId: s.skus.ab, skuList: [s.skus.ab, s.skus.abb] });
      const listed = (await listDistributedDocuments(ctx.tdb, ctx.tenantId)).find((d) => d.id === several)!;
      assert.deepEqual(listed.products.map((p) => p.code), ["VI00374", "VI00375"], "the document's own row first");
      await assert.rejects(
        () => applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: several }, { requireProduct: true }),
        fieldError("productId", /pick the one/),
      );
      await assert.rejects(
        () => applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: several, productId: 999999 }, { requireProduct: true }),
        fieldError("productId"),
      );
      const picked = await applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: several, productId: s.products.ABB, productCode: "X" }, { requireProduct: true });
      assert.deepEqual([picked.crm.productId, picked.crm.productCode], [s.products.ABB, "VI00375"]);
    });
  });

  it("refuses a document without a product for a new template; a template from before products keeps working", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const s = await setup(ctx);
      const bare = await s.doc("Allergo_P-2026-0004", { skuId: s.skus.plain });
      await assert.rejects(
        () => applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: bare }, { requireProduct: true }),
        fieldError("sourceDocumentId", /Set the product on the document first/),
      );
      assert.equal(await productRequiredForTemplate(ctx.tdb, "rep_followup"), true, "a template without any version needs a product");

      // A template submitted before products (no product on its record).
      const legacySource = await applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: bare, cmsDocumentId: "Allergo_E-2026-0001", templateName: "Legacy" });
      assert.equal(legacySource.crm.productId, null);
      const legacy = await submitTemplateForCrmApproval(ctx.tdb, {
        emailTemplateKey: "rep_followup", submittedBy: ctx.users.author, tenantId: ctx.tenantId,
        crm: legacySource.crm, sourceDocumentId: legacySource.sourceDocumentId,
      });
      assert.deepEqual([legacy.product_id, legacy.product_name, legacy.product_code], [null, null, null]);
      assert.equal(await productRequiredForTemplate(ctx.tdb, "rep_followup"), false, "its next versions keep working without one");

      const preview = previewCrmPayload(legacy);
      assert.ok(!("productName" in preview.payload) && !("productCode" in preview.payload));
      assert.equal(preview.payload.productSkuCode, "ALP-1");
      assert.match(preview.warnings.join(" "), /Product not set/);
      assert.deepEqual(preview.missingFields, [], "not a blocking field for an existing template");

      await ctx.tdb.run("UPDATE crm_email_template_lifecycle SET crm_status = 'approved' WHERE id = ?", [legacy.id]);
      const readiness = await evaluatePublishReadiness(ctx.tdb, ctx.tenantId, { ...legacy, crm_status: "approved" });
      const productCheck = readiness.checks.find((c) => c.key === "product")!;
      assert.equal(productCheck.status, "warn");
      assert.match(productCheck.message, /Product not set/);

      // Re-send of a legacy template: the stored body has no product, and the check says so without failing it.
      const file = buildCrmTemplateFile(legacy);
      const payload = buildCrmPayload(legacy, file, { assetUrl: "https://cms.example.com/x" });
      const sent = { ...legacy, crm_status: "published", crm_publish_payload: JSON.stringify(payload) } as CrmEmailTemplateLifecycle;
      const checks = await verifyPublishedPayload(appDb, ctx.tenantId, sent, "https://cms.example.com");
      assert.equal(checks.find((c) => c.key === "fields")!.status, "ok");
      assert.equal(checks.find((c) => c.key === "product")!.status, "warn");
    });
  });

  it("product master off: the document lists no product, a new template needs none, and the checklist has no Product row", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const s = await setup(ctx);
      const withProduct = await s.doc("Allergo_P-2026-0007", { productId: s.products.AB, skuId: s.skus.ab });
      await setProductsEnabled(ctx.tdb.raw, ctx.tdb.tenantId, false);
      const listed = (await listDistributedDocuments(ctx.tdb, ctx.tenantId)).find((d) => d.id === withProduct)!;
      assert.deepEqual(listed.products, [], "the product rows are hidden");
      assert.equal(listed.productSkuCode, "ALP-AB", "the SKU code stays");
      assert.equal(await productRequiredForTemplate(ctx.tdb, "rep_followup"), false, "nothing requires a product while off");
      const source = await applyDistributedSource(ctx.tdb, ctx.tenantId, { sourceDocumentId: withProduct, cmsDocumentId: "Allergo_E-2026-0009", templateName: "Off" }, { requireProduct: true });
      assert.deepEqual([source.crm.productId, source.crm.productName, source.crm.productCode], [null, null, null]);
      const lc = await submitTemplateForCrmApproval(ctx.tdb, {
        emailTemplateKey: "rep_followup", submittedBy: ctx.users.author, tenantId: ctx.tenantId,
        crm: source.crm, sourceDocumentId: source.sourceDocumentId,
      });
      assert.deepEqual([lc.product_id, lc.product_name, lc.product_code], [null, null, null]);
      const readiness = await evaluatePublishReadiness(ctx.tdb, ctx.tenantId, { ...lc, crm_status: "approved" });
      assert.equal(readiness.checks.find((c) => c.key === "product"), undefined, "no Product row while off");
      // On again: the document's product shows, and the next submission needs it (this template was submitted without one, so it does not).
      await setProductsEnabled(ctx.tdb.raw, ctx.tdb.tenantId, true);
      const again = (await listDistributedDocuments(ctx.tdb, ctx.tenantId)).find((d) => d.id === withProduct)!;
      assert.equal(again.products[0]?.id, s.products.AB);
      assert.equal((await evaluatePublishReadiness(ctx.tdb, ctx.tenantId, { ...lc, crm_status: "approved" })).checks.find((c) => c.key === "product")?.status, "warn");
    });
  });

  it("stores the product snapshot on submit and on a metadata update, sends productName / productCode, and keeps the contentHash", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const s = await setup(ctx);
      const docId = await s.doc("Allergo_P-2026-0005", { productId: s.products.AB, skuId: s.skus.ab });
      const source = await applyDistributedSource(ctx.tdb, ctx.tenantId, {
        sourceDocumentId: docId, cmsDocumentId: "Allergo_E-2026-0002", templateName: "Intro", productName: "FORGED",
      }, { requireProduct: true });
      const lc = await submitTemplateForCrmApproval(ctx.tdb, {
        emailTemplateKey: "rep_followup", submittedBy: ctx.users.author, tenantId: ctx.tenantId,
        crm: source.crm, sourceDocumentId: source.sourceDocumentId,
      });
      assert.deepEqual([lc.product_id, lc.product_name, lc.product_code], [s.products.AB, "ACAROID DF", "VI00374"]);
      // A product an Approved Email template uses cannot be deleted (deactivate it instead).
      assert.equal((await productUsage(ctx.tdb, s.products.AB)).emailTemplates, 1);
      await assert.rejects(() => deleteProduct(ctx.tdb, s.products.AB), (e: unknown) => e instanceof ProductError && e.status === 409 && /Approved Email template/.test(e.message));

      const file = buildCrmTemplateFile(lc);
      const payload = buildCrmPayload(lc, file, { assetUrl: "https://cms.example.com/x" });
      assert.equal(payload.productName, "ACAROID DF");
      assert.equal(payload.productCode, "VI00374");
      assert.equal(payload.productSkuCode, "ALP-AB");
      // The hashed template file does not carry the product: the same template without one hashes the same.
      const without = buildCrmTemplateFile({ ...lc, product_id: null, product_name: null, product_code: null });
      assert.equal(file.json, without.json);
      assert.equal(file.hash, without.hash);
      assert.equal(payload.contentHash, without.hash);
      assert.ok(!file.json.includes("VI00374"));
      assert.deepEqual(previewCrmPayload(lc).warnings, []);

      // The snapshot does not follow a later rename of the product.
      await ctx.tdb.run("UPDATE products SET name = 'RENAMED' WHERE id = ?", [s.products.AB]);
      const reread = await ctx.tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [lc.id]);
      assert.equal(reread!.product_name, "ACAROID DF");

      // A metadata update re-derives it from the (new) source document.
      const other = await s.doc("Allergo_P-2026-0006", { productId: s.products.ABB, skuId: s.skus.abb });
      const again = await applyDistributedSource(ctx.tdb, ctx.tenantId, {
        sourceDocumentId: other, cmsDocumentId: lc.cms_document_id, templateName: "Intro",
      }, { requireProduct: await productRequiredForTemplate(ctx.tdb, "rep_followup") });
      const updated = await updateCrmMetadata(ctx.tdb, {
        lifecycleId: lc.id, tenantId: ctx.tenantId, actorId: ctx.users.author, crm: again.crm, sourceDocumentId: again.sourceDocumentId,
      });
      assert.deepEqual([updated.product_id, updated.product_name, updated.product_code], [s.products.ABB, "ACAROID DF", "VI00375"]);

      // The verify check compares what was sent with the template's product.
      const sentLc = { ...updated, crm_status: "published", crm_publish_payload: JSON.stringify({ ...buildCrmPayload(updated, buildCrmTemplateFile(updated), { assetUrl: "https://cms.example.com/x" }) }) } as CrmEmailTemplateLifecycle;
      const checks = await verifyPublishedPayload(appDb, ctx.tenantId, sentLc, "https://cms.example.com");
      assert.equal(checks.find((c) => c.key === "product")!.status, "ok");
      const tampered = { ...sentLc, crm_publish_payload: JSON.stringify({ ...JSON.parse(sentLc.crm_publish_payload!), productCode: "" }) } as CrmEmailTemplateLifecycle;
      const bad = await verifyPublishedPayload(appDb, ctx.tenantId, tampered, "https://cms.example.com");
      assert.equal(bad.find((c) => c.key === "fields")!.status, "fail");
    });
  });
});
