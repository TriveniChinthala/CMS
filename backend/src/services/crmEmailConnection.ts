// ---------------------------------------------------------------------------
// State of the Salesforce -> CMS "send email" connection, per tenant.
//
// Salesforce calls us over plain HTTPS, so there is no connection to hold open:
// the state is derived from what we receive. Every authenticated call records
// itself here (best effort — recording never fails or slows a send), and the
// status is computed when read:
//
//   disabled         the super admin switched sending off for this tenant
//   never_connected  no authenticated call has ever arrived
//   degraded         the latest calls failed on OUR side (mail transport,
//                    timeouts, server errors) — N in a row, see DEGRADED_AFTER
//   connected        a successful ping/send within the last CONNECTED_WINDOW_MS
//   idle             connected before, but nothing succeeded recently (normal:
//                    Salesforce only calls when a rep sends an email)
//
// Client mistakes (400/404/409/422, e.g. an unknown template or a missing
// token) are recorded as the last error but do not make the connection
// "degraded": the connection works, the request was wrong.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";

export const CONNECTED_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEGRADED_AFTER = 3;

export type CrmConnectionStatus =
  | "disabled"
  | "never_connected"
  | "degraded"
  | "connected"
  | "idle";

export interface CrmEmailConnectionRow {
  tenant_id: number;
  enabled: number;
  disabled_by: number | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  last_seen_at: string | null;
  last_ping_at: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  consecutive_failures: number;
  last_key_id: number | null;
  last_ip: string | null;
  total_requests: number;
  total_sent: number;
  total_failed: number;
  updated_at: string;
}

export interface CrmEmailConnectionState {
  status: CrmConnectionStatus;
  enabled: boolean;
  disabledAt: string | null;
  disabledReason: string | null;
  lastSeenAt: string | null;
  lastPingAt: string | null;
  lastSuccessAt: string | null;
  lastError: { at: string; code: string | null; message: string | null } | null;
  consecutiveFailures: number;
  lastKeyId: number | null;
  lastIp: string | null;
  totals: { requests: number; sent: number; failed: number };
}

const utcNow = () => new Date().toISOString().replace("T", " ").slice(0, 19);

function parseUtc(raw: string | null): number {
  return raw ? Date.parse(raw.replace(" ", "T") + "Z") : NaN;
}

export function deriveConnectionStatus(
  row: Pick<CrmEmailConnectionRow, "enabled" | "last_seen_at" | "last_success_at" | "consecutive_failures"> | null,
  nowMs: number = Date.now(),
): CrmConnectionStatus {
  if (row && row.enabled === 0) return "disabled";
  if (!row || !row.last_seen_at) return "never_connected";
  if (row.consecutive_failures >= DEGRADED_AFTER) return "degraded";
  const lastOk = parseUtc(row.last_success_at);
  if (!isNaN(lastOk) && nowMs - lastOk <= CONNECTED_WINDOW_MS) return "connected";
  return "idle";
}

export function toConnectionState(
  row: CrmEmailConnectionRow | null,
  nowMs: number = Date.now(),
): CrmEmailConnectionState {
  return {
    status: deriveConnectionStatus(row, nowMs),
    enabled: !row || row.enabled === 1,
    disabledAt: row?.disabled_at ?? null,
    disabledReason: row?.disabled_reason ?? null,
    lastSeenAt: row?.last_seen_at ?? null,
    lastPingAt: row?.last_ping_at ?? null,
    lastSuccessAt: row?.last_success_at ?? null,
    lastError: row?.last_error_at
      ? { at: row.last_error_at, code: row.last_error_code, message: row.last_error_message }
      : null,
    consecutiveFailures: row?.consecutive_failures ?? 0,
    lastKeyId: row?.last_key_id ?? null,
    lastIp: row?.last_ip ?? null,
    totals: {
      requests: row?.total_requests ?? 0,
      sent: row?.total_sent ?? 0,
      failed: row?.total_failed ?? 0,
    },
  };
}

async function loadRow(tdb: TenantDb, tenantId: number): Promise<CrmEmailConnectionRow | null> {
  return (
    (await tdb.get<CrmEmailConnectionRow>(
      "SELECT * FROM crm_email_connections WHERE tenant_id = ?",
      [tenantId],
    )) ?? null
  );
}

export async function getCrmEmailConnectionState(tdb: TenantDb, tenantId: number): Promise<CrmEmailConnectionState> {
  return toConnectionState(await loadRow(tdb, tenantId));
}

/** No row = enabled: tenants that never touched the switch keep working. */
export async function isCrmEmailConnectionEnabled(tdb: TenantDb, tenantId: number): Promise<boolean> {
  const row = await tdb.get<{ enabled: number }>(
    "SELECT enabled FROM crm_email_connections WHERE tenant_id = ?",
    [tenantId],
  );
  return !row || row.enabled === 1;
}

