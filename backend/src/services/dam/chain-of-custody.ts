import type { Db } from "../../db/pg/index.js";
import { tenantHideSuperadminAuditSql } from "../logAccess.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export type CustodyItemType = "document" | "asset";

export type CustodyEventType =
  | "audit"
  | "signature"
  | "transition"
  | "asset_upload"
  | "asset_version"
  | "download"
  | "share"
  | "rights_change"
  | "legal_hold"
  | "translation"
  | "claim";

export interface CustodyActor {
  id: number | null;
  name: string | null;
  role: string | null;
}

export interface CustodyEvent {
  timestamp: string;
  event_type: CustodyEventType;
  actor: CustodyActor;
  description: string;
  details: Record<string, unknown>;
  hash: string | null;
}

/** Timestamps in this schema are a mix of text ('YYYY-MM-DD HH24:MI:SS', UTC)
 *  and timestamptz. Normalise both to an ISO string so one sort works. */
function normalizeTimestamp(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const parsed = new Date(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s}Z` : s);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
}

interface AuditRow {
  created_at: string;
  action: string;
  actor_id: number | null;
  actor_name: string | null;
  after_json: string | null;
  row_hash: string | null;
}

/**
 * One timeline per item, merged from every system that records what happened
 * to it: the hash-chained system audit log, e-signatures, workflow
 * transitions, asset uploads/versions, DAM downloads and share links, rights
 * changes, legal holds, translations and claim links.
 */
export async function getChainOfCustody(
  db: Db,
  tenantId: number,
  itemType: CustodyItemType,
  itemId: number,
): Promise<CustodyEvent[]> {
  const events: CustodyEvent[] =
    itemType === "document"
      ? await documentEvents(db, tenantId, itemId)
      : await assetEvents(db, tenantId, itemId);

  return events
    .filter((e) => e.timestamp !== "")
    .sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

/**
 * system_audit_log is a platform-wide table, so the target_type/target_id pair
 * alone is NOT a scope — document and asset ids repeat across tenants. It must
 * be filtered on its own tenant_id column as well, the same way
 * logAccess.tenantScopedWhere does for the tenant audit-log UI, and
 * super-admin / platform events are excluded for the same reason they are there.
 */
const AUDIT_EVENT_LIMIT = 1000;

async function auditEvents(
  db: Db,
  tenantId: number,
  targetType: string,
  targetId: number,
): Promise<CustodyEvent[]> {
  const rows = await db.all<AuditRow>(
    `SELECT sal.created_at, sal.action, sal.actor_id, u.name AS actor_name,
            sal.after_json, sal.row_hash
       FROM system_audit_log sal
       LEFT JOIN users u ON u.id = sal.actor_id AND u.tenant_id = sal.tenant_id
      WHERE sal.tenant_id = ? AND sal.target_type = ? AND sal.target_id = ?
        AND ${tenantHideSuperadminAuditSql("sal")}
      ORDER BY sal.id
      LIMIT ${AUDIT_EVENT_LIMIT}`,
    [tenantId, targetType, targetId],
  );
  return rows.map((r) => {
    let details: Record<string, unknown> = {};
    try {
      if (r.after_json) details = JSON.parse(r.after_json) as Record<string, unknown>;
    } catch { /* keep empty */ }
    return {
      timestamp: normalizeTimestamp(r.created_at),
      event_type: "audit" as const,
      actor: { id: r.actor_id, name: r.actor_name, role: null },
      description: r.action,
      details,
      hash: r.row_hash,
    };
  });
}

async function documentEvents(db: Db, tenantId: number, documentId: number): Promise<CustodyEvent[]> {
  const events: CustodyEvent[] = await auditEvents(db, tenantId, "document", documentId);

  const transitions = await db.all<{
    performed_at: string; comment: string | null; performed_by: number; actor_name: string | null;
    from_stage: string; to_stage: string; row_hash: string | null; approval_code_id: number | null;
  }>(
    `SELECT dt.performed_at, dt.comment, dt.performed_by, u.name AS actor_name,
            fs.name AS from_stage, ts.name AS to_stage, dt.row_hash, dt.approval_code_id
       FROM document_transitions dt
       LEFT JOIN users u ON u.id = dt.performed_by AND u.tenant_id = dt.tenant_id
       LEFT JOIN stages fs ON fs.id = dt.from_stage_id AND fs.tenant_id = dt.tenant_id
       LEFT JOIN stages ts ON ts.id = dt.to_stage_id AND ts.tenant_id = dt.tenant_id
      WHERE dt.tenant_id = ? AND dt.document_id = ?
      ORDER BY dt.id`,
    [tenantId, documentId],
  );
  for (const t of transitions) {
    events.push({
      timestamp: normalizeTimestamp(t.performed_at),
      event_type: "transition",
      actor: { id: t.performed_by, name: t.actor_name, role: null },
      description: `Moved from ${t.from_stage ?? "—"} to ${t.to_stage ?? "—"}`,
      details: { comment: t.comment, approval_code_id: t.approval_code_id },
      hash: t.row_hash,
    });
  }

  const signatures = await db.all<{
    signed_at: string; signer_user_id: number; signer_name_snapshot: string; meaning: string;
    statement_text: string; intent: string; ip_address: string | null; row_hash: string | null;
  }>(
    `SELECT signed_at, signer_user_id, signer_name_snapshot, meaning, statement_text,
            intent, ip_address, row_hash
       FROM esignatures WHERE tenant_id = ? AND document_id = ? ORDER BY id`,
    [tenantId, documentId],
  );
  for (const s of signatures) {
    events.push({
      timestamp: normalizeTimestamp(s.signed_at),
      event_type: "signature",
      actor: { id: s.signer_user_id, name: s.signer_name_snapshot, role: null },
      description: `Electronically signed — ${s.meaning}`,
      details: { statement: s.statement_text, intent: s.intent, ip_address: s.ip_address },
      hash: s.row_hash,
    });
  }

  const assets = await db.all<{
    id: number; uploaded_at: string; file_name: string; asset_version: number;
    uploaded_by: number | null; actor_name: string | null;
  }>(
    `SELECT a.id, a.uploaded_at, a.file_name, a.asset_version, a.uploaded_by, u.name AS actor_name
       FROM assets a
       LEFT JOIN users u ON u.id = a.uploaded_by AND u.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.document_id = ? ORDER BY a.id`,
    [tenantId, documentId],
  );
  for (const a of assets) {
    events.push({
      timestamp: normalizeTimestamp(a.uploaded_at),
      event_type: a.asset_version > 1 ? "asset_version" : "asset_upload",
      actor: { id: a.uploaded_by, name: a.actor_name, role: null },
      description:
        a.asset_version > 1
          ? `Uploaded version ${a.asset_version} of ${a.file_name}`
          : `Uploaded ${a.file_name}`,
      details: { asset_id: a.id, file_name: a.file_name, asset_version: a.asset_version },
      hash: null,
    });
  }

  const translations = await db.all<{
    created_at: string; target_language_label: string; target_country_code: string;
    translation_status: string; translated_document_id: number | null;
  }>(
    `SELECT created_at, target_language_label, target_country_code, translation_status, translated_document_id
       FROM document_translations WHERE tenant_id = ? AND source_document_id = ? ORDER BY id`,
    [tenantId, documentId],
  );
  for (const t of translations) {
    events.push({
      timestamp: normalizeTimestamp(t.created_at),
      event_type: "translation",
      actor: { id: null, name: null, role: null },
      description: `Translation requested — ${t.target_language_label} (${t.target_country_code})`,
      details: { status: t.translation_status, translated_document_id: t.translated_document_id },
      hash: null,
    });
  }

  const claims = await db.all<{
    added_at: string; claim_id: number; added_by: number; actor_name: string | null; claim_text: string | null;
  }>(
    `SELECT dc.added_at, dc.claim_id, dc.added_by, u.name AS actor_name, c.claim_text
       FROM document_claims dc
       LEFT JOIN users u ON u.id = dc.added_by AND u.tenant_id = dc.tenant_id
       LEFT JOIN claims c ON c.id = dc.claim_id AND c.tenant_id = dc.tenant_id
      WHERE dc.tenant_id = ? AND dc.document_id = ? ORDER BY dc.id`,
    [tenantId, documentId],
  );
  for (const c of claims) {
    events.push({
      timestamp: normalizeTimestamp(c.added_at),
      event_type: "claim",
      actor: { id: c.added_by, name: c.actor_name, role: null },
      description: `Claim #${c.claim_id} linked`,
      details: { claim_id: c.claim_id, claim_text: c.claim_text },
      hash: null,
    });
  }

  events.push(...(await legalHoldEvents(db, tenantId, "document", documentId)));

  // Events recorded against the document's own assets belong on its timeline.
  for (const a of assets) {
    events.push(...(await assetOnlyEvents(db, tenantId, a.id, a.file_name)));
  }

  return events;
}

