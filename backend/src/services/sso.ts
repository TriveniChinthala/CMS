// Per-tenant OpenID Connect SSO (Task: per-tenant SSO login).
//
// - Config lives in tenant_sso_settings (one row per tenant).
// - The IdP client secret is encrypted at rest with AES-256-GCM using a key
//   derived from SESSION_SECRET (scrypt). The secret is write-only through the
//   admin API and never echoed back to clients.
// - Discovery (issuer metadata) is done via openid-client and cached in-memory
//   for 10 minutes per issuer+client to avoid hammering the IdP.

import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import * as oidc from "openid-client";
import type { Db } from "../db/pg/index";
import type { TenantDb } from "../db/pg/tenantDb";
import { createUser, genTempPassword } from "./userProvisioning";
import { config as appConfig } from "../config/env";

// Derived once per process; scrypt with a fixed app-scoped salt. The threat
// model is "DB file leaks without the environment" — the env secret stays out
// of the database.
const ENC_KEY = crypto.scryptSync(appConfig.sessionSecret, "sciagen-sso-secret-v1", 32);

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(stored: string): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    ENC_KEY,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export interface SsoSettingsRow {
  tenant_id: number;
  issuer_url: string;
  client_id: string;
  client_secret_enc: string;
  enabled: number;
  enforce: number;
  updated_at: string;
  // Roadmap #11 — just-in-time provisioning (pg-migrations/077).
  jit_provisioning_enabled: number;
  jit_default_role_id: number | null;
}

/** Raw-db read (used pre-auth on the login path, keyed by tenant id). */
export async function getSsoSettings(
  db: Db,
  tenantId: number,
): Promise<SsoSettingsRow | undefined> {
  return (await db.get(
    "SELECT * FROM tenant_sso_settings WHERE tenant_id = ?",
    [tenantId],
  )) as SsoSettingsRow | undefined;
}

export function isSsoUsable(row: SsoSettingsRow | undefined): boolean {
  return Boolean(
    row && row.enabled === 1 && row.issuer_url && row.client_id && row.client_secret_enc,
  );
}

// --- SSRF guard --------------------------------------------------------------
//
// The issuer URL is tenant-admin-supplied and used for server-side discovery,
// which is a classic SSRF sink. Before any outbound request we resolve the
// hostname and reject anything that lands on a private / loopback /
// link-local / metadata address. Localhost is only allowed outside
// production (for testing against a local mock IdP).

function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || // "this network"
      a === 10 ||
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local incl. 169.254.169.254 metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const v6 = ip.toLowerCase();
  // Loopback, unspecified, link-local, unique-local, and v4-mapped forms.
  if (v6 === "::1" || v6 === "::") return true;
  if (v6.startsWith("fe80:") || v6.startsWith("fc") || v6.startsWith("fd")) return true;
  if (v6.startsWith("::ffff:")) return isBlockedIp(v6.slice(7));
  return false;
}

export async function assertPublicIssuer(issuerUrl: string): Promise<void> {
  const url = new URL(issuerUrl);
  const isProd = appConfig.isProduction;
  if (url.protocol !== "https:") {
    if (isProd) throw new Error("issuer_must_be_https");
    if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error("issuer_must_be_https");
    }
  }
  const devLocalhost =
    !isProd && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (devLocalhost) return;

  const addrs = net.isIP(url.hostname)
    ? [{ address: url.hostname }]
    : await dns.lookup(url.hostname, { all: true });
  if (addrs.length === 0) throw new Error("issuer_unresolvable");
  for (const { address } of addrs) {
    if (isBlockedIp(address)) throw new Error("issuer_blocked_address");
  }
}

// --- discovery cache ---------------------------------------------------------

interface CacheEntry {
  config: oidc.Configuration;
  expiresAt: number;
}
const discoveryCache = new Map<string, CacheEntry>();
const DISCOVERY_TTL_MS = 10 * 60 * 1000;

