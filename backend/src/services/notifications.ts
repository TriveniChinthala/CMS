/**
 * Step 15 — Email Notifications (Scope A, demo stub)
 *
 * Hardcoded HTML templates. No SMTP. Every send:
 *   1. Renders subject + HTML body (placeholders substituted).
 *   2. Writes a .html file under backend/email-outbox/<tenant>/.
 *   3. Inserts a row into `email_log` for the admin viewer.
 *
 * Fire-and-forget: callers should not await the returned promise inside a
 * request handler unless they want the outbox write to block the response.
 * In practice we wrap `sendNotification` in `setImmediate` at the call site
 * so a render/disk failure never blocks (or fails) the originating action.
 *
 * Scope C (real SMTP, template editor, retry queue) is post-pilot work and
 * tracked in the Polish Backlog.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { getTenantBranding, type TenantBrandingRow } from "./branding.js";
import { logger } from "../lib/logger.js";
import {
  getEnabledOverride,
  substituteTokens,
  substituteValues,
  cleanSubject,
  type EmailTemplateRow,
} from "./emailTemplates.js";
import {
  resolveEmailTransport,
  resolveMailFromName,
  getEmailTransportStatus as getEmailTransportStatusImpl,
} from "./emailConfig.js";
import { dispatchWebhookEvent } from "./webhooks.js";
import { dispatchPushForEvent } from "./pushNotifications.js";
import { crmFunctionsForTenant, getCrmOAuthSettings } from "./crmOAuth.js";

// ---------------------------------------------------------------------------
// Email transport status (delegates to emailConfig service)
// ---------------------------------------------------------------------------

export { getEmailTransportStatusImpl as getEmailTransportStatus };

// ---------------------------------------------------------------------------
// Outbox directory
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Build emits a flat dist/index.mjs, so __dirname === backend/dist.
// Hop one level up to land in the package root.
export const OUTBOX_ROOT = path.resolve(__dirname, "..", "email-outbox");

function ensureOutboxDir(tenantId: number): string {
  const dir = path.join(OUTBOX_ROOT, String(tenantId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EventType =
  | "stage_transition_forward"
  | "stage_transition_sendback"
  | "approval_issued"
  | "rereview_due"
  | "claim_withdrawn_cascade"
  // Roadmap #22 — the PI this document relies on changed (superseded by a new
  // version, or edited in place), so the label it was written against is no
  // longer the label in force.
  //
  // A SEPARATE key from `rereview_due` on purpose. That one is a calendar event
  // ("your scheduled re-review date arrived"); this one is caused by something
  // outside the document, and the reviewer's job is different — diff against the
  // new label rather than confirm the old one still reads true. Conflating them
  // would also make the two indistinguishable to webhook subscribers, push copy
  // and tenant-admin template overrides, all of which are keyed by EventType.
  // `claim_withdrawn_cascade` above is the existing precedent for splitting on
  // exactly this argument. See services/piPropagation.ts.
  | "pi_updated_rereview"
  | "delegation_assigned"
  | "delegation_cancelled"
  | "password_changed"
  | "download_request_received"
  | "download_request_approved"
  | "download_request_denied"
  | "document_expiry_warning"
  | "document_expired"
  | "workflow_restarted"
  | "sla_breached"
  | "comment_mention"
  | "mfa_otp"
  // AI Feature 2 — the automatic pre-review run fired on entry to a review
  // stage and found something. Added to THIS enum rather than built as a
  // second notification path, so it inherits the whole existing pipeline:
  // per-user email preferences, the in-app bell, the outbox, the email_log,
  // and tenant-admin template overrides.
  | "ai_precheck_findings"
  // Publishing (migration 091). A SEPARATE key from `approval_issued` on
  // purpose, and the distinction is not cosmetic: approval says the material
  // MAY go out, publication says it HAS gone out, to a named channel, in a
  // named market, under a code that is now in public circulation. They have
  // different recipients (approval tells the author and the signer; this tells
  // the owner and whoever pressed publish), they are separately subscribable by
  // webhook, and a compliance question about what is in market is answered by
  // the second, never the first.
  | "document_published"
  // Publishing feature 4 — material that was in market is being WITHDRAWN.
  // Its own key rather than a reuse of document_expired, and the difference is
  // operational: an expiry is a calendar event everyone saw coming, a recall is
  // an unplanned instruction to stop using something NOW and often to destroy
  // copies. They go to different people (a recall reaches every RECIPIENT, not
  // just the owner), carry an urgency the other has no concept of, and a
  // regulator reading the audit trail must be able to tell them apart.
  | "content_recalled"
  // Publishing feature 5. Two keys rather than one, because they are addressed
  // to people who can do different things about them: `publication_expiring` is
  // a WARNING with time left to act (extend the expiry, or start a re-approval),
  // while `publication_unpublished` is a STATEMENT OF FACT that the material
  // has already left the market and nothing can be done but re-approve it. A
  // single key would force one template to hedge between "you have 30 days" and
  // "it is gone", which is how a warning stops being read.
  | "publication_expiring"
  | "publication_unpublished"
  // Publishing feature 8 — a scheduled publication re-ran the gate at its
  // appointed moment and was BLOCKED. Its own key because it is addressed to
  // one person (whoever booked it) about one specific thing they now have to
  // do, and because it is the only notification in this module that reports
  // something NOT happening. Silently leaving the row 'failed' would mean the
  // person who scheduled it finds out when somebody asks why the campaign did
  // not go live.
  | "scheduled_publish_failed"
  // Bulk document jobs (migration 106). The outcome of an asynchronous bulk
  // action the recipient started — which documents succeeded, which failed
  // and why. Addressed to exactly one person (the job's owner) and carries no
  // single document, so it is its own key rather than a reuse of any
  // document-scoped event.
  | "bulk_job_completed"
  // Binders — a person filed, unfiled or moved SOMEONE ELSE's document by hand.
  // Addressed to the document's owner (documents.created_by), never to the
  // person who acted. Three keys rather than one because they say different
  // things and tenant admins may want to word (or mute via webhook filters)
  // them separately. Auto-filing never raises these: its refresh job reports
  // through bulk_job_completed to the person who ran it.
  | "binder_document_filed"
  | "binder_document_removed"
  | "binder_document_moved"
  // Bulk notification digest (tracker M7). While a bulk action runs, the
  // per-document notices above (binder filing, stage transitions, task
  // reassignment) are collected instead of sent, and each recipient gets ONE
  // of these listing what happened to their documents. Its own key because it
  // carries many documents, not one; see services/notificationDigest.ts.
  | "bulk_documents_digest";

export interface NotificationContext {
  // Document identity
  document_number?: string;
  document_title?: string;
  // Stage info
  from_stage?: string;
  to_stage?: string;
  current_stage?: string;
  // Actor
  actor_name?: string;
  actor_role?: string;
  comment?: string;
  // Approval / re-review
  approval_code?: string;
  approval_issued_at?: string;
  expiry_date?: string;
  due_date?: string;
  // PI update cascade (Roadmap #22)
  pi_version?: string;
  pi_label?: string;
  pi_change_type?: "superseded" | "edited";
  // Claim withdrawal
  claim_text?: string;
  withdrawn_by?: string;
  withdrawn_reason?: string;
  // Delegation
  delegator_name?: string;
  delegate_name?: string;
  start_date?: string;
  end_date?: string;
  reason?: string;
  // Download requests
  requester_name?: string;
  download_reason?: string;
  denial_reason?: string;
  expires_at?: string;
  // Expiry (Step 16)
  days_remaining?: number;
  // Password change (Step 22b)
  changed_at?: string;
  ip_address?: string;
  user_agent?: string;
  // CTA
  document_url?: string;
  // Workflow restart
  new_version_number?: number;
  new_document_url?: string;
  // SLA breach
  sla_days?: number;
  sla_overdue_days?: number;
  // Comment mention
  comment_body?: string;
  // MFA email OTP
  verification_code?: string;
  tenant_name?: string;
  expires_minutes?: number | string;
  // AI pre-review (Feature 2)
  finding_count?: number | string;
  error_count?: number | string;
  warning_count?: number | string;
  precheck_summary?: string;
  // Publishing (migration 091)
  channel_name?: string;
  published_at?: string;
  publication_url?: string;
  target_countries?: string;
  recipient_count?: number | string;
  published_format?: string;
  // Recall (publishing feature 4)
  recall_reason?: string;
  recall_urgency?: string;
  channels_affected?: string;
  replacement_url?: string;
  replacement_document_number?: string;
  // Publication expiry (publishing feature 5)
  publication_channels?: string;
  publication_count?: number | string;
  // Scheduled publish failure (publishing feature 8)
  failure_reason?: string;
  scheduled_at?: string;
  // Bulk document jobs (migration 106)
  bulk_job_id?: number | string;
  bulk_action?: string;
  bulk_status?: string;
  bulk_total?: number | string;
  bulk_succeeded?: number | string;
  bulk_failed?: number | string;
  /** Plain-text one-line list of failures (token-safe). */
  bulk_failure_summary?: string;
  /** Plain-text note on documents that succeeded without a change (e.g. already in the binder). */
  bulk_outcome_note?: string;
  /** Structured failures for the default template; capped by the sender. */
  bulk_failures?: Array<{ document_id: number; document_number: string | null; reason: string }>;
  /** How many further failures were left out of `bulk_failures`. */
  bulk_failures_more?: number;
  job_url?: string;
  download_url?: string;
  // Binder membership (binder_document_filed / _removed / _moved)
  binder_name?: string;
  /** Move only: the binder the document was moved out of. */
  from_binder_name?: string;
  binder_url?: string;
  // Bulk notification digest (bulk_documents_digest)
  /** Documents the recipient can read that the action touched. */
  digest_count?: number | string;
  /** One sentence per kind of change, e.g. "3 of your documents were filed into 'Launch'". */
  digest_summary?: string;
  /** Plain-text one-line list of the listed documents (token-safe). */
  digest_list?: string;
  /** Structured list for the default template; capped by the sender. */
  digest_items?: Array<{ document_id: number; document_number: string; title: string; detail: string | null; url: string }>;
  /** How many further documents were left out of `digest_items`. */
  digest_more?: number;
  digest_url?: string;
}

export interface SendNotificationInput {
  tenant_id: number;
  event_type: EventType;
  document_id?: number | null;
  recipient_user_ids: number[];
  context: NotificationContext;
}

