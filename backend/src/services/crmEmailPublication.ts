// ---------------------------------------------------------------------------
// Approved Email publications on the Publishing dashboards.
//
// The Publishing dashboard, Publishing Analytics, the publication calendar and Insights count what is in market from
// `publication_records`. The generic publish engine writes those rows; the real Salesforce push of an Approved Email
// (crmEmailTemplates.publishApprovedTemplateToCrm) and every way it leaves the market (withdraw, expiry, supersede,
// Salesforce status sync) only change `crm_email_template_lifecycle.crm_status`. This keeps one publication record
// per published email version (on its review document, channel "approved_email") in step with that status, so the
// dashboards show Approved Emails as live, recalled and expired like any other channel.
//
// The CRM lifecycle stays the source of truth: this only mirrors it, and is safe to run any number of times.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";
import { db as rawDb } from "../db/pg/index.js";
import { writeAudit } from "./audit.js";

/** The CRM status an email version has → the publication status the dashboards use (null = no record wanted). */
export function publicationStatusFor(crmStatus: string): "active" | "recalled" | "expired" | null {
  switch (crmStatus) {
    case "published": return "active";
    case "withdrawn": return "recalled";
    // Out of market without a recall: its approval ran out, or a newer version replaced it in the CRM.
    case "expired":
    case "superseded": return "expired";
    default: return null;
  }
}

interface LifecycleForPublication {
  id: number;
  document_id: number;
  crm_status: string;
  version: number | null;
  mlr_reference: string | null;
  crm_template_id: string | null;
  crm_published_at: string | null;
  approved_valid_until: string | null;
  valid_until: string | null;
  approved_by: number | null;
  submitted_by: number | null;
  withdrawn_by: number | null;
  withdrawn_at: string | null;
  withdrawal_reason: string | null;
  email_template_key: string;
  template_name: string | null;
}

