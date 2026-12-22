import "./helpers/loadTestEnv.js";
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildCrmConnectionInfo,
  resolvePublicBaseUrl,
  CRM_EMAIL_LOG_PATH,
} from "../src/services/crmConnectionInfo.js";

const req = (protocol: string, host: string) => ({ protocol, get: (n: string) => (n === "host" ? host : undefined) });

describe("CRM connection info for Salesforce", () => {
  const saved = process.env.PUBLIC_BASE_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = saved;
  });

  it("builds the endpoint from the deployment URL; one URL for every tenant", () => {
    const info = buildCrmConnectionInfo("https://cms.sciagen.ai/");
    assert.equal(info.baseUrl, "https://cms.sciagen.ai");
    assert.equal(info.logPath, CRM_EMAIL_LOG_PATH);
    assert.equal(info.logUrl, "https://cms.sciagen.ai/api/integrations/crm/email-log");
    assert.equal(info.requiredScope, "crm:send-email");
    assert.equal(info.pingUrl, "https://cms.sciagen.ai/api/integrations/crm/ping");
    assert.ok(info.pingCurl.includes(info.pingUrl));
    assert.equal(info.viewLinksUrl, "https://cms.sciagen.ai/api/integrations/crm/view-links");
    assert.deepEqual(Object.keys(info.viewLinksSampleRequest), ["requestId", "templateCmsDocumentId", "documents"]);
    assert.ok(info.sampleCurl.includes(info.logUrl));
    assert.ok(info.baseUrlReachableFromSalesforce);
    assert.ok(info.responses.some((r) => r.status === 410 && r.error === "send_email_retired"));
    assert.equal(info.sampleRequest.cmsDocumentId, "Allergo_E-2026-0001");
    assert.equal(buildCrmConnectionInfo("https://x.example", { sampleCmsDocumentId: "Doc_E-1" }).sampleRequest.cmsDocumentId, "Doc_E-1");
  });

  it("flags URLs Salesforce cannot reach (localhost, private IPs, plain http)", () => {
    for (const u of ["http://localhost:3000", "https://localhost:3000", "https://192.168.1.20", "https://10.0.0.5:8443", "https://127.0.0.1", "http://cms.sciagen.ai"]) {
      assert.equal(buildCrmConnectionInfo(u).baseUrlReachableFromSalesforce, false, u);
    }
    assert.equal(buildCrmConnectionInfo("https://abc123.ngrok-free.app").baseUrlReachableFromSalesforce, true);
  });

  it("PUBLIC_BASE_URL wins over the request host", () => {
    delete process.env.PUBLIC_BASE_URL;
    assert.equal(resolvePublicBaseUrl(req("http", "localhost:3000")), "http://localhost:3000");
    process.env.PUBLIC_BASE_URL = "https://cmsdev.sciagen.ai/";
    assert.equal(resolvePublicBaseUrl(req("http", "localhost:3000")), "https://cmsdev.sciagen.ai");
  });
});

describe("resolvePublicBaseUrl", () => {
  const req = (protocol: string, host: string) => ({ protocol, get: (n: string) => (n.toLowerCase() === "host" ? host : undefined) });

  it("serves a real domain over https even when a proxy hid the scheme, and leaves IPs and local hosts alone", async () => {
    const { resolvePublicBaseUrl } = await import("../src/services/crmConnectionInfo.js");
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      assert.equal(resolvePublicBaseUrl(req("http", "cmsbeta.sciagen.ai")), "https://cmsbeta.sciagen.ai");
      assert.equal(resolvePublicBaseUrl(req("https", "cms.sciagen.ai")), "https://cms.sciagen.ai");
      assert.equal(resolvePublicBaseUrl(req("http", "127.0.0.1:3000")), "http://127.0.0.1:3000");
      assert.equal(resolvePublicBaseUrl(req("http", "localhost:5173")), "http://localhost:5173");
      assert.equal(resolvePublicBaseUrl(req("http", "3.110.4.5")), "http://3.110.4.5");
      assert.equal(resolvePublicBaseUrl(req("http", "cms.internal.local")), "http://cms.internal.local");
      process.env.PUBLIC_BASE_URL = "https://cmsdev.sciagen.ai/";
      assert.equal(resolvePublicBaseUrl(req("http", "anything.example")), "https://cmsdev.sciagen.ai", "a configured address wins");
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = saved;
    }
  });
});