export type CrmConnectionOutcome =
  /** Ping or send worked. */
  | "success"
  /** The request was wrong (400/404/409/422…): the connection itself works. */
  | "client_error"
  /** Our side failed (transport, timeout, 5xx): counts towards "degraded". */
  | "server_error"
  /** Authenticated, but refused (connection disabled). */
  | "refused";

export interface CrmConnectionEvent {
  /** ping = connection test; log = an email report; send = legacy (CMS-sent) emails. */
  kind: "ping" | "send" | "log";
  /** For kind 'log': what Salesforce reported about the email (feeds the sent/failed totals). */
  reported?: "queued" | "sent" | "failed";
  outcome: CrmConnectionOutcome;
  keyId: number | null;
  ip: string | null;
  code?: string | null;
  message?: string | null;
  /** The caller's requestId (send only), for correlating with the send log. */
  requestId?: string | null;
}

/**
 * Record one authenticated call. Best effort: a failure to record is logged and
 * swallowed — it must never fail or delay the request it describes.
 */
export async function recordCrmConnectionEvent(
  tdb: TenantDb,
  tenantId: number,
  ev: CrmConnectionEvent,
): Promise<void> {
  try {
    const now = utcNow();
    await tdb.run(
      // tenant_id is injected by the tenant wrapper.
      `INSERT INTO crm_email_connections (created_at, updated_at)
       VALUES (?, ?) ON CONFLICT (tenant_id) DO NOTHING`,
      [now, now],
    );
    const ok = ev.outcome === "success";
    const isError = ev.outcome !== "success";
    const serverError = ev.outcome === "server_error";
    await tdb.run(
      `UPDATE crm_email_connections SET
         last_seen_at = ?,
         last_ping_at = CASE WHEN ? THEN ? ELSE last_ping_at END,
         last_success_at = CASE WHEN ? THEN ? ELSE last_success_at END,
         last_error_at = CASE WHEN ? THEN ? ELSE last_error_at END,
         last_error_code = CASE WHEN ? THEN ? ELSE last_error_code END,
         last_error_message = CASE WHEN ? THEN ? ELSE last_error_message END,
         consecutive_failures = CASE WHEN ? THEN consecutive_failures + 1
                                     WHEN ? THEN 0 ELSE consecutive_failures END,
         last_key_id = COALESCE(CAST(? AS integer), last_key_id),
         last_ip = COALESCE(?, last_ip),
         total_requests = total_requests + 1,
         total_sent = total_sent + CASE WHEN ? THEN 1 ELSE 0 END,
         total_failed = total_failed + CASE WHEN ? THEN 1 ELSE 0 END,
         updated_at = ?
       WHERE tenant_id = ?`,
      [
        now,
        ev.kind === "ping", now,
        ok, now,
        isError, now,
        isError, ev.code ?? null,
        isError, (ev.message ?? "").slice(0, 300) || null,
        serverError,
        ok,
        ev.keyId,
        ev.ip,
        ev.kind === "log" ? ev.reported === "sent" : ok && ev.kind === "send",
        ev.kind === "log" ? ev.reported === "failed" : isError && ev.kind === "send",
        now,
        tenantId,
      ],
    );
    await tdb.run(
      `INSERT INTO crm_email_connection_events
         (occurred_at, kind, outcome, code, message, key_id, ip, request_id)
       VALUES (?, ?, ?, ?, ?, CAST(? AS integer), ?, ?)`,
      [
        now,
        ev.kind,
        ev.outcome,
        ev.code ?? null,
        (ev.message ?? "").slice(0, 300) || null,
        ev.keyId,
        ev.ip,
        (ev.requestId ?? "").slice(0, 100) || null,
      ],
    );
  } catch (err) {
    logger.warn({ err, tenantId }, "crm email connection: could not record event");
  }
}

/** Super-admin switch. Audited by the caller. Returns the new state. */
export async function setCrmEmailConnectionEnabled(
  tdb: TenantDb,
  tenantId: number,
  opts: { enabled: boolean; actorId: number | null; reason?: string | null },
): Promise<CrmEmailConnectionState> {
  const now = utcNow();
  await tdb.run(
    `INSERT INTO crm_email_connections (created_at, updated_at)
     VALUES (?, ?) ON CONFLICT (tenant_id) DO NOTHING`,
    [now, now],
  );
  await tdb.run(
    `UPDATE crm_email_connections SET
       enabled = ?,
       disabled_by = CASE WHEN ? THEN NULL ELSE CAST(? AS integer) END,
       disabled_at = CASE WHEN ? THEN NULL ELSE ? END,
       disabled_reason = CASE WHEN ? THEN NULL ELSE ? END,
       updated_at = ?
     WHERE tenant_id = ?`,
    [
      opts.enabled ? 1 : 0,
      opts.enabled, opts.actorId,
      opts.enabled, now,
      opts.enabled, (opts.reason ?? "").trim().slice(0, 300) || null,
      now,
      tenantId,
    ],
  );
  return getCrmEmailConnectionState(tdb, tenantId);
}

