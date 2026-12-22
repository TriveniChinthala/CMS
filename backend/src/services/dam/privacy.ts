import type { Db } from "../../db/pg/index.js";
import { exportZip } from "./export-engine.js";
import { isUnderLegalHold } from "./legal-hold.js";
import { softDeleteAsset } from "./asset-library.js";
import { retireEmailAssetsForAsset } from "./emailPublicAssets.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export interface ConsentRecord {
  id: number;
  tenant_id: number;
  data_subject_name: string;
  data_subject_email: string | null;
  data_subject_type: string;
  consent_basis: string;
  consent_scope: string | null;
  consent_given_at: string | null;
  consent_expiry: string | null;
  consent_withdrawn_at: string | null;
  related_asset_ids: number[];
  related_document_ids: number[];
  status: string;
  created_at: string;
}

export async function listConsents(db: Db, tenantId: number): Promise<ConsentRecord[]> {
  return db.all<ConsentRecord>(
    "SELECT * FROM privacy_consent_records WHERE tenant_id = ? ORDER BY created_at DESC",
    [tenantId],
  );
}

export async function createConsent(
  db: Db,
  tenantId: number,
  input: Record<string, unknown>,
): Promise<number> {
  const res = await db.run(
    `INSERT INTO privacy_consent_records
       (tenant_id, data_subject_name, data_subject_email, data_subject_type, consent_basis,
        consent_scope, consent_given_at, consent_expiry, related_asset_ids, related_document_ids)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      String(input.data_subject_name ?? ""),
      input.data_subject_email ? String(input.data_subject_email) : null,
      String(input.data_subject_type ?? "patient"),
      String(input.consent_basis ?? "consent"),
      input.consent_scope ? String(input.consent_scope) : null,
      input.consent_given_at ? String(input.consent_given_at) : null,
      input.consent_expiry ? String(input.consent_expiry) : null,
      JSON.stringify(Array.isArray(input.related_asset_ids) ? input.related_asset_ids : []),
      JSON.stringify(Array.isArray(input.related_document_ids) ? input.related_document_ids : []),
    ],
  );
  return Number(res.lastInsertRowid);
}

/**
 * Withdrawing consent also stamps every related asset's rights record, so the
 * download gate (rights-manager.checkDownloadPermission) starts refusing them
 * immediately rather than waiting for the nightly sweep.
 */
export async function updateConsent(
  db: Db,
  tenantId: number,
  id: number,
  patch: Record<string, unknown>,
): Promise<ConsentRecord | undefined> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const field of ["data_subject_name", "data_subject_email", "data_subject_type", "consent_basis", "consent_scope", "status"]) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] == null || patch[field] === "" ? null : String(patch[field]));
    }
  }
  for (const field of ["consent_given_at", "consent_expiry", "consent_withdrawn_at"]) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(patch[field] ? String(patch[field]) : null);
    }
  }
  if (patch.withdraw === true) {
    sets.push("consent_withdrawn_at = NOW()", "status = 'withdrawn'");
  }
  if (sets.length === 0) return getConsent(db, tenantId, id);
  params.push(id, tenantId);
  await db.run(`UPDATE privacy_consent_records SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`, params);

  const record = await getConsent(db, tenantId, id);
  if (record && record.consent_withdrawn_at) {
    for (const assetId of record.related_asset_ids ?? []) {
      await db.run(
        `UPDATE asset_rights
            SET consent_withdrawal_date = CURRENT_DATE, patient_consent_status = 'withdrawn', updated_at = NOW()
          WHERE tenant_id = ? AND asset_id = ?`,
        [tenantId, assetId],
      );
    }
  }
  return record;
}

export async function getConsent(
  db: Db,
  tenantId: number,
  id: number,
): Promise<ConsentRecord | undefined> {
  return db.get<ConsentRecord>("SELECT * FROM privacy_consent_records WHERE tenant_id = ? AND id = ?", [
    tenantId,
    id,
  ]);
}

// ---------------------------------------------------------------------------
// DSAR
// ---------------------------------------------------------------------------

export interface DsarRequest {
  id: number;
  tenant_id: number;
  request_type: string;
  data_subject_name: string;
  data_subject_email: string | null;
  status: string;
  due_date: string;
  assigned_to: number | null;
  response_notes: string | null;
  related_asset_ids: number[];
  related_document_ids: number[];
  completed_at: string | null;
  created_at: string;
}

/** GDPR gives a controller one month to respond; the default due date reflects
 *  that unless the caller supplies its own. */
const DEFAULT_DSAR_DAYS = 30;

export async function listDsarRequests(db: Db, tenantId: number): Promise<DsarRequest[]> {
  return db.all<DsarRequest>(
    "SELECT * FROM dsar_requests WHERE tenant_id = ? ORDER BY status <> 'completed' DESC, due_date",
    [tenantId],
  );
}

export async function getDsarRequest(
  db: Db,
  tenantId: number,
  id: number,
): Promise<DsarRequest | undefined> {
  return db.get<DsarRequest>("SELECT * FROM dsar_requests WHERE tenant_id = ? AND id = ?", [tenantId, id]);
}

export async function createDsarRequest(
  db: Db,
  tenantId: number,
  input: Record<string, unknown>,
): Promise<number> {
  const dueDate = input.due_date
    ? String(input.due_date)
    : new Date(Date.now() + DEFAULT_DSAR_DAYS * 86_400_000).toISOString().slice(0, 10);
  const res = await db.run(
    `INSERT INTO dsar_requests
       (tenant_id, request_type, data_subject_name, data_subject_email, due_date,
        related_asset_ids, related_document_ids)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      String(input.request_type ?? "access"),
      String(input.data_subject_name ?? ""),
      input.data_subject_email ? String(input.data_subject_email) : null,
      dueDate,
      JSON.stringify(Array.isArray(input.related_asset_ids) ? input.related_asset_ids : []),
      JSON.stringify(Array.isArray(input.related_document_ids) ? input.related_document_ids : []),
    ],
  );
  return Number(res.lastInsertRowid);
}

