// Per-tenant Salesforce CRM OAuth (client_credentials).
//
// Mirrors services/emailConfig.ts / storageConfig.ts:
//   - One row per tenant in tenant_crm_oauth_settings.
//   - Client secret AES-256-GCM encrypted with a CRM-specific salt
//     (sciagen-crm-secret-v1) — MUST NOT reuse S3 / SSO / email salts.
//   - GET APIs never return the secret; empty PUT keeps the stored value.

import crypto from "node:crypto";
import dns from "node:dns";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";

// Windows/undici often tries IPv6 first and fails with a bare "fetch failed".
dns.setDefaultResultOrder("ipv4first");

const CRM_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-crm-secret-v1",
  32,
);

export type CrmClientAuth = "basic" | "body";

export interface CrmOAuthRow {
  tenant_id: number;
  token_name: string;
  grant_type: string;
  access_token_url: string;
  client_id: string;
  client_secret_enc: string | null;
  scope: string;
  client_auth: CrmClientAuth;
  api_url: string;
  email_api_url?: string | null;
  endpoints_json?: string | null;
  enabled: number;
  /** Per-function switches set by the platform admin (migration 139). Missing = on. */
  distribution_enabled?: number | null;
  email_template_enabled?: number | null;
  /** Rep fields / attached documents (schemaVersion 2) may be published: iPad and Salesforce support them (migration 141). */
  rich_templates_enabled?: number | null;
  /** Migration 180: pasted HTML in email designs (off unless the platform admin switches it on). */
  html_import_enabled?: number | null;
  /** Document preview links go inside the email body instead of being picked as attachments (migration 149). Missing = on. */
  inline_document_links_enabled?: number | null;
  /** Salesforce reads the CMS preview link sent with each document id (migration 163). Missing = off. */
  salesforce_preview_links_enabled?: number | null;
  /** MLR review for email templates (migration 158): off (default) | optional | required. */
  created_at: string;
  updated_at: string | null;
}

export interface PublicCrmOAuth {
  token_name: string;
  grant_type: string;
  access_token_url: string;
  has_client_id: boolean;
  has_client_secret: boolean;
  scope: string;
  client_auth: CrmClientAuth;
  api_url: string;
  email_api_url: string;
  endpoints: Record<string, string>;
  enabled: boolean;
  /** Per-function switches: a disabled function is hidden from the tenant and refused by the API. */
  functions: { distribution: boolean; email_template: boolean };
  /** Platform admin confirmed the iPad and Salesforce handle schemaVersion 2 templates. */
  rich_templates_enabled: boolean;
  html_import_enabled: boolean;
  /** Documents reach the doctor as labelled preview links written into the email body. */
  inline_document_links_enabled: boolean;
  /** Salesforce was changed to use the preview link of a document sent as an id (see migration 163). */
  salesforce_preview_links_enabled: boolean;
  /** MLR review for email templates: off (the current flow), optional, or required (all three reviewers). */
  complete: boolean;
  updated_at: string | null;
}

function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function decryptSecret(stored: string, key: Buffer): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function encryptCrmSecret(plain: string): string {
  return encryptSecret(plain, CRM_ENC_KEY);
}

export function decryptCrmSecret(stored: string): string {
  return decryptSecret(stored, CRM_ENC_KEY);
}

/** True when ciphertext looks like a CRM AES blob (not empty / whitespace / garbage). */
export function hasStoredCrmSecret(enc: string | null | undefined): boolean {
  return Boolean(enc && enc.trim().startsWith("v1:"));
}

export function tryDecryptCrmSecret(enc: string | null | undefined): string | null {
  if (!hasStoredCrmSecret(enc)) return null;
  try {
    const plain = decryptCrmSecret(enc!.trim());
    return plain ? plain : null;
  } catch {
    return null;
  }
}

export async function getCrmOAuthSettings(tdb: TenantDb): Promise<CrmOAuthRow | null> {
  return (
    (await tdb.get<CrmOAuthRow>("SELECT * FROM tenant_crm_oauth_settings", [])) ??
    null
  );
}

export function isCrmOAuthComplete(row: CrmOAuthRow | null): boolean {
  return Boolean(
    row &&
      row.access_token_url?.trim() &&
      row.client_id?.trim() &&
      hasStoredCrmSecret(row.client_secret_enc) &&
      row.api_url?.trim(),
  );
}

/** Is a CRM function (distribution / approved email) switched on for the tenant? No settings row = off. */
export function isCrmFunctionEnabled(row: CrmOAuthRow | null, fn: "distribution" | "email_template"): boolean {
  if (!row) return false;
  const flag = fn === "distribution" ? row.distribution_enabled : row.email_template_enabled;
  return flag !== 0;
}

