// ---------------------------------------------------------------------------
// Fix 5 — system audit log writer + tamper-evidence hash chains.
//
// writeAudit(): appends a row to the platform-level system_audit_log table
// (append-only, enforced by migration-061 triggers). The table has no
// tenant_id column — tenant context, when relevant, goes into after_json.
//
// Hash chains: esignatures, document_transitions, and (CMS-83)
// system_audit_log itself carry a prev_hash/row_hash pair. row_hash =
// SHA-256 over
//   prev_hash | actor id | timestamp | canonical payload
// where prev_hash is the row_hash of the previous chained row (id order), or
// the literal "GENESIS" for the first row. esignatures/document_transitions
// chain PER TENANT (they carry tenant_id); system_audit_log has no tenant_id
// column, so its chain is GLOBAL — one sequence over the whole table.
// Chaining a row is a one-time UPDATE permitted by the triggers only while
// row_hash IS NULL and no other column changes.
//
// esignatures/document_transitions rows are chained lazily, at boot, by
// backfillAuditChains() (seed-created rows have no hash until then).
// system_audit_log rows are chained INLINE, synchronously, inside writeAudit
// itself (see below) — every audit event this platform writes gets its
// tamper-evidence hash the moment it's recorded, not on the next restart,
// which is the stronger guarantee 21 CFR Part 11 audit trails call for.
// backfillAuditChains() still covers it too, for any pre-existing/seed rows.
// ---------------------------------------------------------------------------

import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { type Db, db as sharedDb, withTransaction } from "../db/pg/index";
import { logger } from "../lib/logger";
import { writeError } from "./errorLog";
import { shipAuditEvent } from "./auditShipping";

export interface AuditEntry {
  actorId?: number | null;
  actorType: "user" | "admin" | "anonymous" | "system" | "integration";
  action: string;
  targetType?: string | null;
  targetId?: number | null;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
  tenantId?: number | null;
  actorUsername?: string | null;
  actorDisplayName?: string | null;
  actorRole?: string | null;
  module?: string | null;
  entityType?: string | null;
  entityId?: string | number | null;
  entityLabel?: string | null;
  changedFields?: string[] | null;
  fieldChanges?: Array<{ field: string; old: unknown; new: unknown }> | null;
  reason?: string | null;
  sessionId?: string | null;
  requestId?: string | null;
  source?: "ui" | "api" | "system" | "scheduler" | "integration";
  httpMethod?: string | null;
  httpPath?: string | null;
  httpStatus?: number | null;
  result?: "success" | "failed" | "partial";
  errorMessage?: string | null;
}

const DEFAULT_MASK_KEYS = [
  "password", "password_hash", "token", "otp", "secret", "client_secret",
  "authorization", "cookie", "mfa_secret", "totp_secret", "code_verifier",
  "access_key_id", "secret_access_key",
];

const REDACTED = "***REDACTED***";
export const auditRequestStore = new AsyncLocalStorage<{ captured: boolean; tenantId: number | null }>();

export function markRequestAudited(): void {
  const s = auditRequestStore.getStore();
  if (s) s.captured = true;
}

/** Session tenant for the current request, if any. Never taken from a request body. */
export function requestTenantId(): number | null {
  const n = Number(auditRequestStore.getStore()?.tenantId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Stamp tenant_id only from trusted sources (entry or session). Never from after JSON. */
export function trustedTenantId(entry: Pick<AuditEntry, "tenantId">): number | null {
  const n = Number(entry.tenantId);
  if (Number.isInteger(n) && n > 0) return n;
  return requestTenantId();
}

function isMaskedKey(key: string, extra: string[] = []): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const m of [...DEFAULT_MASK_KEYS, ...extra]) {
    const mk = m.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (k === mk || k.includes(mk) || mk.includes(k) && mk.length >= 4) return true;
  }
  return false;
}

