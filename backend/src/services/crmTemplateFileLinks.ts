import crypto from "node:crypto";
import { config } from "../config/env.js";
import { SALESFORCE_ASSET_URL_MAX_LENGTH, assertSalesforceAssetUrl } from "./crmDistribution.js";

/**
 * The link Salesforce and the iPad use to download a published template's file.
 *
 * It is a short, permanent CMS link, not a signed S3 URL: a SigV4 link is about 480 characters (over 1,000 with
 * temporary credentials) and expires after at most 7 days, while Salesforce's `Asset_URL__c` holds 255 characters
 * and the iPad re-downloads the file whenever it syncs. The token is an HMAC over (tenant, template, hash prefix),
 * so it cannot be guessed; the file is the approved wording, which Salesforce publishes to every rep anyway.
 *
 *   {base}/api/public-template/{tenantId}-{lifecycleId}-{hash16}-{signature}
 */
const HASH_PREFIX = 16;
const SIGNATURE_LENGTH = 22;
export const TEMPLATE_FILE_PATH = "/api/public-template";

const sign = (tenantId: number, lifecycleId: number, hashPrefix: string) =>
  crypto
    .createHmac("sha256", `crm-template-files:${config.sessionSecret}`)
    .update(`${tenantId}|${lifecycleId}|${hashPrefix}`)
    .digest("base64url")
    .slice(0, SIGNATURE_LENGTH);

/** Where the file is stored: the same key at publish time and when it is served. */
export const templateFileKey = (tenantId: number, cmsDocumentId: string, version: number, contentHash: string) =>
  `crm-email-templates/${tenantId}/${cmsDocumentId}/v${version}-${contentHash.slice(0, HASH_PREFIX)}.json`;

/** The link to put in `assetUrl`. Throws when it would not fit Salesforce's field. */
export function templateFileUrl(baseUrl: string, tenantId: number, lifecycleId: number, contentHash: string): string {
  const prefix = contentHash.slice(0, HASH_PREFIX);
  const token = `${tenantId}-${lifecycleId}-${prefix}-${sign(tenantId, lifecycleId, prefix)}`;
  return assertSalesforceAssetUrl(`${baseUrl.replace(/\/+$/, "")}${TEMPLATE_FILE_PATH}/${token}`);
}

export interface TemplateFileToken {
  tenantId: number;
  lifecycleId: number;
  hashPrefix: string;
}

/** The parts of a link token, or null when it is malformed or its signature is wrong. */
export function parseTemplateFileToken(token: string): TemplateFileToken | null {
  const m = /^(\d{1,9})-(\d{1,9})-([0-9a-f]{16})-([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return null;
  const [, tenant, lifecycle, hashPrefix, signature] = m;
  const expected = sign(Number(tenant), Number(lifecycle), hashPrefix);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { tenantId: Number(tenant), lifecycleId: Number(lifecycle), hashPrefix };
}

export { SALESFORCE_ASSET_URL_MAX_LENGTH };