/** May templates with rep fields or attached documents (schemaVersion 2) be published for this tenant? On unless the platform admin turned it off. */
/** Pasted HTML in email designs (plan Phase 5): off unless the platform admin switched it on. */
export function isHtmlImportEnabled(row: CrmOAuthRow | null): boolean {
  return row?.html_import_enabled === 1;
}

export function isRichTemplatesEnabled(row: CrmOAuthRow | null): boolean {
  return row?.rich_templates_enabled !== 0;
}

/** Do documents reach the doctor as preview links written into the email body (on unless the platform admin turned it off)? */
export function isInlineDocumentLinksEnabled(row: CrmOAuthRow | null): boolean {
  return row?.inline_document_links_enabled !== 0;
}

/** Has the platform admin confirmed that Salesforce uses the CMS preview link of a document sent as an id (off unless confirmed)? */
export function isSalesforcePreviewLinksEnabled(row: CrmOAuthRow | null): boolean {
  return row?.salesforce_preview_links_enabled === 1;
}

/** Credentials complete, the connection on, and the given function switched on (default: distribution). */
export function isCrmOAuthReady(row: CrmOAuthRow | null, fn: "distribution" | "email_template" = "distribution"): boolean {
  return isCrmOAuthComplete(row) && row?.enabled === 1 && isCrmFunctionEnabled(row, fn);
}

/** True when CRM OAuth is complete, enabled, and ready for either CLM or Email publishing. */
export function isAnyCrmOAuthReady(row: CrmOAuthRow | null): boolean {
  return isCrmOAuthReady(row, "distribution") || isCrmOAuthReady(row, "email_template");
}

/**
 * What the tenant sees of each CRM function: the single rule every screen, route, job and notification
 * follows. A function exists for a tenant only while the platform admin's connection is complete, the
 * connection's Enabled switch is on AND that function's own switch is on. Otherwise the tenant sees
 * nothing of it (settings and data are kept; switching back on brings everything back).
 */
export function crmFunctionsForTenant(row: CrmOAuthRow | null): { distribution: boolean; email_template: boolean; rich_templates: boolean; inline_document_links: boolean; html_import: boolean } {
  return {
    distribution: isCrmOAuthReady(row, "distribution"),
    email_template: isCrmOAuthReady(row, "email_template"),
    rich_templates: isRichTemplatesEnabled(row),
    html_import: isHtmlImportEnabled(row),
    inline_document_links: isInlineDocumentLinksEnabled(row),
  };
}

/** The menu entry (frontend/src/lib/tenantMenu.ts) that follows the Approved Email switch. */
export const CRM_EMAIL_MENU_PATH = "/app/admin/crm-email-templates";

/** The tenant's switched-on menu items, plus CRM Email while the platform admin has Approved Email on. */
export function withCrmMenuItems(items: readonly string[] | null | undefined, functions: { email_template: boolean }): string[] {
  const base = [...(items ?? [])];
  return functions.email_template && !base.includes(CRM_EMAIL_MENU_PATH) ? [...base, CRM_EMAIL_MENU_PATH] : base;
}

/** Tenant-level: the Approved Email feature exists for this tenant (see crmFunctionsForTenant). */
export async function isCrmEmailFeatureEnabled(tdb: TenantDb): Promise<boolean> {
  return crmFunctionsForTenant(await getCrmOAuthSettings(tdb)).email_template;
}

export type CrmFunction = "distribution" | "email_template" | string;

/** Longest allowed endpoint-map key (function name). */
export const CRM_ENDPOINT_KEY_MAX = 80;

/**
 * Parse and validate a tenant's per-function endpoint map (the `endpoints_json`
 * column / PUT payload): a JSON object of function name -> HTTPS URL, keys at
 * most CRM_ENDPOINT_KEY_MAX characters. Throws Error("invalid_endpoints: ...").
 * Empty values are dropped.
 */
export function parseEndpointsJson(raw: string | Record<string, unknown> | null | undefined): Record<string, string> {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return {};
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error("invalid_endpoints: not valid JSON");
    }
  }
  if (obj == null) return {};
  if (typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("invalid_endpoints: must be a JSON object");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key) continue;
    if (key.length > CRM_ENDPOINT_KEY_MAX) {
      throw new Error(`invalid_endpoints: key longer than ${CRM_ENDPOINT_KEY_MAX} characters`);
    }
    const val = typeof v === "string" ? v.trim() : "";
    if (!val) continue;
    if (!isHttpsUrl(val)) throw new Error(`invalid_endpoints: ${key} must be an HTTPS URL`);
    out[key] = val;
  }
  return out;
}

/**
 * Salesforce URL for a CRM function. The email-template URL must be set
 * explicitly (`endpoints.email_template` or `email_api_url`); it is never
 * guessed from `api_url`. Returns "" when not configured.
 */
