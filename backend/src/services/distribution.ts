// CMS-221c — Distribution workspace helpers (eligibility, asset pick, send status).
// Send-to-Salesforce (token + S3 + POST) lives in a later step.

import type { TenantDb } from "../db/pg/tenantDb.js";
import { getCrmOAuthSettings, isCrmFunctionEnabled, isCrmOAuthComplete, isCrmOAuthReady } from "./crmOAuth.js";

export const DISTRIBUTION_ELIGIBILITY_SQL = `
  d.approved_at IS NOT NULL
  AND d.superseded_at IS NULL
  AND s.issues_approval_code = 1
  AND COALESCE(d.is_disabled, 0) = 0
  AND COALESCE(ds.slug, '') <> 'withdrawn'
  AND NOT EXISTS (SELECT 1 FROM crm_email_template_lifecycle l WHERE l.document_id = d.id)
  AND NOT EXISTS (
    SELECT 1 FROM content_taxonomy ct_excl
     WHERE ct_excl.id = d.document_type_id AND LOWER(ct_excl.type_code) = 'email'
  )
`;

export type DistributionStatus = "not_sent" | "sent" | "failed";

export interface DistributionAsset {
  id: number;
  document_version_id?: number | null;
  file_name: string;
  mime_type: string;
  file_size: number;
  version: string;
  storage_provider: string;
  file_kind: "watermarked_pdf" | "converted_pdf" | "original";
  relative_path: string;
}

export interface DistributionLogRow {
  id: number;
  initiated_at: string;
  initiated_by_name: string | null;
  is_resend: number;
  http_status: number | null;
  status: "success" | "failed";
  error: string | null;
  salesforce_id: string | null;
  /** Outbound unsigned S3 URL from request_json.documentUrl (if present). */
  document_url: string | null;
}

interface AssetPickRow {
  id: number;
  document_version_id?: number | null;
  file_name: string;
  mime_type: string;
  file_size: number;
  version_major: number;
  version_minor: number;
  storage_provider: string;
  file_path: string | null;
}

export function statusFromLastAttempt(
  lastStatus: string | null | undefined,
): DistributionStatus {
  if (lastStatus === "success") return "sent";
  if (lastStatus === "failed") return "failed";
  return "not_sent";
}

/**
 * Original upload path for Salesforce distribution (never watermarked/converted).
 * `rows` must be ordered newest-first (same as pickDistributionAsset query).
 */
export function resolveDistributionOriginalPath(
  rows: Array<{ file_path: string | null }>,
): string | null {
  if (rows.length === 0) return null;
  const relativePath = rows[0].file_path?.trim() ?? "";
  return relativePath || null;
}

/**
 * Pick the Salesforce distribution file. Always the **original upload**
 * (`assets.file_path`) — never the watermarked or converted PDF copy.
 * Uses the latest asset version row for the document.
 */
export async function pickDistributionAsset(
  tdb: TenantDb,
  documentId: number,
): Promise<DistributionAsset | null> {
  const rows = await tdb.all<AssetPickRow>(
    `SELECT id, file_name, mime_type, file_size, version_major, version_minor,
            storage_provider, file_path, document_version_id
       FROM assets
      WHERE document_id = ?
      ORDER BY asset_version DESC, id DESC`,
    [documentId],
  );
  const relativePath = resolveDistributionOriginalPath(rows);
  if (!relativePath) return null;

  const chosen = rows[0];

  return {
    id: chosen.id,
    document_version_id: chosen.document_version_id ?? null,
    file_name: chosen.file_name,
    mime_type: chosen.mime_type,
    file_size: chosen.file_size,
    version: `${chosen.version_major}.${chosen.version_minor}`,
    storage_provider: chosen.storage_provider || "local",
    file_kind: "original",
    relative_path: relativePath,
  };
}

export type CrmConnectionStatus =
  | "not_configured"
  | "incomplete"
  | "disabled"
  | "connected";

export function crmConnectionStatus(input: {
  configured: boolean;
  complete: boolean;
  enabled: boolean;
}): CrmConnectionStatus {
  if (!input.complete) return input.configured ? "incomplete" : "not_configured";
  return input.enabled ? "connected" : "disabled";
}

