/**
 * Staged Approved Email templates and test sends (sprint 6: G2, the Veeva Vault "Staged" state).
 *
 * - Stage: while a template is in MLR review or approved, it is pushed to the CRM as approvalStatus "Staged" under
 *   its own id (<CRM id>~TEST), so a live published version is never replaced. Salesforce lets only users with the
 *   Approved_Email_Tester permission send it, only to the tenant's test list; each send is a marked test send.
 *   Staging is never approval: Publish still needs the approval binding.
 * - Un-stage: when the template is published, withdrawn, returned, expired or replaced, the staged copy is withdrawn
 *   through the status outbox ("Unstaged"), with the same retries and alerts. A sweep catches every path.
 * - Send me a test: the editor's quick visual check, to the user's own address only, through the tenant's mail
 *   driver, with a [TEST] subject and banner. Allowed only for addresses on the test list, so it never reaches a doctor
 *   (P0-9 is about doctor email and stays in force).
 */
import type { Db } from "../db/pg/index.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { CrmEmailTemplateServiceError } from "./crmEmailTemplateError.js";
import {
  assertPublicPublishUrl,
  brandUrlsFor,
  buildCrmPayload,
  buildCrmTemplateFile,
  countryNamesOf,
  loadTemplateDocuments,
  missingCrmMetadataFields,
  normaliseSubject,
  pushTemplateToCrm,
  templateDocumentLinks,
  uploadCrmTemplateFile,
  type CrmEmailTemplateLifecycle,
} from "./crmEmailTemplates.js";
import { enqueueCrmStatus } from "./crmEmailStatusSync.js";
import { sendRawEmail } from "./notifications.js";

/** Where a template may be staged: during review (reviewers see the real email) and once approved. */
export const STAGEABLE_STATUSES = ["in_mlr_review", "pending_approval", "approved", "publish_failed"] as const;
export const STAGED_ID_SUFFIX = "~TEST";
export const stagedCrmId = (lc: Pick<CrmEmailTemplateLifecycle, "cms_document_id" | "email_template_key">): string =>
  `${lc.cms_document_id || lc.email_template_key}${STAGED_ID_SUFFIX}`;

const textTime = (ms: number = Date.now()): string => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Test list
// ---------------------------------------------------------------------------

export async function listTestAddresses(tdb: TenantDb): Promise<string[]> {
  return (await tdb.all<{ address: string }>("SELECT address FROM crm_email_test_addresses ORDER BY address")).map((r) => r.address);
}

/** Replace the tenant's test list. Each entry is an exact address or a whole domain ("@example.com"). */
export async function saveTestAddresses(tdb: TenantDb, input: unknown, actorId: number | null): Promise<string[]> {
  if (!Array.isArray(input)) throw new CrmEmailTemplateServiceError("invalid_test_addresses", "Send a list of addresses.");
  const wanted = [...new Set(input.map((a) => String(a ?? "").trim().toLowerCase()).filter(Boolean))];
  const bad = wanted.filter((a) => !ADDRESS_RE.test(a) && !DOMAIN_RE.test(a));
  if (bad.length > 0) {
    throw new CrmEmailTemplateServiceError("invalid_test_addresses", `Not an address or @domain: ${bad.join(", ")}`, { invalid: bad });
  }
  if (wanted.length > 200) throw new CrmEmailTemplateServiceError("invalid_test_addresses", "At most 200 test addresses.");
  for (const old of await listTestAddresses(tdb)) {
    if (!wanted.includes(old)) await tdb.run("DELETE FROM crm_email_test_addresses WHERE address = ?", [old]);
  }
  for (const a of wanted) {
    await tdb.run("INSERT INTO crm_email_test_addresses (address, created_by) VALUES (?, ?) ON CONFLICT (tenant_id, address) DO NOTHING", [a, actorId]);
  }
  return listTestAddresses(tdb);
}

/** Is this address on the list (exactly, or by its domain)? */
export function isTestAddress(list: string[], email: string | null | undefined): boolean {
  const e = String(email ?? "").trim().toLowerCase();
  if (!ADDRESS_RE.test(e)) return false;
  const domain = e.slice(e.lastIndexOf("@"));
  return list.includes(e) || list.includes(domain);
}

