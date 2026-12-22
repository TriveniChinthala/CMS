// ---------------------------------------------------------------------------
// Approved Email on the DOCUMENT MLR engine (migration 182).
//
// An Approved Email template is MLR-reviewed exactly like any other piece of promotional material: a submission
// is a VERSION of a review document, of the content type the tenant reviews email templates as, and that
// type's ACTIVE workflow reviews it. Its stages, owner roles, parallel reviewers, delegation, e-signatures (21
// CFR Part 11), annotations, approval code, expiry, legal hold and hash-chained audit are the document engine's
// own; nothing here re-implements them.
//
//   submit   (crmEmailTemplates.submitTemplateForCrmApproval)
//            → attachSubmissionToReviewDocument: a new document (first submission, or after a rejection /
//              approval) or a new version of the same document (a resubmission after a return), whose asset
//              `email.html` is the frozen email. The lifecycle row records document, version and asset.
//   review   the document's workflow, in the document UI.
//   decide   performTransitionTx → syncCrmEmailOnDocumentTransition (inside the SAME transaction):
//              enters the approval stage (issues the approval code) → the template is approved, bound to its
//                frozen email (approved_render_hash), its validity capped at the document's expiry;
//              back to the first stage                         → returned to its creator (editable again);
//              rejected / withdrawn                            → rejected;
//              any other stage                                 → in MLR review.
//            Leaving the approval stage while the template is published to Salesforce is refused: it must be
//            withdrawn from the CRM first, so a live email never loses the approval it rests on.
//   publish  unchanged (crmEmailTemplates.publishApprovedTemplateToCrm): approved + approved_render_hash.
//
// Every document without a linked email template costs one indexed lookup in the transition and nothing else.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import { db as rawDb, type Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { relativeAssetPath } from "./assetStorage.js";
import { getStorageDriver } from "./storageConfig.js";
import { recordUploadForScan } from "./malwareScan.js";
import { writeAudit } from "./audit.js";
import { CrmEmailTemplateServiceError } from "./crmEmailTemplateError.js";
import { PERM_CRM_EMAIL_APPROVE } from "./crmEmailApprover.js";
import { createNotification } from "./notifications.js";
import { bumpDocumentVersionForAsset, createDocumentTx, TransitionValidationError, type StageRow } from "./document.js";
import { RequiredFieldsMissingError, validateRequiredFields } from "./requiredFields.js";
import { isPriority } from "./taskPriority.js";
import { approveLifecycleFromDocument, type CrmEmailTemplateLifecycle } from "./crmEmailTemplates.js";
import { cascadeLinkedDocumentRecall, withdrawForLostApproval } from "./crmEmailStatusSync.js";
import { isCrmEmailFeatureEnabled } from "./crmOAuth.js";
import { enqueueContentStatus } from "./crmContentStatusSync.js";

/** The asset name of the frozen email on every review document version. */
export const REVIEW_ASSET_FILE_NAME = "email.html";

/**
 * The review document's details captured in the submit dialog — the New Document form's fields: title, Document
 * Type, Division, Priority, Methods of Delivery, the workflow (when the content type has several) and the content
 * type's own fields (data, by slug).
 */
export interface ReviewDocumentInput {
  title?: string | null;
  data?: Record<string, unknown> | null;
  documentTypeId?: number | null;
  divisionId?: number | null;
  priority?: string | null;
  methodIds?: number[] | null;
  lifecycleId?: number | null;
}

export interface ReviewContentType {
  objectTypeId: number;
  objectTypeName: string;
  /** The tenant's "Email" document type (content taxonomy `email`), when it has one. */
  documentTypeId: number | null;
}

// ---------------------------------------------------------------------------
// Which content type an email template is reviewed as
// ---------------------------------------------------------------------------