async function assetEvents(db: Db, tenantId: number, assetId: number): Promise<CustodyEvent[]> {
  const events: CustodyEvent[] = await auditEvents(db, tenantId, "asset", assetId);

  const asset = await db.get<{
    file_name: string; uploaded_at: string; uploaded_by: number | null;
    asset_version: number; actor_name: string | null;
  }>(
    `SELECT a.file_name, a.uploaded_at, a.uploaded_by, a.asset_version, u.name AS actor_name
       FROM assets a
       LEFT JOIN users u ON u.id = a.uploaded_by AND u.tenant_id = a.tenant_id
      WHERE a.tenant_id = ? AND a.id = ?`,
    [tenantId, assetId],
  );
  if (asset) {
    events.push({
      timestamp: normalizeTimestamp(asset.uploaded_at),
      event_type: asset.asset_version > 1 ? "asset_version" : "asset_upload",
      actor: { id: asset.uploaded_by, name: asset.actor_name, role: null },
      description:
        asset.asset_version > 1
          ? `Uploaded version ${asset.asset_version} of ${asset.file_name}`
          : `Uploaded ${asset.file_name}`,
      details: { file_name: asset.file_name, asset_version: asset.asset_version },
      hash: null,
    });
  }

  events.push(...(await assetOnlyEvents(db, tenantId, assetId, asset?.file_name ?? `#${assetId}`)));
  events.push(...(await legalHoldEvents(db, tenantId, "asset", assetId)));
  return events;
}

