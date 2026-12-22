// Tenant-scoped Anthropic credentials. API keys are always write-only and are
// encrypted with an integration-specific key domain.
import crypto from "node:crypto";
import { config } from "../config/env.js";
import { db } from "../db/pg/index.js";

const ENC_KEY = crypto.scryptSync(config.sessionSecret, "sciagen-tenant-anthropic-key-v1", 32);

export interface TenantAnthropicRow {
  tenant_id: number;
  api_key_enc: string | null;
  enabled: number;
  model: string | null;
  updated_at: string | null;
}

function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const value = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${value.toString("base64")}`;
}

function decrypt(stored: string): string {
  const [version, iv, tag, value] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !value) throw new Error("bad_anthropic_key_format");
  const decipher = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(value, "base64")), decipher.final()]).toString("utf8");
}

export function encryptAnthropicApiKey(key: string): string { return encrypt(key); }
export function decryptAnthropicApiKey(value: string): string { return decrypt(value); }

export async function getTenantAnthropicSettings(tenantId: number): Promise<TenantAnthropicRow | undefined> {
  return db.get<TenantAnthropicRow>(
    "SELECT tenant_id, api_key_enc, enabled, model, updated_at FROM tenant_anthropic_settings WHERE tenant_id = ?",
    [tenantId],
  );
}

export function isTenantAnthropicConfigured(row: TenantAnthropicRow | undefined): boolean {
  return Boolean(row?.enabled === 1 && row.api_key_enc?.trim());
}

export function publicTenantAnthropic(row: TenantAnthropicRow | undefined) {
  return {
    has_api_key: Boolean(row?.api_key_enc?.trim()),
    enabled: row?.enabled === 1,
    model: row?.model || null,
    complete: isTenantAnthropicConfigured(row),
    updated_at: row?.updated_at ?? null,
  };
}