export function getCrmEndpoint(
  settings: CrmOAuthRow | null | undefined,
  fn: CrmFunction,
): string {
  if (!settings) return "";
  let endpoints: Record<string, string> = {};
  try {
    endpoints = parseEndpointsJson(settings.endpoints_json);
  } catch {
    /* a corrupt map is ignored; the explicit URL columns still apply */
  }
  if (endpoints[fn]) return endpoints[fn];
  if (fn === "email_template") return settings.email_api_url?.trim() || "";
  return settings.api_url?.trim() || "";
}

export function toPublicCrmOAuth(row: CrmOAuthRow | null): PublicCrmOAuth {
  let endpoints: Record<string, string> = {};
  try {
    if (row?.endpoints_json) {
      endpoints = JSON.parse(row.endpoints_json) as Record<string, string>;
    }
  } catch {}
  if (row?.api_url) endpoints["distribution"] = row.api_url;
  if (row?.email_api_url) endpoints["email_template"] = row.email_api_url;

  return {
    token_name: row?.token_name || "Salesforce",
    grant_type: row?.grant_type || "client_credentials",
    access_token_url: row?.access_token_url ?? "",
    has_client_id: Boolean(row?.client_id?.trim()),
    has_client_secret: hasStoredCrmSecret(row?.client_secret_enc),
    scope: row?.scope ?? "",
    client_auth: row?.client_auth === "body" ? "body" : "basic",
    api_url: row?.api_url ?? "",
    email_api_url: row?.email_api_url ?? "",
    endpoints,
    enabled: row?.enabled === 1,
    functions: {
      distribution: isCrmFunctionEnabled(row, "distribution"),
      email_template: isCrmFunctionEnabled(row, "email_template"),
    },
    rich_templates_enabled: isRichTemplatesEnabled(row),
    html_import_enabled: isHtmlImportEnabled(row),
    inline_document_links_enabled: isInlineDocumentLinksEnabled(row),
    salesforce_preview_links_enabled: isSalesforcePreviewLinksEnabled(row),
    complete: isCrmOAuthComplete(row),
    updated_at: row?.updated_at ?? null,
  };
}

const HTTPS_RE = /^https:\/\//i;

export function isHttpsUrl(v: string): boolean {
  if (!HTTPS_RE.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Unwrap Node/undici `fetch failed` so Salesforce send logs show DNS/TLS/reset. */
export function formatNetworkError(e: unknown, label: string): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof Error) {
      const code = (cur as NodeJS.ErrnoException).code;
      const msg = (cur.message || cur.name).trim();
      parts.push(code ? `${msg} (${code})` : msg);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  const detail = [...new Set(parts.filter(Boolean))].join(" — ");
  return detail ? `${label}: ${detail}` : `${label}: fetch failed`;
}

export function isRetryableNetworkError(e: unknown): boolean {
  const text = formatNetworkError(e, "n");
  return /fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|UND_ERR|socket|other side closed/i.test(
    text,
  );
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 3,
): Promise<Response> {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      last = e;
      if (i === attempts || !isRetryableNetworkError(e)) throw e;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
  throw last;
}

const _tokenCache = new Map<string, { accessToken: string; expiresAtMs: number }>();

export async function fetchSalesforceToken(opts: {
  accessTokenUrl: string;
  clientId: string;
  clientSecret: string;
  clientAuth: CrmClientAuth;
  scope?: string;
}): Promise<string> {
  // The secret is part of the key so a rotated secret never reuses the old token.
  const secretFingerprint = crypto.createHash("sha256").update(opts.clientSecret).digest("hex").slice(0, 16);
  const cacheKey = `${opts.accessTokenUrl}|${opts.clientId}|${opts.clientAuth}|${secretFingerprint}`;
  const cached = _tokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.accessToken;
  }

  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (opts.scope?.trim()) body.set("scope", opts.scope.trim());

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  if (opts.clientAuth === "basic") {
    headers.Authorization =
      "Basic " + Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
  } else {
    body.set("client_id", opts.clientId);
    body.set("client_secret", opts.clientSecret);
  }

  let res: Response;
  try {
    res = await fetchWithRetry(opts.accessTokenUrl, {
      method: "POST",
      headers,
      body,
    });
  } catch (e) {
    logger.warn({ err: formatNetworkError(e, "salesforce_token") }, "salesforce oauth token fetch failed");
    throw new Error(formatNetworkError(e, "salesforce_token"));
  }
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !json.access_token) {
    const msg = json.error_description || json.error || `token_http_${res.status}`;
    logger.warn({ status: res.status }, "salesforce oauth token failed");
    throw new Error(msg);
  }
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 3600;
  _tokenCache.set(cacheKey, {
    accessToken: json.access_token,
    expiresAtMs: Date.now() + expiresIn * 1000,
  });
  return json.access_token;
}

export async function testCrmOAuthConnection(opts: {
  accessTokenUrl: string;
  clientId: string;
  clientSecret: string;
  clientAuth: CrmClientAuth;
  scope?: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    await fetchSalesforceToken(opts);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
