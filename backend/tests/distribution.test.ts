import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseJsonArray,
  resolveDistributionOriginalPath,
  crmConnectionStatus,
  getLastSuccessfulSend,
  statusFromLastAttempt,
  toPublicDistributionAsset,
  type DistributionAsset,
} from "../src/services/distribution.ts";
import {
  ALLOWED_TRAINING_TYPES,
  ALREADY_DISTRIBUTED_MESSAGE,
  buildAlreadyDistributedResponse,
  buildClmExternalId,
  buildCmsContentPushPayload,
  buildPresentationPayload,
  CMS_CONTENT_PUSH_APPROVAL_STATUS,
  evaluateSendGuards,
  isAllowedTrainingType,
  mapCmsPushAssetFileType,
  mapCmsPushApprovalStatus,
  mapCmsPushContentType,
  mapSalesforceKind,
  mapSlideFileType,
  parseCmsContentPushResponse,
  parseSalesforceSendResponse,
  payloadProfileFromApiUrl,
  persistDistributionState,
  resolveCmsPushBrandName,
  sanitizeLogPayload,
  SALESFORCE_ASSET_URL_MAX_LENGTH,
  toIsoDate,
} from "../src/services/crmDistribution.ts";
import {
  pageStorageKey,
  splitPdfToPageBuffers,
} from "../src/services/crmPagePreparation.ts";
import { buildPublicS3ObjectUrl } from "../src/services/storageConfig.ts";
import { toPublicCrmOAuth, encryptCrmSecret, type CrmOAuthRow } from "../src/services/crmOAuth.ts";

const asset: DistributionAsset = {
  id: 9,
  file_name: "glaritus.pdf",
  mime_type: "application/pdf",
  file_size: 12,
  version: "1.0",
  storage_provider: "s3",
  file_kind: "watermarked_pdf",
  relative_path: "2/1/1_watermarked.pdf",
};

describe("distribution helpers", () => {
  it("maps last attempt to list status", () => {
    assert.equal(statusFromLastAttempt(null), "not_sent");
    assert.equal(statusFromLastAttempt("success"), "sent");
    assert.equal(statusFromLastAttempt("failed"), "failed");
  });

  it("maps Salesforce connection status from config flags", () => {
    assert.equal(
      crmConnectionStatus({ configured: false, complete: false, enabled: false }),
      "not_configured",
    );
    assert.equal(
      crmConnectionStatus({ configured: true, complete: false, enabled: false }),
      "incomplete",
    );
    assert.equal(
      crmConnectionStatus({ configured: true, complete: true, enabled: false }),
      "disabled",
    );
    assert.equal(
      crmConnectionStatus({ configured: true, complete: true, enabled: true }),
      "connected",
    );
  });

  it("parses JSON arrays safely", () => {
    assert.deepEqual(parseJsonArray<string>('["IN","US"]'), ["IN", "US"]);
    assert.deepEqual(parseJsonArray("not-json"), []);
    assert.deepEqual(parseJsonArray(null), []);
  });

  it("toPublicDistributionAsset omits the storage key path", () => {
    const pub = toPublicDistributionAsset(asset);
    assert.equal("relative_path" in pub, false);
    assert.equal(pub.storage_provider, "s3");
  });

  it("resolveDistributionOriginalPath uses file_path only, never watermarked paths", () => {
    assert.equal(
      resolveDistributionOriginalPath([
        {
          file_path: "allergo-pharma/15/2705/301.pptx",
        },
      ]),
      "allergo-pharma/15/2705/301.pptx",
    );
    assert.equal(
      resolveDistributionOriginalPath([
        { file_path: "allergo-pharma/15/2705/301.pptx" },
        { file_path: "allergo-pharma/15/2705/300.pdf" },
      ]),
      "allergo-pharma/15/2705/301.pptx",
    );
    assert.equal(resolveDistributionOriginalPath([]), null);
    assert.equal(resolveDistributionOriginalPath([{ file_path: "  " }]), null);
  });
});