export async function updateDsarRequest(
  db: Db,
  tenantId: number,
  id: number,
  patch: Record<string, unknown>,
): Promise<DsarRequest | undefined> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if ("status" in patch) { sets.push("status = ?"); params.push(String(patch.status)); }
  if ("response_notes" in patch) { sets.push("response_notes = ?"); params.push(patch.response_notes ? String(patch.response_notes) : null); }
  if ("due_date" in patch) { sets.push("due_date = ?"); params.push(String(patch.due_date)); }
  if ("assigned_to" in patch) {
    const n = Number(patch.assigned_to);
    sets.push("assigned_to = ?");
    params.push(Number.isInteger(n) && n > 0 ? n : null);
  }
  for (const field of ["related_asset_ids", "related_document_ids"]) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      params.push(JSON.stringify(Array.isArray(patch[field]) ? patch[field] : []));
    }
  }
  if (patch.status === "completed") sets.push("completed_at = NOW()");
  if (sets.length === 0) return getDsarRequest(db, tenantId, id);
  params.push(id, tenantId);
  await db.run(`UPDATE dsar_requests SET ${sets.join(", ")} WHERE id = ? AND tenant_id = ?`, params);
  return getDsarRequest(db, tenantId, id);
}

export interface DsarExport {
  buffer: Buffer;
  fileName: string;
  assetCount: number;
}

/** Subject-access export: the related assets plus a JSON record of everything
 *  held about the subject, as one ZIP. */
export async function exportDsarData(
  db: Db,
  tenantId: number,
  id: number,
): Promise<DsarExport | null> {
  const request = await getDsarRequest(db, tenantId, id);
  if (!request) return null;
  const assetIds = (request.related_asset_ids ?? []).map(Number).filter((n) => Number.isInteger(n));
  const consents = await db.all<ConsentRecord>(
    "SELECT * FROM privacy_consent_records WHERE tenant_id = ? AND (data_subject_email = ? OR data_subject_name = ?)",
    [tenantId, request.data_subject_email, request.data_subject_name],
  );

  const zip = await exportZip(db, tenantId, assetIds, {
    includeMetadata: true,
    extraFiles: [
      {
        name: "subject-record.json",
        content: JSON.stringify(
          {
            request: {
              id: request.id,
              request_type: request.request_type,
              data_subject_name: request.data_subject_name,
              data_subject_email: request.data_subject_email,
              status: request.status,
              due_date: request.due_date,
              created_at: request.created_at,
            },
            consent_records: consents,
            related_asset_ids: assetIds,
            related_document_ids: request.related_document_ids ?? [],
            generated_at: new Date().toISOString(),
          },
          null,
          2,
        ),
      },
    ],
  });

  await db.run(
    "UPDATE dsar_requests SET status = 'in_progress' WHERE id = ? AND tenant_id = ? AND status = 'received'",
    [id, tenantId],
  );

  return {
    buffer: zip.buffer,
    fileName: `dsar-${id}-${request.data_subject_name.replace(/[^A-Za-z0-9]/g, "_")}.zip`,
    assetCount: zip.included,
  };
}

export interface ErasureResult {
  erased: number[];
  blocked: Array<{ asset_id: number; reason: string }>;
}

/**
 * Right-to-erasure execution. An asset under an active legal hold is NEVER
 * erased — preservation obligations outrank an erasure request, and the
 * blocked list is what the controller reports back to the data subject.
 */
export async function executeErasure(
  db: Db,
  tenantId: number,
  id: number,
): Promise<ErasureResult | null> {
  const request = await getDsarRequest(db, tenantId, id);
  if (!request) return null;
  const result: ErasureResult = { erased: [], blocked: [] };

  for (const raw of request.related_asset_ids ?? []) {
    const assetId = Number(raw);
    if (!Number.isInteger(assetId)) continue;
    if (await isUnderLegalHold(db, tenantId, "asset", assetId)) {
      result.blocked.push({ asset_id: assetId, reason: "legal_hold" });
      continue;
    }
    const changes = await softDeleteAsset(db, tenantId, assetId);
    if (changes > 0) {
      await db.run(
        "UPDATE assets SET withdrawn_at = NOW(), withdrawal_reason = 'GDPR erasure request', asset_status = 'withdrawn' WHERE id = ? AND tenant_id = ?",
        [assetId, tenantId],
      );
      // An erased person's picture must stop being served publicly at once.
      await retireEmailAssetsForAsset(db, tenantId, assetId, "recalled", "GDPR erasure request");
      result.erased.push(assetId);
    } else {
      result.blocked.push({ asset_id: assetId, reason: "not_found" });
    }
  }

  await db.run(
    `UPDATE dsar_requests
        SET status = ?, completed_at = NOW(),
            response_notes = COALESCE(response_notes, '') || ?
      WHERE id = ? AND tenant_id = ?`,
    [
      result.blocked.length > 0 ? "partially_completed" : "completed",
      `\nErasure executed: ${result.erased.length} asset(s) removed, ${result.blocked.length} retained.`,
      id,
      tenantId,
    ],
  );
  return result;
}
