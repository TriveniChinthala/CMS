/**
 * Approved Email distribution — Roadmap #102.
 *
 * "Create, review, approve, distribute compliant emails. BEE template editor."
 *
 * ---------------------------------------------------------------------------
 * Three of those four verbs already worked
 * ---------------------------------------------------------------------------
 * 'email' has been a real content_taxonomy subtype since migration 037, and
 * document creation does not special-case content types — createDocument takes
 * an object type, a title and a data payload, and the subtype is just
 * documents.document_type_id. Creating, reviewing and approving an email-type
 * document therefore already runs through the generic workflow with the same
 * stages, e-signatures, approval codes and audit chain as any other material.
 * None of that is rebuilt here. See migration 090's header.
 *
 * ON "BEE TEMPLATE EDITOR": deliberately substituted, not silently dropped. BEE
 * is a third-party commercial SDK needing its own account and licence, which
 * this environment does not have. The editor is the block builder from Roadmap
 * #96 (services/emailBuilder.ts), which fills the same role using the module
 * library this system already owns.
 *
 * ---------------------------------------------------------------------------
 * The approval gate is the EXISTING one
 * ---------------------------------------------------------------------------
 * `isDocumentEligible` from services/crmDistribution.ts, unchanged, is what
 * decides whether an email may be sent — the same predicate the CRM push and
 * the Distribution workspace already use (approved_at set, not superseded, the
 * current stage issues an approval code, not disabled, not withdrawn). This is
 * not a new rule and must not become one: "approved enough to leave the
 * building" already has an answer in this codebase, and a second implementation
 * would eventually disagree with the first about a superseded document or a
 * withdrawn one.
 *
 * PROMOTIONAL MATERIAL IS REFUSED HERE (P0-9). Promotional email to an HCP needs
 * the doctor's consent, an unsubscribe link and a suppression list; this send has
 * none of them. It goes through the CRM as Approved Email instead. Only
 * non-promotional material is distributed from the CMS.
 *
 * The check is at the SEND, not on a stage transition, and that is the same
 * choice services/compliance/productRegistration.ts documents for itself:
 * distribution gates belong where distribution happens.
 *
 * ---------------------------------------------------------------------------
 * The transport is the EXISTING one
 * ---------------------------------------------------------------------------
 * `sendRawEmail` resolves the tenant's configured provider (SES / SMTP / MS
 * Graph, per-tenant credentials, filedrop fallback) through one driver
 * abstraction. A second transport for campaign mail would mean a tenant
 * configuring their provider twice and two places for a deliverability problem
 * to hide. It returns { sent, error } rather than throwing, which is why one
 * bad address fails exactly one recipient and the send continues.
 *
 * ---------------------------------------------------------------------------
 * What is snapshotted, and why
 * ---------------------------------------------------------------------------
 * The send row stores the rendered subject, the rendered HTML and the approval
 * code that was live at that moment. Re-deriving them later from the document's
 * current modules would answer a different question: the modules can be
 * withdrawn, the composition reordered and the document amended, and none of
 * that may change the answer to "what did we actually put in front of a
 * prescriber on the 14th".
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { isDocumentEligible, loadDistributionDocument } from "./crmDistribution.js";
import { renderDocumentEmail } from "./emailBuilder.js";
import { sendRawEmail } from "./notifications.js";

export const MAX_LIST_NAME = 200;
export const MAX_RECIPIENTS_PER_LIST = 10_000;

export type EmailDistributionErrorCode =
  | "name_required"
  | "name_too_long"
  | "duplicate_name"
  | "list_not_found"
  | "recipient_not_found"
  | "invalid_email"
  | "list_full"
  | "document_not_found"
  | "document_not_approved"
  | "no_recipients"
  | "empty_email"
  | "module_not_approved"
  | "promotional_needs_crm";

export class EmailDistributionError extends Error {
  constructor(
    public readonly code: EmailDistributionErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "EmailDistributionError";
  }
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/**
 * Normalise and check an address.
 *
 * Lowercased because the routing part of an address is case-insensitive and the
 * UNIQUE (list_id, email) index has to actually bite — without this, importing
 * the same spreadsheet with different capitalisation puts a person on the list
 * twice and sends them the same email twice, which is the most common way a
 * campaign becomes a complaint.
 *
 * The pattern is deliberately permissive. Fully validating an address against
 * RFC 5322 in a regex is a well-known trap, and the only real test of an
 * address is whether the provider accepts it — which the send log records per
 * recipient. This rejects what is obviously not an address and leaves the rest
 * to the transport.
 */