describe("CMS-221d send guards", () => {
  const ok = {
    eligible: true,
    approved: true,
    crmReady: true,
    hasAsset: true,
    assetOnS3: true,
    alreadyDistributed: false,
    confirm: false,
    apiUrlHttps: true,
  };

  it("allows send when CRM is ready, asset exists, and asset is on S3", () => {
    assert.deepEqual(evaluateSendGuards(ok), { ok: true });
  });

  it("rejects not approved", () => {
    assert.equal(evaluateSendGuards({ ...ok, approved: false }).error, "DOCUMENT_NOT_APPROVED");
  });

  it("rejects ineligible documents", () => {
    assert.equal(evaluateSendGuards({ ...ok, eligible: false }).error, "DOCUMENT_NOT_ELIGIBLE");
  });

  it("rejects missing CRM config", () => {
    assert.equal(evaluateSendGuards({ ...ok, crmReady: false }).error, "CRM_NOT_CONFIGURED");
  });

  it("rejects missing asset", () => {
    assert.equal(evaluateSendGuards({ ...ok, hasAsset: false }).error, "NO_ASSET");
  });

  it("rejects local-disk assets (documentUrl requires S3)", () => {
    assert.equal(evaluateSendGuards({ ...ok, assetOnS3: false }).error, "ASSET_NOT_ON_S3");
  });

  it("returns 409-style ALREADY_DISTRIBUTED without confirm", () => {
    const g = evaluateSendGuards({ ...ok, alreadyDistributed: true, confirm: false });
    assert.equal(g.ok, false);
    if (g.ok) throw new Error("expected fail");
    assert.equal(g.error, "ALREADY_DISTRIBUTED");
    assert.equal(g.requires_confirmation, true);
  });

  it("rejects truthy non-boolean confirm (duplicate check requires confirm === true)", () => {
    const g = evaluateSendGuards({
      ...ok,
      alreadyDistributed: true,
      confirm: "true" as unknown as boolean,
    });
    assert.equal(g.ok, false);
    if (g.ok) throw new Error("expected fail");
    assert.equal(g.error, "ALREADY_DISTRIBUTED");
  });

  it("allows resend when confirm is true", () => {
    assert.deepEqual(
      evaluateSendGuards({ ...ok, alreadyDistributed: true, confirm: true }),
      { ok: true },
    );
  });

  it("buildAlreadyDistributedResponse exposes salesforce_id for the confirm UI", () => {
    const body = buildAlreadyDistributedResponse({
      initiated_at: "2026-08-26T08:00:00.000Z",
      salesforce_id: "a0X123",
    });
    assert.equal(body.error, "ALREADY_DISTRIBUTED");
    assert.equal(body.requires_confirmation, true);
    assert.equal(body.last_sent_at, "2026-08-26T08:00:00.000Z");
    assert.equal(body.salesforce_id, "a0X123");
    assert.equal(body.message, ALREADY_DISTRIBUTED_MESSAGE);
  });
});