async function hasActiveWorkflow(tdb: TenantDb, objectTypeId: number): Promise<boolean> {
  // Only DOCUMENT workflows: rows of the retired CRM Email kind (migration 171) never review anything.
  const row = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM lifecycles
      WHERE object_type_id = ? AND is_active = 1 AND COALESCE(applies_to, 'document') = 'document' LIMIT 1`,
    [objectTypeId],
  );
  return !!row;
}

/**
 * The content type (object type) email templates are reviewed as:
 *   1. the one the tenant chose (tenant_crm_oauth_settings.crm_email_object_type_id);
 *   2. else the type the tenant mapped to its "Email" document type;
 *   3. else Promotional Material.
 * It must have an active document workflow — that workflow IS the MLR review.
 */
export async function resolveReviewContentType(tdb: TenantDb, contentType: "promotional" | "non_promotional" = "promotional"): Promise<ReviewContentType> {
  const emailType = await tdb.get<{ id: number }>(
    "SELECT id FROM content_taxonomy WHERE type_code = 'email' AND is_active = 1 LIMIT 1",
  );
  const nonPromo = contentType === "non_promotional";
  const candidates: number[] = [];
  const configured = await tdb.get<{ crm_email_object_type_id: number | null }>(
    "SELECT crm_email_object_type_id FROM tenant_crm_oauth_settings LIMIT 1",
  );
  if (!nonPromo) {
    if (configured?.crm_email_object_type_id) candidates.push(configured.crm_email_object_type_id);
    // The tenant's own choice is never silently replaced: if it cannot review, say so.
    if (configured?.crm_email_object_type_id && !(await hasActiveWorkflow(tdb, configured.crm_email_object_type_id))) {
      throw new CrmEmailTemplateServiceError(
        "review_workflow_missing",
        "The content type chosen for email templates has no active workflow. Activate its MLR workflow, or choose another content type for Approved Email.",
      );
    }
  }
  // Content types mapped to the "Email" document type, of the right kind (G3: a non-promotional email is reviewed
  // as non-promotional material, by that type's own workflow).
  if (emailType) {
    const mapped = await tdb.all<{ object_type_id: number }>(
      `SELECT m.object_type_id FROM object_type_document_types m JOIN object_types o ON o.id = m.object_type_id
        WHERE m.document_type_id = ? AND ${nonPromo ? "o.content_type_flag = 'non_promotional'" : "COALESCE(o.content_type_flag, '') <> 'non_promotional'"}
        ORDER BY m.id`,
      [emailType.id],
    );
    candidates.push(...mapped.map((m) => m.object_type_id));
  }
  if (nonPromo) {
    const any = await tdb.all<{ id: number }>("SELECT id FROM object_types WHERE content_type_flag = 'non_promotional' ORDER BY id");
    candidates.push(...any.map((o) => o.id));
  } else {
    const promo = await tdb.get<{ id: number }>("SELECT id FROM object_types WHERE slug = 'promotional-material' LIMIT 1");
    if (promo) candidates.push(promo.id);
  }
  for (const id of candidates) {
    if (!(await hasActiveWorkflow(tdb, id))) continue;
    const ot = await tdb.get<{ id: number; name: string }>("SELECT id, name FROM object_types WHERE id = ?", [id]);
    if (ot) return { objectTypeId: ot.id, objectTypeName: ot.name, documentTypeId: emailType?.id ?? null };
  }
  throw new CrmEmailTemplateServiceError(
    "review_workflow_missing",
    nonPromo
      ? "Non-promotional email templates are reviewed by your workflow for non-promotional material, and none is active. Activate one under Admin → Workflows (a content type marked non-promotional)."
      : "Email templates are reviewed by your MLR workflow for promotional material, and none is active. Activate it under Admin → Workflows, or choose the content type for Approved Email.",
  );
}

// ---------------------------------------------------------------------------
// Submit: the frozen email becomes a version of the review document
// ---------------------------------------------------------------------------

interface DocumentHead {
  id: number;
  current_version_id: number;
  current_stage_id: number;
  stage_order: number;
  state_slug: string | null;
}

async function loadDocumentHead(tdb: TenantDb, documentId: number): Promise<DocumentHead | undefined> {
  return tdb.get<DocumentHead>(
    `SELECT d.id, d.current_version_id, d.current_stage_id, st.order_index AS stage_order, ds.slug AS state_slug
       FROM documents d
       JOIN stages st ON st.id = d.current_stage_id
       LEFT JOIN document_states ds ON ds.id = st.document_state_id
      WHERE d.id = ?`,
    [documentId],
  );
}

/**
 * The review document of the template's last version that MLR approved (approved, published, or since withdrawn,
 * expired or replaced). The next version's review document is its child in the document version family; a later
 * version that was rejected stays in the family beside it, as with Restart approval workflow.
 */
export async function previousApprovedVersion(
  tdb: TenantDb,
  emailTemplateKey: string,
): Promise<{ documentId: number; documentNumber: string; versionNumber: number; emailVersion: number } | null> {
  const row = await tdb.get<{ document_id: number; document_number: string; version_number: number | null; version: number }>(
    `SELECT l.document_id, d.document_number, d.version_number, l.version
       FROM crm_email_template_lifecycle l
       JOIN documents d ON d.id = l.document_id
      WHERE l.email_template_key = ? AND l.approved_at IS NOT NULL AND d.approved_at IS NOT NULL
      ORDER BY l.id DESC LIMIT 1`,
    [emailTemplateKey],
  );
  if (!row) return null;
  return { documentId: Number(row.document_id), documentNumber: row.document_number, versionNumber: Number(row.version_number ?? 1), emailVersion: Number(row.version) };
}

/** The highest version_number in a document's version family (parent links, as restartApprovalWorkflowTx walks it). */
async function familyMaxVersion(tdb: TenantDb, documentId: number): Promise<number> {
  let root = documentId;
  for (let i = 0; i < 500; i++) {
    const up = await tdb.get<{ parent_document_id: number | null }>("SELECT parent_document_id FROM documents WHERE id = ?", [root]);
    if (up?.parent_document_id == null) break;
    root = Number(up.parent_document_id);
  }
  let max = 1;
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const row = await tdb.get<{ version_number: number | null }>("SELECT version_number FROM documents WHERE id = ?", [cur]);
    max = Math.max(max, Number(row?.version_number ?? 1));
    for (const c of await tdb.all<{ id: number }>("SELECT id FROM documents WHERE parent_document_id = ?", [cur])) {
      if (!seen.has(Number(c.id))) { seen.add(Number(c.id)); queue.push(Number(c.id)); }
    }
  }
  return max;
}

/** "<template name> (Approved Email v3)". */
function reviewDocumentTitle(lc: CrmEmailTemplateLifecycle): string {
  const name = (lc.template_name || lc.subject_snapshot || lc.email_template_key).trim().slice(0, 180);
  return `${name} (Approved Email)`;
}

/**
 * Attach a submission to its review document, inside the submit transaction:
 *   - a resubmission whose previous document stands at its first stage (returned to the creator) becomes a NEW
 *     VERSION of that document — the reviewers see the history and compare versions in the document UI;
 *   - anything else (first submission, a previous document rejected, withdrawn or approved) starts a new document.
 * The asset bytes are written before the transaction commits; a rollback leaves only an unreferenced file.
 */
export async function attachSubmissionToReviewDocument(
  tx: Db,
  tenantId: number,
  userId: number,
  opts: {
    lifecycle: CrmEmailTemplateLifecycle;
    previousDocumentId: number | null;
    reviewHtml: string;
    contentType: ReviewContentType;
    /** The details the submitter captured for a NEW review document (see ReviewDocumentInput). */
    reviewDocument?: ReviewDocumentInput | null;
  },
): Promise<{ documentId: number; documentVersionId: number; assetId: number }> {
  const tdb = getTenantDb(tx, tenantId);
  const lc = opts.lifecycle;
  const bytes = Buffer.from(opts.reviewHtml, "utf8");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

  const prev = opts.previousDocumentId ? await loadDocumentHead(tdb, opts.previousDocumentId) : undefined;
  const continuePrevious = prev && prev.stage_order === 0 && prev.state_slug !== "withdrawn";

  let documentId: number;
  let versionId: number;
  let major: number;
  let minor: number;
  let rootAssetId: number | null = null;
  let assetVersion = 1;
  if (continuePrevious) {
    documentId = prev.id;
    const bumped = await bumpDocumentVersionForAsset(tdb, documentId, userId, `Approved Email resubmitted (v${lc.version})`);
    versionId = bumped.versionId;
    major = bumped.major;
    minor = bumped.minor;
    const family = await tdb.get<{ root: number | null; v: number | null }>(
      `SELECT MIN(root_asset_id) AS root, MAX(asset_version) AS v FROM assets
        WHERE document_id = ? AND file_name = ?`,
      [documentId, REVIEW_ASSET_FILE_NAME],
    );
    rootAssetId = family?.root ?? null;
    assetVersion = (family?.v ?? 0) + 1;
  } else {
    let created;
    const rd = opts.reviewDocument ?? {};
    const captured = rd.data && typeof rd.data === "object" && !Array.isArray(rd.data) ? rd.data : {};
    const title = (rd.title ?? "").toString().trim().slice(0, 250) || reviewDocumentTitle(lc);
    const details = await checkReviewDetails(tdb, opts.contentType, rd, captured);
    try {
      created = await createDocumentTx(tx, tenantId, userId, {
        objectTypeId: opts.contentType.objectTypeId,
        title,
        document_type_id: details.documentTypeId,
        lifecycleId: details.lifecycleId ?? undefined,
        // The metadata the submitter captured, exactly as the document create form sends it; the description and the
        // promotional content type are filled in only when the form did not.
        data: {
          description: `Approved Email template "${lc.email_template_key}", version ${lc.version}. Subject: ${lc.subject_snapshot}`,
          ...captured,
          title,
          content_type: lc.content_type === "non_promotional" ? "non_promotional" : "promotional",
        },
        // The content type's required fields hold for an email's review document as for any other document.
        enforceRequiredFields: true,
      });
    } catch (err) {
      if (err instanceof RequiredFieldsMissingError) {
        throw new CrmEmailTemplateServiceError(
          "review_metadata_invalid",
          `Fill in the review document's details: ${err.missing.map((f) => f.name).join(", ")}.`,
          { fields: Object.fromEntries(err.missing.map((f) => [f.slug, `${f.name} is required`])) },
        );
      }
      throw new CrmEmailTemplateServiceError(
        "review_document_failed",
        `The MLR review document could not be created: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    documentId = created.documentId;
    versionId = created.versionId;
    major = 0;
    minor = 1;
    // What the New Document route sets after creating (routes/documents.ts POST /): document type, content type
    // (an Approved Email is always promotional), priority, division, methods of delivery.
    await tdb.run(
      "UPDATE documents SET document_type_id = ?, content_type = ?, priority = ?, division_id = ? WHERE id = ?",
      [details.documentTypeId, lc.content_type === "non_promotional" ? "non_promotional" : "promotional", details.priority, details.divisionId, documentId],
    );
    for (const mid of details.methodIds) {
      await tdb.run(
        "INSERT INTO document_methods_of_delivery (document_id, method_id) VALUES (?, ?) ON CONFLICT (document_id, method_id) DO NOTHING",
        [documentId, mid],
      );
    }
    // A change to an email MLR approved before: the next version of that review document's family, exactly as
    // Restart approval workflow makes one (parent link, family version number, reason). The approved parent stays
    // in force; the transition route marks it superseded when this one is approved, and the Version History tab
    // shows the line.
    const parent = await previousApprovedVersion(tdb, lc.email_template_key);
    if (parent && parent.documentId !== documentId) {
      const versionNumber = (await familyMaxVersion(tdb, parent.documentId)) + 1;
      await tdb.run(
        "UPDATE documents SET parent_document_id = ?, version_number = ?, restart_reason = ? WHERE id = ?",
        [parent.documentId, versionNumber,
         `Approved Email version ${lc.version}: changes to ${parent.documentNumber} (email version ${parent.emailVersion})`,
         documentId],
      );
    }
  }

  const driver = await getStorageDriver(tenantId, tdb);
  const ins = await tdb.run(
    `INSERT INTO assets
       (document_id, document_version_id, file_name, mime_type, file_path, file_size,
        asset_version, version_major, version_minor, uploaded_by, conversion_status, root_asset_id, storage_provider)
     VALUES (?, ?, ?, 'text/html', '', ?, ?, ?, ?, ?, 'not_applicable', ?, ?)`,
    [documentId, versionId, REVIEW_ASSET_FILE_NAME, bytes.length, assetVersion, major, minor, userId, rootAssetId, driver.provider],
  );
  const assetId = Number(ins.lastInsertRowid);
  const relPath = relativeAssetPath(tenantId, documentId, assetId, "html");
  await tdb.run(
    "UPDATE assets SET file_path = ?, root_asset_id = COALESCE(root_asset_id, ?) WHERE id = ?",
    [relPath, assetId, assetId],
  );
  await driver.write(relPath, bytes, { contentType: "text/html; charset=utf-8" });

  await tdb.run(
    `UPDATE crm_email_template_lifecycle
        SET document_id = ?, document_version_id = ?, review_asset_id = ?, review_asset_sha256 = ?
      WHERE id = ?`,
    [documentId, versionId, assetId, sha256, lc.id],
  );
  return { documentId, documentVersionId: versionId, assetId };
}

/**
 * What the submit dialog needs to capture the review document's metadata:
 *   - continuesDocument: a resubmission after a send-back becomes a new version of this document, which keeps its
 *     own metadata (edited on the document) — nothing to capture;
 *   - prefill: the source document's values for the fields the review content type has (same slugs), so the
 *     submitter starts from the brand, product, countries and language of the material the email is built from.
 */
export async function reviewSubmitContext(
  tdb: TenantDb,
  opts: {
    emailTemplateKey?: string | null; sourceDocumentId?: number | null; objectTypeId: number;
    /** An email without documents: its Product Master SKU and language, to start the review document from. */
    skuId?: number | null; language?: string | null;
  },
): Promise<{
  continuesDocument: { documentId: number; documentNumber: string } | null;
  /**
   * A change to an email that was approved before: the new version's review document is the next version of the
   * last approved one (the document engine's version family, as Restart approval workflow does), and starts from
   * its metadata. The approved version stays as it is until the new one is approved.
   */
  previousVersion: { documentId: number; documentNumber: string; versionNumber: number; emailVersion: number } | null;
  prefill: Record<string, unknown>;
  /** The source document's Division, Priority and Methods of Delivery, to start from. */
  prefillDetails: { divisionId: number | null; priority: string | null; methodIds: number[] };
}> {
  let continuesDocument: { documentId: number; documentNumber: string } | null = null;
  if (opts.emailTemplateKey) {
    const latest = await tdb.get<{ document_id: number | null; crm_status: string }>(
      "SELECT document_id, crm_status FROM crm_email_template_lifecycle WHERE email_template_key = ? ORDER BY id DESC LIMIT 1",
      [opts.emailTemplateKey],
    );
    if (latest?.document_id && latest.crm_status === "returned_to_creator") {
      const head = await loadDocumentHead(tdb, latest.document_id);
      if (head && head.stage_order === 0 && head.state_slug !== "withdrawn") {
        const doc = await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [head.id]);
        continuesDocument = { documentId: head.id, documentNumber: doc?.document_number ?? "" };
      }
    }
  }
  const prefill: Record<string, unknown> = {};
  const prefillDetails: { divisionId: number | null; priority: string | null; methodIds: number[] } = { divisionId: null, priority: null, methodIds: [] };
  const previousVersion = !continuesDocument && opts.emailTemplateKey
    ? await previousApprovedVersion(tdb, opts.emailTemplateKey)
    : null;
  if (previousVersion) {
    // The new version starts from the metadata of the version it replaces; only the start date starts again today.
    const head = await tdb.get<{ division_id: number | null; priority: string | null; data_json: string | null }>(
      `SELECT d.division_id, d.priority, v.data_json FROM documents d
         JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = ?`,
      [previousVersion.documentId],
    );
    prefillDetails.divisionId = head?.division_id ?? null;
    prefillDetails.priority = head?.priority ?? null;
    prefillDetails.methodIds = (await tdb.all<{ method_id: number }>(
      "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?", [previousVersion.documentId],
    )).map((m) => Number(m.method_id));
    let data: Record<string, unknown> = {};
    try { data = head?.data_json ? JSON.parse(head.data_json) : {}; } catch { data = {}; }
    const fields = await tdb.all<{ slug: string; name: string | null; field_type: string | null }>(
      "SELECT slug, name, field_type FROM field_definitions WHERE object_type_id = ?", [opts.objectTypeId],
    );
    for (const f of fields) {
      if (f.slug === "title" || f.slug === "content_type" || f.slug === "description") continue;
      if (f.field_type === "date" && /start/i.test(`${f.slug} ${f.name ?? ""}`)) continue;
      const v = data[f.slug];
      if (v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "") && !(Array.isArray(v) && v.length === 0)) prefill[f.slug] = v;
    }
  } else if (!continuesDocument && opts.sourceDocumentId) {
    const head = await tdb.get<{ division_id: number | null; priority: string | null }>(
      "SELECT division_id, priority FROM documents WHERE id = ?", [opts.sourceDocumentId],
    );
    prefillDetails.divisionId = head?.division_id ?? null;
    prefillDetails.priority = head?.priority ?? null;
    prefillDetails.methodIds = (await tdb.all<{ method_id: number }>(
      "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?", [opts.sourceDocumentId],
    )).map((m) => Number(m.method_id));
    const src = await tdb.get<{ data_json: string | null }>(
      `SELECT v.data_json FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = ?`,
      [opts.sourceDocumentId],
    );
    let data: Record<string, unknown> = {};
    try { data = src?.data_json ? JSON.parse(src.data_json) : {}; } catch { data = {}; }
    const slugs = await tdb.all<{ slug: string }>("SELECT slug FROM field_definitions WHERE object_type_id = ?", [opts.objectTypeId]);
    for (const { slug } of slugs) {
      if (slug === "title" || slug === "content_type") continue;
      const v = data[slug];
      if (v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "") && !(Array.isArray(v) && v.length === 0)) prefill[slug] = v;
    }
  } else if (!continuesDocument && opts.skuId) {
    // An email without documents: start the review document from what the email already says (its Product Master
    // SKU and language), so the author does not type brand, molecule, therapy, SKU, country and language again.
    Object.assign(prefill, await prefillFromSku(tdb, opts.objectTypeId, opts.skuId, opts.language ?? null));
    const email = await tdb.get<{ id: number }>(
      "SELECT id FROM methods_of_delivery WHERE status = 'active' AND (lower(slug) = 'email' OR lower(name) = 'email') ORDER BY id LIMIT 1",
    );
    if (email) prefillDetails.methodIds = [Number(email.id)];
    // The division the email's brand belongs to (the brand picker lists a division's brands): only when it is one.
    const divisions = await tdb.all<{ division_id: number }>(
      `SELECT DISTINCT db.division_id FROM division_brands db
         JOIN divisions d ON d.id = db.division_id AND COALESCE(d.status, 'active') = 'active'
         JOIN skus s ON s.brand_id = db.brand_id
        WHERE s.id = ?`,
      [opts.skuId],
    );
    if (divisions.length === 1) prefillDetails.divisionId = Number(divisions[0]!.division_id);
  }
  if (!continuesDocument) Object.assign(prefill, await emailReviewDefaults(tdb, opts.objectTypeId, prefill));
  return { continuesDocument, previousVersion, prefill, prefillDetails };
}

/**
 * What every Approved Email's review document says unless the author changes it, for fields still empty: the
 * audience is the HCP (Approved Email is sent by reps to HCPs through the CRM), when the audience picker offers
 * exactly one HCP choice; the start date is today, for a date field named as a start date.
 */
async function emailReviewDefaults(tdb: TenantDb, objectTypeId: number, prefill: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const fields = await tdb.all<{ slug: string; name: string; field_type: string; config_json: string | null }>(
    "SELECT slug, name, field_type, config_json FROM field_definitions WHERE object_type_id = ? AND field_type IN ('audience_picker', 'date')",
    [objectTypeId],
  );
  for (const f of fields) {
    if (prefill[f.slug] != null && prefill[f.slug] !== "") continue;
    if (f.field_type === "audience_picker") {
      let choices: unknown = [];
      try { choices = (JSON.parse(f.config_json ?? "{}") as { choices?: unknown }).choices ?? []; } catch { choices = []; }
      const hcp = (Array.isArray(choices) ? choices : []).filter((c): c is string => typeof c === "string" && /^hcps?\b/i.test(c.trim()));
      if (hcp.length === 1) out[f.slug] = hcp[0];
    } else if (/start/i.test(f.slug) || /start/i.test(f.name)) {
      out[f.slug] = new Date().toISOString().slice(0, 10);
    }
  }
  return out;
}

/**
 * The content type's fields an email's SKU answers, by field type (slugs differ per tenant): brand, molecule and
 * therapy area from the SKU's brand, the SKU itself, the brand's registered countries, the language, and channel
 * "Email" when the field offers it. Audience and start date get their own defaults (emailReviewDefaults).
 */
async function prefillFromSku(
  tdb: TenantDb,
  objectTypeId: number,
  skuId: number,
  language: string | null,
): Promise<Record<string, unknown>> {
  const sku = await tdb.get<{ id: number; brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null; countries: string | null }>(
    `SELECT s.id, s.brand_id,
            (SELECT b.molecule_id FROM brands b WHERE b.id = s.brand_id) AS molecule_id,
            (SELECT m.therapy_area_id FROM molecules m WHERE m.id = (SELECT b.molecule_id FROM brands b WHERE b.id = s.brand_id)) AS therapy_area_id,
            (SELECT b.registered_countries FROM brands b WHERE b.id = s.brand_id) AS countries
       FROM skus s WHERE s.id = ? AND s.is_active = 1`,
    [skuId],
  );
  if (!sku) return {};
  let countries: string[] = [];
  try {
    const parsed = typeof sku.countries === "string" ? JSON.parse(sku.countries) : sku.countries;
    if (Array.isArray(parsed)) countries = parsed.map(String).filter(Boolean);
  } catch { countries = []; }
  const lang = language
    ? await tdb.get<{ slug: string }>(
        "SELECT slug FROM languages WHERE status = 'active' AND (lower(name) = lower(?) OR lower(slug) = lower(?)) ORDER BY id LIMIT 1",
        [language, language],
      )
    : undefined;
  const fields = await tdb.all<{ slug: string; field_type: string; config_json: string | null }>(
    "SELECT slug, field_type, config_json FROM field_definitions WHERE object_type_id = ?",
    [objectTypeId],
  );
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    switch (f.field_type) {
      case "brand_picker": if (sku.brand_id != null) out[f.slug] = Number(sku.brand_id); break;
      case "molecule_picker": if (sku.molecule_id != null) out[f.slug] = Number(sku.molecule_id); break;
      case "therapy_area_picker": if (sku.therapy_area_id != null) out[f.slug] = Number(sku.therapy_area_id); break;
      case "therapy_area_multi_picker": if (sku.therapy_area_id != null) out[f.slug] = [Number(sku.therapy_area_id)]; break;
      case "sku_picker": out[f.slug] = [Number(sku.id)]; break;
      case "country_multi_picker": if (countries.length > 0) out[f.slug] = countries; break;
      case "country_picker": if (countries.length === 1) out[f.slug] = countries[0]; break;
      case "language_picker": if (lang?.slug) out[f.slug] = [lang.slug]; break;
      case "channel_picker": {
        let choices: unknown[] = [];
        try { const c = JSON.parse(f.config_json ?? "{}"); choices = Array.isArray(c?.choices) ? c.choices : []; } catch { choices = []; }
        const email = choices.map(String).find((c) => c.toLowerCase() === "email");
        if (email) out[f.slug] = email;
        break;
      }
    }
  }
  return out;
}

/**
 * The New Document form's rules, all checked together so the dialog shows every problem at once:
 * Document Type required, active and linked to the content type; Division required when the tenant has divisions;
 * at least one Method of Delivery when the tenant has methods; the workflow (if given) an active one of the content
 * type; and the content type's required fields. Errors use the form's keys (__document_type, __division,
 * __method_ids, __lifecycle, field slugs).
 */
async function checkReviewDetails(
  tdb: TenantDb,
  type: ReviewContentType,
  rd: ReviewDocumentInput,
  data: Record<string, unknown>,
): Promise<{ documentTypeId: number; divisionId: number | null; priority: string; methodIds: number[]; lifecycleId: number | null }> {
  const errors: Record<string, string> = {};
  const documentTypeId = Number.isInteger(rd.documentTypeId) ? (rd.documentTypeId as number) : type.documentTypeId;
  if (documentTypeId == null) {
    errors.__document_type = "Document type is required";
  } else {
    const ok = await tdb.get<{ id: number }>(
      `SELECT ct.id FROM content_taxonomy ct JOIN object_type_document_types l ON l.document_type_id = ct.id
        WHERE ct.id = ? AND ct.is_active = 1 AND l.object_type_id = ?`,
      [documentTypeId, type.objectTypeId],
    );
    if (!ok) errors.__document_type = "This document type is not configured for the content type.";
  }
  const divisions = await tdb.all<{ id: number }>("SELECT id FROM divisions WHERE status = 'active'");
  const divisionId = Number.isInteger(rd.divisionId) && divisions.some((d) => d.id === rd.divisionId) ? (rd.divisionId as number) : null;
  if (divisions.length > 0 && divisionId == null) errors.__division = "Division is required";
  const methods = await tdb.all<{ id: number }>("SELECT id FROM methods_of_delivery WHERE status = 'active'");
  const methodIds = (Array.isArray(rd.methodIds) ? rd.methodIds : []).map(Number).filter((m) => methods.some((x) => x.id === m));
  if (methods.length > 0 && methodIds.length === 0) errors.__method_ids = "At least one method of delivery is required";
  let lifecycleId: number | null = null;
  if (Number.isInteger(rd.lifecycleId)) {
    const lc = await tdb.get<{ id: number }>(
      "SELECT id FROM lifecycles WHERE id = ? AND object_type_id = ? AND is_active = 1",
      [rd.lifecycleId, type.objectTypeId],
    );
    if (lc) lifecycleId = lc.id;
    else errors.__lifecycle = "This workflow is not an active workflow of the content type.";
  }
  try {
    await validateRequiredFields(tdb, type.objectTypeId, data);
  } catch (err) {
    if (!(err instanceof RequiredFieldsMissingError)) throw err;
    for (const f of err.missing) errors[f.slug] = `${f.name} is required`;
  }
  if (Object.keys(errors).length > 0) {
    throw new CrmEmailTemplateServiceError(
      "review_metadata_invalid",
      `Complete the review document's details: ${Object.values(errors).join(" ")}`,
      { fields: errors },
    );
  }
  return { documentTypeId: documentTypeId as number, divisionId, priority: isPriority(rd.priority) ? rd.priority : "medium", methodIds, lifecycleId };
}

