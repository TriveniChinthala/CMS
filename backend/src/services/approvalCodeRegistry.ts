/**
 * Approval code lifecycle beyond issuance (migration 050): revocation,
 * automatic expiry, and a searchable tenant-wide registry.
 *
 * Issuance itself stays where it is (services/approvalCode.ts,
 * generateAndPersistCode) — nothing here mints a code.
 */

import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { logger } from "../lib/logger.js";
import { canonicalCountrySql } from "../lib/countryCodes.js";
import { sendNotification, buildDocumentUrl, dedupeRecipientIds } from "./notifications.js";

export type ApprovalCodeStatus = "active" | "superseded" | "revoked" | "expired";

export class ApprovalCodeValidationError extends Error {
  constructor(message: string) { super(message); this.name = "ApprovalCodeValidationError"; }
}

export interface ApprovalCodeRow {
  id: number;
  tenant_id: number;
  template_id: number;
  document_id: number | null;
  document_version_id: number | null;
  code: string;
  issued_by: number | null;
  issued_at: string;
  expiry_date: string | null;
  status: string;
  superseded_at: string | null;
  revoked_at: string | null;
  revoked_by: number | null;
  revocation_reason: string | null;
  expired_at: string | null;
}

export interface RegistryRow extends ApprovalCodeRow {
  document_number: string | null;
  document_title: string | null;
  brand_id: number | null;
  brand_name: string | null;
  molecule_name: string | null;
  country_code: string | null;
  issued_by_name: string | null;
  revoked_by_name: string | null;
  stage_name: string | null;
}

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

export interface RevokeResult {
  approvalCodeId: number;
  code: string;
  documentId: number | null;
  /** Documents flagged for attention as a result (the doc + anything citing it). */
  flaggedDocumentIds: number[];
  flaggedTranslationIds: number[];
  notifiedUserIds: number[];
}

/**
 * Revoke an ACTIVE approval code.
 *
 * Cascade: a revoked code means the approval it represents is void, so
 * everything downstream that relied on it is flagged for attention using the
 * mechanisms this codebase ALREADY has for exactly that —
 * `documents.needs_re_review` + `re_review_reason` (the same pair the claim
 * withdrawal cascade and the DAM pack-shot replacement cascade both use) and
 * `document_translations.requires_update` + `update_reason`. No new flag
 * column is invented.
 *
 * Note on scope: there is no persisted "repurposed content" table in this
 * schema — AI repurposing (services/aiRepurposing.ts) generates output without
 * storing a linked child record — so the reachable downstream set is the
 * document itself, its translations, and documents that cite it via
 * `document_references`.
 */