describe("CMS-221d mapping + payload", () => {
  it("never maps CMS content_type through as Salesforce kind", () => {
    assert.equal(mapSalesforceKind("promotional"), "Standard");
    assert.equal(mapSalesforceKind("non-promotional"), "Standard");
    assert.equal(mapSalesforceKind("Image Asset"), "Standard");
  });

  it("maps PDF mime to slide fileType", () => {
    assert.equal(mapSlideFileType("application/pdf", "x.docx"), "pdf");
    assert.equal(mapSlideFileType("image/png", "shot.png"), "png");
  });

  it("builds full CLM Presentation payload with documentUrl and approved-doc fields", () => {
    const documentUrl = "https://my-bucket.s3.ap-south-1.amazonaws.com/2/1/1_watermarked.pdf";
    const payload = buildPresentationPayload({
      documentId: 1,
      title: "Test -1",
      documentNumber: "Wockhardt_NP-2026-0001",
      brand: "BioNX",
      contentType: "promotional",
      documentTypeLabel: "Leave Behind",
      approvalCode: "MED-AUT-IND-Q3-26-0001",
      approvedAt: "2026-08-26T08:00:00.000Z",
      expiresAt: null,
      countries: ["IN"],
      languages: ["en"],
      asset,
      documentUrl,
      salesforceId: null,
    });
    assert.equal(payload.name, "Test -1");
    assert.equal(payload.presentationCode, "Wockhardt_NP-2026-0001");
    assert.equal(payload.clmExternalId, buildClmExternalId(1, "1.0"));
    assert.equal(payload.kind, "Standard");
    assert.notEqual(payload.kind, "promotional");
    assert.equal(payload.version, "1.0");
    assert.equal(payload.documentUrl, documentUrl);
    assert.equal(payload.slideCount, 1);
    assert.equal(payload.slides.length, 1);
    assert.equal(payload.slides[0].resourceName, "glaritus.pdf");
    assert.equal(payload.slides[0].fileType, "pdf");
    assert.equal(payload.slides[0].isVideo, false);
    assert.equal(payload.slides[0].sourceUrl, documentUrl);
    assert.equal(payload.slides[0].documentUrl, documentUrl);
    assert.equal(payload.slides[0].url, documentUrl);
    assert.equal(payload.slides[0].fileUrl, documentUrl);
    assert.equal(payload.slides[0].htmlBody.includes(documentUrl), true);
    assert.equal(payload.approvalCode, "MED-AUT-IND-Q3-26-0001");
    assert.equal(payload.approvedAt, "2026-08-26T08:00:00.000Z");
    assert.deepEqual(payload.countries, ["IN"]);
    assert.deepEqual(payload.languages, ["en"]);
    assert.equal(payload.documentType, "Leave Behind");
    assert.equal(payload.contentType, "promotional");
    assert.equal(payload.marketableProductName, "BioNX");
    assert.equal(payload.marketableProductId, null);
    assert.equal(payload.thumbnailSymbol, null);
    assert.equal(payload.isTraining, false);
    assert.equal("id" in payload, false);
    assert.equal("signed_url" in payload, false);
    assert.equal(JSON.stringify(payload).includes("Authorization"), false);
  });

  it("sets isTraining to true when isTraining option is true", () => {
    const documentUrl = "https://my-bucket.s3.ap-south-1.amazonaws.com/2/1/training.pdf";
    const payload = buildPresentationPayload({
      documentId: 1,
      title: "Training injection adult",
      documentNumber: "Wockhardt_TR-2026-0001",
      brand: "BioNX",
      contentType: "non_promotional",
      documentTypeLabel: "Training Material",
      approvalCode: "MED-AUT-IND-Q3-26-0002",
      approvedAt: "2026-08-26T08:00:00.000Z",
      expiresAt: null,
      countries: ["IN"],
      languages: ["en"],
      asset,
      documentUrl,
      salesforceId: null,
      isTraining: true,
      trainingType: "Medical",
    });
    assert.equal(payload.isTraining, true);
    assert.equal(payload.trainingType, "Medical");
  });

  it("includes Salesforce id on resend payload", () => {
    const payload = buildPresentationPayload({
      documentId: 3,
      title: "Test -2",
      documentNumber: "Wockhardt_NP-2026-0002",
      brand: "BioNX",
      contentType: "promotional",
      documentTypeLabel: null,
      approvalCode: null,
      approvedAt: "2026-08-26T08:00:00.000Z",
      expiresAt: null,
      countries: [],
      languages: [],
      asset,
      documentUrl: "https://b.s3.us-east-1.amazonaws.com/k.pdf",
      salesforceId: "a0Hak00003V9bhhEAB",
    });
    assert.equal(payload.id, "a0Hak00003V9bhhEAB");
  });

  it("parseSalesforceSendResponse stores salesforce_id on 2xx", () => {
    const r = parseSalesforceSendResponse(200, { success: true, salesforce_id: "sf-99" });
    assert.equal(r.success, true);
    assert.equal(r.salesforce_id, "sf-99");
    assert.equal(r.error, null);
  });

  it("parseSalesforceSendResponse treats HTTP errors as failed", () => {
    const r = parseSalesforceSendResponse(400, { message: "Name is required to create a Presentation record" });
    assert.equal(r.success, false);
    assert.equal(r.error, "Name is required to create a Presentation record");
  });

  it("parseSalesforceSendResponse reads Salesforce Apex array errors", () => {
    const r = parseSalesforceSendResponse(403, [
      { errorCode: "FORBIDDEN", message: "You do not have access to the Apex class named: CMSContentReceiver" },
    ]);
    assert.equal(r.success, false);
    assert.equal(r.error, "You do not have access to the Apex class named: CMSContentReceiver");
  });

  it("parseSalesforceSendResponse stores presentationId from CMS Content Push", () => {
    const r = parseSalesforceSendResponse(200, {
      success: true,
      presentationId: "a0Xabc",
      slideId: "a0uxyz",
    });
    assert.equal(r.success, true);
    assert.equal(r.salesforce_id, "a0Xabc");
  });
});