// ---------------------------------------------------------------------------
// Stage / un-stage
// ---------------------------------------------------------------------------

async function loadLifecycle(tdb: TenantDb, lifecycleId: number): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]);
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  return lc;
}

/** Push the template to the CRM as a staged copy for testers. Returns the updated row. */
export async function stageTemplateInCrm(
  db: Db,
  opts: { tenantId: number; lifecycleId: number; actorId: number; baseUrl: string | null; allowPrivateBaseUrl?: boolean },
): Promise<CrmEmailTemplateLifecycle> {
  const tdb = getTenantDb(db, opts.tenantId);
  const lc = await loadLifecycle(tdb, opts.lifecycleId);
  // G1: a fragment is never sent on its own, so there is nothing to stage; it is tried inside a staged template (sprint 8).
  if (lc.crm_kind === "fragment") {
    throw new CrmEmailTemplateServiceError("not_stageable", "A fragment is not an email of its own and cannot be staged. Stage a template that offers it.");
  }
  if (!(STAGEABLE_STATUSES as readonly string[]).includes(lc.crm_status)) {
    throw new CrmEmailTemplateServiceError("not_stageable", `Only a template in review or approved can be staged; this one is '${lc.crm_status}'.`);
  }
  const missing = missingCrmMetadataFields(lc);
  if (missing.length > 0) {
    throw new CrmEmailTemplateServiceError("publish_metadata_missing", `Cannot stage — CRM metadata missing: ${missing.join(", ")}.`, { missingFields: missing });
  }
  const testers = await listTestAddresses(tdb);
  if (testers.length === 0) {
    throw new CrmEmailTemplateServiceError("no_test_addresses", "Add at least one test address (CRM Email → Required content → Test addresses) before staging.");
  }
  assertPublicPublishUrl(opts.baseUrl, opts.allowPrivateBaseUrl);

  const documents = await loadTemplateDocuments(tdb, lc);
  const brandAssetUrls = await brandUrlsFor(tdb, opts.tenantId, lc, true);
  let file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls });
  if (opts.baseUrl && file.placesDocuments) {
    documents.urls = await templateDocumentLinks(tdb, opts.tenantId, lc, opts.baseUrl);
    file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls });
  }
  const { assetUrl } = await uploadCrmTemplateFile(tdb, opts.tenantId, lc, file, opts.baseUrl);
  const base = buildCrmPayload(lc, file, { assetUrl, countryNames: await countryNamesOf(tdb, lc) });
  const payload = {
    ...base,
    // What the copy is once approved (Approved Promotional / Approved Non Promotional): Salesforce applies its rules.
    stagedAs: base.approvalStatus,
    cmsDocumentId: stagedCrmId(lc),
    templateName: `[TEST] ${lc.template_name || lc.email_template_key}`,
    approvalStatus: "Staged",
    // The copy is the live template's twin: Salesforce links it back for testers' reference only.
    liveCmsDocumentId: lc.cms_document_id || lc.email_template_key,
    testAddresses: testers,
  };
  const now = textTime();
  await pushTemplateToCrm(tdb, payload, `crm-etl-${opts.tenantId}-${lc.id}-v${lc.version}-staged-${file.hash.slice(0, 12)}`);
  await tdb.run(
    `UPDATE crm_email_template_lifecycle
        SET crm_staged_at = ?, crm_staged_by = ?, crm_staged_hash = ?, crm_unstaged_at = NULL, updated_at = ?
      WHERE id = ?`,
    [now, opts.actorId, file.hash, now, lc.id],
  );
  // Staged again after an un-stage: the next un-stage must be delivered afresh.
  await tdb.run("DELETE FROM crm_email_status_outbox WHERE lifecycle_id = ? AND crm_status = 'Unstaged'", [lc.id]);
  await writeAudit(db, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.staged",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { stagedId: stagedCrmId(lc), status: lc.crm_status, testAddresses: testers.length, hash: file.hash },
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  return loadLifecycle(tdb, lc.id);
}