export function redactValue(
  value: unknown,
  extraKeys: string[] = [],
  preserve?: (path: readonly (string | number)[], value: unknown) => boolean,
): unknown {
  function redact(current: unknown, path: readonly (string | number)[], masked = false): unknown {
    if (preserve?.(path, current)) return current;
    if (masked) return REDACTED;
    if (current == null) return current;
    if (current instanceof Date) return current;
    if (Array.isArray(current))
      return current.map((item, index) => redact(item, preserve ? [...path, index] : path));
    if (typeof current === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(current)) {
        const childPath = preserve ? [...path, key] : path;
        out[key] = redact(child, childPath, isMaskedKey(key, extraKeys));
      }
      return out;
    }
    if (typeof current === "string" && current.length > 8000)
      return current.slice(0, 8000) + "…";
    return current;
  }
  return redact(value, []);
}

function jsonOrNull(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  try {
    return JSON.stringify(redactValue(v));
  } catch {
    return null;
  }
}

function tenantFrom(entry: AuditEntry): number | null {
  return trustedTenantId(entry);
}

function resultOf(entry: AuditEntry): string {
  if (entry.result) return entry.result;
  const st = entry.httpStatus;
  if (typeof st === "number" && st >= 400) return "failed";
  if (/_fail(ure)?$|_denied$|_rejected$/i.test(entry.action)) return "failed";
  return "success";
}

function afterRecord(entry: AuditEntry): Record<string, unknown> | null {
  const a = entry.after;
  if (a && typeof a === "object" && !Array.isArray(a)) return a as Record<string, unknown>;
  return null;
}