describe("payload profile from Salesforce API URL", () => {
  it("selects CMS Content Push from /cms/v1/content and CLM otherwise", () => {
    assert.equal(
      payloadProfileFromApiUrl(
        "https://orgfarm-937211ad07-dev-ed.develop.my.salesforce.com/services/apexrest/cms/v1/content",
      ),
      "cms_content_push_v1",
    );
    assert.equal(
      payloadProfileFromApiUrl(
        "https://orgfarm-b7f9628495-dev-ed.develop.my.salesforce.com/services/apexrest/presentations",
      ),
      "clm_presentation_v1",
    );
    assert.equal(
      payloadProfileFromApiUrl("https://example.my.salesforce.com/services/apexrest/Presentations"),
      "clm_presentation_v1",
    );
    assert.equal(payloadProfileFromApiUrl("not a url /cms/v1/content extra"), "cms_content_push_v1");
    assert.equal(payloadProfileFromApiUrl(""), "clm_presentation_v1");
  });
});

describe("CMS Content Push v1 payload", () => {
  it("resolveCmsPushBrandName prefers document brand when it is a real product name", () => {
    assert.equal(resolveCmsPushBrandName("Emrok", "Glaritus"), "Emrok");
    assert.equal(resolveCmsPushBrandName("ACAROID", null), "ACAROID");
  });

  it("resolveCmsPushBrandName falls back to SKU brand when document brand is Other", () => {
    assert.equal(resolveCmsPushBrandName("Other", "ACAROID"), "ACAROID");
    assert.equal(resolveCmsPushBrandName("other", "Emrok"), "Emrok");
  });

  it("buildCmsContentPushPayload uses SKU brand when document brand is Other", () => {
    const payload = buildCmsContentPushPayload({
      documentNumber: "Allergo_P-2026-0004",
      title: "Redefining the HDM AIT",
      contentType: "promotional",
      documentTypeLabel: "Leave Behind Literature",
      brand: "Other",
      skuBrand: "ACAROID",
      skuCode: "ACAROID-SKU-1",
      approvalCode: "MLR-2026-CV-0047",
      expiresAt: "2026-12-31T00:00:00.000Z",
      slideNo: 1,
      slideName: "Page 1",
      assetFileType: "PDF",
      assetUrl: "https://chiranjeevi-public.s3.ap-south-1.amazonaws.com/allergo/page-0001.pdf",
    });
    assert.equal(payload.brand, "ACAROID");
    assert.notEqual(payload.brand, "Other");
  });

  it("maps promotional CMS fields into CMS Content Push payload", () => {
    const payload = buildCmsContentPushPayload({
      documentNumber: "Hetero_P-2026-0001",
      title: "NP Test -1",
      contentType: "promotional",
      documentTypeLabel: "Leave Behind Literature",
      brand: "Emrok",
      skuCode: "EMROK-SKU-1",
      approvalCode: "MLR-2026-CV-0047",
      expiresAt: "2026-12-31T00:00:00.000Z",
      slideNo: 1,
      slideName: "Efficacy Overview",
      assetFileType: "PDF",
      assetUrl: "https://chiranjeevi-public.s3.ap-south-1.amazonaws.com/hetero/1/7/6_watermarked.pdf",
    });
    assert.equal(payload.cmsDocumentId, "Hetero_P-2026-0001");
    assert.equal(payload.title, "NP Test -1");
    assert.equal(payload.contentType, "Promotional");
    assert.equal(payload.documentType, "Leave Behind Literature");
    assert.equal(payload.brand, "Emrok");
    assert.equal(payload.productSkuCode, "EMROK-SKU-1");
    assert.equal(payload.approvalStatus, CMS_CONTENT_PUSH_APPROVAL_STATUS);
    assert.equal(payload.approvalStatus, "Approved Promotional");
    assert.equal(payload.expiryDate, "2026-12-31");
    assert.equal(payload.mlrReference, "MLR-2026-CV-0047");
    assert.equal(payload.slideNo, 1);
    assert.equal(payload.slideName, "Efficacy Overview");
    assert.equal(payload.assetFileType, "PDF");
    assert.equal(payload.assetUrl.includes("X-Amz-"), false);
    assert.ok(payload.assetUrl.length <= SALESFORCE_ASSET_URL_MAX_LENGTH);
    assert.equal(payload.isTraining, false);
    assert.equal("name" in payload, false);
    assert.equal("slides" in payload, false);
    assert.equal("documentUrl" in payload, false);
  });

  it("sets isTraining to true in CMS Content Push payload when requested with picklist values", () => {
    for (const type of ALLOWED_TRAINING_TYPES) {
      const payload = buildCmsContentPushPayload({
        documentNumber: "Hetero_P-2026-0001",
        title: "NP Test -1",
        contentType: "promotional",
        documentTypeLabel: "Leave Behind Literature",
        brand: "Emrok",
        skuCode: "EMROK-SKU-1",
        approvalCode: "MLR-2026-CV-0047",
        expiresAt: "2026-12-31T00:00:00.000Z",
        slideNo: 1,
        slideName: "Efficacy Overview",
        assetFileType: "PDF",
        assetUrl: "https://chiranjeevi-public.s3.ap-south-1.amazonaws.com/hetero/1/7/6_watermarked.pdf",
        isTraining: true,
        trainingType: type,
      });
      assert.equal(payload.isTraining, true);
      assert.equal(payload.trainingType, type);
    }
  });

  it("never sends stale trainingType when isTraining is false in CMS Content Push", () => {
    const payload = buildCmsContentPushPayload({
      documentNumber: "Hetero_P-2026-0001",
      title: "NP Test -1",
      contentType: "promotional",
      documentTypeLabel: "Leave Behind Literature",
      brand: "Emrok",
      skuCode: "EMROK-SKU-1",
      approvalCode: "MLR-2026-CV-0047",
      expiresAt: "2026-12-31T00:00:00.000Z",
      slideNo: 1,
      slideName: "Efficacy Overview",
      assetFileType: "PDF",
      assetUrl: "https://chiranjeevi-public.s3.ap-south-1.amazonaws.com/hetero/1/7/6_watermarked.pdf",
      isTraining: false,
      trainingType: "Medical", // stale selection from previous UI state
    });
    assert.equal(payload.isTraining, false);
    assert.equal(payload.trainingType, null);
  });

  it("isAllowedTrainingType validates only the 4 exact picklist values", () => {
    assert.equal(isAllowedTrainingType("Medical"), true);
    assert.equal(isAllowedTrainingType("Compliance and Policy"), true);
    assert.equal(isAllowedTrainingType("Company Communication"), true);
    assert.equal(isAllowedTrainingType("References"), true);
    assert.equal(isAllowedTrainingType("medical"), false); // exact case required
    assert.equal(isAllowedTrainingType("Sales"), false);
    assert.equal(isAllowedTrainingType(""), false);
    assert.equal(isAllowedTrainingType(null), false);
    assert.equal(isAllowedTrainingType(undefined), false);
  });

  it("maps content type, file type, ISO date, and approval status from the document", () => {
    assert.equal(mapCmsPushContentType("promotional"), "Promotional");
    assert.equal(mapCmsPushContentType("non_promotional"), "Non-Promotional");
    assert.equal(mapCmsPushContentType("non-promotional"), "Non-Promotional");
    assert.equal(mapCmsPushAssetFileType("application/pdf", "x.docx"), "PDF");
    assert.equal(mapCmsPushAssetFileType("application/vnd.ms-powerpoint", "deck.ppt"), "PPT");
    assert.equal(toIsoDate("2026-12-31T08:00:00.000Z"), "2026-12-31");
    assert.equal(toIsoDate(null), "");
    assert.equal(mapCmsPushApprovalStatus("promotional"), "Approved Promotional");
    assert.equal(mapCmsPushApprovalStatus("non_promotional"), "Approved Non Promotional");
    assert.equal(
      mapCmsPushApprovalStatus("promotional", "Approved Non Promotional"),
      "Approved Non Promotional",
    );
    const np = buildCmsContentPushPayload({
      documentNumber: "Wockhardt_NP-2026-0001",
      title: "NP Test -1",
      contentType: "non_promotional",
      documentTypeLabel: "Product Monograph",
      brand: "BioNX",
      skuCode: null,
      approvalCode: "MED-AUT-IND-Q3-26-0001",
      expiresAt: "2027-08-17T09:44:54.388Z",
      stageName: "Approved Non Promotional",
      slideNo: 1,
      slideName: "NP Test -1",
      assetFileType: "PDF",
      assetUrl: "https://chiranjeevi-public.s3.ap-south-1.amazonaws.com/hetero/1/6/5_watermarked.pdf",
    });
    assert.equal(np.contentType, "Non-Promotional");
    assert.equal(np.approvalStatus, "Approved Non Promotional");
    assert.equal(np.brand, "BioNX");
  });

  it("rejects assetUrl longer than Salesforce Asset_URL__c (255)", () => {
    assert.throws(
      () =>
        buildCmsContentPushPayload({
          documentNumber: "DOC-1",
          title: "T",
          contentType: "promotional",
          documentTypeLabel: null,
          brand: "Emrok",
          skuCode: null,
          approvalCode: null,
          expiresAt: null,
          slideNo: 1,
          slideName: "T",
          assetFileType: "PDF",
          assetUrl: `https://example.s3.amazonaws.com/f.pdf?sig=${"x".repeat(300)}`,
        }),
      /Asset_URL__c max length/,
    );
  });

  it("treats soft-accept (no presentationId) as not persisted", () => {
    const r = parseCmsContentPushResponse(200, {
      success: true,
      message: "approvalStatus is not Approved Promotional",
    });
    assert.equal(r.success, false);
    assert.equal(r.salesforce_id, null);
  });

  it("stores presentationId when CMS Content Push persists", () => {
    const r = parseCmsContentPushResponse(200, {
      success: true,
      message: "Synced Hetero_P-2026-0001 slide 1",
      presentationId: "a0Xabc",
      slideId: "a0uxyz",
      approvedContentId: "a0dzzz",
      slideNo: 1,
    });
    assert.equal(r.success, true);
    assert.equal(r.salesforce_id, "a0Xabc");
    assert.equal(r.error, null);
  });

  it("parseCmsContentPushResponse surfaces Apex FORBIDDEN array", () => {
    const r = parseCmsContentPushResponse(403, [
      { errorCode: "FORBIDDEN", message: "You do not have access to the Apex class named: CMSContentReceiver" },
    ]);
    assert.equal(r.success, false);
    assert.equal(r.error, "You do not have access to the Apex class named: CMSContentReceiver");
  });
});