/** Downloads, share links and rights changes — recorded per asset. */
async function assetOnlyEvents(
  db: Db,
  tenantId: number,
  assetId: number,
  fileName: string,
): Promise<CustodyEvent[]> {
  const events: CustodyEvent[] = [];

  const downloads = await db.all<{
    downloaded_at: string; downloaded_by: number; actor_name: string | null;
    download_purpose: string | null; ip_address: string | null;
  }>(
    `SELECT d.downloaded_at, d.downloaded_by, u.name AS actor_name, d.download_purpose, d.ip_address
       FROM asset_downloads d
       LEFT JOIN users u ON u.id = d.downloaded_by AND u.tenant_id = d.tenant_id
      WHERE d.tenant_id = ? AND d.asset_id = ? ORDER BY d.id`,
    [tenantId, assetId],
  );
  for (const d of downloads) {
    events.push({
      timestamp: normalizeTimestamp(d.downloaded_at),
      event_type: "download",
      actor: { id: d.downloaded_by, name: d.actor_name, role: null },
      description: `Downloaded ${fileName}`,
      details: { purpose: d.download_purpose, ip_address: d.ip_address },
      hash: null,
    });
  }

  const shares = await db.all<{
    created_at: string; shared_by: number; actor_name: string | null;
    shared_with_email: string | null; expires_at: string; max_downloads: number | null;
  }>(
    `SELECT s.created_at, s.shared_by, u.name AS actor_name, s.shared_with_email,
            s.expires_at, s.max_downloads
       FROM asset_share_links s
       LEFT JOIN users u ON u.id = s.shared_by AND u.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND s.asset_id = ? ORDER BY s.id`,
    [tenantId, assetId],
  );
  for (const s of shares) {
    events.push({
      timestamp: normalizeTimestamp(s.created_at),
      event_type: "share",
      actor: { id: s.shared_by, name: s.actor_name, role: null },
      description: `Share link created for ${fileName}`,
      details: {
        shared_with_email: s.shared_with_email,
        expires_at: normalizeTimestamp(s.expires_at),
        max_downloads: s.max_downloads,
      },
      hash: null,
    });
  }

  const rights = await db.all<{
    created_at: string; updated_at: string; source_type: string;
    license_type: string | null; license_expiry_date: string | null;
  }>(
    `SELECT created_at, updated_at, source_type, license_type, license_expiry_date::text AS license_expiry_date
       FROM asset_rights WHERE tenant_id = ? AND asset_id = ? ORDER BY id`,
    [tenantId, assetId],
  );
  for (const r of rights) {
    events.push({
      timestamp: normalizeTimestamp(r.created_at),
      event_type: "rights_change",
      actor: { id: null, name: null, role: null },
      description: `Rights recorded — ${r.source_type}`,
      details: { license_type: r.license_type, license_expiry_date: r.license_expiry_date },
      hash: null,
    });
    if (normalizeTimestamp(r.updated_at) !== normalizeTimestamp(r.created_at)) {
      events.push({
        timestamp: normalizeTimestamp(r.updated_at),
        event_type: "rights_change",
        actor: { id: null, name: null, role: null },
        description: "Rights updated",
        details: { license_type: r.license_type, license_expiry_date: r.license_expiry_date },
        hash: null,
      });
    }
  }

  return events;
}