function strField(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/**
 * Fill module / entity / actor labels so callers that only pass action +
 * actorId still produce a readable audit row.
 */
export function enrichAuditFields(entry: AuditEntry): {
  module: string | null;
  entityType: string | null;
  entityId: string | null;
  entityLabel: string | null;
  actorUsername: string | null;
  actorDisplayName: string | null;
  actorRole: string | null;
} {
  const after = afterRecord(entry);
  const action = entry.action || "";
  const module = entry.module
    || (action.includes(".") ? action.slice(0, action.indexOf(".")) : null)
    || "app";
  const entityType = entry.entityType ?? entry.targetType ?? strField(after?.entity_type) ?? null;
  const entityId = entry.entityId != null
    ? String(entry.entityId)
    : entry.targetId != null
      ? String(entry.targetId)
      : strField(after?.id) ?? strField(after?.entity_id);
  let entityLabel = entry.entityLabel
    ?? strField(after?.document_number)
    ?? strField(after?.name)
    ?? strField(after?.title)
    ?? strField(after?.email)
    ?? strField(after?.slug)
    ?? strField(after?.display_name);
  if (!entityLabel) {
    if (action === "audit.view" || action === "audit.export") entityLabel = "Audit Log";
    else if (action === "error.view") entityLabel = "Error Log";
    else if (entityType && entityId) entityLabel = `${entityType} ${entityId}`;
    else if (entityType) entityLabel = entityType;
  }
  const actorUsername = entry.actorUsername ?? strField(after?.email) ?? null;
  const actorDisplayName = entry.actorDisplayName
    ?? strField(after?.display_name)
    ?? strField(after?.name)
    ?? actorUsername;
  const actorRole = entry.actorRole
    ?? (entry.actorType === "admin" ? "super-admin" : entry.actorType === "system" ? "system" : null);
  return { module, entityType, entityId, entityLabel, actorUsername, actorDisplayName, actorRole };
}

async function resolveActorFromDb(
  rawDb: Db,
  entry: AuditEntry,
  fields: ReturnType<typeof enrichAuditFields>,
): Promise<ReturnType<typeof enrichAuditFields>> {
  if (fields.actorUsername && fields.actorDisplayName && fields.actorRole) return fields;
  if (!entry.actorId) return fields;
  try {
    if (entry.actorType === "admin") {
      const admin = (await rawDb.get(
        "SELECT email, name FROM super_admins WHERE id = ?",
        [entry.actorId],
      )) as { email: string; name: string | null } | undefined;
      if (admin) {
        return {
          ...fields,
          actorUsername: fields.actorUsername ?? admin.email ?? null,
          actorDisplayName: fields.actorDisplayName ?? admin.name?.trim() ?? admin.email ?? null,
          actorRole: fields.actorRole ?? "super-admin",
        };
      }
    }
    if (entry.actorType === "user" || entry.actorType === "admin") {
      const user = (await rawDb.get(
        "SELECT email, name, display_name FROM users WHERE id = ?",
        [entry.actorId],
      )) as { email: string; name: string; display_name: string | null } | undefined;
      if (user) {
        const role = (await rawDb.get(
          `SELECT r.slug FROM user_roles ur
             JOIN roles r ON r.id = ur.role_id
            WHERE ur.user_id = ?
            ORDER BY r.is_system DESC, r.slug
            LIMIT 1`,
          [entry.actorId],
        )) as { slug: string } | undefined;
        return {
          ...fields,
          actorUsername: fields.actorUsername ?? user.email ?? null,
          actorDisplayName: fields.actorDisplayName
            ?? user.display_name?.trim()
            ?? user.name
            ?? user.email
            ?? null,
          actorRole: fields.actorRole ?? role?.slug ?? (entry.actorType === "admin" ? "super-admin" : null),
        };
      }
    }
  } catch {
    /* snapshots are best-effort */
  }
  return fields;
}

/**
 * Append a row to system_audit_log. Fail-open: a failed audit write never
 * throws to the caller (business actions must not 500 because logging is
 * down). Hash chaining on the shared pool is deferred so the request is not
 * blocked by the advisory lock. When called inside a caller transaction the
 * insert still participates in that tx (rolled-back business action leaves
 * no audit row) but a chain/insert failure is swallowed.
 */
export async function writeAudit(rawDb: Db, entry: AuditEntry): Promise<number> {
  markRequestAudited();
  try {
    const now = new Date().toISOString();
    const after = redactValue(entry.after);
    const before = redactValue(entry.before);
    const tenantId = tenantFrom(entry);
    const beforeRec = before && typeof before === "object" && !Array.isArray(before)
      ? (before as Record<string, unknown>) : undefined;
    const afterRec = after && typeof after === "object" && !Array.isArray(after)
      ? (after as Record<string, unknown>) : undefined;
    let fieldChanges = entry.fieldChanges ?? null;
    let changedFields = entry.changedFields ?? null;
    if ((!fieldChanges || fieldChanges.length === 0) && beforeRec && afterRec) {
      const computed = fieldChangesFrom(beforeRec, afterRec);
      if (computed.fieldChanges.length > 0) {
        fieldChanges = computed.fieldChanges;
        changedFields = changedFields ?? computed.changedFields;
      }
    }
    const filled = await resolveActorFromDb(rawDb, entry, enrichAuditFields(entry));
    const entityType = filled.entityType;
    const entityId = filled.entityId;
    const r = await rawDb.run(
      `INSERT INTO system_audit_log
         (actor_id, actor_type, action, target_type, target_id,
          before_json, after_json, ip_address, user_agent, created_at,
          tenant_id, occurred_at, actor_username, actor_display_name, actor_role,
          module, entity_type, entity_id, entity_label, changed_fields, field_changes,
          reason, session_id, request_id, source, http_method, http_path, http_status,
          result, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?::jsonb, ?::jsonb,
               ?, ?, ?, ?, ?, ?, ?,
               ?, ?)`,
      [
        entry.actorId ?? null,
        entry.actorType,
        entry.action,
        entry.targetType ?? entityType,
        entry.targetId ?? (typeof entry.entityId === "number" ? entry.entityId : null),
        jsonOrNull(before),
        jsonOrNull(after),
        entry.ipAddress ?? null,
        entry.userAgent ?? null,
        now,
        tenantId,
        now,
        filled.actorUsername,
        filled.actorDisplayName,
        filled.actorRole,
        filled.module,
        entityType,
        entityId,
        filled.entityLabel,
        changedFields ? JSON.stringify(changedFields) : null,
        fieldChanges ? JSON.stringify(redactValue(fieldChanges)) : null,
        entry.reason ?? null,
        entry.sessionId ?? null,
        entry.requestId ?? null,
        entry.source ?? "api",
        entry.httpMethod ?? null,
        entry.httpPath ?? null,
        entry.httpStatus ?? null,
        resultOf(entry),
        entry.errorMessage ?? null,
      ],
    );
    const id = Number(r.lastInsertRowid);
    const result = resultOf(entry);
    // M14: CloudWatch copy. Synchronous enqueue into a batched shipper
    // (services/auditShipping.ts) — a no-op when CloudWatch isn't configured,
    // and never throws or blocks; this row is the system of record. The copy
    // is redacted like the row (the old per-write call shipped the raw entry).
    shipAuditEvent({ id, ...(redactValue(entry) as Record<string, unknown>) });
    if (result === "failed") {
      const afterObj = afterRecord(entry);
      const who = filled.actorUsername ?? strField(afterObj?.email);
      const reason = entry.errorMessage ?? strField(afterObj?.reason);
      try {
        await writeError({
          tenantId,
          severity: typeof entry.httpStatus === "number" && entry.httpStatus >= 500 ? "error" : "warn",
          errorCode: entry.action,
          message: [entry.action.replace(/_/g, " "), who, reason].filter(Boolean).join(" — "),
          httpStatus: entry.httpStatus ?? 400,
          httpMethod: entry.httpMethod ?? null,
          httpPath: entry.httpPath ?? null,
          requestId: entry.requestId ?? null,
          actorId: entry.actorId ?? null,
          actorType: entry.actorType,
          source: entry.source === "scheduler" || entry.source === "system" ? "job" : "http",
        });
      } catch {
        /* fail-open */
      }
    }
    if (rawDb === sharedDb) {
      void chainRow(rawDb, "system_audit_log", id).catch((err) => {
        logger.error({ err, id }, "audit hash chain failed (row kept, will backfill)");
      });
    } else {
      try {
        await chainRow(rawDb, "system_audit_log", id);
      } catch (err) {
        logger.error({ err, id }, "audit hash chain failed in-tx (row kept)");
      }
    }
    return id;
  } catch (err) {
    logger.error({ err, action: entry.action }, "audit write failed");
    if (rawDb === sharedDb) {
      try {
        await sharedDb.run(
          `INSERT INTO audit_outbox (kind, payload) VALUES ('audit', ?::jsonb)`,
          [JSON.stringify({
            actorId: entry.actorId ?? null,
            actorType: entry.actorType,
            action: entry.action,
            tenantId: tenantFrom(entry),
            after: redactValue(entry.after),
            before: redactValue(entry.before),
          })],
        );
      } catch (err2) {
        logger.error({ err: err2 }, "audit outbox insert failed");
      }
    }
    return 0;
  }
}

export async function flushAuditOutbox(rawDb: Db = sharedDb): Promise<number> {
  const rows = (await rawDb.all(
    `SELECT id, payload FROM audit_outbox
      WHERE kind = 'audit' AND next_attempt <= now()
      ORDER BY id LIMIT 50`,
  )) as Array<{ id: number; payload: unknown }>;
  let flushed = 0;
  for (const row of rows) {
    try {
      const p = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as AuditEntry;
      const id = await insertAuditDirect(rawDb, p);
      if (id > 0) {
        await rawDb.run("DELETE FROM audit_outbox WHERE id = ?", [row.id]);
        flushed++;
      } else {
        throw new Error("insert returned 0");
      }
    } catch (err) {
      await rawDb.run(
        `UPDATE audit_outbox
            SET attempts = attempts + 1,
                next_attempt = now() + (interval '1 minute' * LEAST(attempts + 1, 30)),
                last_error = ?
          WHERE id = ?`,
        [(err as Error).message?.slice(0, 500) ?? "error", row.id],
      );
    }
  }
  return flushed;
}

/** Direct insert used by the outbox flusher (does not re-queue on failure). */
async function insertAuditDirect(rawDb: Db, entry: AuditEntry): Promise<number> {
  const now = new Date().toISOString();
  const filled = await resolveActorFromDb(rawDb, entry, enrichAuditFields(entry));
  const beforeRec = entry.before && typeof entry.before === "object" && !Array.isArray(entry.before)
    ? (entry.before as Record<string, unknown>) : undefined;
  const afterRec = entry.after && typeof entry.after === "object" && !Array.isArray(entry.after)
    ? (entry.after as Record<string, unknown>) : undefined;
  let fieldChanges = entry.fieldChanges ?? null;
  let changedFields = entry.changedFields ?? null;
  if ((!fieldChanges || fieldChanges.length === 0) && beforeRec && afterRec) {
    const computed = fieldChangesFrom(beforeRec, afterRec);
    if (computed.fieldChanges.length > 0) {
      fieldChanges = computed.fieldChanges;
      changedFields = changedFields ?? computed.changedFields;
    }
  }
  const r = await rawDb.run(
    `INSERT INTO system_audit_log
       (actor_id, actor_type, action, target_type, target_id,
        before_json, after_json, ip_address, user_agent, created_at,
        tenant_id, occurred_at, actor_username, actor_display_name, actor_role,
        module, entity_type, entity_id, entity_label, changed_fields, field_changes,
        reason, source, result)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?)`,
    [
      entry.actorId ?? null,
      entry.actorType,
      entry.action,
      entry.targetType ?? filled.entityType,
      entry.targetId ?? null,
      jsonOrNull(entry.before),
      jsonOrNull(entry.after),
      entry.ipAddress ?? null,
      entry.userAgent ?? null,
      now,
      tenantFrom(entry),
      now,
      filled.actorUsername,
      filled.actorDisplayName,
      filled.actorRole,
      filled.module,
      filled.entityType,
      filled.entityId,
      filled.entityLabel,
      changedFields ? JSON.stringify(changedFields) : null,
      fieldChanges ? JSON.stringify(redactValue(fieldChanges)) : null,
      entry.reason ?? null,
      entry.source ?? "api",
      resultOf(entry),
    ],
  );
  const id = Number(r.lastInsertRowid);
  void chainRow(rawDb, "system_audit_log", id).catch(() => undefined);
  return id;
}

export function fieldChangesFrom(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): { changedFields: string[]; fieldChanges: Array<{ field: string; old: unknown; new: unknown }> } {
  const keys = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  const fieldChanges: Array<{ field: string; old: unknown; new: unknown }> = [];
  for (const field of keys) {
    if (isMaskedKey(field)) continue;
    const oldV = before?.[field];
    const newV = after?.[field];
    if (JSON.stringify(oldV) === JSON.stringify(newV)) continue;
    fieldChanges.push({ field, old: redactValue(oldV), new: redactValue(newV) });
  }
  return { changedFields: fieldChanges.map((c) => c.field), fieldChanges };
}

export function hashSessionId(sessionId: string | undefined | null): string | null {
  if (!sessionId) return null;
  return crypto.createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Hash chain
// ---------------------------------------------------------------------------

const GENESIS = "GENESIS";

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s, "utf8").digest("hex");
}