describe("PDF page split for CMS Content Push", () => {
  it("builds per-page storage keys and splits a 2-page PDF", async () => {
    assert.equal(pageStorageKey(12, 9, 1), "distribution/12/9/page-0001.pdf");
    const { PDFDocument } = await import("pdf-lib");
    const src = await PDFDocument.create();
    src.addPage();
    src.addPage();
    const pages = await splitPdfToPageBuffers(Buffer.from(await src.save()));
    assert.equal(pages.length, 2);
  });
});

describe("CRM secrets in logs", () => {
  it("sanitizeLogPayload never keeps tokens or secrets", () => {
    const cleaned = sanitizeLogPayload({
      Authorization: "Bearer abc",
      access_token: "tok",
      client_secret: "shh",
      name: "Test -1",
    }) as Record<string, unknown>;
    assert.equal(cleaned.Authorization, "***REDACTED***");
    assert.equal(cleaned.access_token, "***REDACTED***");
    assert.equal(cleaned.client_secret, "***REDACTED***");
    assert.equal(cleaned.name, "Test -1");
  });

  it("GET public CRM config never includes the secret", () => {
    const row: CrmOAuthRow = {
      tenant_id: 1,
      token_name: "Salesforce",
      grant_type: "client_credentials",
      access_token_url: "https://example.my.salesforce.com/services/oauth2/token",
      client_id: "cid",
      client_secret_enc: encryptCrmSecret("super-secret"),
      scope: "",
      client_auth: "basic",
      api_url: "https://example.my.salesforce.com/services/apexrest/presentations",
      enabled: 1,
      created_at: "2026-08-25 00:00:00",
      updated_at: null,
    };
    const pub = toPublicCrmOAuth(row);
    assert.equal(JSON.stringify(pub).includes("super-secret"), false);
    assert.equal("client_secret_enc" in pub, false);
  });
});