async function legalHoldEvents(
  db: Db,
  tenantId: number,
  itemType: CustodyItemType,
  itemId: number,
): Promise<CustodyEvent[]> {
  const rows = await db.all<{
    placed_at: string; name: string; reason: string; status: string;
    placed_by: number; actor_name: string | null; released_at: string | null;
    release_notes: string | null; released_by: number | null;
  }>(
    `SELECT i.placed_at, lh.name, lh.reason, lh.status, lh.placed_by, u.name AS actor_name,
            lh.released_at, lh.release_notes, lh.released_by
       FROM legal_hold_items i
       JOIN legal_holds lh ON lh.id = i.legal_hold_id AND lh.tenant_id = i.tenant_id
       LEFT JOIN users u ON u.id = lh.placed_by AND u.tenant_id = lh.tenant_id
      WHERE i.tenant_id = ? AND i.item_type = ? AND i.item_id = ? ORDER BY i.id`,
    [tenantId, itemType, itemId],
  );
  const events: CustodyEvent[] = [];
  for (const h of rows) {
    events.push({
      timestamp: normalizeTimestamp(h.placed_at),
      event_type: "legal_hold",
      actor: { id: h.placed_by, name: h.actor_name, role: null },
      description: `Placed under legal hold “${h.name}”`,
      details: { reason: h.reason, status: h.status },
      hash: null,
    });
    if (h.released_at) {
      events.push({
        timestamp: normalizeTimestamp(h.released_at),
        event_type: "legal_hold",
        actor: { id: h.released_by, name: null, role: null },
        description: `Legal hold “${h.name}” released`,
        details: { release_notes: h.release_notes },
        hash: null,
      });
    }
  }
  return events;
}