export async function getCrmReadiness(tdb: TenantDb): Promise<{
  configured: boolean;
  complete: boolean;
  enabled: boolean;
  ready: boolean;
  email_connected: boolean;
  global_connected: boolean;
  connection_status: CrmConnectionStatus;
  api_url: string;
}> {
  const row = await getCrmOAuthSettings(tdb);
  const complete = isCrmOAuthComplete(row);
  const enabled = row?.enabled === 1 && isCrmFunctionEnabled(row, "distribution");
  const ready = complete && enabled;
  const emailConnected = isCrmOAuthReady(row, "email_template");
  const configured = Boolean(row);
  return {
    configured,
    complete,
    enabled,
    ready,
    email_connected: emailConnected,
    global_connected: ready || emailConnected,
    connection_status: crmConnectionStatus({ configured, complete, enabled }),
    api_url: row?.api_url?.trim() ?? "",
  };
}

export async function listSendHistory(
  tdb: TenantDb,
  documentId: number,
): Promise<DistributionLogRow[]> {
  const rows = await tdb.all<{
    id: number;
    initiated_at: string;
    initiated_by_name: string | null;
    is_resend: number;
    http_status: number | null;
    status: "success" | "failed";
    error: string | null;
    salesforce_id: string | null;
    request_json: string | null;
  }>(
    `SELECT l.id, l.initiated_at, l.is_resend, l.http_status, l.status, l.error, l.salesforce_id,
            l.request_json,
            u.name AS initiated_by_name
       FROM crm_distribution_log l
       LEFT JOIN users u ON u.id = l.initiated_by
      WHERE l.document_id = ?
      ORDER BY l.initiated_at DESC, l.id DESC
      LIMIT 50`,
    [documentId],
  );

  return rows.map((r) => {
    let documentUrl: string | null = null;
    if (r.request_json) {
      try {
        const parsed = JSON.parse(r.request_json) as {
          documentUrl?: unknown;
          pages?: Array<{ assetUrl?: unknown }>;
        };
        if (typeof parsed.documentUrl === "string" && parsed.documentUrl.trim()) {
          documentUrl = parsed.documentUrl.trim();
        } else {
          const signed = parsed.pages?.find((p) => typeof p.assetUrl === "string" && p.assetUrl.trim())
            ?.assetUrl;
          if (typeof signed === "string") documentUrl = signed.trim();
        }
      } catch {
        documentUrl = null;
      }
    }
    return {
      id: r.id,
      initiated_at: r.initiated_at,
      initiated_by_name: r.initiated_by_name,
      is_resend: r.is_resend,
      http_status: r.http_status,
      status: r.status,
      error: r.error,
      salesforce_id: r.salesforce_id,
      document_url: documentUrl,
    };
  });
}

export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export function toPublicDistributionAsset(asset: DistributionAsset) {
  return {
    id: asset.id,
    document_version_id: asset.document_version_id ?? null,
    file_name: asset.file_name,
    mime_type: asset.mime_type,
    file_size: asset.file_size,
    version: asset.version,
    storage_provider: asset.storage_provider,
    file_kind: asset.file_kind,
  };
}

export async function getLastSuccessfulSend(
  tdb: TenantDb,
  documentId: number,
  documentVersionId?: number | null,
): Promise<{
  initiated_at: string;
  salesforce_id: string | null;
  is_training: boolean;
  training_type: string | null;
  document_version_id: number | null;
} | null> {
  const row = await tdb.get<{
    initiated_at: string;
    salesforce_id: string | null;
    is_training: number | null;
    training_type: string | null;
    document_version_id: number | null;
    request_json: string | null;
  }>(
    `SELECT initiated_at, salesforce_id, is_training, training_type, document_version_id, request_json
       FROM crm_distribution_log
      WHERE document_id = ?
        ${documentVersionId ? "AND (document_version_id = ? OR document_version_id IS NULL)" : ""}
        AND status = 'success'
      ORDER BY initiated_at DESC, id DESC
      LIMIT 1`,
    documentVersionId ? [documentId, documentVersionId] : [documentId],
  );
  if (!row) return null;
  let isTraining = row.is_training === 1;
  let trainingType = row.training_type ?? null;
  if (row.is_training == null && row.request_json) {
    try {
      const parsed = JSON.parse(row.request_json) as { isTraining?: boolean; trainingType?: string | null };
      if (parsed.isTraining === true) {
        isTraining = true;
        trainingType = parsed.trainingType ?? null;
      }
    } catch {
      /* ignore */
    }
  }
  return {
    initiated_at: row.initiated_at,
    salesforce_id: row.salesforce_id,
    is_training: isTraining,
    training_type: trainingType,
    document_version_id: row.document_version_id ?? null,
  };
}