describe("unsigned S3 object URL", () => {
  it("builds virtual-hosted HTTPS URL without signature query params", () => {
    const url = buildPublicS3ObjectUrl(
      "my-bucket",
      "ap-south-1",
      "2/1/1_watermarked.pdf",
    );
    assert.equal(
      url,
      "https://my-bucket.s3.ap-south-1.amazonaws.com/2/1/1_watermarked.pdf",
    );
    assert.equal(url.includes("X-Amz-"), false);
    assert.equal(url.includes("?"), false);
  });

  it("URI-encodes path segments", () => {
    const url = buildPublicS3ObjectUrl("b", "us-east-1", "a/file name.pdf");
    assert.equal(url, "https://b.s3.us-east-1.amazonaws.com/a/file%20name.pdf");
  });
});

describe("Training persistence and last-send state", () => {
  it("persistDistributionState updates document and version for Training with valid Training Type", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const mockTdb = {
      run: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { changes: 1 };
      },
    } as any;

    await persistDistributionState(mockTdb, {
      documentId: 42,
      documentVersionId: 7,
      isTraining: true,
      trainingType: "Medical",
    });

    assert.equal(queries.length, 2);
    // Version update
    assert.ok(queries[0].sql.includes("UPDATE document_versions"));
    assert.deepEqual(queries[0].params, [1, "Medical", "training", 7]);
    // Document update
    assert.ok(queries[0].sql.includes("UPDATE document_versions"));
    assert.deepEqual(queries[1].params, [1, "Medical", 1, 42]);
  });

  it("persistDistributionState clears training type and resets content type for Promotional", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const mockTdb = {
      run: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { changes: 1 };
      },
    } as any;

    await persistDistributionState(mockTdb, {
      documentId: 42,
      documentVersionId: 7,
      isTraining: false,
      trainingType: "Medical", // stale selection must be ignored
    });

    assert.equal(queries.length, 2);
    assert.ok(queries[0].sql.includes("UPDATE document_versions"));
    assert.deepEqual(queries[0].params, [0, null, "promotional", 7]);
    assert.ok(queries[1].sql.includes("UPDATE documents"));
    assert.deepEqual(queries[1].params, [0, null, 0, 42]);
  });

  it("persistDistributionState preserves versions when documentVersionId is omitted", async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const mockTdb = {
      run: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { changes: 1 };
      },
    } as any;

    await persistDistributionState(mockTdb, {
      documentId: 99,
      isTraining: true,
      trainingType: "References",
    });

    assert.equal(queries.length, 1);
    assert.ok(queries[0].sql.includes("UPDATE documents"));
    assert.deepEqual(queries[0].params, [1, "References", 1, 99]);
  });

  it("getLastSuccessfulSend retrieves training flags and version id", async () => {
    const mockTdb = {
      get: async (sql: string, params: unknown[] = []) => {
        assert.ok(sql.includes("crm_distribution_log"));
        assert.deepEqual(params, [42, 7]);
        return {
          initiated_at: "2026-10-16 10:00:00",
          salesforce_id: "a0X0001",
          is_training: 1,
          training_type: "Compliance and Policy",
          document_version_id: 7,
          request_json: null,
        };
      },
    } as any;

    const res = await getLastSuccessfulSend(mockTdb, 42, 7);
    assert.ok(res);
    assert.equal(res.initiated_at, "2026-10-16 10:00:00");
    assert.equal(res.salesforce_id, "a0X0001");
    assert.equal(res.is_training, true);
    assert.equal(res.training_type, "Compliance and Policy");
    assert.equal(res.document_version_id, 7);
  });

  it("getLastSuccessfulSend falls back to request_json when log column is null (backwards compat)", async () => {
    const mockTdb = {
      get: async () => ({
        initiated_at: "2026-10-16 09:00:00",
        salesforce_id: "a0X0002",
        is_training: null,
        training_type: null,
        document_version_id: null,
        request_json: JSON.stringify({ isTraining: true, trainingType: "Company Communication" }),
      }),
    } as any;

    const res = await getLastSuccessfulSend(mockTdb, 42);
    assert.ok(res);
    assert.equal(res.is_training, true);
    assert.equal(res.training_type, "Company Communication");
  });
});