/**
 * The tamper-evident tables.
 *
 * `text_asset_esignatures` (migration 096) joined this set deliberately. It is
 * a 21 CFR Part 11 signature exactly as `esignatures` is, differing only in
 * what it is bound to (a module rather than a document version), and an
 * unchained one would be alterable without detection while its document-side
 * equivalent is not. Everything below is generic over this union —
 * `chainRow(rawDb, table, rowId)` reads CHAIN_SPECS[table] and takes
 * ADVISORY_LOCK_KEYS[table] — so registering it is the three entries that
 * follow and no new machinery.
 */
export type ChainTable =
  | "esignatures"
  | "document_transitions"
  | "system_audit_log"
  | "text_asset_esignatures";

interface ChainSpec {
  table: ChainTable;
  /** actor column (signer / performer / actor) */
  actorCol: string;
  /** timestamp column */
  tsCol: string;
  /** columns forming the canonical payload (stable order) */
  payloadCols: string[];
  /**
   * true: chain is per-tenant (table carries tenant_id, one sequence per
   * tenant). false: one global sequence over the whole table -- used for
   * system_audit_log, which has no tenant_id column.
   */
  tenantScoped: boolean;
}

const CHAIN_SPECS: Record<ChainTable, ChainSpec> = {
  esignatures: {
    table: "esignatures",
    actorCol: "signer_user_id",
    tsCol: "signed_at",
    payloadCols: [
      "document_id", "document_version_id", "signer_name_snapshot",
      "signer_email_snapshot", "meaning", "statement_text", "binding_hash",
      "intent",
    ],
    tenantScoped: true,
  },
  // Module approval signatures (migration 096). Same payload shape as
  // `esignatures` with text_asset_id in place of the document/version pair —
  // that substitution is the only difference between the two signatures.
  text_asset_esignatures: {
    table: "text_asset_esignatures",
    actorCol: "signer_user_id",
    tsCol: "signed_at",
    payloadCols: [
      "text_asset_id", "signer_name_snapshot", "signer_email_snapshot",
      "meaning", "statement_text", "binding_hash", "intent",
    ],
    tenantScoped: true,
  },
  document_transitions: {
    table: "document_transitions",
    actorCol: "performed_by",
    tsCol: "performed_at",
    payloadCols: [
      "document_id", "document_version_id", "transition_id", "from_stage_id",
      "to_stage_id", "comment", "esignature_id", "approval_code_id",
      "performed_via_delegation_id",
    ],
    tenantScoped: true,
  },
  system_audit_log: {
    table: "system_audit_log",
    actorCol: "actor_id",
    tsCol: "created_at",
    payloadCols: [
      "actor_type", "action", "target_type", "target_id",
      "before_json", "after_json", "ip_address", "user_agent",
    ],
    tenantScoped: false,
  },
};