export function normaliseEmail(raw: unknown): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!email || email.length > 320 || !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) {
    throw new EmailDistributionError("invalid_email", `"${String(raw)}" is not a valid email address.`);
  }
  return email;
}

function normaliseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new EmailDistributionError("name_required");
  if (name.length > MAX_LIST_NAME) throw new EmailDistributionError("name_too_long");
  return name;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export interface DistributionListRow {
  id: number;
  name: string;
  description: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
  recipient_count?: number;
}

export interface RecipientRow {
  id: number;
  list_id: number;
  email: string;
  display_name: string | null;
  created_at: string;
}

export async function listDistributionLists(tdb: TenantDb): Promise<DistributionListRow[]> {
  return tdb.all<DistributionListRow>(
    `SELECT l.id, l.name, l.description, l.created_by, l.created_at, l.updated_at,
            (SELECT COUNT(*) FROM email_distribution_recipients r WHERE r.list_id = l.id)
              AS recipient_count
       FROM email_distribution_lists l
      ORDER BY LOWER(l.name) ASC`,
  );
}

export async function getDistributionList(
  tdb: TenantDb, id: number,
): Promise<DistributionListRow | null> {
  const row = await tdb.get<DistributionListRow>(
    `SELECT id, name, description, created_by, created_at, updated_at
       FROM email_distribution_lists WHERE id = ?`,
    [id],
  );
  return row ?? null;
}

export async function createDistributionList(
  tdb: TenantDb,
  input: { name: unknown; description?: unknown; createdBy: number },
): Promise<DistributionListRow> {
  const name = normaliseName(input.name);
  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM email_distribution_lists WHERE name = ?", [name],
  );
  if (clash) {
    throw new EmailDistributionError("duplicate_name", `A list named "${name}" already exists.`);
  }
  const description = typeof input.description === "string" ? input.description.trim() || null : null;
  const id = Number((await tdb.run(
    "INSERT INTO email_distribution_lists (name, description, created_by) VALUES (?, ?, ?)",
    [name, description, input.createdBy],
  )).lastInsertRowid);
  return (await getDistributionList(tdb, id))!;
}

export async function updateDistributionList(
  tdb: TenantDb,
  id: number,
  patch: { name?: unknown; description?: unknown },
): Promise<DistributionListRow> {
  const existing = await getDistributionList(tdb, id);
  if (!existing) throw new EmailDistributionError("list_not_found");
  const name = patch.name !== undefined ? normaliseName(patch.name) : existing.name;
  if (name !== existing.name) {
    const clash = await tdb.get<{ id: number }>(
      "SELECT id FROM email_distribution_lists WHERE name = ? AND id <> ?", [name, id],
    );
    if (clash) {
      throw new EmailDistributionError("duplicate_name", `A list named "${name}" already exists.`);
    }
  }
  const description = patch.description !== undefined
    ? (typeof patch.description === "string" ? patch.description.trim() || null : null)
    : existing.description;
  await tdb.run(
    "UPDATE email_distribution_lists SET name = ?, description = ?, updated_at = NOW() WHERE id = ?",
    [name, description, id],
  );
  return (await getDistributionList(tdb, id))!;
}

/**
 * Delete a list and its recipients.
 *
 * The SEND LOG survives: email_sends.list_id is ON DELETE SET NULL and carries
 * a denormalised list_name, so retiring an audience cannot erase the record of
 * what was sent to it — the same reasoning 073 gives for not cascading
 * text_asset_usages from text_assets.
 */