/** After the submit commits: the malware-scan bookkeeping every stored asset gets. Never throws. */
export async function recordReviewAssetForScan(tenantId: number, assetId: number): Promise<void> {
  try {
    const tdb = getTenantDb(rawDb, tenantId);
    const row = await tdb.get<{ storage_provider: string }>("SELECT storage_provider FROM assets WHERE id = ?", [assetId]);
    if (!row) return;
    await recordUploadForScan(rawDb, tenantId, assetId, await getStorageDriver(tenantId, tdb));
  } catch {
    /* bookkeeping only */
  }
}

// ---------------------------------------------------------------------------
// Review controls (sprint 3: P1-2)
// ---------------------------------------------------------------------------

/** P1-2: every comment on the email is resolved or marked won't-fix before it is approved. */
async function assertNoOpenComments(t: TenantDb, lc: CrmEmailTemplateLifecycle): Promise<void> {
  if (!lc.review_asset_id) return;
  const open = await t.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM annotations WHERE asset_id = ? AND status = 'open'",
    [lc.review_asset_id],
  );
  const n = Number(open?.n ?? 0);
  if (n > 0) {
    throw new TransitionValidationError(
      `${n} review comment${n === 1 ? " is" : "s are"} still open on this email. Resolve each one or mark it won't fix before approving.`,
    );
  }
}