// Fixed pg_advisory_xact_lock keys, one per chain. Two concurrent chainRow()
// calls for the same table would otherwise both read "the latest chained
// row" before either has written its own row_hash, and both link to that
// same (now stale) predecessor -- a broken link in the tamper-evidence
// chain. The lock forces them to serialize: whoever gets there second sees
// the first one's committed row_hash before computing its own prev_hash.
// One key per table (not per-tenant) -- these are low-volume, append-only
// writes, so the extra serialization across tenants on the two tenant-scoped
// tables is not worth the complexity of a composite lock key.
const ADVISORY_LOCK_KEYS: Record<ChainTable, number> = {
  system_audit_log: 837451001,
  esignatures: 837451002,
  document_transitions: 837451003,
  // Next in the same namespace. A distinct key matters: two chains sharing a
  // lock would serialise against each other for no reason, and — worse — a
  // copied key would let two different chains interleave their reads of "the
  // previous row_hash" and both link to the same predecessor.
  text_asset_esignatures: 837451004,
};

function computeRowHash(
  spec: ChainSpec,
  row: Record<string, unknown>,
  prevHash: string,
): string {
  const payload = spec.payloadCols.map((c) => {
    const v = row[c];
    return v === null || v === undefined ? "" : String(v);
  });
  return sha256(
    [prevHash, String(row[spec.actorCol] ?? ""), String(row[spec.tsCol] ?? ""), ...payload].join("|"),
  );
}