export async function deleteDistributionList(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getDistributionList(tdb, id);
  if (!existing) throw new EmailDistributionError("list_not_found");
  await tdb.run("DELETE FROM email_distribution_recipients WHERE list_id = ?", [id]);
  await tdb.run("DELETE FROM email_distribution_lists WHERE id = ?", [id]);
}

export async function listRecipients(tdb: TenantDb, listId: number): Promise<RecipientRow[]> {
  return tdb.all<RecipientRow>(
    `SELECT id, list_id, email, display_name, created_at
       FROM email_distribution_recipients
      WHERE list_id = ?
      ORDER BY email ASC`,
    [listId],
  );
}

/**
 * Add addresses to a list.
 *
 * Takes a batch because that is how audiences are actually built (a paste from
 * a spreadsheet), and returns what happened to each one rather than failing the
 * whole batch on a single bad row — a 400 on a 500-address paste with no
 * indication of which address is wrong is unusable.
 */
export async function addRecipients(
  tdb: TenantDb,
  listId: number,
  entries: Array<{ email: unknown; display_name?: unknown }>,
): Promise<{ added: RecipientRow[]; duplicates: string[]; invalid: string[] }> {
  const list = await getDistributionList(tdb, listId);
  if (!list) throw new EmailDistributionError("list_not_found");

  const existingCount = Number((await tdb.get<{ n: string }>(
    "SELECT COUNT(*) AS n FROM email_distribution_recipients WHERE list_id = ?", [listId],
  ))?.n ?? 0);

  const added: RecipientRow[] = [];
  const duplicates: string[] = [];
  const invalid: string[] = [];

  for (const entry of entries) {
    let email: string;
    try {
      email = normaliseEmail(entry.email);
    } catch {
      invalid.push(String(entry.email));
      continue;
    }
    if (existingCount + added.length >= MAX_RECIPIENTS_PER_LIST) {
      throw new EmailDistributionError(
        "list_full",
        `A distribution list may hold at most ${MAX_RECIPIENTS_PER_LIST} recipients.`,
      );
    }
    const displayName = typeof entry.display_name === "string"
      ? entry.display_name.trim() || null
      : null;
    // ON CONFLICT DO NOTHING rather than a read-then-write: the UNIQUE index is
    // what actually prevents a duplicate, and checking first would leave a race
    // in which a concurrent paste of the same spreadsheet gets through.
    const r = await tdb.run(
      `INSERT INTO email_distribution_recipients (list_id, email, display_name)
       VALUES (?, ?, ?)
       ON CONFLICT (list_id, email) DO NOTHING`,
      [listId, email, displayName],
    );
    if (r.changes === 0) { duplicates.push(email); continue; }
    const row = await tdb.get<RecipientRow>(
      `SELECT id, list_id, email, display_name, created_at
         FROM email_distribution_recipients WHERE list_id = ? AND email = ?`,
      [listId, email],
    );
    if (row) added.push(row);
  }

  return { added, duplicates, invalid };
}