export async function getOidcConfiguration(row: SsoSettingsRow): Promise<oidc.Configuration> {
  const clientSecret = decryptSecret(row.client_secret_enc);
  const key = `${row.issuer_url}|${row.client_id}`;
  const hit = discoveryCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.config;

  await assertPublicIssuer(row.issuer_url);
  const config = await oidc.discovery(
    new URL(row.issuer_url),
    row.client_id,
    clientSecret,
  );
  discoveryCache.set(key, { config, expiresAt: Date.now() + DISCOVERY_TTL_MS });
  return config;
}

export function invalidateDiscoveryCache(issuerUrl: string, clientId: string): void {
  discoveryCache.delete(`${issuerUrl}|${clientId}`);
}

/**
 * Absolute redirect URI for the OIDC callback. Pinned to a trusted configured
 * origin when available (SSO_BASE_URL env override, else the first published
 * domain in REPLIT_DOMAINS) so a spoofed Host header can never influence the
 * redirect_uri sent to the IdP. Falls back to the request host only in
 * development where no published domain exists.
 */
export function buildRedirectUri(proto: string, host: string): string {
  return `${buildBaseUrl(proto, host)}/api/auth/sso/callback`;
}

/**
 * The trusted origin this deployment publishes itself at, with no trailing
 * slash. Split out of buildRedirectUri because the SP metadata document needs
 * the same pinned base to build an entity id, and the two must never disagree
 * — an entity id derived from one origin and an ACS URL from another is the
 * single most common way SSO setup goes wrong.
 */