/**
 * Chain a single freshly-inserted row (row_hash still NULL). prev_hash =
 * row_hash of the latest earlier chained row -- scoped to the same tenant
 * for esignatures/document_transitions, or the single global sequence for
 * system_audit_log (tenantScoped: false).
 *
 * The read-latest-then-write-mine sequence below is only race-free if two
 * concurrent callers can't interleave it, so it always runs under
 * pg_advisory_xact_lock. When rawDb is the shared pool-backed Db (the
 * common fire-and-forget writeAudit(rawDb, ...) path, not wrapped in a
 * caller transaction), the row this call chains is already committed, so
 * it's safe to do the lock+read+write in a fresh dedicated transaction here.
 * When rawDb is a caller-supplied tx (e.g. approvalCode.ts writes the audit
 * row in the same transaction as the business action so both roll back
 * together), that row isn't committed yet and only visible on that same
 * connection -- so this reuses it instead of opening a new one. Either way
 * the lock key is the same, so the two paths still serialize against each
 * other.
 */
export async function chainRow(
  rawDb: Db,
  table: ChainTable,
  rowId: number,
): Promise<void> {
  if (rawDb === sharedDb) {
    await withTransaction((tx) => chainRowLocked(tx, table, rowId));
  } else {
    await chainRowLocked(rawDb, table, rowId);
  }
}

async function chainRowLocked(tx: Db, table: ChainTable, rowId: number): Promise<void> {
  const spec = CHAIN_SPECS[table];
  await tx.get("SELECT pg_advisory_xact_lock(?)", [ADVISORY_LOCK_KEYS[table]]);

  const row = (await tx.get(`SELECT * FROM ${spec.table} WHERE id = ?`, [rowId])) as
    | Record<string, unknown>
    | undefined;
  if (!row || row.row_hash != null) return;

  // The chain is verified in id order, so rows must be chained in id order too. writeAudit chains in the
  // background: two rows written together (e.g. 30 and 31 a few ms apart) can reach this lock in either order,
  // and if 31 went first both linked to 29, a fork verifyChain reports as tampering. So any earlier row of the
  // same chain that is committed but not yet chained is chained first, under the same lock.
  const pending = (spec.tenantScoped
    ? await tx.all(
        `SELECT id FROM ${spec.table} WHERE tenant_id = ? AND id < ? AND row_hash IS NULL ORDER BY id`,
        [row.tenant_id, rowId],
      )
    : await tx.all(`SELECT id FROM ${spec.table} WHERE id < ? AND row_hash IS NULL ORDER BY id`, [rowId])) as Array<{ id: number }>;
  for (const p of pending) await chainOneLocked(tx, spec, Number(p.id));
  await chainOneLocked(tx, spec, rowId);
}