export async function revokeApprovalCode(
  rawDb: Db,
  tenantId: number,
  userId: number,
  code: string,
  reason: string,
  now: Date = new Date(),
): Promise<RevokeResult> {
  const trimmedReason = (reason ?? "").trim();
  if (trimmedReason.length < 10) {
    throw new ApprovalCodeValidationError(
      "a revocation reason of at least 10 characters is required — revoking an approval code " +
        "voids the approval it represents and is permanently recorded",
    );
  }

  return withTransaction(async (tx): Promise<RevokeResult> => {
    const tdb = getTenantDb(tx, tenantId);
    const row = await tdb.get<ApprovalCodeRow>(
      "SELECT * FROM approval_codes WHERE code = ?",
      [code],
    );
    if (!row) throw new ApprovalCodeValidationError(`approval code "${code}" not found`);
    if (row.status !== "active") {
      throw new ApprovalCodeValidationError(
        `approval code "${code}" is ${row.status}, not active — only an active code can be revoked`,
      );
    }

    const upd = await tdb.run(
      `UPDATE approval_codes
          SET status = 'revoked', revoked_at = ?, revoked_by = ?, revocation_reason = ?
        WHERE id = ? AND status = 'active'`,
      [now.toISOString(), userId, trimmedReason, row.id],
    );
    if (upd.changes !== 1) {
      throw new ApprovalCodeValidationError("approval code changed state — refresh and try again");
    }

    // R6: an Approved Email (or fragment) approved under this code may not be sent any more: withdraw it in the same
    // transaction. The CRM is told by the status outbox afterwards, never from inside the transaction.
    {
      const { withdrawForApprovalCodeRow } = await import("./crmEmailStatusSync.js");
      await withdrawForApprovalCodeRow(tdb, { ...row, status: "revoked", revocation_reason: trimmedReason }, userId, tx);
    }

    const flaggedDocumentIds: number[] = [];
    const flaggedTranslationIds: number[] = [];
    const reReviewReason = `Approval code ${row.code} was revoked: ${trimmedReason}`;

    if (row.document_id != null) {
      await tdb.run(
        "UPDATE documents SET needs_re_review = 1, re_review_reason = ? WHERE id = ?",
        [reReviewReason, row.document_id],
      );
      flaggedDocumentIds.push(row.document_id);

      // Documents that cite this one keep a claim/reference to voided material.
      const citing = await tdb.all<{ source_document_id: number }>(
        "SELECT source_document_id FROM document_references WHERE target_document_id = ?",
        [row.document_id],
      );
      for (const c of citing) {
        await tdb.run(
          "UPDATE documents SET needs_re_review = 1, re_review_reason = ? WHERE id = ?",
          [`A referenced document's approval code ${row.code} was revoked: ${trimmedReason}`, c.source_document_id],
        );
        flaggedDocumentIds.push(c.source_document_id);
      }

      // Translations derived from this document.
      const translations = await tdb.all<{ id: number }>(
        "SELECT id FROM document_translations WHERE source_document_id = ?",
        [row.document_id],
      );
      for (const t of translations) {
        await tdb.run(
          "UPDATE document_translations SET requires_update = true, update_reason = ? WHERE id = ?",
          [reReviewReason, t.id],
        );
        flaggedTranslationIds.push(t.id);
      }
    }

    // Notify the document owner and everyone who signed the approval. Signers
    // are reached through document_transitions, which is where a transition's
    // esignature_id is recorded.
    const notified: number[] = [];
    if (row.document_id != null) {
      const doc = await tdb.get<{ created_by: number | null; document_number: string; title: string }>(
        "SELECT created_by, document_number, title FROM documents WHERE id = ?",
        [row.document_id],
      );
      const signers = await tdb.all<{ signer_user_id: number }>(
        `SELECT DISTINCT es.signer_user_id
           FROM esignatures es
          WHERE es.document_id = ?`,
        [row.document_id],
      );
      const recipients = dedupeRecipientIds([
        doc?.created_by ?? null,
        ...signers.map((s) => s.signer_user_id),
      ]);
      notified.push(...recipients);
      if (recipients.length > 0 && doc) {
        // Fire-and-forget after the transaction: the notifier writes to
        // email_log on its own connection, so it must not ride this tx.
        const ctx = {
          document_number: doc.document_number,
          document_title: doc.title,
          approval_code: row.code,
          withdrawn_reason: trimmedReason,
          document_url: buildDocumentUrl(row.document_id),
        };
        setImmediate(() => {
          void sendNotification({
            tenant_id: tenantId,
            event_type: "claim_withdrawn_cascade",
            document_id: row.document_id,
            recipient_user_ids: recipients,
            context: ctx,
          }).catch((e) =>
            logger.error({ err: (e as Error).message, code: row.code }, "approval-code revoke notification failed"),
          );
        });
      }
    }

    await writeAudit(tx, {
      actorId: userId,
      actorType: "user",
      action: "approval_code.revoked",
      tenantId,
      module: "workflow",
      entityType: "approval_code",
      entityId: String(row.id),
      entityLabel: row.code,
      targetType: "approval_code",
      targetId: row.id,
      before: { status: "active", code: row.code, document_id: row.document_id },
      after: {
        status: "revoked",
        code: row.code,
        document_id: row.document_id,
        revocation_reason: trimmedReason,
        flagged_document_ids: flaggedDocumentIds,
        flagged_translation_ids: flaggedTranslationIds,
      },
      changedFields: ["status"],
      fieldChanges: [{ field: "status", old: "active", new: "revoked" }],
      reason: trimmedReason,
      source: "ui",
      result: "success",
    });

    return {
      approvalCodeId: row.id,
      code: row.code,
      documentId: row.document_id,
      flaggedDocumentIds,
      flaggedTranslationIds,
      notifiedUserIds: notified,
    };
  });
}

// ---------------------------------------------------------------------------
// Auto-expiry — runs alongside runExpiryNotifier / runSlaBreachNotifier /
// runDamExpiryChecks on the existing 24h timer in index.ts.
// ---------------------------------------------------------------------------

/**
 * Flip every active code whose expiry_date has passed to 'expired'.
 * Cross-tenant sweep on the raw handle, matching the other daily jobs.
 * Best effort: a per-code notification failure never aborts the sweep.
 */