export function buildBaseUrl(proto: string, host: string): string {
  const pinned =
    appConfig.ssoBaseUrl ??
    (appConfig.replitDomains
      ? `https://${appConfig.replitDomains.split(",")[0].trim()}`
      : undefined);
  const base = pinned ?? `${proto}://${host}`;
  return base.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// Roadmap #11 — just-in-time (JIT) provisioning
// ---------------------------------------------------------------------------

/**
 * Roles a JIT-created account may never be granted, whatever an admin has
 * configured. `tenant-admin` is the whole of the list today because it is the
 * whole of what "privileged" means in this schema: canRead's Path 0 gives it an
 * oversight bypass over every document in the tenant, and routes/admin/* gates
 * on that one slug.
 *
 * Enforced in TWO places on purpose — routes/admin/sso.ts refuses to SAVE a
 * privileged default role (so the admin gets a clear error at configuration
 * time), and assertAssignableDefaultRole below refuses to GRANT one at login
 * time. The second check is not redundant: a role's slug can be edited after
 * the SSO config that points at it was saved, so the value that was safe when
 * stored may not be safe when used. The login-time check is the one that
 * actually holds the line.
 */
export const PRIVILEGED_ROLE_SLUGS = ["tenant-admin"];

/**
 * Resolve the configured default role to an id that is safe to grant.
 * Returns null — meaning "grant no role" — when it is unset, missing, or
 * privileged. Never throws: a misconfigured default role must degrade to a
 * powerless account, not to a failed login or an escalated one.
 */
export async function resolveJitDefaultRoleId(
  tdb: TenantDb,
  roleId: number | null,
): Promise<number | null> {
  if (roleId == null) return null;
  const role = await tdb.get<{ id: number; slug: string | null }>(
    "SELECT id, slug FROM roles WHERE id = ?",
    [roleId],
  );
  if (!role) return null;
  if (role.slug != null && PRIVILEGED_ROLE_SLUGS.includes(role.slug)) return null;
  return role.id;
}

export type JitOutcome =
  | { ok: true; userId: number }
  | { ok: false; reason: "jit_disabled" | "provision_failed" | "user_limit" };

/**
 * Create the `users` row for an SSO identity that has authenticated but has no
 * account yet. Called from the callback ONLY after the IdP's token/nonce/state
 * checks have passed, so `email` is an attribute the IdP has asserted rather
 * than anything the browser supplied.
 *
 * `name` is best-effort: OIDC `name` is not a required claim, and an account
 * with a placeholder name is far better than a failed login, so it falls back
 * to the local-part of the email rather than rejecting.
 */
export async function jitProvisionSsoUser(
  tdb: TenantDb,
  rawDb: Db,
  tenantId: number,
  settings: SsoSettingsRow,
  identity: { email: string; name?: string | null },
): Promise<JitOutcome> {
  if (settings.jit_provisioning_enabled !== 1) return { ok: false, reason: "jit_disabled" };

  const email = identity.email.trim().toLowerCase();
  const name =
    typeof identity.name === "string" && identity.name.trim()
      ? identity.name.trim()
      : email.split("@")[0];

  const roleId = await resolveJitDefaultRoleId(tdb, settings.jit_default_role_id);

  // The account gets a random password it is never told and which is never
  // usable: SSO is how it authenticates. A password_hash is still required
  // (users.password_hash is NOT NULL) and must be a real bcrypt hash of a
  // high-entropy value rather than a sentinel string — a non-hash sentinel
  // would make bcrypt.compare always fail, which is the right behaviour, but a
  // GUESSABLE hash would not. genTempPassword is the same generator the admin
  // reset-password path uses.
  const result = await createUser(tdb, rawDb, tenantId, {
    email,
    name,
    password: genTempPassword(),
    roleIds: roleId == null ? [] : [roleId],
  });

  if (!result.ok) {
    if (result.error === "tenant_user_limit_reached") return { ok: false, reason: "user_limit" };
    return { ok: false, reason: "provision_failed" };
  }
  return { ok: true, userId: result.userId };
}

// ---------------------------------------------------------------------------
// Roadmap #11 — Service Provider metadata
// ---------------------------------------------------------------------------

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Stable per-tenant SP entity id: the deployment origin plus the tenant slug. */
export function buildSpEntityId(baseUrl: string, tenantSlug: string): string {
  return `${baseUrl}/api/auth/sso/metadata/${tenantSlug}`;
}

/**
 * This deployment's SP metadata for one tenant, as a SAML 2.0 EntityDescriptor.
 *
 * READ THE CAVEAT BELOW BEFORE CHANGING THIS FUNCTION.
 *
 * Roadmap #11 asks for "SP metadata" so an admin can hand something to Azure AD
 * or Okta during setup instead of transcribing URLs by hand, and EntityDescriptor
 * is the interchange format both of those consoles import. So that is what this
 * emits, and the three facts in it — entity id, the URL the IdP sends the user
 * back to, and "the identifier is an email address" — are all true of the
 * running implementation.
 *
 * What is NOT true is the protocol: this server authenticates with OpenID
 * Connect (routes/sso.ts, `openid-client`), not with SAML. An admin who used
 * this document to create a SAML app would build something that POSTs a
 * SAMLResponse at a URL which only understands an OIDC `code` — so the
 * document says so, in a comment the IdP consoles display or at worst ignore,
 * and the accompanying admin UI says it in plain language. That is deliberately
 * louder than a silent mismatch would be.
 *
 * `protocolSupportEnumeration` is required by the schema and is left at the
 * SAML 2.0 value because an EntityDescriptor with any other value would not
 * parse; the comment carries the correction rather than an invalid attribute.
 */
export function buildSpMetadataXml(opts: {
  baseUrl: string;
  tenantSlug: string;
  tenantName: string;
}): string {
  const entityId = buildSpEntityId(opts.baseUrl, opts.tenantSlug);
  const acsUrl = `${opts.baseUrl}/api/auth/sso/callback`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!--
  Service Provider metadata for tenant "${xmlEscape(opts.tenantName)}".

  PROTOCOL NOTE: this deployment authenticates using OpenID Connect, not SAML
  2.0. Register it at your identity provider as an OIDC / OpenID Connect web
  application and use the AssertionConsumerService location below as the OIDC
  "Redirect URI" (also called the reply URL). The user identifier is the
  "email" claim.
-->
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata"
                  entityID="${xmlEscape(entityId)}">
  <SPSSODescriptor AuthnRequestsSigned="false"
                   WantAssertionsSigned="false"
                   protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>
    <AssertionConsumerService index="0"
                              isDefault="true"
                              Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
                              Location="${xmlEscape(acsUrl)}"/>
  </SPSSODescriptor>
</EntityDescriptor>
`;
}