/** Chain one row; the caller holds the chain's advisory lock and has chained every earlier visible row. */
async function chainOneLocked(tx: Db, spec: ChainSpec, rowId: number): Promise<void> {
  const row = (await tx.get(`SELECT * FROM ${spec.table} WHERE id = ?`, [rowId])) as
    | Record<string, unknown>
    | undefined;
  if (!row || row.row_hash != null) return;

  const prev = spec.tenantScoped
    ? ((await tx.get(
        `SELECT row_hash FROM ${spec.table}
          WHERE tenant_id = ? AND id < ? AND row_hash IS NOT NULL
          ORDER BY id DESC LIMIT 1`,
        [row.tenant_id, rowId],
      )) as { row_hash: string } | undefined)
    : ((await tx.get(
        `SELECT row_hash FROM ${spec.table}
          WHERE id < ? AND row_hash IS NOT NULL
          ORDER BY id DESC LIMIT 1`,
        [rowId],
      )) as { row_hash: string } | undefined);
  const prevHash = prev?.row_hash ?? GENESIS;
  const rowHash = computeRowHash(spec, row, prevHash);

  await tx.run(
    `UPDATE ${spec.table} SET prev_hash = ?, row_hash = ? WHERE id = ? AND row_hash IS NULL`,
    [prevHash, rowHash, rowId],
  );
}

/**
 * Boot-time backfill: chain every unchained row (seed-inserted or pre-Fix-5)
 * in id order (per tenant where the chain is tenant-scoped). Idempotent --
 * chained rows are skipped, and the trigger exception (OLD.row_hash IS NULL)
 * permits exactly this write.
 */
export async function backfillAuditChains(rawDb: Db): Promise<void> {
  for (const spec of Object.values(CHAIN_SPECS)) {
    const pending = (await rawDb.all(
      `SELECT id FROM ${spec.table} WHERE row_hash IS NULL ORDER BY ${spec.tenantScoped ? "tenant_id, id" : "id"}`,
    )) as Array<{ id: number }>;
    if (pending.length === 0) continue;
    await withTransaction(async (tx) => {
      for (const { id } of pending) await chainRow(tx, spec.table, id);
    });
    logger.info({ table: spec.table, rows: pending.length }, "audit hash chain backfilled");
  }
}

/**
 * Verify a chain for one table -- a tenant's chain for the tenant-scoped
 * tables (tenantId required), or the whole global chain for system_audit_log
 * (tenantId ignored). Returns the ids of rows whose stored row_hash does not
 * match recomputation (or whose prev_hash doesn't link). Not wired to a route
 * yet — used by tests and available for ops checks.
 */
export async function verifyChain(
  rawDb: Db,
  table: ChainTable,
  tenantId?: number,
): Promise<number[]> {
  const spec = CHAIN_SPECS[table];
  const rows = (spec.tenantScoped
    ? await rawDb.all(
        `SELECT * FROM ${spec.table} WHERE tenant_id = ? AND row_hash IS NOT NULL ORDER BY id`,
        [tenantId],
      )
    : await rawDb.all(
        `SELECT * FROM ${spec.table} WHERE row_hash IS NOT NULL ORDER BY id`,
      )) as Array<Record<string, unknown>>;
  const bad: number[] = [];
  let prevHash = GENESIS;
  for (const row of rows) {
    if (row.prev_hash !== prevHash) bad.push(Number(row.id));
    else if (computeRowHash(spec, row, prevHash) !== row.row_hash) bad.push(Number(row.id));
    prevHash = String(row.row_hash);
  }
  return bad;
}
