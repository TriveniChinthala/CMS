import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations } from "./helpers/pgTestDb.js";
import { withInnovationFixture, makeDocument } from "./helpers/innovationFixture.js";
import {
  listDistributedDocuments,
  applyDistributedSource,
  resolveCmsDocumentId,
  validateCrmMetadata,
  missingCrmMetadataFields,
  CrmEmailTemplateServiceError,
  type CrmEmailTemplateLifecycle,
} from "../src/services/crmEmailTemplates.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb = makeDb(pool);

before(async () => {
  await ensurePgMigrations(pool);
});
after(async () => {
  await pool.end();
});

describe("CRM email template: documents come from distribution", () => {
  it("lists only successfully distributed documents with brand / SKU / MLR code, and derives metadata from them", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { tdb, tenantId } = ctx;
      const mk = (number: string) =>
        makeDocument(tdb, ctx, {
          number,
          stageId: ctx.stages.approved,
          createdBy: ctx.users.author,
          brandId: ctx.brands.alpha,
          approvedAt: "2026-01-06 09:00:00",
        });
      const distributed = await mk("Allergo_P-2026-0085");
      const failedOnly = await mk("Allergo_P-2026-0086");
      const never = await mk("Allergo_P-2026-0087");
      // Distributed successfully and NON-promotional: listed too since G3 (sprint 6), with its kind, for non-promotional email.
      const nonPromo = await makeDocument(tdb, ctx, {
        number: "Allergo_P-2026-0088",
        stageId: ctx.stages.approved,
        createdBy: ctx.users.author,
        brandId: ctx.brands.alpha,
        contentType: "non_promotional",
        approvedAt: "2026-01-06 09:00:00",
      });

      const skuId = Number(
        (await tdb.run("INSERT INTO skus (brand_id, code, label) VALUES (?, 'GLA-100', 'Glaritus 100')", [
          ctx.brands.alpha,
        ])).lastInsertRowid,
      );
      await tdb.run("UPDATE documents SET sku_id = ? WHERE id = ?", [skuId, distributed]);
      const objectTypeId = ctx.objectTypeId;
      const tplId = Number(
        (await tdb.run(
          "INSERT INTO approval_code_templates (object_type_id, name, template_string) VALUES (?, 'Default', 'MLR-{SEQ}')",
          [objectTypeId],
        )).lastInsertRowid,
      );
      await tdb.run(
        "INSERT INTO approval_codes (template_id, document_id, code) VALUES (?, ?, 'MLR-2026-CV-0047')",
        [tplId, distributed],
      );
      const log = (docId: number, status: string) =>
        tdb.run(
          "INSERT INTO crm_distribution_log (document_id, initiated_by, status) VALUES (?, ?, ?)",
          [docId, ctx.users.admin, status],
        );
      await log(distributed, "success");
      await log(failedOnly, "failed");
      await log(nonPromo, "success");

      const docs = await listDistributedDocuments(tdb, tenantId);
      assert.deepEqual(docs.map((d) => d.documentNumber).sort(), ["Allergo_P-2026-0085", "Allergo_P-2026-0088"]);
      assert.equal(docs.find((d) => d.documentNumber === "Allergo_P-2026-0088")?.contentType, "non_promotional");
      docs.sort((a, b) => a.documentNumber.localeCompare(b.documentNumber));
      assert.equal(docs[0].productSkuCode, "GLA-100");
      assert.equal(docs[0].mlrReference, "MLR-2026-CV-0047");
      assert.equal(docs[0].language, "English");
      assert.equal(docs[0].contentType, "promotional");
      assert.ok(docs[0].brand.length > 0);

      // Brand / SKU / MLR come from the document, whatever the caller sends.
      const applied = await applyDistributedSource(tdb, tenantId, {
        sourceDocumentId: distributed,
        cmsDocumentId: "Allergo_E-2026-0001",
        templateName: "Intro",
        brand: "FORGED",
        mlrReference: "FORGED",
        allowedContentCmsDocumentIds: ["Allergo_P-2026-0085"],
      });
      assert.equal(applied.sourceDocumentId, distributed);
      assert.equal(applied.crm.mlrReference, "MLR-2026-CV-0047");
      assert.equal(applied.crm.productSkuCode, "GLA-100");
      assert.notEqual(applied.crm.brand, "FORGED");
      assert.equal(applied.crm.contentType, "promotional");

      const rejects = (input: Record<string, unknown>, field: string) =>
        assert.rejects(
          () => applyDistributedSource(tdb, tenantId, input),
          (err: unknown) =>
            err instanceof CrmEmailTemplateServiceError &&
            err.code === "invalid_crm_metadata" &&
            field in (err.details as { fields: Record<string, string> }).fields,
        );
      await rejects({ sourceDocumentId: failedOnly }, "sourceDocumentId"); // distribution failed
      await rejects({ sourceDocumentId: never }, "sourceDocumentId"); // never distributed
      await rejects({ sourceDocumentId: nonPromo }, "sourceDocumentId"); // listed since G3, but this one has no product SKU
      await rejects(
        { sourceDocumentId: distributed, allowedContentCmsDocumentIds: ["Allergo_P-2026-0088"] },
        "allowedContentCmsDocumentIds",
      ); // G3: a promotional email attaches promotional documents only (same kind)
      await rejects({}, "sourceDocumentId");
      // A template belongs to one brand: another brand's distributed document cannot be attached.
      const otherBrandDoc = await makeDocument(tdb, ctx, {
        number: "Beta_P-2026-0001",
        stageId: ctx.stages.approved,
        createdBy: ctx.users.author,
        brandId: ctx.brands.beta,
        approvedAt: "2026-01-06 09:00:00",
      });
      await log(otherBrandDoc, "success");
      assert.equal((await listDistributedDocuments(tdb, tenantId)).length, 3);
      await rejects(
        { sourceDocumentId: distributed, allowedContentCmsDocumentIds: ["Beta_P-2026-0001"] },
        "allowedContentCmsDocumentIds",
      );
      // Attachments must themselves be distributed documents.
      await rejects(
        { sourceDocumentId: distributed, allowedContentCmsDocumentIds: ["Allergo_P-2026-0087"] },
        "allowedContentCmsDocumentIds",
      );
    });
  });

  it("an email without documents takes brand / SKU from the Product Master SKU, links nothing, and has no MLR code until approval", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { tdb, tenantId } = ctx;
      const skuId = Number(
        (await tdb.run("INSERT INTO skus (brand_id, code, label) VALUES (?, 'ZAY-3G', 'Zaynich 3 g')", [ctx.brands.alpha])).lastInsertRowid,
      );
      const brand = (await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [ctx.brands.alpha]))!.name;

      // No document has been distributed: the SKU is enough. Brand and SKU code are read, never taken from the caller.
      const applied = await applyDistributedSource(tdb, tenantId, {
        skuId, language: "Hindi", templateName: "Text only", brand: "FORGED", productSkuCode: "FORGED", mlrReference: "FORGED",
      });
      assert.equal(applied.sourceDocumentId, null);
      assert.equal(applied.sourceDocumentNumber, null);
      assert.equal(applied.crm.brand, brand);
      assert.equal(applied.crm.productSkuCode, "ZAY-3G");
      assert.equal(applied.crm.language, "Hindi");
      assert.equal(applied.crm.contentType, "promotional");
      assert.equal(applied.crm.mlrReference, "");
      assert.deepEqual(applied.crm.allowedContentCmsDocumentIds, []);

      // A submission reopened later carries the brand and SKU code instead of the id.
      const again = await applyDistributedSource(tdb, tenantId, { brand: ` ${brand.toUpperCase()} `, productSkuCode: "ZAY-3G" });
      assert.equal(again.crm.productSkuCode, "ZAY-3G");
      assert.equal(again.crm.language, "English");

      // It validates without an MLR reference (only an email without a document may).
      const meta = { ...applied.crm, cmsDocumentId: "Allergo_E-2026-0001", templateName: "Text only" };
      assert.equal(validateCrmMetadata(meta, { mlrFromApproval: true }).mlrReference, "");
      assert.throws(() => validateCrmMetadata(meta), (err: unknown) => err instanceof CrmEmailTemplateServiceError);

      const rejects = (input: Record<string, unknown>, field: string) =>
        assert.rejects(
          () => applyDistributedSource(tdb, tenantId, input),
          (err: unknown) =>
            err instanceof CrmEmailTemplateServiceError &&
            err.code === "invalid_crm_metadata" &&
            field in (err.details as { fields: Record<string, string> }).fields,
        );
      await rejects({ skuId: 999999 }, "skuId"); // not in the Product Master
      await rejects({ brand, productSkuCode: "NOPE" }, "skuId");
      await tdb.run("UPDATE skus SET is_active = 0 WHERE id = ?", [skuId]);
      await rejects({ skuId }, "skuId"); // inactive
      await tdb.run("UPDATE skus SET is_active = 1 WHERE id = ?", [skuId]);
      await rejects({ skuId, allowedContentCmsDocumentIds: ["Allergo_P-2026-0085"] }, "allowedContentCmsDocumentIds"); // attaches nothing
    });
  });

  it("an email without documents is not missing its MLR reference before approval, and is after", () => {
    const lc = {
      cms_document_id: "Allergo_E-2026-0001", template_name: "Text only", brand: "Alpha", language: "English",
      content_type: "promotional", product_sku_code: "ZAY-3G", mlr_reference: "", source_document_id: null,
    } as unknown as CrmEmailTemplateLifecycle;
    for (const status of ["pending_approval", "in_mlr_review", "returned_to_creator"]) {
      assert.deepEqual(missingCrmMetadataFields({ ...lc, crm_status: status } as CrmEmailTemplateLifecycle), []);
    }
    assert.deepEqual(missingCrmMetadataFields({ ...lc, crm_status: "approved" } as CrmEmailTemplateLifecycle), ["mlrReference"]);
    // An email about a document always needs the document's code.
    assert.deepEqual(
      missingCrmMetadataFields({ ...lc, source_document_id: 7, crm_status: "in_mlr_review" } as CrmEmailTemplateLifecycle),
      ["mlrReference"],
    );
  });

  it("generates the CRM document id: <prefix>_E-<year>-<seq>, never reused, stable per template", async () => {
    await withInnovationFixture(pool, appDb, async (ctx) => {
      const { tdb, tenantId } = ctx;
      const year = new Date().getUTCFullYear();
      const first = await resolveCmsDocumentId(tdb, tenantId, {
        emailTemplateKey: "tpl_a",
        sourceDocumentNumber: "Allergo_P-2026-0085",
      });
      assert.equal(first, `Allergo_E-${year}-0001`);

      const insert = (key: string, cmsId: string, status: string) =>
        tdb.run(
          `INSERT INTO crm_email_template_lifecycle
             (email_template_key, version, subject_snapshot, body_html_snapshot, crm_status, cms_document_id)
           VALUES (?, 1, 's', '<p>b</p>', ?, ?)`,
          [key, status, cmsId],
        );
      await insert("tpl_a", first, "rejected");
      await insert("tpl_b", `Allergo_E-${year}-0007`, "withdrawn");

      // Same template keeps its CRM record; others continue after the highest used number.
      assert.equal(
        await resolveCmsDocumentId(tdb, tenantId, { emailTemplateKey: "tpl_a", sourceDocumentNumber: "Allergo_P-2026-0085" }),
        first,
      );
      assert.equal(
        await resolveCmsDocumentId(tdb, tenantId, { emailTemplateKey: "tpl_c", sourceDocumentNumber: "Allergo_P-2026-0099" }),
        `Allergo_E-${year}-0008`,
      );
      // A document number with no recognisable prefix falls back to the tenant name.
      assert.match(
        await resolveCmsDocumentId(tdb, tenantId, { emailTemplateKey: "tpl_d", sourceDocumentNumber: "HET-2026-0001" }),
        new RegExp(`^[A-Za-z0-9]+_E-${year}-0001$`),
      );
    });
  });
});