/** Lifecycle times are UTC text ("YYYY-MM-DD HH:MM:SS" or ISO); a bare date means the end of that UTC day. */
function utc(s: string | null): string | null {
  if (!s || !s.trim()) return null;
  const t = s.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T23:59:59Z` : t.replace(" ", "T");
  const d = new Date(/([zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Bring the email channel's publication records in line with the CRM status of the tenant's email versions (only
 * those of `templateKey` when given). Returns how many records it created or changed.
 */
export async function syncCrmEmailPublications(
  tdb: TenantDb,
  opts: { templateKey?: string | null; actorId?: number | null } = {},
): Promise<number> {
  // Rep-sent Approved Email has its own channel (migration 199), apart from Head Office mass email ("email").
  const channel = await tdb.get<{ id: number }>(
    "SELECT id FROM publishing_channels WHERE channel_code = 'approved_email' ORDER BY id LIMIT 1",
  );
  if (!channel) return 0;
  const rows = await tdb.all<LifecycleForPublication>(
    `SELECT id, document_id, crm_status, version, mlr_reference, crm_template_id, crm_published_at,
            approved_valid_until, valid_until, approved_by, submitted_by, withdrawn_by, withdrawn_at,
            withdrawal_reason, email_template_key, template_name
       FROM crm_email_template_lifecycle
      WHERE document_id IS NOT NULL
        -- Only versions that reached the CRM: one withdrawn, expired or replaced before publishing was never in market.
        AND crm_published_at IS NOT NULL
        AND crm_status IN ('published', 'withdrawn', 'expired', 'superseded')
        ${opts.templateKey ? "AND email_template_key = ?" : ""}
      ORDER BY id`,
    opts.templateKey ? [opts.templateKey] : [],
  );
  let changed = 0;
  for (const lc of rows) {
    const want = publicationStatusFor(lc.crm_status);
    if (!want) continue;
    const existing = await tdb.get<{ id: number; status: string }>(
      `SELECT id, status FROM publication_records
        WHERE document_id = ? AND channel_id = ? AND metadata ->> 'crm_email_lifecycle_id' = ?
        ORDER BY id DESC LIMIT 1`,
      [lc.document_id, channel.id, String(lc.id)],
    );
    // Every record this writes or changes is audited like the generic publisher's (Part 11 §11.10(e)): who, when,
    // the old and new status, and the CRM event it follows.
    const audit = async (publicationId: number, before: string | null) =>
      writeAudit(rawDb, {
        actorId: opts.actorId ?? null,
        actorType: opts.actorId ? "user" : "system",
        action: `crm_email_publication.${want}`,
        tenantId: tdb.tenantId,
        module: "publishing",
        entityType: "publication_record",
        entityId: publicationId,
        entityLabel: `${lc.template_name ?? lc.email_template_key} v${lc.version ?? 1} -> Approved Email`,
        targetType: "document",
        targetId: lc.document_id,
        reason: want === "recalled" ? lc.withdrawal_reason ?? "Withdrawn from the CRM" : `CRM status ${lc.crm_status}`,
        source: opts.actorId ? "ui" : "system",
        result: "success",
        before: before ? { status: before } : undefined,
        after: { status: want, crmEmailLifecycleId: lc.id, crmStatus: lc.crm_status, crmTemplateId: lc.crm_template_id },
      });
    if (!existing) {
      // An email that left the market before it was ever recorded still gets its record: the history counts it.
      const publishedBy = lc.approved_by ?? lc.submitted_by ?? opts.actorId ?? null;
      if (publishedBy == null) continue;
      const ins = await tdb.run(
        `INSERT INTO publication_records
           (document_id, channel_id, version_published, approval_code, published_format, published_url,
            published_by, published_at, expires_at, status, recall_reason, recalled_at, recalled_by,
            publication_notes, metadata)
         VALUES (?, ?, ?, ?, 'html', NULL,
                 ?, CAST(? AS timestamptz), CAST(? AS timestamptz), ?, ?, CAST(? AS timestamptz), ?,
                 ?, CAST(? AS jsonb))`,
        [
          lc.document_id, channel.id, lc.version ?? 1, lc.mlr_reference,
          publishedBy, utc(lc.crm_published_at) ?? new Date().toISOString(), utc(lc.approved_valid_until ?? lc.valid_until), want,
          want === "recalled" ? lc.withdrawal_reason ?? "Withdrawn from the CRM" : null,
          want === "recalled" ? utc(lc.withdrawn_at) ?? new Date().toISOString() : null,
          want === "recalled" ? lc.withdrawn_by ?? opts.actorId ?? null : null,
          `Approved Email "${lc.template_name ?? lc.email_template_key}" v${lc.version ?? 1} in the CRM`,
          JSON.stringify({ source: "crm_email", crm_email_lifecycle_id: lc.id, crm_template_id: lc.crm_template_id, email_template_key: lc.email_template_key }),
        ],
      );
      await audit(Number(ins.lastInsertRowid), null);
      changed++;
      continue;
    }
    if (existing.status === want) continue;
    if (want === "active") {
      await tdb.run("UPDATE publication_records SET status = 'active', recall_reason = NULL, recalled_at = NULL, recalled_by = NULL, updated_at = NOW() WHERE id = ?", [existing.id]);
    } else if (want === "recalled") {
      await tdb.run(
        "UPDATE publication_records SET status = 'recalled', recall_reason = ?, recalled_at = CAST(? AS timestamptz), recalled_by = ?, updated_at = NOW() WHERE id = ?",
        [lc.withdrawal_reason ?? "Withdrawn from the CRM", utc(lc.withdrawn_at) ?? new Date().toISOString(), lc.withdrawn_by ?? opts.actorId ?? null, existing.id],
      );
    } else {
      await tdb.run("UPDATE publication_records SET status = 'expired', updated_at = NOW() WHERE id = ?", [existing.id]);
    }
    await audit(existing.id, existing.status);
    changed++;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// CLM content sent to Salesforce (CRM Publishing → CLM) on the same dashboards.
//
// The CLM push (routes/distribution.ts → crm_distribution_log) never wrote a publication record either, so a document
// in the CRM stayed in "Ready to publish" and was missing from the calendar and the in-market counts. One record per
// distributed document on channel "clm", in step with what the CRM is told (crmContentStatusSync.contentRecall):
// current → active; withdrawn, superseded, disabled or deleted → recalled; validity ended → expired.
// ---------------------------------------------------------------------------

/**
 * Bring the CLM channel's CRM publication records in line with every document sent to the CRM (only `documentId`
 * when given). Returns how many records it created or changed. Safe to run any number of times.
 */
export async function syncCrmClmPublications(
  tdb: TenantDb,
  opts: { documentId?: number | null; actorId?: number | null } = {},
): Promise<number> {
  const channel = await tdb.get<{ id: number }>(
    "SELECT id FROM publishing_channels WHERE channel_code = 'clm' ORDER BY id LIMIT 1",
  );
  if (!channel) return 0;
  const { contentRecall } = await import("./crmContentStatusSync.js");
  const sent = await tdb.all<{
    document_id: number; first_sent_at: string; first_sent_by: number | null; salesforce_id: string | null;
    document_number: string; title: string; version_number: number | null; expires_at: string | null; approval_code: string | null;
  }>(
    `SELECT l.document_id, MIN(l.initiated_at) AS first_sent_at,
            (ARRAY_AGG(l.initiated_by ORDER BY l.id))[1] AS first_sent_by,
            (ARRAY_AGG(l.salesforce_id ORDER BY l.id DESC))[1] AS salesforce_id,
            d.document_number, d.title, d.version_number, CAST(d.expires_at AS text) AS expires_at,
            (SELECT ac.code FROM approval_codes ac WHERE ac.document_id = d.id ORDER BY ac.issued_at DESC, ac.id DESC LIMIT 1) AS approval_code
       FROM crm_distribution_log l
       JOIN documents d ON d.id = l.document_id
      WHERE l.status = 'success' ${opts.documentId ? "AND l.document_id = ?" : ""}
      GROUP BY l.document_id, d.id
      ORDER BY l.document_id`,
    opts.documentId ? [opts.documentId] : [],
  );
  let changed = 0;
  for (const doc of sent) {
    const recall = await contentRecall(tdb, doc.document_id);
    const want: "active" | "recalled" | "expired" = !recall ? "active" : recall.status === "Expired" ? "expired" : "recalled";
    const reason = recall ? `Withdrawn in the CRM: document ${recall.why}` : null;
    const existing = await tdb.get<{ id: number; status: string }>(
      `SELECT id, status FROM publication_records
        WHERE document_id = ? AND channel_id = ? AND metadata ->> 'source' = 'crm_clm'
        ORDER BY id DESC LIMIT 1`,
      [doc.document_id, channel.id],
    );
    const audit = async (publicationId: number, before: string | null) =>
      writeAudit(rawDb, {
        actorId: opts.actorId ?? null,
        actorType: opts.actorId ? "user" : "system",
        action: `crm_clm_publication.${want}`,
        tenantId: tdb.tenantId,
        module: "publishing",
        entityType: "publication_record",
        entityId: publicationId,
        entityLabel: `${doc.document_number} -> CLM / CRM`,
        targetType: "document",
        targetId: doc.document_id,
        reason: reason ?? (want === "expired" ? "validity ended" : "Sent to the CRM"),
        source: opts.actorId ? "ui" : "system",
        result: "success",
        before: before ? { status: before } : undefined,
        after: { status: want, salesforceId: doc.salesforce_id },
      });
    if (!existing) {
      const publishedBy = doc.first_sent_by ?? opts.actorId ?? null;
      if (publishedBy == null) continue;
      const ins = await tdb.run(
        `INSERT INTO publication_records
           (document_id, channel_id, version_published, approval_code, published_format, published_url,
            published_by, published_at, expires_at, status, recall_reason, recalled_at, recalled_by,
            publication_notes, metadata)
         VALUES (?, ?, ?, ?, 'html_zip', NULL,
                 ?, CAST(? AS timestamptz), CAST(? AS timestamptz), ?, ?, CAST(? AS timestamptz), ?,
                 ?, CAST(? AS jsonb))`,
        [
          // The send gate requires an approval code; the document number (Salesforce's key for it) is the fallback.
          doc.document_id, channel.id, doc.version_number ?? 1, doc.approval_code ?? doc.document_number,
          publishedBy, utc(doc.first_sent_at) ?? new Date().toISOString(), utc(doc.expires_at), want,
          want === "recalled" ? reason : null,
          want === "recalled" ? new Date().toISOString() : null,
          want === "recalled" ? opts.actorId ?? null : null,
          `"${doc.title}" in the CRM (CLM)`,
          JSON.stringify({ source: "crm_clm", salesforce_id: doc.salesforce_id }),
        ],
      );
      await audit(Number(ins.lastInsertRowid), null);
      changed++;
      continue;
    }
    if (existing.status === want) continue;
    if (want === "active") {
      await tdb.run("UPDATE publication_records SET status = 'active', recall_reason = NULL, recalled_at = NULL, recalled_by = NULL, updated_at = NOW() WHERE id = ?", [existing.id]);
    } else if (want === "recalled") {
      await tdb.run(
        "UPDATE publication_records SET status = 'recalled', recall_reason = ?, recalled_at = NOW(), recalled_by = ?, updated_at = NOW() WHERE id = ?",
        [reason, opts.actorId ?? null, existing.id],
      );
    } else {
      await tdb.run("UPDATE publication_records SET status = 'expired', updated_at = NOW() WHERE id = ?", [existing.id]);
    }
    await audit(existing.id, existing.status);
    changed++;
  }
  return changed;
}