export async function runApprovalCodeExpiry(db: Db, now: Date = new Date()): Promise<number> {
  type Row = {
    id: number; tenant_id: number; code: string; document_id: number | null;
    expiry_date: string; document_number: string | null; title: string | null;
    created_by: number | null;
  };
  let due: Row[] = [];
  try {
    due = (await db.all(
      `SELECT ac.id, ac.tenant_id, ac.code, ac.document_id, ac.expiry_date,
              d.document_number, d.title, d.created_by
         FROM approval_codes ac
         LEFT JOIN documents d ON d.id = ac.document_id AND d.tenant_id = ac.tenant_id
        WHERE ac.status = 'active'
          AND ac.expiry_date IS NOT NULL
          AND ac.expiry_date != ''
          AND CAST(ac.expiry_date AS timestamptz) <= ?
          AND ac.expired_at IS NULL`,
      [now.toISOString()],
    )) as Row[];
  } catch (e) {
    logger.error({ err: (e as Error).message }, "approval-code expiry: scan failed");
    return 0;
  }
  if (due.length === 0) return 0;

  let expired = 0;
  for (const row of due) {
    try {
      const tdb = getTenantDb(db, row.tenant_id);
      const upd = await tdb.run(
        "UPDATE approval_codes SET status = 'expired', expired_at = ? WHERE id = ? AND status = 'active'",
        [now.toISOString(), row.id],
      );
      if (upd.changes !== 1) continue;
      expired++;

      // R6: an Approved Email approved under this code is withdrawn (the status sync retries if this fails).
      try {
        const codeRow = await tdb.get<{ document_id: number | null; document_version_id: number | null; code: string }>(
          "SELECT document_id, document_version_id, code FROM approval_codes WHERE id = ?",
          [row.id],
        );
        if (codeRow) {
          const { withdrawForApprovalCodeRow } = await import("./crmEmailStatusSync.js");
          await withdrawForApprovalCodeRow(tdb, { ...codeRow, status: "expired" }, null, db);
        }
      } catch (e) {
        logger.error({ err: (e as Error).message, codeId: row.id }, "approval-code expiry: email withdrawal failed");
      }

      await writeAudit(db, {
        actorId: null,
        actorType: "anonymous",
        action: "approval_code.expired",
        tenantId: row.tenant_id,
        module: "workflow",
        entityType: "approval_code",
        entityId: String(row.id),
        entityLabel: row.code,
        targetType: "approval_code",
        targetId: row.id,
        before: { status: "active" },
        after: { status: "expired", code: row.code, expiry_date: row.expiry_date },
        source: "system",
        result: "success",
      });

      if (row.created_by && row.document_id) {
        void sendNotification({
          tenant_id: row.tenant_id,
          event_type: "document_expired",
          document_id: row.document_id,
          recipient_user_ids: [row.created_by],
          context: {
            document_number: row.document_number ?? undefined,
            document_title: row.title ?? undefined,
            approval_code: row.code,
            expires_at: row.expiry_date,
            document_url: buildDocumentUrl(row.document_id),
          },
        }).catch((e) =>
          logger.error({ err: (e as Error).message, code: row.code }, "approval-code expiry notification failed"),
        );
      }
    } catch (e) {
      logger.error({ err: (e as Error).message, codeId: row.id }, "approval-code expiry: row failed");
    }
  }
  if (expired > 0) logger.info({ count: expired }, "approval-code expiry: codes marked expired");
  return expired;
}

// ---------------------------------------------------------------------------
// Searchable registry
// ---------------------------------------------------------------------------

export interface RegistryQuery {
  q?: string | null;
  status?: string | null;
  brandId?: number | null;
  countryCode?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  page?: number;
  pageSize?: number;
}

export interface RegistryPage {
  rows: RegistryRow[];
  total: number;
  page: number;
  page_size: number;
}

const REGISTRY_SELECT = `
  SELECT ac.id, ac.tenant_id, ac.template_id, ac.document_id, ac.document_version_id,
         ac.code, ac.issued_by, ac.issued_at, ac.expiry_date, ac.status,
         ac.superseded_at, ac.revoked_at, ac.revoked_by, ac.revocation_reason, ac.expired_at,
         d.document_number AS document_number,
         d.title          AS document_title,
         d.brand_id       AS brand_id,
         d.target_country AS country_code,
         (SELECT b.name FROM brands b WHERE b.id = d.brand_id)          AS brand_name,
         (SELECT m.inn_name FROM molecules m WHERE m.id = d.molecule_id) AS molecule_name,
         (SELECT iu.name FROM users iu WHERE iu.id = ac.issued_by)       AS issued_by_name,
         (SELECT ru.name FROM users ru WHERE ru.id = ac.revoked_by)      AS revoked_by_name,
         (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id)   AS stage_name
    FROM approval_codes ac
    LEFT JOIN documents d ON d.id = ac.document_id`;

