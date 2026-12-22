/**
 * A document's audit trail — the system_audit_log entries relevant to one
 * document: its own events, its assets' upload/delete/download events
 * (matched by document_id inside before/after JSON, since asset deletion is a
 * hard DELETE and a live-table join would lose that history), and its
 * download-request events. Super-admin/platform entries are hidden from
 * tenants, as everywhere else.
 *
 * Moved verbatim out of GET /api/documents/:id/audit-log so the bulk export
 * ships exactly the trail the document's own Audit tab shows.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { tenantHideSuperadminAuditSql } from "./logAccess.js";

export interface DocumentAuditEntry {
  id: number;
  actor_id: number | null;
  actor_type: string | null;
  action: string;
  target_type: string | null;
  target_id: number | null;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
  row_hash: string | null;
  actor_name: string | null;
}

export async function listDocumentAuditTrail(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
): Promise<DocumentAuditEntry[]> {
  return tdb.all<DocumentAuditEntry>(
    `SELECT sal.id, sal.actor_id, sal.actor_type, sal.action, sal.target_type,
            sal.target_id, sal.before_json, sal.after_json, sal.created_at,
            sal.row_hash,
            COALESCE(sal.actor_display_name, (SELECT name FROM users u WHERE u.id = sal.actor_id)) AS actor_name
       FROM system_audit_log sal
      WHERE sal.tenant_id = ?
        AND ${tenantHideSuperadminAuditSql("sal")}
        AND (
          (sal.target_type = 'document' AND sal.target_id = ?)
         OR (sal.target_type = 'asset' AND (
               (sal.after_json  IS NOT NULL AND (sal.after_json::jsonb  ->> 'document_id')::integer = ?)
            OR (sal.before_json IS NOT NULL AND (sal.before_json::jsonb ->> 'document_id')::integer = ?)
             ))
         OR (sal.target_type = 'download_request' AND sal.target_id IN (SELECT id FROM download_requests WHERE document_id = ?))
         -- An Approved Email's review document: its email's own events (submitted, approved, published to the CRM,
         -- withdrawn, expired) belong to the same record, so the trail shows the email from design to the CRM.
         OR (sal.target_type = 'crm_email_template_lifecycle'
             AND sal.target_id IN (SELECT id FROM crm_email_template_lifecycle WHERE document_id = ?))
        )
      ORDER BY sal.created_at DESC, sal.id DESC`,
    [tenantId, documentId, documentId, documentId, documentId, documentId],
  );
}