// ---------------------------------------------------------------------------
// The document transition drives the template
// ---------------------------------------------------------------------------

export interface CrmEmailTransitionContext {
  documentId: number;
  documentVersionId: number;
  fromStage: StageRow;
  toStage: StageRow;
  actionType: string | null;
  comment: string | null;
  now: Date;
}

const LIVE_STATUSES = ["in_mlr_review", "pending_approval", "returned_to_creator", "approved", "published", "publish_failed"];

async function returnTemplateToCreator(t: TenantDb, lifecycleId: number): Promise<void> {
  await t.run(
    `UPDATE crm_email_template_lifecycle SET crm_status = 'returned_to_creator', updated_at = ?
      WHERE id = ? AND crm_status IN ('pending_approval', 'in_mlr_review')`,
    [new Date().toISOString().replace("T", " ").slice(0, 19), lifecycleId],
  );
}

/**
 * Called by performTransitionTx after the stage moved (and, on an approval stage, after the e-signature and the
 * approval code), inside the same transaction. Throwing rolls the whole transition back.
 */
export async function syncCrmEmailOnDocumentTransition(
  tx: Db,
  tenantId: number,
  userId: number,
  ctx: CrmEmailTransitionContext,
): Promise<void> {
  const t = getTenantDb(tx, tenantId);
  // P0-3: a document leaving the approved state stops every email template that links it, in this transaction.
  const enteringState = await t.get<{ slug: string | null }>(
    `SELECT ds.slug FROM stages st LEFT JOIN document_states ds ON ds.id = st.document_state_id WHERE st.id = ?`,
    [ctx.toStage.id],
  );
  if (enteringState?.slug === "withdrawn") {
    await cascadeLinkedDocumentRecall(t, ctx.documentId, userId, tx);
    // N1: if the document was distributed, the CRM is told it is withdrawn (delivered after commit by the outbox).
    await enqueueContentStatus(t, ctx.documentId, "Withdrawn", "withdrawn");
  }
  // The live submission of this document — at most one per template (uidx_crm_etl_one_active). No row lock is
  // needed: the document's guarded stage UPDATE (performTransitionTx) already lets one transition through, and
  // every lifecycle UPDATE below re-checks the status it expects.
  const lc = await t.get<CrmEmailTemplateLifecycle>(
    `SELECT * FROM crm_email_template_lifecycle
      WHERE document_id = ? AND crm_status IN (${LIVE_STATUSES.map(() => "?").join(", ")})
      ORDER BY id DESC LIMIT 1`,
    [ctx.documentId, ...LIVE_STATUSES],
  );
  if (!lc) return;

  const toState = await t.get<{ slug: string | null }>(
    `SELECT ds.slug FROM stages st LEFT JOIN document_states ds ON ds.id = st.document_state_id WHERE st.id = ?`,
    [ctx.toStage.id],
  );
  const leavingApproval = ctx.fromStage.issues_approval_code === 1 && ctx.toStage.issues_approval_code !== 1;
  const live = lc.crm_status === "published" || lc.crm_status === "publish_failed";
  // With Approved Email switched off the tenant has no CRM screen to act on, so the document must never be held by
  // it. A template that loses its approval is withdrawn here (the CRM is told once the function is on again).
  if (!(await isCrmEmailFeatureEnabled(t))) {
    if (leavingApproval && live) {
      await withdrawForLostApproval(t, lc, userId, tx);
      return;
    }
    if (ctx.toStage.issues_approval_code === 1) {
      // No CRM checks and no CRM approval: the creator submits the template again if the function comes back.
      if (!live) await returnTemplateToCreator(t, lc.id);
      return;
    }
  }
  if (leavingApproval && live) {
    throw new TransitionValidationError(
      "This document is the approval of an email template that is live in the CRM. Withdraw the template from the CRM first (CRM Email → Withdraw), then move the document.",
    );
  }

  let next: string | null = null;
  if (ctx.toStage.issues_approval_code === 1) {
    await assertNoOpenComments(t, lc);
    // The reviewers judged the asset on the version the template was submitted as; anything else is not the email.
    if (lc.document_version_id !== ctx.documentVersionId) {
      throw new TransitionValidationError(
        "The file on this document is not the email template that was submitted for review. The creator resubmits the template from CRM Email.",
      );
    }
    await assertReviewAssetIntact(t, lc);
    const doc = await t.get<{ expires_at: string | null }>("SELECT expires_at FROM documents WHERE id = ?", [ctx.documentId]);
    try {
      await approveLifecycleFromDocument(t, tx, {
        lifecycle: lc,
        tenantId,
        approverId: userId,
        notes: ctx.comment,
        documentExpiresAt: doc?.expires_at ?? null,
      });
    } catch (err) {
      if (err instanceof CrmEmailTemplateServiceError) throw new TransitionValidationError(err.message);
      throw err;
    }
    await notifyPublishers(t, lc, ctx.documentId);
    return;
  }
  if (ctx.actionType === "reject" || toState?.slug === "withdrawn" || toState?.slug === "rejected") {
    next = "rejected";
  } else if (ctx.toStage.order_index === 0 && ctx.fromStage.order_index !== 0) {
    next = "returned_to_creator";
  } else if (ctx.toStage.order_index !== 0) {
    next = "in_mlr_review";
  }
  if (!next || next === lc.crm_status) return;

  const nowText = ctx.now.toISOString().replace("T", " ").slice(0, 19);
  // Leaving approval (a document re-opened by its workflow) also drops the approval the template rested on.
  await t.run(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = ?, updated_at = ?,
            approved_by = CASE WHEN ? THEN NULL ELSE approved_by END,
            approved_at = CASE WHEN ? THEN NULL ELSE approved_at END,
            approved_render_hash = CASE WHEN ? THEN NULL ELSE approved_render_hash END,
            approved_binding_hash = CASE WHEN ? THEN NULL ELSE approved_binding_hash END
      WHERE id = ? AND crm_status = ?`,
    [next, nowText, leavingApproval, leavingApproval, leavingApproval, leavingApproval, lc.id, lc.crm_status],
  );
  await writeAudit(tx, {
    actorId: userId,
    actorType: "user",
    action: `crm_email_template.${next}`,
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    before: { status: lc.crm_status },
    after: { status: next, reviewDocumentId: ctx.documentId, stage: ctx.toStage.name, comment: ctx.comment },
    module: "crm_email_templates",
    tenantId,
  });
}

/** The stored review copy must still be the bytes recorded at submit. */
async function assertReviewAssetIntact(t: TenantDb, lc: CrmEmailTemplateLifecycle): Promise<void> {
  if (!lc.review_asset_id || !lc.review_asset_sha256) {
    throw new TransitionValidationError("This email template has no frozen review copy; the creator resubmits it from CRM Email.");
  }
  const asset = await t.get<{ file_path: string; document_id: number }>(
    "SELECT file_path, document_id FROM assets WHERE id = ?",
    [lc.review_asset_id],
  );
  if (!asset) throw new TransitionValidationError("The email under review is missing from this document.");
  const driver = await getStorageDriver(lc.tenant_id, t);
  const bytes = await driver.read(asset.file_path);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (sha !== lc.review_asset_sha256) {
    throw new TransitionValidationError("The email under review changed after it was submitted; it cannot be approved. The creator resubmits the template.");
  }
}

/**
 * In-app notice to every CRM Email publisher: an approved email template is ready to publish. Inside the
 * transition's transaction, so the notice exists exactly when the approval does. The mandatory review type reads
 * no preferences, so this is one plain insert per publisher.
 */
async function notifyPublishers(t: TenantDb, lc: CrmEmailTemplateLifecycle, documentId: number): Promise<void> {
  const publishers = await t.all<{ user_id: number }>(
    `SELECT DISTINCT ur.user_id FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
       JOIN users u ON u.id = ur.user_id
      WHERE rp.permission_key = ? AND COALESCE(u.status, 'active') = 'active'`,
    [PERM_CRM_EMAIL_APPROVE],
  );
  const name = lc.template_name || lc.email_template_key;
  for (const p of publishers) {
    await createNotification(
      t,
      p.user_id,
      "crm_email_review",
      `Email template "${name}" v${lc.version} passed MLR review and is ready to publish to the CRM.`,
      documentId,
      `/app/admin/crm-email-templates?lifecycle=${lc.id}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Read side: where each submission stands in its review
// ---------------------------------------------------------------------------

export interface ReviewDocumentState {
  documentId: number;
  documentNumber: string;
  stageName: string;
  stageColor: string | null;
  /** Open annotations on the review copy of THIS submission. */
  openComments: number;
}

export async function reviewDocumentsFor(tdb: TenantDb, lifecycleIds: number[]): Promise<Map<number, ReviewDocumentState>> {
  const out = new Map<number, ReviewDocumentState>();
  if (lifecycleIds.length === 0) return out;
  const rows = await tdb.all<{
    lifecycle_id: number; document_id: number; document_number: string; stage_name: string; stage_color: string | null; open_comments: number;
  }>(
    `SELECT l.id AS lifecycle_id, d.id AS document_id, d.document_number, st.name AS stage_name, st.color AS stage_color,
            (SELECT COUNT(*) FROM annotations a WHERE a.asset_id = l.review_asset_id AND a.status = 'open') AS open_comments
       FROM crm_email_template_lifecycle l
       JOIN documents d ON d.id = l.document_id
       JOIN stages st ON st.id = d.current_stage_id
      WHERE l.id IN (${lifecycleIds.map(() => "?").join(", ")})`,
    lifecycleIds,
  );
  for (const r of rows) {
    out.set(r.lifecycle_id, {
      documentId: r.document_id,
      documentNumber: r.document_number,
      stageName: r.stage_name,
      stageColor: r.stage_color,
      openComments: Number(r.open_comments ?? 0),
    });
  }
  return out;
}