/** Queue the withdrawal of a staged copy (idempotent). */
export async function unstageTemplate(tdb: TenantDb, lc: Pick<CrmEmailTemplateLifecycle, "id" | "crm_staged_at" | "crm_unstaged_at">, reason: string): Promise<boolean> {
  if (!lc.crm_staged_at || lc.crm_unstaged_at) return false;
  const marked = await tdb.get<{ id: number }>(
    "UPDATE crm_email_template_lifecycle SET crm_unstaged_at = ? WHERE id = ? AND crm_staged_at IS NOT NULL AND crm_unstaged_at IS NULL RETURNING id",
    [textTime(), lc.id],
  );
  if (!marked) return false;
  await enqueueCrmStatus(tdb, lc.id, "Unstaged", reason);
  return true;
}

/** Every staged copy whose template left review / approval (published, withdrawn, returned, expired, replaced). */
export async function sweepStagedTemplates(db: Db = rawDb): Promise<number> {
  const rows = await db.all<{ id: number; tenant_id: number; crm_status: string; crm_staged_at: string; crm_unstaged_at: string | null }>(
    `SELECT id, tenant_id, crm_status, crm_staged_at, crm_unstaged_at FROM crm_email_template_lifecycle
      WHERE crm_staged_at IS NOT NULL AND crm_unstaged_at IS NULL
        AND crm_status NOT IN (${STAGEABLE_STATUSES.map(() => "?").join(", ")})
      ORDER BY id LIMIT 500`,
    [...STAGEABLE_STATUSES],
  );
  let n = 0;
  for (const r of rows) if (await unstageTemplate(getTenantDb(db, r.tenant_id), r, r.crm_status)) n++;
  return n;
}

/** The payload that withdraws a staged copy in the CRM. */
export function unstagePayload(lc: CrmEmailTemplateLifecycle): Record<string, unknown> {
  return {
    cmsDocumentId: stagedCrmId(lc),
    templateName: `[TEST] ${lc.template_name || lc.email_template_key}`,
    subject: normaliseSubject(lc.subject_snapshot),
    approvalStatus: "Withdrawn",
    version: `${lc.version}.0`,
  };
}

// ---------------------------------------------------------------------------
// Send me a test
// ---------------------------------------------------------------------------

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Send the template to the signed-in user's own address, if it is on the test list. */
export async function sendMeATest(
  tdb: TenantDb,
  opts: { lifecycleId: number; userEmail: string | null | undefined; actorId: number; auditDb?: Db },
): Promise<{ sentTo: string }> {
  const lc = await loadLifecycle(tdb, opts.lifecycleId);
  const to = String(opts.userEmail ?? "").trim().toLowerCase();
  if (!isTestAddress(await listTestAddresses(tdb), to)) {
    throw new CrmEmailTemplateServiceError(
      "not_a_test_address",
      "Your address is not on the test list. A tenant admin adds it under CRM Email → Required content → Test addresses.",
    );
  }
  const subject = `[TEST] ${normaliseSubject(lc.subject_snapshot)}`;
  const banner =
    `<div style="background:#fff4e5;border:1px solid #f0b357;color:#7a4b00;padding:10px 14px;margin:0 0 16px;font:13px/1.4 sans-serif">` +
    `<strong>TEST — not for doctors.</strong> ${escapeHtml(lc.template_name || lc.email_template_key)} v${lc.version} (${escapeHtml(lc.crm_status)}). ` +
    `Merge fields are shown as placeholders.</div>`;
  const result = await sendRawEmail({ tdb, to, subject, html: banner + (lc.body_html_snapshot ?? ""), eventKey: "crm_email_test_send" });
  if (!result.sent) {
    throw new CrmEmailTemplateServiceError("test_send_failed", `The test email could not be sent: ${result.error ?? "mail error"}.`);
  }
  await writeAudit(opts.auditDb ?? rawDb, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.test_sent",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { to, status: lc.crm_status },
    module: "crm_email_templates",
    tenantId: lc.tenant_id,
  });
  return { sentTo: to };
}