interface RecipientRow {
  id: number;
  name: string | null;
  email: string;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

interface TemplateMeta {
  key: EventType;
  label: string;
  accent: string; // hex
  accentLabel: string; // human color name (for the placeholder admin page)
  triggerSummary: string;
  recipientSummary: string;
}

export const TEMPLATE_REGISTRY: TemplateMeta[] = [
  {
    key: "stage_transition_forward",
    label: "Stage Transition — Forward",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "Document moves forward to a new stage",
    recipientSummary: "Role-holders for the new stage",
  },
  {
    key: "stage_transition_sendback",
    label: "Stage Transition — Send-back",
    accent: "#d97706",
    accentLabel: "Amber",
    triggerSummary: "Reviewer sends a document back for revision",
    recipientSummary: "Role-holders for the previous stage + document creator",
  },
  {
    key: "approval_issued",
    label: "Approval Issued",
    accent: "#059669",
    accentLabel: "Green",
    triggerSummary: "An approval code is issued on transition",
    recipientSummary: "Document creator + signing reviewer",
  },
  {
    key: "rereview_due",
    label: "Re-Review Due",
    accent: "#d97706",
    accentLabel: "Amber",
    triggerSummary: "Scheduled re-review reaches its due date",
    recipientSummary: "Medical reviewers (role-holders)",
  },
  {
    key: "claim_withdrawn_cascade",
    label: "Claim Withdrawn — Cascade",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "An approved claim is withdrawn; linked documents flagged for re-review",
    recipientSummary: "Owners of every document linking the withdrawn claim",
  },
  {
    key: "pi_updated_rereview",
    label: "PI Updated — Re-Review Required",
    accent: "#b45309",
    accentLabel: "Amber",
    triggerSummary: "A Prescribing Information document is superseded or edited in place",
    recipientSummary: "Creators of every document linked to that PI + Medical Reviewers",
  },
  {
    key: "delegation_assigned",
    label: "Delegation Assigned",
    accent: "#7c3aed",
    accentLabel: "Violet",
    triggerSummary: "A user creates an out-of-office delegation",
    recipientSummary: "The named delegate",
  },
  {
    key: "delegation_cancelled",
    label: "Delegation Cancelled",
    accent: "#64748b",
    accentLabel: "Slate",
    triggerSummary: "An active delegation is cancelled before its end date",
    recipientSummary: "The named delegate",
  },
  {
    key: "password_changed",
    label: "Password Changed",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "A user changes their own password from the profile page",
    recipientSummary: "The user themself (security notification)",
  },
  {
    key: "mfa_otp",
    label: "MFA Verification Code",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "A user requests an email one-time code for MFA sign-in or enrolment",
    recipientSummary: "The signing-in user (their registered email)",
  },
  {
    key: "workflow_restarted",
    label: "Workflow Restarted",
    accent: "#7c3aed",
    accentLabel: "Violet",
    triggerSummary: "An Initiator or Brand Manager restarts an approved document within the 90-day window",
    recipientSummary: "The document Initiator (creator)",
  },
  {
    key: "download_request_received",
    label: "Download Request — Received",
    accent: "#0369a1",
    accentLabel: "Blue",
    triggerSummary: "A user requests access to source files on a document they did not create",
    recipientSummary: "The document creator (Initiator)",
  },
  {
    key: "download_request_approved",
    label: "Download Request — Approved",
    accent: "#059669",
    accentLabel: "Green",
    triggerSummary: "The Initiator approves a download request",
    recipientSummary: "The requesting user",
  },
  {
    key: "download_request_denied",
    label: "Download Request — Denied",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "The Initiator denies a download request",
    recipientSummary: "The requesting user",
  },
  {
    key: "comment_mention",
    label: "Comment Mention",
    accent: "#0369a1",
    accentLabel: "Blue",
    triggerSummary: "A user @mentions you in a comment on a document",
    recipientSummary: "The mentioned user(s)",
  },
  {
    key: "sla_breached",
    label: "SLA Breached",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "A document's stage SLA deadline has been exceeded",
    recipientSummary: "Document creator + stage owner role holders",
  },
  {
    key: "document_expiry_warning",
    label: "Document Expiry Warning",
    accent: "#d97706",
    accentLabel: "Amber",
    triggerSummary: "An approved document is approaching its expiry date",
    recipientSummary: "Document creator + brand/regulatory role holders",
  },
  {
    key: "document_expired",
    label: "Document Expired",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "An approved document has passed its expiry date",
    recipientSummary: "Document creator + brand/regulatory role holders",
  },
  {
    key: "ai_precheck_findings",
    label: "AI Pre-Review Findings",
    accent: "#7c3aed",
    accentLabel: "Violet",
    triggerSummary: "The automatic AI pre-review run on entry to a review stage found issues",
    recipientSummary: "Role-holders for the review stage + the document creator",
  },
  {
    key: "document_published",
    label: "Document Published",
    accent: "#0369a1",
    accentLabel: "Sky",
    triggerSummary: "Approved material is published to a distribution channel",
    recipientSummary: "Document owner + the publishing user",
  },
  {
    key: "content_recalled",
    label: "Content Recalled",
    accent: "#b91c1c",
    accentLabel: "Red",
    triggerSummary: "Published material is withdrawn from every channel it went out on",
    recipientSummary: "Everyone who received it, plus the owner, signers and tenant admins",
  },
  {
    key: "publication_expiring",
    label: "Publication Expiring",
    accent: "#d97706",
    accentLabel: "Amber",
    triggerSummary: "A live publication is 90, 30 or 7 days from its expiry",
    recipientSummary: "Document owner, widening to marketing and country SPOCs as it nears",
  },
  {
    key: "publication_unpublished",
    label: "Publication Expired — Auto-Unpublished",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "A publication reached its expiry and was withdrawn automatically",
    recipientSummary: "Document owner + the user who published it",
  },
  {
    key: "scheduled_publish_failed",
    label: "Scheduled Publish Failed",
    accent: "#dc2626",
    accentLabel: "Red",
    triggerSummary: "A scheduled publication was blocked when its compliance checks were re-run",
    recipientSummary: "The user who scheduled it + the document owner",
  },
  {
    key: "bulk_job_completed",
    label: "Bulk Action Completed",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "An asynchronous bulk document action (change state, edit fields, archive, export …) finished",
    recipientSummary: "The user who started the bulk action",
  },
  {
    key: "binder_document_filed",
    label: "Document Filed into Binder",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "Someone manually files a document into a binder (not auto-filing)",
    recipientSummary: "The document owner, unless they filed it themselves",
  },
  {
    key: "binder_document_removed",
    label: "Document Removed from Binder",
    accent: "#d97706",
    accentLabel: "Amber",
    triggerSummary: "Someone manually removes a document from a binder (not auto-filing)",
    recipientSummary: "The document owner, unless they removed it themselves",
  },
  {
    key: "binder_document_moved",
    label: "Document Moved Between Binders",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "Someone manually moves a document from one binder to another",
    recipientSummary: "The document owner, unless they moved it themselves",
  },
  {
    key: "bulk_documents_digest",
    label: "Bulk Action Digest",
    accent: "#030460",
    accentLabel: "Indigo",
    triggerSummary: "A bulk action (add to binder, change state, reassign …) changed several of the recipient's documents",
    recipientSummary: "Each person who would have been notified per document — once per bulk action, never the person who ran it",
  },
];

function metaFor(event: EventType): TemplateMeta {
  const m = TEMPLATE_REGISTRY.find((t) => t.key === event);
  if (!m) throw new Error(`unknown event_type: ${event}`);
  return m;
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface BrandingForEmail {
  tenantId: number;
  tenantName: string;
  tenantDisplayName: string;
  tenantLogoUrl: string | null;
  sciagenLogoUrl: string;
  origin: string;
}

function shellHtml(opts: {
  accent: string;
  preheader: string;
  headline: string;
  recipientName: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  branding: BrandingForEmail;
}): string {
  const cta = opts.ctaLabel && opts.ctaUrl
    ? `<tr><td style="padding:24px 32px 8px 32px;">
         <a href="${escapeHtml(opts.ctaUrl)}"
            style="display:inline-block;background:${opts.accent};color:#ffffff;text-decoration:none;
                   padding:12px 22px;border-radius:6px;font-weight:600;font-size:14px;letter-spacing:0.2px;">
           ${escapeHtml(opts.ctaLabel)}
         </a>
       </td></tr>`
    : "";
  const { branding } = opts;
  const year = new Date().getFullYear();
  // Tenant header: logo (60px tall) + display name (bold). Skip the logo
  // <img> if there's nothing uploaded — the name alone is still the primary
  // brand cue and avoids a broken-image icon for un-branded tenants.
  const tenantHeader = `
      <tr><td style="padding:20px 32px 4px 32px;background:#ffffff;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            ${branding.tenantLogoUrl ? `<td width="72" style="vertical-align:middle;padding-right:14px;">
              <img src="${escapeHtml(branding.tenantLogoUrl)}" alt="${escapeHtml(branding.tenantDisplayName)}" height="60" style="display:block;height:60px;width:auto;max-width:72px;object-fit:contain;border:0;outline:none;text-decoration:none;">
            </td>` : ""}
            <td style="vertical-align:middle;">
              <div style="font-size:18px;font-weight:700;color:#111827;letter-spacing:-0.2px;line-height:1.2;">
                ${escapeHtml(branding.tenantDisplayName)}
              </div>
              <div style="font-size:11px;color:#9ca3af;letter-spacing:0.6px;text-transform:uppercase;margin-top:3px;">
                Compliance Notification
              </div>
            </td>
          </tr>
        </table>
      </td></tr>`;
  // Co-branded footer: attribution sentence + dual logos + © line.
  const cobrandedFooter = `
      <tr><td style="padding:24px 32px 28px 32px;background:#ffffff;">
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:0 0 16px 0;">
        <div style="font-size:12px;line-height:1.6;color:#6b7280;">
          This notification was sent by <b style="color:#374151;">${escapeHtml(branding.tenantDisplayName)}</b>
          via Sciagen CMS, a Sciagen.ai product.
        </div>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:14px 0 12px 0;">
          <tr>
            ${branding.tenantLogoUrl ? `<td style="padding-right:14px;vertical-align:middle;">
              <img src="${escapeHtml(branding.tenantLogoUrl)}" alt="" height="30" style="display:block;height:30px;width:auto;max-width:60px;object-fit:contain;opacity:0.85;border:0;">
            </td>
            <td style="padding-right:14px;vertical-align:middle;color:#9ca3af;font-size:14px;">•</td>` : ""}
            <td style="vertical-align:middle;">
              <img src="${escapeHtml(branding.sciagenLogoUrl)}" alt="Sciagen" height="30" style="display:block;height:30px;width:auto;opacity:0.85;border:0;">
            </td>
          </tr>
        </table>
        <div style="font-size:11px;line-height:1.5;color:#9ca3af;">
          © ${year} ${escapeHtml(branding.tenantName)}. Generated by Sciagen CMS • Sciagen.ai.<br>
          Automated message — please do not reply directly. The information in this message may be
          confidential and is intended solely for the addressee.
          <span style="color:#cbd5e1;">[manage notification preferences]</span>
        </div>
      </td></tr>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.headline)}</title>
<style>
  *, *:before, *:after { box-sizing: border-box; }
  img { max-width: 100%; height: auto; }
  @media only screen and (max-width: 620px) {
    .email-container { width: 100% !important; max-width: 100% !important; }
    .email-cell { padding-left: 16px !important; padding-right: 16px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111827;">
<span style="display:none !important;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeHtml(opts.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6;padding:32px 12px;">
  <tr><td align="center">
    <table role="presentation" width="100%" class="email-container" cellpadding="0" cellspacing="0" border="0"
           style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;box-shadow:0 1px 3px rgba(0,0,0,0.06);overflow:hidden;margin:0 auto;">
      ${tenantHeader}
      <tr><td style="height:4px;background:${opts.accent};line-height:0;font-size:0;">&nbsp;</td></tr>
      <tr><td style="padding:4px 32px 0 32px;">
        <h1 style="margin:18px 0 0 0;font-size:20px;line-height:1.35;color:#111827;font-weight:600;">${escapeHtml(opts.headline)}</h1>
      </td></tr>
      <tr><td style="padding:16px 32px 0 32px;font-size:14px;line-height:1.55;color:#374151;">
        Hello ${escapeHtml(opts.recipientName)},
      </td></tr>
      <tr><td style="padding:12px 32px 0 32px;font-size:14px;line-height:1.6;color:#374151;">
        ${opts.bodyHtml}
      </td></tr>
      ${cta}
      ${cobrandedFooter}
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

export async function resolveBranding(tenantId: number): Promise<BrandingForEmail> {
  const b: TenantBrandingRow | null = await getTenantBranding(rawDb, tenantId);
  const origin = appOrigin();
  const tenantName = b?.name ?? "Your Organisation";
  const tenantDisplayName = b?.logo_display_name?.trim() || tenantName;
  // Cache-bust on logo_path so a fresh upload reaches the inbox preview.
  const tenantLogoUrl = b?.logo_path
    ? `${origin}/api/tenants/${tenantId}/logo?v=${encodeURIComponent(b.logo_path)}`
    : null;
  const sciagenLogoUrl = `${origin}/assets/sciagen-logo.png`;
  return { tenantId, tenantName, tenantDisplayName, tenantLogoUrl, sciagenLogoUrl, origin };
}

function docCardHtml(ctx: NotificationContext): string {
  const rows: string[] = [];
  if (ctx.document_number) {
    rows.push(`<tr><td style="padding:4px 0;color:#6b7280;font-size:12px;width:120px;">Document</td>
      <td style="padding:4px 0;font-size:13px;color:#111827;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(ctx.document_number)}</td></tr>`);
  }
  if (ctx.document_title) {
    rows.push(`<tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">Title</td>
      <td style="padding:4px 0;font-size:13px;color:#111827;">${escapeHtml(ctx.document_title)}</td></tr>`);
  }
  if (ctx.current_stage || ctx.to_stage) {
    rows.push(`<tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">Current stage</td>
      <td style="padding:4px 0;font-size:13px;color:#111827;font-weight:500;">${escapeHtml(ctx.current_stage ?? ctx.to_stage ?? "")}</td></tr>`);
  }
  if (rows.length === 0) return "";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
    style="margin:14px 0 4px 0;padding:14px 16px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;">
    ${rows.join("")}
  </table>`;
}

/**
 * Render a tenant-admin template override. Only subject + inner body
 * (+ optional headline/preheader/CTA label) come from the override — the
 * result is still wrapped by shellHtml so branding/footer/layout stay
 * consistent. CTA URL is always the server-computed context value.
 */
function renderOverride(
  event: EventType,
  row: EmailTemplateRow,
  recipientName: string,
  ctx: NotificationContext,
  branding: BrandingForEmail,
): { subject: string; html: string; unknownTokens: string[] } {
  const meta = metaFor(event);
  const unknown = new Set<string>();
  const sub = (tpl: string): string => {
    const r = substituteTokens(tpl, event, ctx, recipientName);
    for (const t of r.unknownTokens) unknown.add(t);
    return r.text;
  };
  const subject = sub(row.subject_template).trim();
  const bodyHtml = sub(row.body_html_template);
  const headline = row.headline_template ? sub(row.headline_template) : meta.label;
  const preheader = row.preheader_template ? sub(row.preheader_template) : subject;
  // CTA URL is server-controlled: workflow_restarted points at the new
  // version when available, everything else uses the document URL.
  const ctaUrl =
    event === "workflow_restarted"
      ? ctx.new_document_url ?? ctx.document_url
      : event === "bulk_job_completed"
        ? ctx.download_url ?? ctx.job_url
        : event === "binder_document_filed" || event === "binder_document_removed" || event === "binder_document_moved"
          ? ctx.binder_url ?? ctx.document_url
          : event === "bulk_documents_digest"
            ? ctx.digest_url
            : ctx.document_url;
  const ctaLabel = row.cta_label ?? undefined;
  return {
    subject,
    unknownTokens: [...unknown],
    html: shellHtml({
      accent: meta.accent,
      // shellHtml escapes headline/preheader itself, so pass the raw
      // substituted text through an un-escape-free path: substitution
      // already escaped token VALUES; the surrounding template text for
      // headline/preheader is plain text by design.
      preheader: stripHtml(preheader),
      headline: stripHtml(headline),
      recipientName,
      bodyHtml,
      ctaLabel: ctaUrl ? ctaLabel : undefined,
      ctaUrl: ctaLabel ? ctaUrl : undefined,
      branding,
    }),
  };
}

/** Remove tags + unescape entities for plain-text shell slots (headline, preheader, subject). */
function stripHtml(s: string): string {
  return s
    .replace(/[\r\n]+/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function renderTemplate(
  event: EventType,
  recipient: RecipientRow,
  ctx: NotificationContext,
  branding: BrandingForEmail,
  tdb?: TenantDb,
): Promise<{ subject: string; html: string }> {
  // Tenant-admin override path (configurable email templates). Falls back to
  // the hardcoded defaults below when no enabled override row exists.
  if (tdb) {
    try {
      const override = await getEnabledOverride(tdb, event);
      if (override) {
        const recipientName0 = recipient.name || recipient.email;
        const r = renderOverride(event, override, recipientName0, ctx, branding);
        return { subject: stripHtml(r.subject), html: r.html };
      }
    } catch (e) {
      logger.error(
        { err: (e as Error).message, event },
        "notifications: template override lookup failed — using default",
      );
    }
  }

  const meta = metaFor(event);
  const recipientName = recipient.name || recipient.email;
  const docTag = ctx.document_number ? `[${ctx.document_number}]` : "";

  switch (event) {
    case "stage_transition_forward": {
      const subject = `${docTag} ${ctx.to_stage ?? "New stage"} — action required`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          A document has moved into <b>${escapeHtml(ctx.to_stage ?? "a new stage")}</b>
          and is now waiting on your role to act.
        </p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;">
          <b>${escapeHtml(ctx.actor_name ?? "A reviewer")}</b> advanced this document
          from <i>${escapeHtml(ctx.from_stage ?? "the previous stage")}</i>.
        </p>
        ${ctx.comment ? `<p style="margin:10px 0 0 0;padding:10px 14px;background:#eef2ff;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#3730a3;"><b>Note from ${escapeHtml(ctx.actor_name ?? "the reviewer")}:</b> ${escapeHtml(ctx.comment)}</p>` : ""}
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Document ${ctx.document_number ?? ""} is awaiting your review.`,
          headline: `Action required: review at ${ctx.to_stage ?? "current stage"}`,
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "stage_transition_sendback": {
      const subject = `${docTag} Sent back from ${ctx.from_stage ?? "review"} — revisions required`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          A document has been <b>sent back</b> from <b>${escapeHtml(ctx.from_stage ?? "review")}</b>
          to <b>${escapeHtml(ctx.to_stage ?? "the previous stage")}</b> for revision.
        </p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;">
          <b>${escapeHtml(ctx.actor_name ?? "The reviewer")}</b> requested changes before the document can proceed.
        </p>
        ${ctx.comment ? `<p style="margin:10px 0 0 0;padding:10px 14px;background:#fffbeb;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#92400e;"><b>Reviewer comment:</b> ${escapeHtml(ctx.comment)}</p>` : ""}
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Revisions requested on ${ctx.document_number ?? "your document"}.`,
          headline: "Revisions requested",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "approval_issued": {
      const subject = `${docTag} Approval issued — ${ctx.approval_code ?? "code assigned"}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          This document has been <b>approved for distribution</b> and an approval code has been issued.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:18px 20px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:6px;">
          <tr><td style="font-size:11px;color:#047857;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">Approval code</td></tr>
          <tr><td style="font-size:22px;color:#065f46;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:1.5px;">${escapeHtml(ctx.approval_code ?? "—")}</td></tr>
          ${ctx.approval_issued_at ? `<tr><td style="padding-top:8px;font-size:12px;color:#047857;">Issued ${escapeHtml(ctx.approval_issued_at)}${ctx.expiry_date ? `  |  expires ${escapeHtml(ctx.expiry_date)}` : ""}</td></tr>` : ""}
        </table>
        <p style="margin:14px 0 0 0;">
          Approved by <b>${escapeHtml(ctx.actor_name ?? "the reviewer")}</b>${ctx.actor_role ? ` (${escapeHtml(ctx.actor_role)})` : ""}.
          All distributed assets now carry this approval code as a watermark.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Approval code ${ctx.approval_code ?? ""} issued for ${ctx.document_number ?? "this document"}.`,
          headline: "Approval issued",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "rereview_due": {
      const subject = `${docTag} Re-review due ${ctx.due_date ?? "soon"}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          A document you are responsible for reviewing has reached its scheduled <b>re-review</b> date.
        </p>
        ${docCardHtml(ctx)}
        ${ctx.due_date ? `<p style="margin:14px 0 0 0;padding:10px 14px;background:#fffbeb;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#92400e;"><b>Re-review due:</b> ${escapeHtml(ctx.due_date)}</p>` : ""}
        <p style="margin:14px 0 0 0;">
          Please confirm that approved content remains medically accurate, on-label, and fair-balanced. Open the document to record your re-review outcome.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Re-review due for ${ctx.document_number ?? "an approved document"}.`,
          headline: "Re-review due",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "pi_updated_rereview": {
      const subject = `${docTag} Re-review required — Prescribing Information updated`.trim();
      const changeLine = ctx.pi_change_type === "superseded"
        ? `The Prescribing Information this document relies on has been <b>superseded</b>${ctx.pi_label ? ` by <b>${escapeHtml(ctx.pi_label)}</b>` : ""}.`
        : `The Prescribing Information this document relies on${ctx.pi_label ? ` (<b>${escapeHtml(ctx.pi_label)}</b>)` : ""} has been <b>updated in place</b>.`;
      const body = `
        <p style="margin:0 0 12px 0;">${changeLine}</p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fffbeb;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#92400e;">
          This document has been flagged for <b>re-review</b>. Changed by ${escapeHtml(ctx.actor_name ?? "an administrator")}.
        </p>
        <p style="margin:14px 0 0 0;">
          Please check the content against the revised label and confirm whether it needs
          revision, replacement or withdrawal. This is a label change, not a scheduled
          re-review — the previously approved content may now be off-label.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Prescribing Information updated — ${ctx.document_number ?? "a document"} requires re-review.`,
          headline: "Prescribing Information updated — re-review required",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "comment_mention": {
      const subject = `${ctx.actor_name ?? "A colleague"} mentioned you on ${ctx.document_number ?? "a document"}`;
      const body = `
        <p style="margin:0 0 12px 0;">
          <b>${escapeHtml(ctx.actor_name ?? "A colleague")}</b> mentioned you in a comment on
          <b>${escapeHtml(ctx.document_number ?? "")}</b>${ctx.document_title ? ` — ${escapeHtml(ctx.document_title)}` : ""}.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#f0f9ff;border:1px solid #bae6fd;border-radius:6px;">
          <tr><td style="padding:4px 0;font-size:13px;color:#111827;font-style:italic;">"${escapeHtml(ctx.comment_body ?? "")}"</td></tr>
        </table>
        <p style="margin:14px 0 0 0;">
          Open the document's <i>Comments</i> tab to reply.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `${ctx.actor_name ?? "A colleague"} mentioned you in a comment.`,
          headline: "You were mentioned in a comment",
          recipientName,
          bodyHtml: body,
          branding,
        }),
      };
    }

    case "delegation_assigned": {
      const subject = `You have been assigned a workflow delegation from ${ctx.delegator_name ?? "a colleague"}`;
      const body = `
        <p style="margin:0 0 12px 0;">
          <b>${escapeHtml(ctx.delegator_name ?? "A colleague")}</b> has named you as their workflow delegate.
          While the delegation is active, documents waiting on their role will also appear in <b>your</b> My Tasks queue,
          and any action you take will be audited as "${escapeHtml(recipientName)} (acting for ${escapeHtml(ctx.delegator_name ?? "")})".
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:6px;">
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;width:120px;">Delegator</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;font-weight:600;">${escapeHtml(ctx.delegator_name ?? "—")}</td></tr>
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">Window</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;">${escapeHtml(ctx.start_date ?? "")} → ${escapeHtml(ctx.end_date ?? "")}</td></tr>
          ${ctx.reason ? `<tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">Reason</td>
              <td style="padding:4px 0;font-size:13px;color:#374151;font-style:italic;">${escapeHtml(ctx.reason)}</td></tr>` : ""}
        </table>
        <p style="margin:14px 0 0 0;">
          You can view the delegation any time at <i>Settings → Delegation</i>. Only the delegator
          may cancel it.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `${ctx.delegator_name ?? "A colleague"} has delegated their workflow to you.`,
          headline: "Workflow delegation assigned",
          recipientName,
          bodyHtml: body,
          branding,
        }),
      };
    }

    case "delegation_cancelled": {
      const subject = `Workflow delegation from ${ctx.delegator_name ?? "a colleague"} has been cancelled`;
      const body = `
        <p style="margin:0 0 12px 0;">
          The workflow delegation from <b>${escapeHtml(ctx.delegator_name ?? "")}</b> to you has been
          <b>cancelled</b>. Tasks that were appearing in your queue on their behalf will no longer be routed to you.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;">
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;width:120px;">Delegator</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;font-weight:600;">${escapeHtml(ctx.delegator_name ?? "—")}</td></tr>
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">Original window</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;">${escapeHtml(ctx.start_date ?? "")} → ${escapeHtml(ctx.end_date ?? "")}</td></tr>
        </table>
        <p style="margin:14px 0 0 0;">
          Any actions you already took remain in the audit trail with the original "acting for" attribution.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Delegation from ${ctx.delegator_name ?? "a colleague"} cancelled.`,
          headline: "Workflow delegation cancelled",
          recipientName,
          bodyHtml: body,
          branding,
        }),
      };
    }

    case "password_changed": {
      const subject = "Your Sciagen CMS password was changed";
      const body = `
        <p style="margin:0 0 12px 0;">
          Your Sciagen CMS password was changed on
          <b>${escapeHtml(ctx.changed_at ?? "")}</b>.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#eef2ff;border:1px solid #c7d2fe;border-radius:6px;">
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;width:120px;">When</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;font-weight:600;">${escapeHtml(ctx.changed_at ?? "—")}</td></tr>
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;">IP address</td>
              <td style="padding:4px 0;font-size:13px;color:#111827;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(ctx.ip_address ?? "unknown")}</td></tr>
          <tr><td style="padding:4px 0;color:#6b7280;font-size:12px;vertical-align:top;">Browser</td>
              <td style="padding:4px 0;font-size:12px;color:#374151;line-height:1.5;">${escapeHtml(ctx.user_agent ?? "unknown")}</td></tr>
        </table>
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:13px;color:#7f1d1d;">
          <b>Wasn't you?</b> Contact your Tenant Admin immediately to lock your account and reset your password.
        </p>
        <p style="margin:14px 0 0 0;font-size:12px;color:#6b7280;">
          For your security, all other active sessions for your account have been signed out. You'll need to sign in again on any other devices.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: "Your Sciagen CMS password was changed.",
          headline: "Password changed",
          recipientName,
          bodyHtml: body,
          branding,
        }),
      };
    }

    case "claim_withdrawn_cascade": {
      const subject = `${docTag} Re-review required — linked claim withdrawn`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          An approved claim that is referenced by your document has been <b>withdrawn</b>.
          This document has been flagged for re-review.
        </p>
        ${docCardHtml(ctx)}
        ${ctx.claim_text ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr><td style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">Withdrawn claim</td></tr>
          <tr><td style="font-size:13px;color:#7f1d1d;line-height:1.5;">${escapeHtml(ctx.claim_text)}</td></tr>
          ${ctx.withdrawn_by ? `<tr><td style="padding-top:8px;font-size:12px;color:#991b1b;">Withdrawn by <b>${escapeHtml(ctx.withdrawn_by)}</b></td></tr>` : ""}
          ${ctx.withdrawn_reason ? `<tr><td style="padding-top:6px;font-size:12px;color:#7f1d1d;"><i>Reason:</i> ${escapeHtml(ctx.withdrawn_reason)}</td></tr>` : ""}
        </table>` : ""}
        <p style="margin:14px 0 0 0;">
          Please review this document and confirm whether the affected content needs revision, replacement, or withdrawal.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `A linked claim was withdrawn — ${ctx.document_number ?? "this document"} requires re-review.`,
          headline: "Linked claim withdrawn — re-review required",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "download_request_received": {
      const subject = `${docTag} Source download request from ${ctx.requester_name ?? "a user"}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          <b>${escapeHtml(ctx.requester_name ?? "A user")}</b> has requested access to download the source files for this document.
        </p>
        ${docCardHtml(ctx)}
        ${ctx.reason ? `<p style="margin:14px 0 0 0;padding:10px 14px;background:#eff6ff;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#1e40af;"><b>Reason:</b> ${escapeHtml(ctx.reason)}</p>` : ""}
        <p style="margin:14px 0 0 0;font-size:13px;color:#6b7280;">
          Please review the request and approve or deny access. Approved access expires after 24 hours.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `${ctx.requester_name ?? "A user"} is requesting source file access for ${ctx.document_number ?? "a document"}.`,
          headline: "Source download request",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Review Request",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "download_request_approved": {
      const subject = `${docTag} Download access approved`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          Your request to download source files for this document has been <b style="color:#059669;">approved</b>.
        </p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;font-size:13px;">
          Approved by <b>${escapeHtml(ctx.actor_name ?? "the document owner")}</b>.
          Access is valid for <b>24 hours</b>${ctx.expires_at ? ` (until ${escapeHtml(new Date(ctx.expires_at).toLocaleString())})` : ""}.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Your download request for ${ctx.document_number ?? "a document"} has been approved.`,
          headline: "Download access approved",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "download_request_denied": {
      const subject = `${docTag} Download access denied`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          Your request to download source files for this document has been <b style="color:#dc2626;">denied</b>.
        </p>
        ${docCardHtml(ctx)}
        ${ctx.denial_reason ? `<p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#991b1b;"><b>Reason:</b> ${escapeHtml(ctx.denial_reason)}</p>` : ""}
        <p style="margin:14px 0 0 0;font-size:13px;color:#6b7280;">
          Denied by <b>${escapeHtml(ctx.actor_name ?? "the document owner")}</b>.
          You may submit a new request with additional context.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Your download request for ${ctx.document_number ?? "a document"} was denied.`,
          headline: "Download access denied",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "workflow_restarted": {
      const subject = `${docTag} Approval workflow restarted — Version ${ctx.new_version_number ?? "N"} is now in Draft`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The approval workflow for this document has been <b>restarted</b> by
          <b>${escapeHtml(ctx.actor_name ?? "a reviewer")}</b>.
          A new version (Version ${ctx.new_version_number ?? "N"}) has been created and is now in <b>Draft</b>.
        </p>
        ${docCardHtml(ctx)}
        ${ctx.reason ? `<p style="margin:14px 0 0 0;padding:10px 14px;background:#f5f3ff;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#5b21b6;"><b>Reason for restart:</b> ${escapeHtml(ctx.reason)}</p>` : ""}
        <p style="margin:14px 0 0 0;font-size:13px;color:#6b7280;">
          The previously approved version has been marked as <b>Superseded</b> once the new version is approved.
          You can open the new version below to continue the workflow.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Version ${ctx.new_version_number ?? "N"} of ${ctx.document_number ?? "a document"} is now in Draft.`,
          headline: "Approval workflow restarted",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open New Version",
          ctaUrl: ctx.new_document_url ?? ctx.document_url,
          branding,
        }),
      };
    }

    case "document_expiry_warning": {
      const d = ctx.days_remaining ?? 0;
      const urgency = d <= 7 ? "high" : d <= 30 ? "medium" : "low";
      const accentColor =
        urgency === "high" ? "#dc2626" : urgency === "medium" ? "#d97706" : "#ca8a04";
      const subject = `${docTag} Expiring in ${d} working day${d === 1 ? "" : "s"} — action may be required`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The approved document below will expire in <b>${d} working day${d === 1 ? "" : "s"}</b>
          (on <b>${escapeHtml(ctx.expires_at ?? "")}</b>).
          Once expired, the document must be re-submitted through the full MLR workflow before it can be distributed again.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#92400e;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Expiry Date
            </td>
          </tr>
          <tr>
            <td style="font-size:18px;color:${accentColor};font-weight:700;">
              ${escapeHtml(ctx.expires_at ?? "—")}
            </td>
          </tr>
          <tr>
            <td style="padding-top:6px;font-size:12px;color:#92400e;">
              ${d} working day${d === 1 ? "" : "s"} remaining
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;font-size:13px;color:#6b7280;">
          To extend the document's validity, the document must be re-approved through the standard MLR workflow.
          Contact your Regulatory Affairs team if you need to initiate the process.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: accentColor,
          preheader: `${ctx.document_number ?? "A document"} expires in ${d} working day${d === 1 ? "" : "s"} on ${ctx.expires_at ?? ""}.`,
          headline: `Document expiring in ${d} day${d === 1 ? "" : "s"}`,
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "sla_breached": {
      const slaDays = ctx.sla_days ?? 0;
      const overdueDays = ctx.sla_overdue_days ?? 0;
      const subject = `${docTag} SLA breached — ${slaDays}-day deadline exceeded`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The document below has <b style="color:#dc2626;">exceeded its ${slaDays}-working-day SLA</b>
          in stage <b>${escapeHtml(ctx.current_stage ?? "current stage")}</b>
          and is now <b>${overdueDays} working day${overdueDays === 1 ? "" : "s"} overdue</b>.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Stage SLA
            </td>
          </tr>
          <tr>
            <td style="font-size:18px;color:#dc2626;font-weight:700;">
              ${slaDays} working day${slaDays === 1 ? "" : "s"} — overdue by ${overdueDays}
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:13px;color:#7f1d1d;">
          Please take action to advance or escalate this document through the review stage.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#dc2626",
          preheader: `${ctx.document_number ?? "A document"} has exceeded its stage SLA.`,
          headline: "SLA breached",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "document_expired": {
      const subject = `${docTag} Document has expired — distribution must cease`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The approved document below has <b style="color:#dc2626;">expired</b> as of
          <b>${escapeHtml(ctx.expires_at ?? "today")}</b>.
          Distribution of this material must cease immediately until it has been re-approved through the full MLR workflow.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Expired On
            </td>
          </tr>
          <tr>
            <td style="font-size:18px;color:#dc2626;font-weight:700;">
              ${escapeHtml(ctx.expires_at ?? "—")}
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:13px;color:#7f1d1d;">
          <b>Regulatory reminder:</b> Continued distribution of expired promotional materials may constitute a compliance violation.
          Please recall any outstanding copies and notify your Medical Affairs and Regulatory teams.
        </p>
        <p style="margin:14px 0 0 0;font-size:13px;color:#6b7280;">
          To re-approve this document, contact your Regulatory Affairs team to initiate a new MLR submission.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#dc2626",
          preheader: `${ctx.document_number ?? "A document"} has expired. Distribution must cease.`,
          headline: "Document expired",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "mfa_otp": {
      const code = ctx.verification_code ?? "";
      const tenantName = ctx.tenant_name ?? branding.tenantDisplayName;
      const minutes = String(ctx.expires_minutes ?? 10);
      const subject = `${code} is your Sciagen CMS verification code`;
      const body = `
        <p style="margin:0 0 12px 0;">
          Use this code to verify your sign-in to <b>${escapeHtml(tenantName)}</b>:
        </p>
        <p style="font-size:32px;letter-spacing:8px;font-weight:bold;color:${meta.accent};margin:16px 0;text-align:center;">
          ${escapeHtml(code)}
        </p>
        <p style="margin:0;font-size:13px;color:#6b7280;">
          The code expires in ${escapeHtml(minutes)} minutes.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `Your verification code expires in ${minutes} minutes.`,
          headline: "Your verification code",
          recipientName,
          bodyHtml: body,
          branding,
        }),
      };
    }

    case "ai_precheck_findings": {
      const count = String(ctx.finding_count ?? 0);
      const subject = `${docTag} AI Pre-Review found ${count} issue${count === "1" ? "" : "s"}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The automatic AI Pre-Review ran when this document entered
          <b>${escapeHtml(ctx.to_stage ?? "review")}</b> and found
          <b>${escapeHtml(count)}</b> item${count === "1" ? "" : "s"} worth a look before you start.
        </p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          ${escapeHtml(String(ctx.error_count ?? 0))} error-level,
          ${escapeHtml(String(ctx.warning_count ?? 0))} warning-level.
          ${ctx.precheck_summary ? escapeHtml(ctx.precheck_summary) : ""}
        </p>
        <p style="margin:12px 0 0 0;padding:10px 14px;background:#f5f3ff;border-left:3px solid ${meta.accent};border-radius:4px;font-size:12px;color:#5b21b6;">
          These are AI-generated suggestions to speed up your review. They are not a compliance
          determination and they do not replace Medical/Legal/Regulatory review.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `AI Pre-Review flagged ${count} item${count === "1" ? "" : "s"} on ${ctx.document_number ?? "a document"}.`,
          headline: `AI Pre-Review found ${count} issue${count === "1" ? "" : "s"}`,
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "bulk_job_completed": {
      const action = ctx.bulk_action ?? "Bulk action";
      const ok = String(ctx.bulk_succeeded ?? 0);
      const bad = String(ctx.bulk_failed ?? 0);
      const total = String(ctx.bulk_total ?? 0);
      const failedJob = ctx.bulk_status === "failed";
      const subject = failedJob
        ? `${action} did not complete — ${ok} of ${total} succeeded`
        : `${action} finished — ${ok} succeeded, ${bad} failed`;
      const failures = ctx.bulk_failures ?? [];
      const failureRows = failures.map((f) => `
          <tr>
            <td style="padding:4px 8px 4px 0;font-size:12px;color:#111827;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;vertical-align:top;">
              ${escapeHtml(f.document_number ?? `#${f.document_id}`)}
            </td>
            <td style="padding:4px 0;font-size:12px;color:#7f1d1d;">${escapeHtml(f.reason)}</td>
          </tr>`).join("");
      const more = ctx.bulk_failures_more && ctx.bulk_failures_more > 0
        ? `<tr><td colspan="2" style="padding:6px 0 0 0;font-size:12px;color:#6b7280;">…and ${escapeHtml(String(ctx.bulk_failures_more))} more — see the full list in the app.</td></tr>`
        : "";
      const body = `
        <p style="margin:0 0 12px 0;">
          Your bulk action <b>${escapeHtml(action)}</b> on <b>${escapeHtml(total)}</b>
          document${total === "1" ? "" : "s"} has ${failedJob ? "<b style=\"color:#dc2626;\">stopped before finishing</b>" : "finished"}.
          <b>${escapeHtml(ok)}</b> succeeded and <b>${escapeHtml(bad)}</b> could not be processed.
        </p>
        ${ctx.bulk_outcome_note ? `<p style="margin:0 0 12px 0;">${escapeHtml(ctx.bulk_outcome_note)}</p>` : ""}
        ${failures.length > 0 ? `
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr><td colspan="2" style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
            Documents that were not processed
          </td></tr>
          ${failureRows}
          ${more}
        </table>` : ""}
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          Every document was processed individually through the same checks as acting on it
          one at a time; documents that failed a check were left unchanged.
        </p>
      `;
      const ctaUrl = ctx.download_url ?? ctx.job_url;
      return {
        subject,
        html: shellHtml({
          accent: failedJob || Number(bad) > 0 ? "#d97706" : meta.accent,
          preheader: `${ok} succeeded, ${bad} failed.`,
          headline: `${action}: ${ok} of ${total} succeeded`,
          recipientName,
          bodyHtml: body,
          ctaLabel: ctx.download_url ? "Download export" : "View results",
          ctaUrl,
          branding,
        }),
      };
    }

    case "bulk_documents_digest": {
      const action = ctx.bulk_action ?? "A bulk action";
      const count = String(ctx.digest_count ?? 0);
      const subject = `${action} by ${ctx.actor_name ?? "a colleague"} — ${count} of your document${count === "1" ? "" : "s"}`;
      const rows = (ctx.digest_items ?? []).map((d) => `
          <tr>
            <td style="padding:4px 8px 4px 0;font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;vertical-align:top;">
              <a href="${escapeHtml(d.url)}" style="color:#0369a1;">${escapeHtml(d.document_number)}</a>
            </td>
            <td style="padding:4px 0;font-size:12px;color:#111827;">${escapeHtml(d.title)}${d.detail ? ` <span style="color:#6b7280;">— ${escapeHtml(d.detail)}</span>` : ""}</td>
          </tr>`).join("");
      const more = ctx.digest_more && ctx.digest_more > 0
        ? `<tr><td colspan="2" style="padding:6px 0 0 0;font-size:12px;color:#6b7280;">…and ${escapeHtml(String(ctx.digest_more))} more.</td></tr>`
        : "";
      const body = `
        <p style="margin:0 0 12px 0;">
          <b>${escapeHtml(ctx.actor_name ?? "A colleague")}</b> ran <b>${escapeHtml(action)}</b>
          on a selection of documents: ${escapeHtml(ctx.digest_summary ?? `${count} of your documents changed`)}.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;">
          ${rows}
          ${more}
        </table>
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          You get one summary per bulk action instead of one message per document.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: ctx.digest_summary ?? `${count} of your documents changed.`,
          headline: `${action}: ${count} document${count === "1" ? "" : "s"}`,
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open in Sciagen",
          ctaUrl: ctx.digest_url,
          branding,
        }),
      };
    }

    case "scheduled_publish_failed": {
      const subject = `${docTag} Scheduled publication did NOT go out`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The publication to <b>${escapeHtml(ctx.channel_name ?? "a channel")}</b> scheduled for
          <b>${escapeHtml(ctx.scheduled_at ?? "its booked time")}</b> was
          <b style="color:#dc2626;">not published</b>. The compliance checks are re-run at the
          scheduled moment, and something has changed since it was booked.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Why it was blocked
            </td>
          </tr>
          <tr>
            <td style="font-size:13px;color:#7f1d1d;">
              ${escapeHtml(ctx.failure_reason ?? "The compliance gate reported a blocker.")}
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          Nothing has gone out. Resolve the issue above and publish again — the scheduled
          publication will not retry on its own.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#dc2626",
          preheader: `${ctx.document_number ?? "A scheduled publication"} was blocked and did not go out.`,
          headline: "Scheduled publication blocked",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "publication_expiring": {
      const days = String(ctx.days_remaining ?? 0);
      const subject = `${docTag} Published material expires in ${days} days`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          Material that is <b>live in market</b> will expire on
          <b>${escapeHtml(ctx.expires_at ?? "its approval date")}</b> — in <b>${escapeHtml(days)}</b>
          day${days === "1" ? "" : "s"}. When it does, it is unpublished automatically and must not
          be distributed further.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;">
          <tr>
            <td style="font-size:13px;color:#92400e;">
              Channels: ${escapeHtml(ctx.publication_channels ?? "—")}<br/>
              Approval code: <b>${escapeHtml(ctx.approval_code ?? "—")}</b><br/>
              Expires: <b>${escapeHtml(ctx.expires_at ?? "—")}</b>
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          If this material is still needed, start its re-approval now — or, where the approval
          itself runs longer, extend the publication from the document's Publications tab.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#d97706",
          preheader: `${ctx.document_number ?? "Published material"} expires in ${days} days.`,
          headline: "Publication expiring",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "publication_unpublished": {
      const subject = `${docTag} Expired — automatically unpublished`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The approval for this material expired on
          <b>${escapeHtml(ctx.expires_at ?? "its expiry date")}</b>, so it has been
          <b style="color:#dc2626;">automatically unpublished</b> from every channel it was live on.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr>
            <td style="font-size:13px;color:#7f1d1d;">
              Channels affected: ${escapeHtml(ctx.publication_channels ?? "—")}<br/>
              Publications unpublished: ${escapeHtml(String(ctx.publication_count ?? 0))}
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:13px;color:#7f1d1d;">
          <b>Regulatory reminder:</b> anything already in the field is now expired material.
          Distribution must cease, and printed copies should be withdrawn.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#dc2626",
          preheader: `${ctx.document_number ?? "Published material"} expired and was unpublished.`,
          headline: "Automatically unpublished",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "content_recalled": {
      const subject = `URGENT — ${docTag} RECALLED, stop distribution immediately`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          The material below has been <b style="color:#b91c1c;">RECALLED</b>. Stop using it and
          stop distributing it immediately. Destroy or return any printed copies in your possession.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#991b1b;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Recall
            </td>
          </tr>
          <tr>
            <td style="font-size:13px;color:#7f1d1d;">
              Approval code: <b>${escapeHtml(ctx.approval_code ?? "—")}</b><br/>
              Urgency: <b>${escapeHtml(ctx.recall_urgency ?? "immediate")}</b><br/>
              Channels affected: ${escapeHtml(ctx.channels_affected ?? "all")}<br/>
              Reason: ${escapeHtml(ctx.recall_reason ?? "not stated")}
            </td>
          </tr>
        </table>
        ${ctx.replacement_url
          ? `<p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
               A replacement has been approved:
               <a href="${escapeHtml(ctx.replacement_url)}" style="color:#0369a1;">${escapeHtml(ctx.replacement_document_number ?? "open the replacement")}</a>.
             </p>`
          : ""}
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#fef2f2;border-left:3px solid #b91c1c;border-radius:4px;font-size:13px;color:#7f1d1d;">
          <b>Regulatory reminder:</b> continued distribution of recalled promotional material may
          constitute a compliance violation. If you have already shared this material externally,
          tell your Medical Affairs and Regulatory teams today.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: "#b91c1c",
          preheader: `${ctx.document_number ?? "Material"} has been recalled — stop distribution now.`,
          headline: "Content recalled",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "document_published": {
      const subject = `${docTag} Published to ${ctx.channel_name ?? "a channel"}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          This approved document has been <b>published</b> to
          <b>${escapeHtml(ctx.channel_name ?? "a distribution channel")}</b>
          under approval code <b>${escapeHtml(ctx.approval_code ?? "—")}</b>.
        </p>
        ${docCardHtml(ctx)}
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"
          style="margin:14px 0 4px 0;padding:14px 16px;background:#f0f9ff;border:1px solid #bae6fd;border-radius:6px;">
          <tr>
            <td style="font-size:11px;color:#075985;letter-spacing:1px;text-transform:uppercase;font-weight:600;padding-bottom:6px;">
              Publication
            </td>
          </tr>
          <tr>
            <td style="font-size:13px;color:#0c4a6e;">
              Channel: <b>${escapeHtml(ctx.channel_name ?? "—")}</b><br/>
              Format: ${escapeHtml(ctx.published_format ?? "—")}<br/>
              Markets: ${escapeHtml(ctx.target_countries ?? "not specified")}<br/>
              Recipients: ${escapeHtml(String(ctx.recipient_count ?? 0))}<br/>
              Published: ${escapeHtml(ctx.published_at ?? "just now")}
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;padding:10px 14px;background:#f0f9ff;border-left:3px solid ${meta.accent};border-radius:4px;font-size:13px;color:#075985;">
          This material is now in market. It will be automatically unpublished when its approval
          expires${ctx.expiry_date ? ` on ${escapeHtml(ctx.expiry_date)}` : ""}, and can be recalled at any time from the
          document's Publications tab.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `${ctx.document_number ?? "A document"} is now live on ${ctx.channel_name ?? "a channel"}.`,
          headline: "Published",
          recipientName,
          bodyHtml: body,
          ctaLabel: "Open Document",
          ctaUrl: ctx.document_url,
          branding,
        }),
      };
    }

    case "binder_document_filed":
    case "binder_document_removed":
    case "binder_document_moved": {
      const actor = ctx.actor_name ?? "A colleague";
      const title = ctx.document_title ?? ctx.document_number ?? "your document";
      const copy = event === "binder_document_filed"
        ? { headline: "Document filed into binder", verb: `was filed into <b>${escapeHtml(ctx.binder_name ?? "a binder")}</b>` }
        : event === "binder_document_removed"
          ? { headline: "Document removed from binder", verb: `was removed from <b>${escapeHtml(ctx.binder_name ?? "a binder")}</b>` }
          : {
              headline: "Document moved between binders",
              verb: `was moved from <b>${escapeHtml(ctx.from_binder_name ?? "a binder")}</b> to <b>${escapeHtml(ctx.binder_name ?? "a binder")}</b>`,
            };
      const subject = `${docTag} ${copy.headline}`.trim();
      const body = `
        <p style="margin:0 0 12px 0;">
          Your document <b>${escapeHtml(title)}</b> ${copy.verb} by <b>${escapeHtml(actor)}</b>.
        </p>
        ${docCardHtml(ctx)}
        <p style="margin:14px 0 0 0;font-size:13px;color:#374151;">
          Filing is a label on the document: its content, versions and workflow are unchanged.
        </p>
      `;
      return {
        subject,
        html: shellHtml({
          accent: meta.accent,
          preheader: `${stripHtml(`${title} ${copy.verb}`)} by ${actor}.`,
          headline: copy.headline,
          recipientName,
          bodyHtml: body,
          ctaLabel: ctx.binder_url ? "Open Binder" : "Open Document",
          ctaUrl: ctx.binder_url ?? ctx.document_url,
          branding,
        }),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Preview rendering (admin editor — never writes outbox/email_log/SMTP)
// ---------------------------------------------------------------------------

export interface PreviewTemplateInput {
  subjectTemplate: string;
  bodyHtmlTemplate: string;
  headlineTemplate?: string | null;
  preheaderTemplate?: string | null;
  ctaLabel?: string | null;
}

/**
 * Render an email for the admin live preview against a caller-supplied
 * sample context. When `draft` is given, it is rendered as an override
 * (wrapped by shellHtml); otherwise the built-in default for the event is
 * rendered. Pure render — no outbox write, no email_log row, no SMTP.
 */
export async function renderEmailForPreview(opts: {
  tenantId: number;
  event: EventType;
  ctx: NotificationContext;
  recipientName: string;
  draft?: PreviewTemplateInput | null;
}): Promise<{ subject: string; html: string; unknownTokens: string[] }> {
  const branding = await resolveBranding(opts.tenantId);
  const recipient: RecipientRow = { id: 0, name: opts.recipientName, email: "preview@example.invalid" };
  if (opts.draft) {
    const row: EmailTemplateRow = {
      id: 0,
      event_type: opts.event,
      enabled: 1,
      subject_template: opts.draft.subjectTemplate,
      body_html_template: opts.draft.bodyHtmlTemplate,
      headline_template: opts.draft.headlineTemplate ?? null,
      preheader_template: opts.draft.preheaderTemplate ?? null,
      cta_label: opts.draft.ctaLabel ?? null,
      updated_by: null,
      updated_at: "",
      is_custom: 0,
      label: null,
    };
    const r = renderOverride(opts.event, row, opts.recipientName, opts.ctx, branding);
    return { subject: stripHtml(r.subject), html: r.html, unknownTokens: r.unknownTokens };
  }
  const r = await renderTemplate(opts.event, recipient, opts.ctx, branding);
  return { subject: r.subject, html: r.html, unknownTokens: [] };
}

/**
 * Render a built-in auth event (currently MFA OTP) using the tenant override
 * when one exists, otherwise the catalog default. Used by login/enrolment
 * sends so Email Templates edits apply to the live message.
 */
export async function renderAuthEventEmail(opts: {
  tenantId: number;
  event: EventType;
  recipientEmail: string;
  recipientName?: string;
  ctx: NotificationContext;
}): Promise<{ subject: string; html: string }> {
  const branding = await resolveBranding(opts.tenantId);
  const tdb = getTenantDb(rawDb, opts.tenantId);
  const recipient: RecipientRow = {
    id: 0,
    name: opts.recipientName ?? null,
    email: opts.recipientEmail,
  };
  return renderTemplate(opts.event, recipient, opts.ctx, branding, tdb);
}

/**
 * Locally render a custom template for preview (never sends). Uses shellHtml
 * with sample token values so the admin can see the email layout without SES.
 */
export async function previewCustomTemplate(opts: {
  tenantId: number;
  subjectTemplate: string;
  bodyHtmlTemplate: string;
  headlineTemplate?: string | null;
  preheaderTemplate?: string | null;
  tokenValues: Record<string, string>;
  recipientName: string;
}): Promise<{ subject: string; html: string; missingTokens: string[] }> {
  const branding = await resolveBranding(opts.tenantId);
  const missing = new Set<string>();

  const sub = (tpl: string): string => {
    const r = substituteValues(tpl, opts.tokenValues, opts.recipientName);
    for (const t of r.unknownTokens) missing.add(t);
    return r.text;
  };

  const subject = stripHtml(sub(opts.subjectTemplate)).trim();
  const bodyHtml = sub(opts.bodyHtmlTemplate);
  const headline = opts.headlineTemplate ? stripHtml(sub(opts.headlineTemplate)) : subject;
  const preheader = opts.preheaderTemplate ? stripHtml(sub(opts.preheaderTemplate)) : subject;

  return {
    subject,
    missingTokens: [...missing],
    html: shellHtml({
      accent: "#030460",
      preheader,
      headline,
      recipientName: opts.recipientName,
      bodyHtml,
      ctaLabel: undefined,
      ctaUrl: undefined,
      branding,
    }),
  };
}

// ---------------------------------------------------------------------------
// Recipient helpers (exported — call sites resolve recipients before send)
// ---------------------------------------------------------------------------

export async function usersInRole(tdb: TenantDb, roleId: number | null): Promise<RecipientRow[]> {
  if (!roleId) return [];
  return tdb.all<RecipientRow>(
    `SELECT u.id, u.name, u.email
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
      WHERE ur.role_id = ? AND u.status = 'active'`,
    [roleId],
  );
}

export async function userById(tdb: TenantDb, userId: number | null): Promise<RecipientRow | null> {
  if (!userId) return null;
  return (await tdb.get<RecipientRow>(
    "SELECT id, name, email FROM users WHERE id = ?",
    [userId],
  )) ?? null;
}

export function dedupeRecipientIds(ids: Array<number | null | undefined>): number[] {
  const set = new Set<number>();
  for (const id of ids) if (typeof id === "number" && id > 0) set.add(id);
  return [...set];
}

export interface StageTransitionNotice {
  doc: { id: number; document_number: string; title: string; created_by: number | null; assigned_user_id: number | null };
  event: Extract<EventType, "stage_transition_forward" | "stage_transition_sendback">;
  recipientIds: number[];
  context: NotificationContext;
  toStageName: string;
}

/**
 * Who hears about a stage transition, and what they are told — the rule the
 * single-document transition route has always applied, shared so the bulk
 * transition digest (tracker M7) uses exactly the same one:
 *   - forward: the document's assignee if it has one, else every holder of
 *     the new stage's owner role;
 *   - send-back: the new stage's role-holders plus the creator, minus the
 *     person who acted.
 * Null when nothing should be announced: a parallel-review decision that did
 * not move the document, or rows that have since disappeared. On a parallel
 * consolidation the transition that actually ran is read back off the
 * document_transitions row (a rejection replays the rejecting reviewer's own
 * send-back edge), so the notice describes the real move.
 */
export async function resolveStageTransitionNotice(
  tdb: TenantDb,
  input: {
    documentId: number;
    transitionId: number;
    documentTransitionId: number;
    parallel?: { status: string } | null;
    actorId: number;
    comment?: unknown;
  },
): Promise<StageTransitionNotice | null> {
  if (input.parallel?.status === "partial") return null;
  const effectiveTransitionId = input.parallel
    ? (await tdb.get<{ transition_id: number }>(
        "SELECT transition_id FROM document_transitions WHERE id = ?",
        [input.documentTransitionId],
      ))?.transition_id ?? input.transitionId
    : input.transitionId;
  const transition = await tdb.get<{
    id: number; from_stage_id: number; to_stage_id: number; action_type: string;
  }>("SELECT id, from_stage_id, to_stage_id, action_type FROM transitions WHERE id = ?", [effectiveTransitionId]);
  if (!transition) return null;
  const doc = await tdb.get<StageTransitionNotice["doc"]>(
    "SELECT id, document_number, title, created_by, assigned_user_id FROM documents WHERE id = ?", [input.documentId]);
  if (!doc) return null;
  const fromStage = await tdb.get<{ name: string; owner_role_id: number | null }>(
    "SELECT name, owner_role_id FROM stages WHERE id = ?", [transition.from_stage_id]);
  const toStage = await tdb.get<{ name: string; owner_role_id: number | null }>(
    "SELECT name, owner_role_id FROM stages WHERE id = ?", [transition.to_stage_id]);
  if (!fromStage || !toStage) return null;
  const actor = await userById(tdb, input.actorId);

  const context: NotificationContext = {
    document_number: doc.document_number,
    document_title: doc.title,
    from_stage: fromStage.name,
    to_stage: toStage.name,
    current_stage: toStage.name,
    actor_name: actor?.name ?? actor?.email ?? "A reviewer",
    comment: typeof input.comment === "string" && input.comment.trim() ? input.comment.trim() : undefined,
    document_url: buildDocumentUrl(doc.id),
  };

  const isSendBack = transition.action_type === "send_back";
  const toStageRecipients = await usersInRole(tdb, toStage.owner_role_id);
  const recipientIds = isSendBack
    ? dedupeRecipientIds([
        ...toStageRecipients.map((u) => u.id),
        doc.created_by ?? null,
      ]).filter((uid) => uid !== input.actorId)
    : doc.assigned_user_id
      ? [doc.assigned_user_id]
      : toStageRecipients.map((u) => u.id);
  return {
    doc,
    event: isSendBack ? "stage_transition_sendback" : "stage_transition_forward",
    recipientIds,
    context,
    toStageName: toStage.name,
  };
}

/**
 * The webhook half of sendNotification only — for a per-document event whose
 * human notice was folded into a bulk digest (services/notificationDigest.ts).
 * External subscribers to e.g. `binder_document_filed` still hear about every
 * document; only the inbox and the bell are spared the storm.
 */
export function dispatchNotificationWebhook(input: Omit<SendNotificationInput, "recipient_user_ids">): void {
  void dispatchWebhookEvent({
    tenantId: input.tenant_id,
    eventType: input.event_type,
    documentId: input.document_id ?? null,
    context: input.context as unknown as Record<string, unknown>,
    tdb: getTenantDb(rawDb, input.tenant_id),
  });
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

function safeFilenamePart(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
}

export async function sendNotification(input: SendNotificationInput): Promise<void> {
  const { tenant_id, event_type, document_id, recipient_user_ids, context } = input;
  const tdb = getTenantDb(rawDb, tenant_id);

  // -------------------------------------------------------------------------
  // Roadmap #16 — outbound webhook fan-out.
  //
  // Hooked in HERE, at the one function every notification call site already
  // goes through (~23 of them across services/ and routes/), rather than at
  // each of those call sites. Every existing trigger — stage transitions,
  // approvals, SLA breaches, expiry, delegations, download requests, AI
  // pre-review — gets webhook delivery for free, and so does the next one
  // somebody adds. See services/webhooks.ts.
  //
  // Placed BEFORE the recipient guard below on purpose. Those guards ask
  // "is there a human in this tenant who wants an email about this?" — opted
  // out, deactivated, no address. An external system subscribed to
  // `approval_issued` cares that the approval happened, and none of those
  // answers change that. So the internal-email early-returns must not become
  // an accidental filter on the external feed.
  //
  // `void` matches the `void writeAudit(...)` / `void logActivity(...)`
  // convention throughout this codebase: fire-and-forget, detached from the
  // caller. dispatchWebhookEvent never rejects (it swallows and logs), so this
  // cannot become an unhandled rejection.
  // -------------------------------------------------------------------------
  void dispatchWebhookEvent({
    tenantId: tenant_id,
    eventType: event_type,
    documentId: document_id ?? null,
    context: context as unknown as Record<string, unknown>,
    tdb,
  });

  // -------------------------------------------------------------------------
  // Roadmap #17 — Web Push fan-out, alongside the webhook one above.
  //
  // The SAME hook point, on purpose. This is a third CONSUMER of one dispatch
  // point, not a third dispatch path: email, webhooks and push all answer the
  // same question ("this event happened, tell the people and systems that care")
  // and all three should stay in step forever, including for events added
  // later. A separate push trigger elsewhere would be one more place to forget.
  //
  // Unlike the webhook fan-out this one IS scoped to the recipients, because a
  // push notification goes to a PERSON's device — the audience is exactly the
  // set of users this notification is for. It deliberately does not consult
  // `email_notifications_enabled`: that toggle is about the inbox, and someone
  // who muted email precisely so they could rely on the phone should not be
  // silenced on both. Push has its own opt-in — the browser permission prompt,
  // and the subscription row it produces. No subscription, no push.
  //
  // No-ops entirely when VAPID keys are unconfigured (services/pushNotifications.ts).
  // -------------------------------------------------------------------------
  void dispatchPushForEvent({
    tenantId: tenant_id,
    eventType: event_type,
    documentId: document_id ?? null,
    recipientUserIds: recipient_user_ids,
    context: context as unknown as Record<string, unknown>,
    tdb,
  });

  if (recipient_user_ids.length === 0) return;

  // Resolve recipients (filter inactive, missing email, opted-out via the
  // Step 22 profile toggle email_notifications_enabled). The COALESCE picks
  // display_name when the user set one in their profile, falling back to the
  // canonical users.name — that's what gets snapshotted into email_log so
  // History always shows the From-name as it was at send time.
  const placeholders = recipient_user_ids.map(() => "?").join(",");
  const recipients = await tdb.all<RecipientRow>(
    `SELECT id,
            COALESCE(NULLIF(TRIM(display_name), ''), name) AS name,
            email
       FROM users
      WHERE id IN (${placeholders})
        AND status = 'active'
        AND email IS NOT NULL AND email != ''
        AND email_notifications_enabled = 1`,
    recipient_user_ids,
  );
  if (recipients.length === 0) return;

  let outboxDir: string;
  try {
    outboxDir = ensureOutboxDir(tenant_id);
  } catch (e) {
    logger.error({ err: (e as Error).message, tenant_id }, "notifications: failed to ensure outbox dir");
    return;
  }

  const ts = new Date();
  const tsLabel = ts.toISOString().replace(/[:.]/g, "-");
  const contextJson = JSON.stringify(context);
  // Step 16: resolve tenant branding once per send batch.
  const branding = await resolveBranding(tenant_id);
  // Resolve email transport once per batch (tenant DB + env fallback).
  const emailTransport = await resolveEmailTransport(tdb);

  for (const r of recipients) {
    let subject = "";
    let html = "";
    let outboxFilePath: string | null = null;
    let status: "sent" | "failed" = "sent";
    let error: string | null = null;

    try {
      const rendered = await renderTemplate(event_type, r, context, branding, tdb);
      subject = rendered.subject;
      html = rendered.html;
      const filename = `${tsLabel}_${event_type}_${document_id ?? "x"}_${safeFilenamePart(r.email)}.html`;
      const filePath = path.join(outboxDir, filename);
      fs.writeFileSync(filePath, html, "utf8");
      outboxFilePath = path.relative(path.resolve(__dirname, ".."), filePath);
    } catch (e) {
      status = "failed";
      error = (e as Error).message;
      logger.error({ err: error, event_type, recipient: r.email }, "notifications: render/write failed");
    }

    // Email send — only if file-drop succeeded. Transport is resolved per-tenant
    // (SES / SMTP / env-SMTP). Failure downgrades status but file-drop is preserved.
    if (status === "sent" && emailTransport.mode !== "filedrop-only") {
      const fromName = resolveMailFromName({
        tenantDisplayName: branding.tenantDisplayName,
      });
      const result = await emailTransport.sendHtml({
        to: `"${r.name || r.email}" <${r.email}>`,
        subject,
        html,
        fromName,
      });
      if (!result.sent) {
        status = "failed";
        error = result.error ?? "send_failed";
        logger.error(
          { err: error, event_type, recipient: r.email, mode: emailTransport.mode },
          "notifications: email send failed (file-drop still written)",
        );
      }
    }

    try {
      // tenantDb auto-injects tenant_id column + value into INSERTs.
      await tdb.run(
        `INSERT INTO email_log
           (event_type, document_id, recipient_user_id,
            recipient_name_snapshot, recipient_email_snapshot,
            subject, body_html, outbox_file_path, context_json, status, error, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event_type, document_id ?? null, r.id,
          r.name ?? r.email, r.email,
          subject, html, outboxFilePath, contextJson, status, error,
          ts.toISOString(),
        ],
      );
    } catch (e) {
      logger.error({ err: (e as Error).message, recipient: r.email }, "notifications: email_log insert failed");
    }
  }
}

// ---------------------------------------------------------------------------
// Mandatory email: an email the recipient cannot switch off
// ---------------------------------------------------------------------------

export interface MandatoryEmailInput {
  tenant_id: number;
  /** Logged as email_log.event_type. */
  eventKey: string;
  recipient_user_ids: number[];
  subject: string;
  headline: string;
  /** Trusted HTML (the caller escapes every value it puts in). */
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
}

/**
 * Send one email to each recipient through the tenant's own email configuration, with the same shell, outbox file
 * and email_log row as every other notification. Unlike sendNotification it does NOT honour the user's
 * "email notifications" switch: it is for a message the user must receive (an MLR review step waiting for them).
 * A user who is inactive or has no address is skipped. Never throws; the delivery of each email (sent or failed,
 * and why) is written to email_log, and a failed email leaves the caller's in-app notification untouched.
 */
export async function sendMandatoryEmail(input: MandatoryEmailInput): Promise<{ sent: number; failed: number; skipped: number }> {
  const { tenant_id, eventKey } = input;
  const result = { sent: 0, failed: 0, skipped: 0 };
  const ids = dedupeRecipientIds(input.recipient_user_ids);
  if (ids.length === 0) return result;
  try {
    const tdb = getTenantDb(rawDb, tenant_id);
    const recipients = await tdb.all<RecipientRow>(
      `SELECT id, COALESCE(NULLIF(TRIM(display_name), ''), name) AS name, email
         FROM users
        WHERE id IN (${ids.map(() => "?").join(",")})
          AND status = 'active' AND email IS NOT NULL AND email != ''`,
      ids,
    );
    result.skipped = ids.length - recipients.length;
    if (recipients.length === 0) return result;

    const branding = await resolveBranding(tenant_id);
    const transport = await resolveEmailTransport(tdb);
    const ts = new Date();
    const tsLabel = ts.toISOString().replace(/[:.]/g, "-");
    const subject = cleanSubject(input.subject);
    for (const r of recipients) {
      let html = "";
      let outboxFilePath: string | null = null;
      let status: "sent" | "failed" = "sent";
      let error: string | null = null;
      try {
        html = shellHtml({
          accent: "#030460",
          preheader: subject,
          headline: input.headline,
          recipientName: r.name || r.email,
          bodyHtml: input.bodyHtml,
          ctaLabel: input.ctaLabel,
          ctaUrl: input.ctaUrl,
          branding,
        });
        const filePath = path.join(ensureOutboxDir(tenant_id), `${tsLabel}_${eventKey}_${safeFilenamePart(r.email)}.html`);
        fs.writeFileSync(filePath, html, "utf8");
        outboxFilePath = path.relative(path.resolve(__dirname, ".."), filePath);
      } catch (e) {
        status = "failed";
        error = (e as Error).message;
      }
      if (status === "sent" && transport.mode !== "filedrop-only") {
        try {
          const sent = await transport.sendHtml({
            to: `"${r.name || r.email}" <${r.email}>`,
            subject,
            html,
            fromName: resolveMailFromName({ tenantDisplayName: branding.tenantDisplayName }),
          });
          if (!sent.sent) {
            status = "failed";
            error = sent.error ?? "send_failed";
          }
        } catch (e) {
          status = "failed";
          error = (e as Error).message;
        }
      }
      if (status === "failed") logger.error({ err: error, eventKey, recipient: r.email, mode: transport.mode }, "notifications: mandatory email failed (the in-app notification still exists)");
      try {
        await tdb.run(
          `INSERT INTO email_log
             (event_type, document_id, recipient_user_id, recipient_name_snapshot, recipient_email_snapshot,
              subject, body_html, outbox_file_path, context_json, status, error, sent_at)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [eventKey, r.id, r.name ?? r.email, r.email, subject, html, outboxFilePath, JSON.stringify({ mandatory: true }), status, error, ts.toISOString()],
        );
      } catch (e) {
        logger.error({ err: (e as Error).message, recipient: r.email }, "notifications: mandatory email_log insert failed");
      }
      if (status === "sent") result.sent++;
      else result.failed++;
    }
  } catch (e) {
    logger.error({ err: (e as Error).message, eventKey }, "notifications: mandatory email failed");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Custom (admin-created) templates — rendered from admin-supplied token
// values and sent on demand. Same shell/branding/outbox/email_log pipeline.
// ---------------------------------------------------------------------------

export interface CustomTemplateFields {
  eventKey: string;
  label: string | null;
  subjectTemplate: string;
  bodyHtmlTemplate: string;
  headlineTemplate: string | null;
  preheaderTemplate: string | null;
}

export async function renderCustomEmail(opts: {
  tenantId: number;
  fields: CustomTemplateFields;
  tokenValues: Record<string, string>;
  recipientName: string;
}): Promise<{ subject: string; html: string; missingTokens: string[] }> {
  const { fields, tokenValues, recipientName } = opts;
  const branding = await resolveBranding(opts.tenantId);
  const missing = new Set<string>();
  const sub = (tpl: string, escapeHtml = true): string => {
    const r = substituteValues(tpl, tokenValues, recipientName, { escapeHtml });
    for (const t of r.unknownTokens) missing.add(t);
    return r.text;
  };
  const subject = cleanSubject(sub(fields.subjectTemplate, false));
  const bodyHtml = sub(fields.bodyHtmlTemplate, true);
  const headline = fields.headlineTemplate
    ? cleanSubject(sub(fields.headlineTemplate, false))
    : fields.label || subject;
  const preheader = fields.preheaderTemplate ? cleanSubject(sub(fields.preheaderTemplate, false)) : subject;
  return {
    subject,
    missingTokens: [...missing],
    html: shellHtml({
      accent: "#030460",
      preheader,
      headline,
      recipientName,
      bodyHtml,
      // Custom templates have no server-computed destination URL, so no CTA
      // button — links belong in the body HTML (admin-trusted content).
      ctaLabel: undefined,
      ctaUrl: undefined,
      branding,
    }),
  };
}

/**
 * Send a custom template to explicit recipients. Mirrors sendNotification's
 * delivery pipeline (file-drop outbox + optional SMTP + email_log row) but
 * renders from admin-supplied token values instead of a system event context.
 * Returns per-recipient results for the admin UI.
 */
export async function sendCustomTemplate(opts: {
  tenant_id: number;
  fields: CustomTemplateFields;
  recipient_user_ids: number[];
  tokenValues: Record<string, string>;
}): Promise<{ sent: number; failed: number; skipped: number; missingTokens: string[] }> {
  const { tenant_id, fields, recipient_user_ids, tokenValues } = opts;
  if (recipient_user_ids.length === 0) return { sent: 0, failed: 0, skipped: 0, missingTokens: [] };

  const tdb = getTenantDb(rawDb, tenant_id);
  const placeholders = recipient_user_ids.map(() => "?").join(",");
  const recipients = await tdb.all<RecipientRow>(
    `SELECT id,
            COALESCE(NULLIF(TRIM(display_name), ''), name) AS name,
            email
       FROM users
      WHERE id IN (${placeholders})
        AND status = 'active'
        AND email IS NOT NULL AND email != ''
        AND email_notifications_enabled = 1`,
    recipient_user_ids,
  );
  const skipped = recipient_user_ids.length - recipients.length;
  if (recipients.length === 0) return { sent: 0, failed: 0, skipped, missingTokens: [] };

  const outboxDir = ensureOutboxDir(tenant_id);
  const ts = new Date();
  const tsLabel = ts.toISOString().replace(/[:.]/g, "-");
  const contextJson = JSON.stringify({ custom: true, tokenValues });
  const branding = await resolveBranding(tenant_id);
  const emailTransport = await resolveEmailTransport(tdb);
  const allMissing = new Set<string>();
  let sentCount = 0;
  let failedCount = 0;

  for (const r of recipients) {
    let subject = "";
    let html = "";
    let outboxFilePath: string | null = null;
    let status: "sent" | "failed" = "sent";
    let error: string | null = null;

    try {
      const rendered = await renderCustomEmail({
        tenantId: tenant_id,
        fields,
        tokenValues,
        recipientName: r.name || r.email,
      });
      subject = rendered.subject;
      html = rendered.html;
      for (const t of rendered.missingTokens) allMissing.add(t);
      const filename = `${tsLabel}_${fields.eventKey}_custom_${safeFilenamePart(r.email)}.html`;
      const filePath = path.join(outboxDir, filename);
      fs.writeFileSync(filePath, html, "utf8");
      outboxFilePath = path.relative(path.resolve(__dirname, ".."), filePath);
    } catch (e) {
      status = "failed";
      error = (e as Error).message;
      logger.error({ err: error, event: fields.eventKey, recipient: r.email }, "notifications: custom render/write failed");
    }

    if (status === "sent" && emailTransport.mode !== "filedrop-only") {
      const fromName = resolveMailFromName({
        tenantDisplayName: branding.tenantDisplayName,
      });
      const result = await emailTransport.sendHtml({
        to: `"${r.name || r.email}" <${r.email}>`,
        subject,
        html,
        fromName,
      });
      if (!result.sent) {
        status = "failed";
        error = result.error ?? "send_failed";
        logger.error({ err: error, event: fields.eventKey, recipient: r.email, mode: emailTransport.mode }, "notifications: custom email send failed (file-drop still written)");
      }
    }

    try {
      await tdb.run(
        `INSERT INTO email_log
           (event_type, document_id, recipient_user_id,
            recipient_name_snapshot, recipient_email_snapshot,
            subject, body_html, outbox_file_path, context_json, status, error, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fields.eventKey, null, r.id,
          r.name ?? r.email, r.email,
          subject, html, outboxFilePath, contextJson, status, error,
          ts.toISOString(),
        ],
      );
    } catch (e) {
      logger.error({ err: (e as Error).message, recipient: r.email }, "notifications: custom email_log insert failed");
    }

    if (status === "sent") sentCount++;
    else failedCount++;
  }

  return { sent: sentCount, failed: failedCount, skipped, missingTokens: [...allMissing] };
}

// ---------------------------------------------------------------------------
// Raw email helper — one-off sends outside the templated event pipeline
// (e.g. support requests, auth OTP/reset). Uses per-tenant transport when
// a TenantDb is supplied; falls back to env SMTP otherwise.
// ---------------------------------------------------------------------------

export async function sendRawEmail(opts: {
  to: string;
  subject: string;
  html: string;
  fromName?: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  /** Pass the tenant's TenantDb to use the tenant's configured provider. */
  tdb?: TenantDb;
  /** Alternative to tdb — builds a TenantDb from tenant id. */
  tenantId?: number;
  /** Optional label for logs (auth OTP/reset, support_requests, …). */
  eventKey?: string;
}): Promise<{ sent: boolean; error?: string }> {
  const tdb =
    opts.tdb ??
    (typeof opts.tenantId === "number" && opts.tenantId > 0
      ? getTenantDb(rawDb, opts.tenantId)
      : getTenantDb(rawDb, -1));
  const transport = await resolveEmailTransport(tdb);
  if (transport.mode === "filedrop-only") {
    return { sent: false, error: "smtp_not_configured" };
  }

  const result = await transport.sendHtml({
    to: opts.to,
    subject: opts.subject,
    html: opts.html,
    fromName: resolveMailFromName({ override: opts.fromName }),
    attachments: opts.attachments,
  });
  if (!result.sent && opts.eventKey) {
    logger.error(
      { err: result.error, eventKey: opts.eventKey, to: opts.to, mode: transport.mode },
      "sendRawEmail failed",
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// App URL helper — points the CTA at the running web artifact.
// ---------------------------------------------------------------------------

export function appOrigin(): string {
  const fromEnv = config.replitDomains?.split(",")[0]?.trim();
  if (fromEnv) return `${fromEnv}`;
  return "https://sciagen.example";
}

export function buildDocumentUrl(documentId: number): string {
  return `${appOrigin()}/app/documents/${documentId}`;
}

// ---------------------------------------------------------------------------
// In-App Notification Center (Task #14)
// ---------------------------------------------------------------------------
//
// Notification preference keys stored in users.notification_prefs_json.
// NULL or missing key = opted-in (default all on).
// Set value to false to opt out of that category.
//
// Categories:
//   workflow           — stage transitions, approvals, workflow restarts
//   download_requests  — source document access request events
//   document_expiry    — expiry countdown / expired alerts
//   sla_breach         — SLA breach warnings
//   delegation         — delegation assigned / cancelled
//   translation        — source document updated after a translation was made

export type InAppNotificationType =
  | "workflow"
  | "download_requests"
  | "document_expiry"
  | "sla_breach"
  | "delegation"
  | "translation"
  // Bulk document jobs (migration 106) — results of the user's own bulk actions.
  | "bulk_jobs"
  // Someone else filed, unfiled or moved one of the user's documents by hand.
  | "binders"
  // MLR review of an Approved Email template (a step became pending, was sent back, was decided). Mandatory: the
  // user cannot switch it off, because a review that nobody hears about stops the route.
  | "crm_email_review"
  | "system";

/** In-app notification types a user's preferences can never silence. */
const MANDATORY_IN_APP_TYPES: ReadonlySet<InAppNotificationType> = new Set<InAppNotificationType>(["crm_email_review"]);

/**
 * Insert a single in-app notification for the given user.
 *
 * Best-effort: failures are logged but never thrown — callers must NOT
 * await this inside a transaction or let it gate a response.
 *
 * The user's `notification_prefs_json` is checked before inserting.
 * If the user has opted-out of the given `type` the call is a no-op.
 */
export async function createNotification(
  tdb: TenantDb,
  userId: number,
  type: InAppNotificationType,
  message: string,
  docId?: number | null,
  /** Optional in-app deep link (migration 106), e.g. a bulk job's results. */
  linkUrl?: string | null,
): Promise<void> {
  try {
    // A tenant with the CRM function switched off hears nothing about it.
    if (type === "crm_email_review") {
      const fn = linkUrl === "/app/distribution" ? "distribution" : "email_template";
      if (!crmFunctionsForTenant(await getCrmOAuthSettings(tdb))[fn]) return;
    }
    // Check preference opt-out (NULL prefs = all on). A mandatory type is never opted out.
    const prefRow = MANDATORY_IN_APP_TYPES.has(type)
      ? undefined
      : await tdb.get<{ notification_prefs_json: string | null }>(
          "SELECT notification_prefs_json FROM users WHERE id = ?",
          [userId],
        );
    if (prefRow?.notification_prefs_json) {
      try {
        const prefs = JSON.parse(prefRow.notification_prefs_json) as Record<string, boolean>;
        if (prefs[type] === false) return;
      } catch {
        // Malformed JSON — treat as all-on.
      }
    }

    await tdb.run(
      `INSERT INTO in_app_notifications (user_id, type, message, doc_id, link_url)
       VALUES (?, ?, ?, ?, ?)`,
      [userId, type, message, docId ?? null, linkUrl ?? null],
    );
  } catch (err) {
    logger.error(
      { err: (err as Error).message, userId, type },
      "createNotification: insert failed",
    );
  }
}