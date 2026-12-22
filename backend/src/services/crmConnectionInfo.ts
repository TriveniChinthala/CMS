// ---------------------------------------------------------------------------
// What a Salesforce admin needs to call this CMS: the URL, the credential and a
// sample request. The CMS does NOT send emails — Salesforce / the iPad send them
// with their own mail settings — it only RECEIVES a log entry for each one
// (which template was used, and the outcome). The CMS is multi-tenant but has ONE
// base URL per deployment: the bearer API key identifies the tenant.
// ---------------------------------------------------------------------------

export const CRM_EMAIL_LOG_PATH = "/api/integrations/crm/email-log";
export const CRM_PING_PATH = "/api/integrations/crm/ping";
export const CRM_VIEW_LINKS_PATH = "/api/integrations/crm/view-links";

export interface CrmConnectionInfo {
  /** Base URL of this CMS deployment (Salesforce Named Credential "URL"). */
  baseUrl: string;
  /** Path Apex appends to the Named Credential: callout:<name>/api/... */
  logPath: string;
  /** Full URL (base + path), e.g. for curl / Postman. */
  logUrl: string;
  /** GET endpoint that validates URL + key + scope (connection test / heartbeat); logs nothing. */
  pingUrl: string;
  pingCurl: string;
  /** POST: view-only CMS links for the documents a rep attached to an email (instead of storage URLs). */
  viewLinksUrl: string;
  viewLinksSampleRequest: Record<string, unknown>;
  authHeader: string;
  requiredScope: "crm:send-email";
  /** True when the host is not reachable from Salesforce's cloud (localhost / private IP). */
  baseUrlReachableFromSalesforce: boolean;
  sampleRequest: Record<string, unknown>;
  sampleCurl: string;
  responses: Array<{ status: number; error: string | null; meaning: string }>;
}

/** Strip trailing slashes; keep scheme + host (+ optional path prefix). */
export function normalizePublicBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  return (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h.endsWith(".local") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/**
 * The public base URL: `PUBLIC_BASE_URL` when set (needed behind proxies and
 * tunnels), otherwise the scheme and host the admin reached the CMS on.
 */
export function resolvePublicBaseUrl(req: { protocol: string; get(name: string): string | undefined }): string {
  const fromEnv = process.env.PUBLIC_BASE_URL?.trim();
  if (fromEnv) return normalizePublicBaseUrl(fromEnv);
  return resolveRequestBaseUrl(req);
}

/**
 * The address this request was made on, ignoring PUBLIC_BASE_URL. An admin's preview loads its pictures from the
 * server the admin is using, so it works before the configured public address serves them (or when it is another host).
 */
export function resolveRequestBaseUrl(req: { protocol: string; get(name: string): string | undefined }): string {
  const host = req.get("host") ?? "localhost";
  // A proxy that does not pass X-Forwarded-Proto makes the request look like plain http. A real domain name
  // (cmsbeta.sciagen.ai) is served over HTTPS, and a link a doctor opens must be too; an IP or a local
  // address keeps the scheme it was reached on.
  const dnsName = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(host) && !/^\d+(\.\d+){3}(:\d+)?$/.test(host) && !isPrivateHost(host);
  return normalizePublicBaseUrl(`${dnsName ? "https" : req.protocol}://${host}`);
}

export function buildCrmConnectionInfo(baseUrlRaw: string, opts: { sampleCmsDocumentId?: string } = {}): CrmConnectionInfo {
  const baseUrl = normalizePublicBaseUrl(baseUrlRaw);
  const logUrl = `${baseUrl}${CRM_EMAIL_LOG_PATH}`;
  const sampleRequest = {
    requestId: "<Sent_Email__c.Client_Id__c>",
    cmsDocumentId: opts.sampleCmsDocumentId ?? "Allergo_E-2026-0001",
    templateVersion: "1.0",
    status: "sent",
    statusMessage: null,
    sentAt: "2026-10-28T09:30:00Z",
    channel: "ipad",
    repName: "Asha Rao",
    recipientEmail: "dr.smith@hospital.org",
    crmRecordRef: "<Sent_Email__c.Id>",
  };
  let host = "";
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* malformed → treated as unreachable below */
  }
  return {
    baseUrl,
    logPath: CRM_EMAIL_LOG_PATH,
    logUrl,
    pingUrl: `${baseUrl}${CRM_PING_PATH}`,
    viewLinksUrl: `${baseUrl}${CRM_VIEW_LINKS_PATH}`,
    viewLinksSampleRequest: {
      requestId: "<Sent_Email__c.Client_Id__c>",
      templateCmsDocumentId: opts.sampleCmsDocumentId ?? "Allergo_E-2026-0001",
      documents: ["Allergo_P-2026-0085"],
    },
    pingCurl: `curl -H 'Authorization: Bearer <CMS API key>' '${baseUrl}${CRM_PING_PATH}'`,
    authHeader: "Authorization: Bearer <CMS API key>",
    requiredScope: "crm:send-email",
    baseUrlReachableFromSalesforce: Boolean(host) && !isPrivateHost(host) && baseUrl.startsWith("https://"),
    sampleRequest,
    sampleCurl: [
      `curl -X POST '${logUrl}' \\`,
      `  -H 'Authorization: Bearer <CMS API key>' \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -d '${JSON.stringify(sampleRequest)}'`,
    ].join("\n"),
    responses: [
      { status: 200, error: null, meaning: "Logged (or an earlier report with the same requestId was updated). Body: { ok, requestId, matched, duplicate }. matched=false means the CMS does not know that template; the report is still stored." },
      { status: 207, error: null, meaning: "Batch ({ entries: [...] }): some entries were rejected; see results[]." },
      { status: 400, error: "invalid_email_log / invalid_batch_size", meaning: "Malformed entry; details.fields lists the problems. Batches take 1-50 entries." },
      { status: 401, error: "missing_or_invalid_api_key", meaning: "Bad key, revoked key or the key lacks the crm:send-email scope." },
      { status: 403, error: "crm_connection_disabled", meaning: "Logging is switched off for this tenant by the platform administrator." },
      { status: 409, error: "request_id_conflict", meaning: "That requestId was already logged for a different template." },
      { status: 200, error: null, meaning: "POST /crm/view-links answers { links: [{ cmsDocumentId, ok, url, expiresAt } | { cmsDocumentId, ok: false, error }] }. error is one of not_found, not_distributed, not_allowed, not_eligible, not_viewable, revoked." },
      { status: 410, error: "send_email_retired", meaning: "POST /crm/send-email no longer exists: the CMS does not send emails. Use /crm/email-log." },
      { status: 429, error: "rate_limit_exceeded", meaning: "Too many requests for this key (default 60/min). Send entries in batches." },
    ],
  };
}