export interface CrmSendKey {
  id: number;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CrmEmailConnectionOverview extends CrmEmailConnectionState {
  publishing: { publishedTemplates: number; lastPublishedAt: string | null };
  /** Keys that may call send-email (scope 'crm:send-email'), revoked ones included; never the secrets. */
  sendKeys: CrmSendKey[];
}

export const SEND_KEY_SCOPE = "crm:send-email";
export const MAX_ACTIVE_SEND_KEYS = 10;

/** All send keys of a tenant (active and revoked), newest first. */
export async function listCrmSendKeys(tdb: TenantDb, tenantId: number): Promise<CrmSendKey[]> {
  const keys = await tdb.all<{
    id: number;
    name: string;
    key_prefix: string;
    scopes: string[];
    created_at: string | Date;
    last_used_at: string | Date | null;
    revoked_at: string | Date | null;
  }>(
    `SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at FROM mcp_api_keys
      WHERE tenant_id = ? ORDER BY id DESC`,
    [tenantId],
  );
  const iso = (v: string | Date | null) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
  return keys
    .filter((k) => (k.scopes ?? []).includes(SEND_KEY_SCOPE))
    .map((k) => ({
      id: k.id,
      name: k.name,
      keyPrefix: k.key_prefix,
      scopes: k.scopes,
      createdAt: iso(k.created_at)!,
      lastUsedAt: iso(k.last_used_at),
      revokedAt: iso(k.revoked_at),
    }));
}

/** State + published-template summary + the send keys, for the platform tenant page. */
export async function getCrmEmailConnectionOverview(
  tdb: TenantDb,
  tenantId: number,
): Promise<CrmEmailConnectionOverview> {
  const [state, published, sendKeys] = await Promise.all([
    getCrmEmailConnectionState(tdb, tenantId),
    // NB: no alias called `at` — the tenant-isolation SQL parser rejects it.
    tdb.get<{ last_published_at: string | null; n: number }>(
      `SELECT MAX(crm_published_at) AS last_published_at, COUNT(*) AS n
         FROM crm_email_template_lifecycle
        WHERE tenant_id = ? AND crm_status = 'published'`,
      [tenantId],
    ),
    listCrmSendKeys(tdb, tenantId),
  ]);
  return {
    ...state,
    publishing: {
      publishedTemplates: Number(published?.n ?? 0),
      lastPublishedAt: published?.last_published_at ?? null,
    },
    sendKeys,
  };
}

export interface CrmConnectionEventRow {
  id: number;
  occurredAt: string;
  kind: "ping" | "send" | "log";
  outcome: CrmConnectionOutcome;
  code: string | null;
  message: string | null;
  keyId: number | null;
  keyName: string | null;
  ip: string | null;
  requestId: string | null;
}

/** Paginated connection history, newest first. `outcome`: all | success | errors. */
export async function listCrmConnectionEvents(
  tdb: TenantDb,
  tenantId: number,
  opts: { limit?: number; offset?: number; outcome?: "all" | "success" | "errors"; kind?: "ping" | "send" | "log" | "all" } = {},
): Promise<{ total: number; rows: CrmConnectionEventRow[] }> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
  const where: string[] = ["tenant_id = ?"];
  const params: unknown[] = [tenantId];
  if (opts.outcome === "success") where.push("outcome = 'success'");
  else if (opts.outcome === "errors") where.push("outcome <> 'success'");
  if (opts.kind === "ping" || opts.kind === "send" || opts.kind === "log") {
    where.push("kind = ?");
    params.push(opts.kind);
  }
  const clause = where.join(" AND ");
  const count = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM crm_email_connection_events WHERE ${clause}`,
    params,
  );
  const rows = await tdb.all<{
    id: number; occurred_at: string; kind: "ping" | "send" | "log"; outcome: CrmConnectionOutcome;
    code: string | null; message: string | null; key_id: number | null; ip: string | null; request_id: string | null;
  }>(
    `SELECT id, occurred_at, kind, outcome, code, message, key_id, ip, request_id
       FROM crm_email_connection_events WHERE ${clause}
      ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  const keyIds = [...new Set(rows.map((r) => r.key_id).filter((v): v is number => v != null))];
  const names = new Map<number, string>();
  if (keyIds.length > 0) {
    const keys = await tdb.all<{ id: number; name: string }>(
      `SELECT id, name FROM mcp_api_keys WHERE tenant_id = ? AND id IN (${keyIds.map(() => "?").join(",")})`,
      [tenantId, ...keyIds],
    );
    for (const k of keys) names.set(k.id, k.name);
  }
  return {
    total: Number(count?.n ?? 0),
    rows: rows.map((r) => ({
      id: r.id,
      occurredAt: r.occurred_at,
      kind: r.kind,
      outcome: r.outcome,
      code: r.code,
      message: r.message,
      keyId: r.key_id,
      keyName: r.key_id != null ? (names.get(r.key_id) ?? null) : null,
      ip: r.ip,
      requestId: r.request_id,
    })),
  };
}