export async function removeRecipient(
  tdb: TenantDb, listId: number, recipientId: number,
): Promise<void> {
  const list = await getDistributionList(tdb, listId);
  if (!list) throw new EmailDistributionError("list_not_found");
  const r = await tdb.run(
    "DELETE FROM email_distribution_recipients WHERE list_id = ? AND id = ?",
    [listId, recipientId],
  );
  if (r.changes === 0) throw new EmailDistributionError("recipient_not_found");
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/**
 * Whether a document counts as promotional for sending. documents.content_type is NOT NULL and defaults to
 * 'promotional'; anything other than an explicit 'non_promotional' is treated as promotional, so an unexpected
 * value fails closed.
 */
export function isPromotional(contentType: string | null | undefined): boolean {
  return contentType !== "non_promotional";
}

export interface SendResult {
  sendId: number;
  documentId: number;
  listId: number;
  subject: string;
  recipientCount: number;
  sent: number;
  failed: number;
}

/**
 * The mailer, injectable.
 *
 * Matches the house pattern established by services/reportSchedule.ts: the
 * suite runs without --experimental-test-module-mocks, so a test that needs to
 * observe what was sent injects a fake here rather than mocking the module.
 * Production passes nothing and gets sendRawEmail.
 */
export type EmailSender = (opts: {
  to: string;
  subject: string;
  html: string;
  tdb: TenantDb;
  eventKey: string;
}) => Promise<{ sent: boolean; error?: string }>;

const defaultSender: EmailSender = (opts) => sendRawEmail(opts);

export interface SendApprovedEmailInput {
  documentId: number;
  listId: number;
  userId: number;
  /** Overrides the rendered subject (which defaults to the document title). */
  subject?: string;
  /** Test seam — see EmailSender. */
  sender?: EmailSender;
}

/**
 * Send an approved email-type document to a distribution list.
 *
 * ORDER OF CHECKS MATTERS and is not arbitrary:
 *
 *   1. The document exists and is APPROVED — the existing isDocumentEligible,
 *      not a new rule.
 *   2. Its composition renders to something. Sending an empty email is never
 *      what anybody meant, and it would consume a send-once audience.
 *   3. No module in it has drifted off 'approved' since assembly. This is where
 *      the preview and the send deliberately DIFFER: a preview shows a drifted
 *      block so the author can see what is actually in the document, and the
 *      send refuses it, because "this document was approved" and "every module
 *      in it is still approved" are different statements and only the second
 *      one licenses putting it in front of a prescriber.
 *   4. The list exists and is not empty.
 *
 * Only then does anything leave the building.
 */
export async function sendApprovedEmail(
  rawDb: Db,
  tenantId: number,
  input: SendApprovedEmailInput,
): Promise<SendResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const send = input.sender ?? defaultSender;

  // 1. The approval gate — the SAME predicate the CRM push and the Distribution
  //    workspace use. Not re-implemented here; see the header.
  const doc = await loadDistributionDocument(tdb, input.documentId);
  if (!doc) throw new EmailDistributionError("document_not_found");
  if (!isDocumentEligible(doc)) {
    throw new EmailDistributionError(
      "document_not_approved",
      "Only an approved, current document may be distributed.",
      {
        approved_at: doc.approved_at,
        superseded_at: doc.superseded_at,
        issues_approval_code: doc.issues_approval_code,
        is_disabled: doc.is_disabled,
        document_state_slug: doc.document_state_slug,
      },
    );
  }

  // 1b. Promotional material never goes to a doctor straight from the CMS (gap analysis P0-9). This send has no
  //     consent check, no unsubscribe link and no suppression list, so it can't meet what promotional email to an
  //     HCP needs. Promotional email goes out through the CRM as Approved Email, where the rep's send checks the
  //     doctor's consent and carries an unsubscribe link. Non-promotional material (medical information, internal
  //     communications) still goes out here.
  if (isPromotional(doc.content_type)) {
    throw new EmailDistributionError(
      "promotional_needs_crm",
      "Promotional material can't be emailed from the CMS. Send it to doctors through the CRM as an Approved Email, "
        + "which checks each doctor's consent and adds an unsubscribe link.",
      { content_type: doc.content_type },
    );
  }

  // 2 + 3. Render, and refuse to ship a module that is no longer approved.
  const rendered = await renderDocumentEmail(tdb, input.documentId, {
    subject: input.subject,
  });
  if (rendered.blockCount === 0) {
    throw new EmailDistributionError(
      "empty_email",
      "This email has no content blocks. Assemble it from approved modules first.",
    );
  }
  if (rendered.driftedModules.length > 0) {
    throw new EmailDistributionError(
      "module_not_approved",
      `${rendered.driftedModules.length} module(s) in this email are no longer approved.`,
      { modules: rendered.driftedModules },
    );
  }

  // 4. The audience.
  const list = await getDistributionList(tdb, input.listId);
  if (!list) throw new EmailDistributionError("list_not_found");
  const recipients = await listRecipients(tdb, input.listId);
  if (recipients.length === 0) {
    throw new EmailDistributionError("no_recipients", "This distribution list is empty.");
  }

  // The send row, written BEFORE any mail goes out. A crash mid-send must leave
  // evidence that a send was attempted and how far it got; a row written only
  // on success would lose exactly the case anybody needs to investigate. The
  // counts are corrected at the end.
  const sendId = Number((await tdb.run(
    `INSERT INTO email_sends
       (document_id, list_id, list_name, subject, html, approval_code, recipient_count, initiated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.documentId, list.id, list.name,
      rendered.subject, rendered.html, doc.approval_code ?? null,
      recipients.length, input.userId,
    ],
  )).lastInsertRowid);

  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    // sendRawEmail returns { sent, error } rather than throwing, so a bad
    // address fails ONE recipient and the rest of the list still goes out.
    let outcome: { sent: boolean; error?: string };
    try {
      outcome = await send({
        to: recipient.email,
        subject: rendered.subject,
        html: rendered.html,
        tdb,
        eventKey: "approved_email_distribution",
      });
    } catch (e) {
      // A transport that throws anyway must not abort the run either — the log
      // is the diagnostic, never the delivery, which is the rule
      // services/webhooks.ts states for its own attempt log.
      outcome = { sent: false, error: (e as Error).message };
    }

    await tdb.run(
      "INSERT INTO email_send_recipients (send_id, email, status, error) VALUES (?, ?, ?, ?)",
      [sendId, recipient.email, outcome.sent ? "sent" : "failed", outcome.error ?? null],
    );
    if (outcome.sent) sent += 1; else failed += 1;
  }

  await tdb.run(
    "UPDATE email_sends SET sent_count = ?, failed_count = ? WHERE id = ?",
    [sent, failed, sendId],
  );

  return {
    sendId,
    documentId: input.documentId,
    listId: list.id,
    subject: rendered.subject,
    recipientCount: recipients.length,
    sent,
    failed,
  };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface SendLogRow {
  id: number;
  document_id: number;
  list_id: number | null;
  list_name: string | null;
  subject: string;
  approval_code: string | null;
  recipient_count: number;
  sent_count: number;
  failed_count: number;
  initiated_by: number;
  initiated_at: string;
  initiated_by_name: string | null;
}

/** Sends for one document — its distribution history panel. */
export async function listSendsForDocument(
  tdb: TenantDb, documentId: number,
): Promise<SendLogRow[]> {
  return tdb.all<SendLogRow>(
    `SELECT s.id, s.document_id, s.list_id, s.list_name, s.subject, s.approval_code,
            s.recipient_count, s.sent_count, s.failed_count, s.initiated_by, s.initiated_at,
            (SELECT u.name FROM users u WHERE u.id = s.initiated_by) AS initiated_by_name
       FROM email_sends s
      WHERE s.document_id = ?
      ORDER BY s.initiated_at DESC, s.id DESC`,
    [documentId],
  );
}

export interface SendRecipientLogRow {
  id: number;
  email: string;
  status: "sent" | "failed";
  error: string | null;
  sent_at: string;
}

/** The per-recipient outcome of one send. */
export async function listSendRecipients(
  tdb: TenantDb, sendId: number,
): Promise<SendRecipientLogRow[]> {
  return tdb.all<SendRecipientLogRow>(
    `SELECT id, email, status, error, sent_at
       FROM email_send_recipients
      WHERE send_id = ?
      ORDER BY id ASC`,
    [sendId],
  );
}

/** The exact HTML that was delivered, as snapshotted at send time. */
export async function getSentEmail(
  tdb: TenantDb, sendId: number,
): Promise<{ subject: string; html: string } | null> {
  const row = await tdb.get<{ subject: string; html: string }>(
    "SELECT subject, html FROM email_sends WHERE id = ?", [sendId],
  );
  return row ?? null;
}