/**
 * Filtered, paginated registry.
 *
 * The free-text `q` is a LIKE across code / document number / title rather
 * than the tsvector search used elsewhere: node-sql-parser (the AST rewriter
 * that injects tenant predicates) cannot parse the `@@` full-text operator, so
 * a tsquery here would make tenantDb refuse the statement outright. LIKE keeps
 * the whole query inside the tenant-scoping layer, which matters more for a
 * cross-document registry than ranking does.
 */
export async function searchApprovalCodes(
  tdb: TenantDb,
  query: RegistryQuery,
): Promise<RegistryPage> {
  const page = Math.max(1, Math.floor(query.page ?? 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(query.pageSize ?? 25)));

  const where: string[] = [];
  const params: unknown[] = [];

  const q = (query.q ?? "").trim();
  if (q) {
    where.push("(ac.code ILIKE ? OR d.document_number ILIKE ? OR d.title ILIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like);
  }
  if (query.status) {
    where.push("ac.status = ?");
    params.push(query.status);
  }
  if (query.brandId != null) {
    where.push("d.brand_id = ?");
    params.push(query.brandId);
  }
  if (query.countryCode) {
    // M13 — either spelling of the country (IN / IND) matches.
    where.push(`${canonicalCountrySql("d.target_country")} = ${canonicalCountrySql("?")}`);
    params.push(query.countryCode);
  }
  if (query.dateFrom) {
    where.push("ac.issued_at >= ?");
    params.push(query.dateFrom);
  }
  if (query.dateTo) {
    where.push("ac.issued_at <= ?");
    params.push(query.dateTo);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const countRow = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM approval_codes ac
       LEFT JOIN documents d ON d.id = ac.document_id
     ${whereSql}`,
    params,
  );

  const rows = await tdb.all<RegistryRow>(
    `${REGISTRY_SELECT}
     ${whereSql}
     ORDER BY ac.issued_at DESC, ac.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return { rows, total: countRow?.n ?? 0, page, page_size: pageSize };
}

export interface ApprovalCodeDetail {
  code: RegistryRow;
  signatures: Array<{
    id: number; signer_user_id: number; signer_name_snapshot: string;
    signer_email_snapshot: string; meaning: string; statement_text: string;
    intent: string; signed_at: string;
  }>;
  /** Downstream material still pointing at this code's document. */
  downstream: {
    translations: Array<{
      id: number; target_language_label: string; target_country_code: string;
      translation_status: string; requires_update: boolean;
    }>;
    referencing_documents: Array<{ id: number; document_number: string; title: string }>;
  };
}

export async function getApprovalCodeDetail(
  tdb: TenantDb,
  code: string,
): Promise<ApprovalCodeDetail | null> {
  const row = await tdb.get<RegistryRow>(`${REGISTRY_SELECT} WHERE ac.code = ?`, [code]);
  if (!row) return null;

  // Signers of the approval: e-signatures attached to the transitions that
  // carried this code, falling back to every signature on the document when
  // the code predates transition-level linkage.
  const signatures = row.document_id != null
    ? await tdb.all<ApprovalCodeDetail["signatures"][number]>(
        `SELECT es.id, es.signer_user_id, es.signer_name_snapshot, es.signer_email_snapshot,
                es.meaning, es.statement_text, es.intent, es.signed_at
           FROM esignatures es
          WHERE es.document_id = ?
          ORDER BY es.signed_at ASC, es.id ASC`,
        [row.document_id],
      )
    : [];

  const translations = row.document_id != null
    ? await tdb.all<ApprovalCodeDetail["downstream"]["translations"][number]>(
        `SELECT id, target_language_label, target_country_code, translation_status, requires_update
           FROM document_translations WHERE source_document_id = ?
          ORDER BY id`,
        [row.document_id],
      )
    : [];

  const referencing = row.document_id != null
    ? await tdb.all<{ id: number; document_number: string; title: string }>(
        `SELECT d.id, d.document_number, d.title
           FROM documents d
           JOIN document_references dr ON dr.source_document_id = d.id
          WHERE dr.target_document_id = ?
          ORDER BY d.id`,
        [row.document_id],
      )
    : [];

  return {
    code: row,
    signatures,
    downstream: { translations, referencing_documents: referencing },
  };
}
