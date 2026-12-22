// ---------------------------------------------------------------------------
// MCP API keys: lets an external AI client (Claude Desktop, etc.) authenticate
// to POST /api/mcp without a browser session. Same hash-and-compare pattern as
// auth_tokens (see authTokens.ts) — the raw key is shown to the tenant admin
// exactly once, at creation time, and only its sha256 hash is ever stored.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { sha256 } from "./authTokens.js";

const KEY_BYTES = 24; // 24 random bytes -> 32 base64url chars of entropy
const PREFIX_LEN = 10; // "mcp_" + 6 chars, enough to narrow an index lookup

// "*" means the MCP tools, as it always has; it does NOT imply any other scope.
// Every other scope is granted only by naming it, so the many existing "*" keys
// never silently gain a new capability when one is added.
export const KEY_SCOPE_MCP = "*";
export const KEY_SCOPE_PRE_MLR_CONTEXT = "pre_mlr:context";
export const KNOWN_KEY_SCOPES = [KEY_SCOPE_MCP, KEY_SCOPE_PRE_MLR_CONTEXT] as const;

export function hasKeyScope(scopes: unknown, scope: string): boolean {
  return Array.isArray(scopes) && scopes.includes(scope);
}

export interface McpApiKeyRow {
  id: number;
  tenant_id: number;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_by: number | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export function generateApiKey(): { raw: string; prefix: string } {
  const raw = `mcp_${crypto.randomBytes(KEY_BYTES).toString("base64url")}`;
  return { raw, prefix: raw.slice(0, PREFIX_LEN) };
}

export async function createApiKey(
  tdb: TenantDb,
  opts: { name: string; createdBy: number | null; scopes?: string[] },
): Promise<{ row: McpApiKeyRow; rawKey: string }> {
  const { raw, prefix } = generateApiKey();
  const scopes = opts.scopes ?? ["*"];
  const row = (await tdb.get<McpApiKeyRow>(
    `INSERT INTO mcp_api_keys (name, key_prefix, key_hash, scopes, created_by)
     VALUES (?, ?, ?, ?, ?)
     RETURNING id, tenant_id, name, key_prefix, scopes, created_by, created_at, last_used_at, revoked_at`,
    [opts.name, prefix, sha256(raw), JSON.stringify(scopes), opts.createdBy],
  )) as McpApiKeyRow;
  return { row, rawKey: raw };
}

export async function listApiKeys(tdb: TenantDb): Promise<McpApiKeyRow[]> {
  return tdb.all<McpApiKeyRow>(
    `SELECT id, tenant_id, name, key_prefix, scopes, created_by, created_at, last_used_at, revoked_at
       FROM mcp_api_keys ORDER BY created_at DESC`,
  );
}

export async function revokeApiKey(tdb: TenantDb, keyId: number): Promise<boolean> {
  const result = await tdb.run(
    "UPDATE mcp_api_keys SET revoked_at = now() WHERE id = ? AND revoked_at IS NULL",
    [keyId],
  );
  return (result.changes ?? 0) > 0;
}

/** Every scope an API key can carry (the platform issues crm:send-email keys; see KNOWN_KEY_SCOPES for what a tenant admin may create). */
export const MCP_KEY_SCOPES = ["*", "mcp", "crm:send-email", KEY_SCOPE_PRE_MLR_CONTEXT] as const;

/** True when the key may call the MCP server. */
export function hasMcpScope(scopes: string[]): boolean {
  return scopes.includes("*") || scopes.includes("mcp");
}

/**
 * Validate a requested scope list; null when it is not an acceptable list. Omitted means the historical default, "*".
 * `allowed` is every scope a key can carry; a screen that lets a tenant admin create keys passes KNOWN_KEY_SCOPES, so the
 * platform-issued scopes (like crm:send-email) cannot be requested there.
 */
export function parseKeyScopes(raw: unknown, allowed: readonly string[] = MCP_KEY_SCOPES): string[] | null {
  if (raw === undefined || raw === null) return [KEY_SCOPE_MCP];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [...new Set(raw.map((x) => (typeof x === "string" ? x.trim() : "")))];
  if (out.some((x) => !allowed.includes(x))) return null;
  return out;
}

export interface ResolvedMcpKey {
  keyId: number;
  tenantId: number;
  scopes: string[];
}

// Runs against the raw (non-tenant-scoped) db handle: the tenant is not yet
// known when a request arrives — it's what this lookup determines. Prefix
// narrows the candidate set to a handful of rows at most; the hash compare
// below is the real check, done with a constant-time comparison.
export async function resolveApiKey(db: Db, rawKey: string): Promise<ResolvedMcpKey | null> {
  if (!rawKey.startsWith("mcp_")) return null;
  const prefix = rawKey.slice(0, PREFIX_LEN);
  const candidates = await db.all<{ id: number; tenant_id: number; key_hash: string; scopes: string[] }>(
    "SELECT id, tenant_id, key_hash, scopes FROM mcp_api_keys WHERE key_prefix = ? AND revoked_at IS NULL",
    [prefix],
  );
  const wantHash = Buffer.from(sha256(rawKey), "hex");
  for (const c of candidates) {
    const haveHash = Buffer.from(c.key_hash, "hex");
    if (haveHash.length === wantHash.length && crypto.timingSafeEqual(haveHash, wantHash)) {
      void db.run("UPDATE mcp_api_keys SET last_used_at = now() WHERE id = ?", [c.id]);
      return { keyId: c.id, tenantId: c.tenant_id, scopes: c.scopes };
    }
  }
  return null;
}
