// ---------------------------------------------------------------------------
// Configurable email templates — token system, per-event allowlists, sample
// contexts for preview, and tokenized default starting points for the editor.
//
// This module is runtime-dependency-free of notifications.ts (only type
// imports) so notifications.ts can import from it without a cycle.
// ---------------------------------------------------------------------------

import type { EventType, NotificationContext } from "./notifications.js";
import type { TenantDb } from "../db/pg/tenantDb.js";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface TokenDef {
  token: string;
  label: string;
  example: string;
}

// Tokens shared by every event.
const COMMON: TokenDef[] = [
  { token: "recipient_name", label: "Recipient name", example: "Dr. Anjali Deshpande" },
];

const DOC: TokenDef[] = [
  { token: "document_number", label: "Document number", example: "HET-2026-0001" },
  { token: "document_title", label: "Document title", example: "Cardiva HCP Leave-Behind" },
  { token: "document_url", label: "Document link (server-set)", example: "https://…/app/documents/1" },
];

const T = (token: string, label: string, example: string): TokenDef => ({ token, label, example });

export const TEMPLATE_TOKENS: Record<EventType, TokenDef[]> = {
  stage_transition_forward: [
    ...COMMON, ...DOC,
    T("from_stage", "Previous stage", "Draft"),
    T("to_stage", "New stage", "Medical Review"),
    T("actor_name", "Acting user", "Rahul Verma"),
    T("comment", "Transition comment", "Please prioritise this review."),
  ],
  stage_transition_sendback: [
    ...COMMON, ...DOC,
    T("from_stage", "Stage sent back from", "Medical Review"),
    T("to_stage", "Stage sent back to", "Draft"),
    T("actor_name", "Acting user", "Rahul Verma"),
    T("comment", "Reviewer comment", "Please correct the dosage table."),
  ],
  approval_issued: [
    ...COMMON, ...DOC,
    T("approval_code", "Approval code", "MED-CAR-HCP-Q2-26-0004"),
    T("approval_issued_at", "Issued at", "2026-07-23"),
    T("expiry_date", "Expiry date", "2027-07-23"),
    T("actor_name", "Approving user", "Dr. Meera Nair"),
    T("actor_role", "Approver role", "Regulatory Approver"),
  ],
  rereview_due: [
    ...COMMON, ...DOC,
    T("due_date", "Re-review due date", "2026-08-01"),
  ],
  pi_updated_rereview: [
    ...COMMON, ...DOC,
    T("pi_label", "PI document", "Cardiva v4.0 IN"),
    T("pi_version", "PI version", "4.0"),
    T("pi_change_type", "Change type", "superseded"),
    T("actor_name", "Changed by", "Dr. Meera Nair"),
    T("reason", "Re-review reason", "The Prescribing Information this document relies on has been superseded by Cardiva v4.0 IN."),
  ],
  claim_withdrawn_cascade: [
    ...COMMON, ...DOC,
    T("claim_text", "Withdrawn claim text", "Demonstrated 24-hour efficacy in adults."),
    T("withdrawn_by", "Withdrawn by", "Dr. Meera Nair"),
    T("withdrawn_reason", "Withdrawal reason", "Superseded by updated label."),
  ],
  delegation_assigned: [
    ...COMMON,
    T("delegator_name", "Delegator", "Rahul Verma"),
    T("start_date", "Start date", "2026-08-01"),
    T("end_date", "End date", "2026-08-15"),
    T("reason", "Reason", "Annual leave"),
  ],
  delegation_cancelled: [
    ...COMMON,
    T("delegator_name", "Delegator", "Rahul Verma"),
    T("start_date", "Start date", "2026-08-01"),
    T("end_date", "End date", "2026-08-15"),
  ],
  password_changed: [
    ...COMMON,
    T("changed_at", "Changed at", "2026-07-23 14:02 UTC"),
    T("ip_address", "IP address", "203.0.113.7"),
    T("user_agent", "Browser", "Chrome 126 on Windows"),
  ],
  download_request_received: [
    ...COMMON, ...DOC,
    T("requester_name", "Requesting user", "Karan Malhotra"),
    T("reason", "Request reason", "Need source files for print adaptation."),
  ],
  download_request_approved: [
    ...COMMON, ...DOC,
    T("actor_name", "Approved by", "Rahul Verma"),
    T("expires_at", "Access expires at", "2026-07-24T14:00:00Z"),
  ],
  download_request_denied: [
    ...COMMON, ...DOC,
    T("actor_name", "Denied by", "Rahul Verma"),
    T("denial_reason", "Denial reason", "Document pending re-review."),
  ],
  document_expiry_warning: [
    ...COMMON, ...DOC,
    T("days_remaining", "Working days remaining", "30"),
    T("expires_at", "Expiry date", "2026-09-04"),
  ],
  document_expired: [
    ...COMMON, ...DOC,
    T("expires_at", "Expired on", "2026-07-20"),
  ],
  workflow_restarted: [
    ...COMMON, ...DOC,
    T("actor_name", "Restarted by", "Rahul Verma"),
    T("reason", "Restart reason", "Updated safety information."),
    T("new_version_number", "New version number", "3"),
    T("new_document_url", "New version link (server-set)", "https://…/app/documents/2"),
  ],
  sla_breached: [
    ...COMMON, ...DOC,
    T("current_stage", "Current stage", "Medical Review"),
    T("sla_days", "Stage SLA (working days)", "5"),
    T("sla_overdue_days", "Working days overdue", "2"),
  ],
  comment_mention: [
    ...COMMON, ...DOC,
    T("actor_name", "Mentioning user", "Rahul Verma"),
    T("comment_body", "Comment text", "@you can you confirm the ISI placement?"),
  ],
  mfa_otp: [
    ...COMMON,
    T("verification_code", "6-digit code (server-set)", "462391"),
    T("tenant_name", "Organisation name", "Wockhardt Pharma"),
    T("expires_minutes", "Minutes until the code expires", "10"),
  ],
  ai_precheck_findings: [
    ...COMMON, ...DOC,
    T("to_stage", "Review stage entered", "Medical Review"),
    T("finding_count", "Total findings", "3"),
    T("error_count", "Error-level findings", "1"),
    T("warning_count", "Warning-level findings", "2"),
    T("precheck_summary", "One-line breakdown", "2 prohibited terms, 1 spelling error."),
  ],
  document_published: [
    ...COMMON, ...DOC,
    T("channel_name", "Channel", "Approved Email"),
    T("approval_code", "Approval code", "MED-CAR-HCP-Q2-26-0004"),
    T("published_format", "Published format", "html"),
    T("target_countries", "Markets", "IN, GB"),
    T("recipient_count", "Recipient count", "142"),
    T("published_at", "Published at", "2026-07-23 14:02 UTC"),
    T("expiry_date", "Expiry date", "2027-07-23"),
  ],
  content_recalled: [
    ...COMMON, ...DOC,
    T("approval_code", "Approval code", "MED-CAR-HCP-Q2-26-0004"),
    T("recall_reason", "Reason for recall", "Superseded safety information in section 4.4."),
    T("recall_urgency", "Urgency", "immediate"),
    T("channels_affected", "Channels affected", "Approved Email, Print Production"),
    T("replacement_document_number", "Replacement", "HET-2026-0042"),
    T("replacement_url", "Replacement link (server-set)", "https://…/app/documents/42"),
  ],
  publication_expiring: [
    ...COMMON, ...DOC,
    T("days_remaining", "Days remaining", "30"),
    T("expires_at", "Expiry date", "2027-07-23"),
    T("approval_code", "Approval code", "MED-CAR-HCP-Q2-26-0004"),
    T("publication_channels", "Channels", "Approved Email, Website / Portal"),
  ],
  publication_unpublished: [
    ...COMMON, ...DOC,
    T("expires_at", "Expiry date", "2027-07-23"),
    T("publication_channels", "Channels affected", "Approved Email, Website / Portal"),
    T("publication_count", "Publications unpublished", "2"),
  ],
  scheduled_publish_failed: [
    ...COMMON, ...DOC,
    T("channel_name", "Channel", "Approved Email"),
    T("scheduled_at", "Scheduled for", "2026-07-23 09:00 UTC"),
    T("failure_reason", "Why it was blocked", "Approval code has been revoked: Claim withdrawn"),
  ],
  // Bulk jobs carry no single document, so no DOC tokens.
  bulk_job_completed: [
    ...COMMON,
    T("bulk_action", "Bulk action", "Change state"),
    T("bulk_total", "Documents in the job", "25"),
    T("bulk_succeeded", "Succeeded", "22"),
    T("bulk_failed", "Failed", "3"),
    T("bulk_failure_summary", "Failures (one line)", "HET-2026-0004 — legal hold; HET-2026-0009 — not in Draft"),
    T("job_url", "Results link (server-set)", "https://…/app/bulk-jobs/12"),
  ],
  // Binder membership changes made by hand, addressed to the document owner.
  binder_document_filed: [
    ...COMMON, ...DOC,
    T("binder_name", "Binder", "Q3 Launch — Glycomet"),
    T("actor_name", "Filed by", "Rahul Verma"),
    T("binder_url", "Binder link (server-set)", "https://…/app/binders/7"),
  ],
  binder_document_removed: [
    ...COMMON, ...DOC,
    T("binder_name", "Binder", "Q3 Launch — Glycomet"),
    T("actor_name", "Removed by", "Rahul Verma"),
    T("binder_url", "Binder link (server-set)", "https://…/app/binders/7"),
  ],
  binder_document_moved: [
    ...COMMON, ...DOC,
    T("from_binder_name", "Moved from", "Q2 Launch — Glycomet"),
    T("binder_name", "Moved to", "Q3 Launch — Glycomet"),
    T("actor_name", "Moved by", "Rahul Verma"),
    T("binder_url", "Binder link (server-set)", "https://…/app/binders/7"),
  ],
  // One summary per recipient per bulk action (tracker M7) — many documents,
  // so no DOC tokens.
  bulk_documents_digest: [
    ...COMMON,
    T("bulk_action", "Bulk action", "Add to binder"),
    T("actor_name", "Run by", "Rahul Verma"),
    T("digest_count", "Your documents affected", "12"),
    T("digest_summary", "What happened", "12 of your documents were filed into 'Q3 Launch'"),
    T("digest_list", "Documents (one line)", "HET-2026-0001 — Cardiva HCP Leave-Behind; and 11 more"),
    T("digest_url", "Link (server-set)", "https://…/app/binders/7"),
  ],
};

// ---------------------------------------------------------------------------
// Sample contexts for the preview endpoint (never sent as real email).
// ---------------------------------------------------------------------------

export function sampleContext(event: EventType): NotificationContext {
  const base: NotificationContext = {
    document_number: "HET-2026-0001",
    document_title: "Cardiva HCP Leave-Behind",
    document_url: "https://example.invalid/app/documents/1",
  };
  const byEvent: Record<EventType, NotificationContext> = {
    stage_transition_forward: { ...base, from_stage: "Draft", to_stage: "Medical Review", actor_name: "Rahul Verma", comment: "Please prioritise this review.", current_stage: "Medical Review" },
    stage_transition_sendback: { ...base, from_stage: "Medical Review", to_stage: "Draft", actor_name: "Rahul Verma", comment: "Please correct the dosage table.", current_stage: "Draft" },
    approval_issued: { ...base, approval_code: "MED-CAR-HCP-Q2-26-0004", approval_issued_at: "2026-07-23", expiry_date: "2027-07-23", actor_name: "Dr. Meera Nair", actor_role: "Regulatory Approver" },
    rereview_due: { ...base, due_date: "2026-08-01" },
    pi_updated_rereview: { ...base, pi_label: "Cardiva v4.0 IN", pi_version: "4.0", pi_change_type: "superseded", actor_name: "Dr. Meera Nair", reason: "The Prescribing Information this document relies on has been superseded by Cardiva v4.0 IN." },
    claim_withdrawn_cascade: { ...base, claim_text: "Demonstrated 24-hour efficacy in adults.", withdrawn_by: "Dr. Meera Nair", withdrawn_reason: "Superseded by updated label." },
    delegation_assigned: { delegator_name: "Rahul Verma", start_date: "2026-08-01", end_date: "2026-08-15", reason: "Annual leave" },
    delegation_cancelled: { delegator_name: "Rahul Verma", start_date: "2026-08-01", end_date: "2026-08-15" },
    password_changed: { changed_at: "2026-07-23 14:02 UTC", ip_address: "203.0.113.7", user_agent: "Chrome 126 on Windows" },
    download_request_received: { ...base, requester_name: "Karan Malhotra", reason: "Need source files for print adaptation." },
    download_request_approved: { ...base, actor_name: "Rahul Verma", expires_at: "2026-07-24T14:00:00Z" },
    download_request_denied: { ...base, actor_name: "Rahul Verma", denial_reason: "Document pending re-review." },
    document_expiry_warning: { ...base, days_remaining: 30, expires_at: "2026-09-04", current_stage: "Approved" },
    document_expired: { ...base, expires_at: "2026-07-20", current_stage: "Approved" },
    workflow_restarted: { ...base, actor_name: "Rahul Verma", reason: "Updated safety information.", new_version_number: 3, new_document_url: "https://example.invalid/app/documents/2" },
    sla_breached: { ...base, current_stage: "Medical Review", sla_days: 5, sla_overdue_days: 2 },
    comment_mention: { ...base, actor_name: "Rahul Verma", comment_body: "@you can you confirm the ISI placement?" },
    mfa_otp: { verification_code: "462391", tenant_name: "Wockhardt Pharma", expires_minutes: 10 },
    ai_precheck_findings: { ...base, to_stage: "Medical Review", current_stage: "Medical Review", finding_count: 3, error_count: 1, warning_count: 2, precheck_summary: "2 prohibited terms, 1 spelling error." },
    document_published: { ...base, channel_name: "Approved Email", approval_code: "MED-CAR-HCP-Q2-26-0004", published_format: "html", target_countries: "IN, GB", recipient_count: 142, published_at: "2026-07-23 14:02 UTC", expiry_date: "2027-07-23" },
    publication_expiring: { ...base, days_remaining: 30, expires_at: "2027-07-23", approval_code: "MED-CAR-HCP-Q2-26-0004", publication_channels: "Approved Email, Website / Portal" },
    publication_unpublished: { ...base, expires_at: "2027-07-23", publication_channels: "Approved Email, Website / Portal", publication_count: 2 },
    scheduled_publish_failed: { ...base, channel_name: "Approved Email", scheduled_at: "2026-07-23 09:00 UTC", failure_reason: "Approval code has been revoked: Claim withdrawn" },
    bulk_job_completed: { bulk_job_id: 12, bulk_action: "Change state", bulk_status: "completed_with_errors", bulk_total: 25, bulk_succeeded: 22, bulk_failed: 3, bulk_failure_summary: "HET-2026-0004 — legal hold; HET-2026-0009 — not in Draft; and 1 more", bulk_failures: [{ document_id: 4, document_number: "HET-2026-0004", reason: "Under an active legal hold." }, { document_id: 9, document_number: "HET-2026-0009", reason: "Document data can only be edited while the document is in its Draft stage." }], bulk_failures_more: 1, job_url: "https://example.invalid/app/bulk-jobs/12" },
    binder_document_filed: { ...base, binder_name: "Q3 Launch — Glycomet", actor_name: "Rahul Verma", binder_url: "https://example.invalid/app/binders/7" },
    binder_document_removed: { ...base, binder_name: "Q3 Launch — Glycomet", actor_name: "Rahul Verma", binder_url: "https://example.invalid/app/binders/7" },
    binder_document_moved: { ...base, from_binder_name: "Q2 Launch — Glycomet", binder_name: "Q3 Launch — Glycomet", actor_name: "Rahul Verma", binder_url: "https://example.invalid/app/binders/7" },
    bulk_documents_digest: { bulk_action: "Add to binder", actor_name: "Rahul Verma", digest_count: 12, digest_summary: "12 of your documents were filed into 'Q3 Launch — Glycomet'", digest_items: [{ document_id: 1, document_number: "HET-2026-0001", title: "Cardiva HCP Leave-Behind", detail: "Q3 Launch — Glycomet", url: "https://example.invalid/app/documents/1" }], digest_more: 11, digest_list: "HET-2026-0001 — Cardiva HCP Leave-Behind; and 11 more", digest_url: "https://example.invalid/app/binders/7" },
    content_recalled: { ...base, approval_code: "MED-CAR-HCP-Q2-26-0004", recall_reason: "Superseded safety information in section 4.4.", recall_urgency: "immediate", channels_affected: "Approved Email, Print Production", replacement_document_number: "HET-2026-0042", replacement_url: "https://example.invalid/app/documents/42" },
  };
  return byEvent[event];
}

// ---------------------------------------------------------------------------
// Tokenized default starting points for the editor (NOT used for sending —
// the hardcoded switch in notifications.ts stays the source of truth for
// un-customized events; these mirror its subjects/copy with tokens).
// ---------------------------------------------------------------------------

export interface EditableTemplate {
  subjectTemplate: string;
  bodyHtmlTemplate: string;
  headlineTemplate: string;
  preheaderTemplate: string;
  ctaLabel: string | null;
}

const P = (inner: string) => `<p style="margin:0 0 12px 0;">${inner}</p>`;

export const DEFAULT_EDIT_TEMPLATES: Record<EventType, EditableTemplate> = {
  stage_transition_forward: {
    subjectTemplate: "[{{document_number}}] {{to_stage}} — action required",
    bodyHtmlTemplate:
      P(`A document has moved into <b>{{to_stage}}</b> and is now waiting on your role to act.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`<b>{{actor_name}}</b> advanced this document from <i>{{from_stage}}</i>. {{comment}}`),
    headlineTemplate: "Action required: review at {{to_stage}}",
    preheaderTemplate: "Document {{document_number}} is awaiting your review.",
    ctaLabel: "Open Document",
  },
  stage_transition_sendback: {
    subjectTemplate: "[{{document_number}}] Sent back from {{from_stage}} — revisions required",
    bodyHtmlTemplate:
      P(`A document has been <b>sent back</b> from <b>{{from_stage}}</b> to <b>{{to_stage}}</b> for revision.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`<b>{{actor_name}}</b> requested changes before the document can proceed. {{comment}}`),
    headlineTemplate: "Revisions requested",
    preheaderTemplate: "Revisions requested on {{document_number}}.",
    ctaLabel: "Open Document",
  },
  approval_issued: {
    subjectTemplate: "[{{document_number}}] Approval issued — {{approval_code}}",
    bodyHtmlTemplate:
      P(`This document has been <b>approved for distribution</b> and an approval code has been issued.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`Approval code: <b>{{approval_code}}</b> (issued {{approval_issued_at}}, expires {{expiry_date}}).`) +
      P(`Approved by <b>{{actor_name}}</b> ({{actor_role}}). All distributed assets now carry this approval code as a watermark.`),
    headlineTemplate: "Approval issued",
    preheaderTemplate: "Approval code {{approval_code}} issued for {{document_number}}.",
    ctaLabel: "Open Document",
  },
  rereview_due: {
    subjectTemplate: "[{{document_number}}] Re-review due {{due_date}}",
    bodyHtmlTemplate:
      P(`A document you are responsible for reviewing has reached its scheduled <b>re-review</b> date.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}. Re-review due: <b>{{due_date}}</b>.`) +
      P(`Please confirm that approved content remains medically accurate, on-label, and fair-balanced.`),
    headlineTemplate: "Re-review due",
    preheaderTemplate: "Re-review due for {{document_number}}.",
    ctaLabel: "Open Document",
  },
  pi_updated_rereview: {
    subjectTemplate: "[{{document_number}}] Re-review required — Prescribing Information updated",
    bodyHtmlTemplate:
      P(`The <b>Prescribing Information</b> this document relies on ({{pi_label}}) has changed ({{pi_change_type}}). This document has been flagged for re-review.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}. Changed by <b>{{actor_name}}</b>.`) +
      P(`{{reason}}`) +
      P(`This is a label change, not a scheduled re-review — previously approved content may now be off-label. Please confirm whether it needs revision, replacement or withdrawal.`),
    headlineTemplate: "Prescribing Information updated — re-review required",
    preheaderTemplate: "Prescribing Information updated — {{document_number}} requires re-review.",
    ctaLabel: "Open Document",
  },
  claim_withdrawn_cascade: {
    subjectTemplate: "[{{document_number}}] Re-review required — linked claim withdrawn",
    bodyHtmlTemplate:
      P(`An approved claim referenced by your document has been <b>withdrawn</b>. This document has been flagged for re-review.`) +
      P(`Withdrawn claim: <i>{{claim_text}}</i> — withdrawn by <b>{{withdrawn_by}}</b>. Reason: {{withdrawn_reason}}`) +
      P(`Please review this document and confirm whether the affected content needs revision, replacement, or withdrawal.`),
    headlineTemplate: "Linked claim withdrawn — re-review required",
    preheaderTemplate: "A linked claim was withdrawn — {{document_number}} requires re-review.",
    ctaLabel: "Open Document",
  },
  delegation_assigned: {
    subjectTemplate: "You have been assigned a workflow delegation from {{delegator_name}}",
    bodyHtmlTemplate:
      P(`<b>{{delegator_name}}</b> has named you as their workflow delegate from <b>{{start_date}}</b> to <b>{{end_date}}</b>.`) +
      P(`Reason: {{reason}}`) +
      P(`While the delegation is active, documents waiting on their role will also appear in <b>your</b> My Tasks queue.`),
    headlineTemplate: "Workflow delegation assigned",
    preheaderTemplate: "{{delegator_name}} has delegated their workflow to you.",
    ctaLabel: null,
  },
  delegation_cancelled: {
    subjectTemplate: "Workflow delegation from {{delegator_name}} has been cancelled",
    bodyHtmlTemplate:
      P(`The workflow delegation from <b>{{delegator_name}}</b> to you has been <b>cancelled</b> (original window {{start_date}} → {{end_date}}).`) +
      P(`Any actions you already took remain in the audit trail with the original "acting for" attribution.`),
    headlineTemplate: "Workflow delegation cancelled",
    preheaderTemplate: "Delegation from {{delegator_name}} cancelled.",
    ctaLabel: null,
  },
  password_changed: {
    subjectTemplate: "Your Sciagen CMS password was changed",
    bodyHtmlTemplate:
      P(`Your Sciagen CMS password was changed on <b>{{changed_at}}</b> from IP <b>{{ip_address}}</b> ({{user_agent}}).`) +
      P(`<b>Wasn't you?</b> Contact your Tenant Admin immediately to lock your account and reset your password.`),
    headlineTemplate: "Password changed",
    preheaderTemplate: "Your Sciagen CMS password was changed.",
    ctaLabel: null,
  },
  download_request_received: {
    subjectTemplate: "[{{document_number}}] Source download request from {{requester_name}}",
    bodyHtmlTemplate:
      P(`<b>{{requester_name}}</b> has requested access to download the source files for <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`Reason: {{reason}}`) +
      P(`Please review the request and approve or deny access. Approved access expires after 24 hours.`),
    headlineTemplate: "Source download request",
    preheaderTemplate: "{{requester_name}} is requesting source file access for {{document_number}}.",
    ctaLabel: "Review Request",
  },
  download_request_approved: {
    subjectTemplate: "[{{document_number}}] Download access approved",
    bodyHtmlTemplate:
      P(`Your request to download source files for <b>{{document_number}}</b> — {{document_title}} has been <b>approved</b> by {{actor_name}}.`) +
      P(`Access is valid for <b>24 hours</b> (until {{expires_at}}).`),
    headlineTemplate: "Download access approved",
    preheaderTemplate: "Your download request for {{document_number}} has been approved.",
    ctaLabel: "Open Document",
  },
  download_request_denied: {
    subjectTemplate: "[{{document_number}}] Download access denied",
    bodyHtmlTemplate:
      P(`Your request to download source files for <b>{{document_number}}</b> — {{document_title}} has been <b>denied</b> by {{actor_name}}.`) +
      P(`Reason: {{denial_reason}}`) +
      P(`You may submit a new request with additional context.`),
    headlineTemplate: "Download access denied",
    preheaderTemplate: "Your download request for {{document_number}} was denied.",
    ctaLabel: "Open Document",
  },
  document_expiry_warning: {
    subjectTemplate: "[{{document_number}}] Expiring in {{days_remaining}} working days — action may be required",
    bodyHtmlTemplate:
      P(`The approved document <b>{{document_number}}</b> — {{document_title}} will expire in <b>{{days_remaining}} working days</b> (on <b>{{expires_at}}</b>).`) +
      P(`Once expired, the document must be re-submitted through the full MLR workflow before it can be distributed again.`),
    headlineTemplate: "Document expiring in {{days_remaining}} days",
    preheaderTemplate: "{{document_number}} expires in {{days_remaining}} working days on {{expires_at}}.",
    ctaLabel: "Open Document",
  },
  document_expired: {
    subjectTemplate: "[{{document_number}}] Document has expired — distribution must cease",
    bodyHtmlTemplate:
      P(`The approved document <b>{{document_number}}</b> — {{document_title}} has <b>expired</b> as of <b>{{expires_at}}</b>.`) +
      P(`Distribution of this material must cease immediately until it has been re-approved through the full MLR workflow.`) +
      P(`<b>Regulatory reminder:</b> Continued distribution of expired promotional materials may constitute a compliance violation.`),
    headlineTemplate: "Document expired",
    preheaderTemplate: "{{document_number}} has expired. Distribution must cease.",
    ctaLabel: "Open Document",
  },
  workflow_restarted: {
    subjectTemplate: "[{{document_number}}] Approval workflow restarted — Version {{new_version_number}} is now in Draft",
    bodyHtmlTemplate:
      P(`The approval workflow for <b>{{document_number}}</b> — {{document_title}} has been <b>restarted</b> by <b>{{actor_name}}</b>.`) +
      P(`Reason for restart: {{reason}}`) +
      P(`A new version (Version {{new_version_number}}) has been created and is now in <b>Draft</b>.`),
    headlineTemplate: "Approval workflow restarted",
    preheaderTemplate: "Version {{new_version_number}} of {{document_number}} is now in Draft.",
    ctaLabel: "Open New Version",
  },
  sla_breached: {
    subjectTemplate: "[{{document_number}}] SLA breached — {{sla_days}}-day deadline exceeded",
    bodyHtmlTemplate:
      P(`Document <b>{{document_number}}</b> — {{document_title}} has <b>exceeded its {{sla_days}}-working-day SLA</b> in stage <b>{{current_stage}}</b> and is now <b>{{sla_overdue_days}} working days overdue</b>.`) +
      P(`Please take action to advance or escalate this document through the review stage.`),
    headlineTemplate: "SLA breached",
    preheaderTemplate: "{{document_number}} has exceeded its stage SLA.",
    ctaLabel: "Open Document",
  },
  comment_mention: {
    subjectTemplate: "{{actor_name}} mentioned you on {{document_number}}",
    bodyHtmlTemplate:
      P(`<b>{{actor_name}}</b> mentioned you in a comment on <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`<i>"{{comment_body}}"</i>`) +
      P(`Open the document's <i>Comments</i> tab to reply.`),
    headlineTemplate: "You were mentioned in a comment",
    preheaderTemplate: "{{actor_name}} mentioned you in a comment.",
    ctaLabel: null,
  },
  mfa_otp: {
    subjectTemplate: "{{verification_code}} is your Sciagen CMS verification code",
    bodyHtmlTemplate:
      P(`Use this code to verify your sign-in to <b>{{tenant_name}}</b>:`) +
      `<p style="font-size:32px;letter-spacing:8px;font-weight:bold;color:#030460;margin:16px 0;text-align:center;">{{verification_code}}</p>` +
      P(`The code expires in {{expires_minutes}} minutes.`),
    headlineTemplate: "Your verification code",
    preheaderTemplate: "Your verification code expires in {{expires_minutes}} minutes.",
    ctaLabel: null,
  },
  ai_precheck_findings: {
    subjectTemplate: "[{{document_number}}] AI Pre-Review found {{finding_count}} issue(s)",
    bodyHtmlTemplate:
      P(`The automatic AI Pre-Review ran when this document entered <b>{{to_stage}}</b> and found <b>{{finding_count}}</b> item(s) worth a look before you start.`) +
      P(`{{error_count}} error-level, {{warning_count}} warning-level. {{precheck_summary}}`) +
      P(`These are AI-generated suggestions to speed up your review. They are not a compliance determination and they do not replace Medical/Legal/Regulatory review.`),
    headlineTemplate: "AI Pre-Review found {{finding_count}} issue(s)",
    preheaderTemplate: "AI Pre-Review flagged {{finding_count}} item(s) on {{document_number}}.",
    ctaLabel: "Open Document",
  },
  document_published: {
    subjectTemplate: "[{{document_number}}] Published to {{channel_name}}",
    bodyHtmlTemplate:
      P(`This approved document has been <b>published</b> to <b>{{channel_name}}</b> under approval code <b>{{approval_code}}</b>.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`Format: {{published_format}}. Markets: {{target_countries}}. Recipients: {{recipient_count}}. Published {{published_at}}.`) +
      P(`This material is now in market and will be automatically unpublished when its approval expires on {{expiry_date}}.`),
    headlineTemplate: "Published",
    preheaderTemplate: "{{document_number}} is now live on {{channel_name}}.",
    ctaLabel: "Open Document",
  },
  content_recalled: {
    subjectTemplate: "URGENT — [{{document_number}}] RECALLED, stop distribution immediately",
    bodyHtmlTemplate:
      P(`The material below has been <b>RECALLED</b>. Stop using it and stop distributing it immediately. Destroy or return any printed copies in your possession.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}. Approval code {{approval_code}}.`) +
      P(`Urgency: {{recall_urgency}}. Channels affected: {{channels_affected}}.`) +
      P(`Reason: {{recall_reason}}`) +
      P(`Replacement: {{replacement_document_number}}`),
    headlineTemplate: "Content recalled",
    preheaderTemplate: "{{document_number}} has been recalled — stop distribution now.",
    ctaLabel: "Open Document",
  },
  publication_expiring: {
    subjectTemplate: "[{{document_number}}] Published material expires in {{days_remaining}} days",
    bodyHtmlTemplate:
      P(`Material that is <b>live in market</b> will expire on <b>{{expires_at}}</b> — in {{days_remaining}} days. When it does it is unpublished automatically.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}. Approval code {{approval_code}}.`) +
      P(`Channels: {{publication_channels}}`) +
      P(`If this material is still needed, start its re-approval now, or extend the publication from the Publications tab.`),
    headlineTemplate: "Publication expiring",
    preheaderTemplate: "{{document_number}} expires in {{days_remaining}} days.",
    ctaLabel: "Open Document",
  },
  publication_unpublished: {
    subjectTemplate: "[{{document_number}}] Expired — automatically unpublished",
    bodyHtmlTemplate:
      P(`The approval for this material expired on <b>{{expires_at}}</b>, so it has been <b>automatically unpublished</b> from every channel it was live on.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`Channels affected: {{publication_channels}}. Publications unpublished: {{publication_count}}.`) +
      P(`Anything already in the field is now expired material. Distribution must cease.`),
    headlineTemplate: "Automatically unpublished",
    preheaderTemplate: "{{document_number}} expired and was unpublished.",
    ctaLabel: "Open Document",
  },
  scheduled_publish_failed: {
    subjectTemplate: "[{{document_number}}] Scheduled publication did NOT go out",
    bodyHtmlTemplate:
      P(`The publication to <b>{{channel_name}}</b> scheduled for <b>{{scheduled_at}}</b> was <b>not published</b>. The compliance checks are re-run at the scheduled moment, and something has changed since it was booked.`) +
      P(`Document <b>{{document_number}}</b> — {{document_title}}.`) +
      P(`Why it was blocked: {{failure_reason}}`) +
      P(`Nothing has gone out. Resolve the issue and publish again — it will not retry on its own.`),
    headlineTemplate: "Scheduled publication blocked",
    preheaderTemplate: "{{document_number}} was blocked and did not go out.",
    ctaLabel: "Open Document",
  },
  bulk_job_completed: {
    subjectTemplate: "{{bulk_action}} finished — {{bulk_succeeded}} succeeded, {{bulk_failed}} failed",
    bodyHtmlTemplate:
      P(`Your bulk action <b>{{bulk_action}}</b> on {{bulk_total}} documents has finished: <b>{{bulk_succeeded}}</b> succeeded and <b>{{bulk_failed}}</b> could not be processed.`) +
      P(`Not processed: {{bulk_failure_summary}}`) +
      P(`Every document was processed individually through the same checks as acting on it one at a time; documents that failed a check were left unchanged.`),
    headlineTemplate: "{{bulk_action}}: {{bulk_succeeded}} of {{bulk_total}} succeeded",
    preheaderTemplate: "{{bulk_succeeded}} succeeded, {{bulk_failed}} failed.",
    ctaLabel: "View results",
  },
  binder_document_filed: {
    subjectTemplate: "[{{document_number}}] Document filed into binder",
    bodyHtmlTemplate:
      P(`Your document <b>{{document_title}}</b> was filed into <b>{{binder_name}}</b> by <b>{{actor_name}}</b>.`) +
      P(`Filing is a label on the document: its content, versions and workflow are unchanged.`),
    headlineTemplate: "Document filed into binder",
    preheaderTemplate: "{{document_title}} was filed into {{binder_name}}.",
    ctaLabel: "Open Binder",
  },
  binder_document_removed: {
    subjectTemplate: "[{{document_number}}] Document removed from binder",
    bodyHtmlTemplate:
      P(`Your document <b>{{document_title}}</b> was removed from <b>{{binder_name}}</b> by <b>{{actor_name}}</b>.`) +
      P(`Filing is a label on the document: its content, versions and workflow are unchanged.`),
    headlineTemplate: "Document removed from binder",
    preheaderTemplate: "{{document_title}} was removed from {{binder_name}}.",
    ctaLabel: "Open Binder",
  },
  binder_document_moved: {
    subjectTemplate: "[{{document_number}}] Document moved between binders",
    bodyHtmlTemplate:
      P(`Your document <b>{{document_title}}</b> was moved from <b>{{from_binder_name}}</b> to <b>{{binder_name}}</b> by <b>{{actor_name}}</b>.`) +
      P(`Filing is a label on the document: its content, versions and workflow are unchanged.`),
    headlineTemplate: "Document moved between binders",
    preheaderTemplate: "{{document_title}} was moved to {{binder_name}}.",
    ctaLabel: "Open Binder",
  },
  bulk_documents_digest: {
    subjectTemplate: "{{bulk_action}} by {{actor_name}} — {{digest_count}} of your documents",
    bodyHtmlTemplate:
      P(`<b>{{actor_name}}</b> ran <b>{{bulk_action}}</b> on a selection of documents: {{digest_summary}}.`) +
      P(`Documents: {{digest_list}}`) +
      P(`You get one summary per bulk action instead of one message per document.`),
    headlineTemplate: "{{bulk_action}}: {{digest_count}} documents",
    preheaderTemplate: "{{digest_summary}}",
    ctaLabel: "Open in Sciagen",
  },
};

// ---------------------------------------------------------------------------
// Substitution
// ---------------------------------------------------------------------------

// Tokens may contain single inner spaces ({{HCP Name}}) to match the CRM merge-token vocabulary.
const TOKEN_RE = /\{\{\s*([a-zA-Z0-9_]+(?: [a-zA-Z0-9_]+)*)\s*\}\}/g;

export interface SubstitutionResult {
  text: string;
  unknownTokens: string[];
}

/**
 * Replace {{token}} placeholders with HTML-escaped values from the context.
 * Known-but-empty tokens render as "". Unknown tokens are STRIPPED and
 * reported so the preview/save endpoints can surface warnings.
 */
export function substituteTokens(
  template: string,
  event: EventType,
  ctx: NotificationContext,
  recipientName: string,
): SubstitutionResult {
  const allowed = new Set(TEMPLATE_TOKENS[event].map((t) => t.token));
  const unknown = new Set<string>();
  const text = template.replace(TOKEN_RE, (_m, name: string) => {
    if (!allowed.has(name)) {
      unknown.add(name);
      return "";
    }
    if (name === "recipient_name") return escapeHtml(recipientName);
    const v = (ctx as Record<string, unknown>)[name];
    return escapeHtml(v === null || v === undefined ? "" : String(v));
  });
  return { text, unknownTokens: [...unknown] };
}

/** Collect unknown tokens across a set of template strings (for validation). */
export function findUnknownTokens(event: EventType, templates: Array<string | null | undefined>): string[] {
  const allowed = new Set(TEMPLATE_TOKENS[event].map((t) => t.token));
  const unknown = new Set<string>();
  for (const tpl of templates) {
    if (!tpl) continue;
    for (const m of tpl.matchAll(TOKEN_RE)) {
      if (!allowed.has(m[1])) unknown.add(m[1]);
    }
  }
  return [...unknown];
}

// ---------------------------------------------------------------------------
// Override row lookup
// ---------------------------------------------------------------------------

export interface EmailTemplateRow {
  id: number;
  event_type: string;
  enabled: number;
  subject_template: string;
  body_html_template: string;
  headline_template: string | null;
  preheader_template: string | null;
  cta_label: string | null;
  updated_by: number | null;
  updated_at: string;
  is_custom: number;
  label: string | null;
}

export async function getTemplateOverride(tdb: TenantDb, event: EventType): Promise<EmailTemplateRow | null> {
  return (
    (await tdb.get<EmailTemplateRow>(
      "SELECT * FROM email_templates WHERE event_type = ?",
      [event],
    )) ?? null
  );
}

export async function getEnabledOverride(tdb: TenantDb, event: EventType): Promise<EmailTemplateRow | null> {
  const row = await getTemplateOverride(tdb, event);
  return row && row.enabled === 1 ? row : null;
}

export function isKnownEventType(s: string): s is EventType {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_TOKENS, s);
}

// ---------------------------------------------------------------------------
// Custom (admin-created) templates — is_custom=1 rows in email_templates.
// Not tied to a system event; sent on demand from the admin UI with
// admin-supplied token values.
// ---------------------------------------------------------------------------

/** Custom event keys: lowercase snake_case, 2-64 chars, must not collide with a built-in event. */
export function isValidCustomEventKey(s: string): boolean {
  return /^[a-z][a-z0-9_]{1,63}$/.test(s) && !isKnownEventType(s);
}

/** Extract every {{token}} name used across a set of template strings. */
export function extractTokens(templates: Array<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const tpl of templates) {
    if (!tpl) continue;
    for (const m of tpl.matchAll(TOKEN_RE)) found.add(m[1]);
  }
  return [...found];
}

/**
 * Substitute {{token}} placeholders from an admin-supplied value map (custom
 * templates have no fixed allowlist — the tokens ARE whatever the template
 * uses). recipient_name is always auto-filled. Values are HTML-escaped
 * unless opts.escapeHtml is false (used for plain-text subjects).
 * Tokens with no supplied value are stripped and reported.
 */
export function substituteValues(
  template: string,
  values: Record<string, string>,
  recipientName: string,
  opts?: { escapeHtml?: boolean },
): SubstitutionResult {
  const shouldEscape = opts?.escapeHtml ?? true;
  const missing = new Set<string>();
  const text = template.replace(TOKEN_RE, (_m, name: string) => {
    if (name === "recipient_name") return shouldEscape ? escapeHtml(recipientName) : recipientName;
    const v = values[name];
    if (v === undefined || v === null) {
      missing.add(name);
      return "";
    }
    return shouldEscape ? escapeHtml(String(v)) : String(v);
  });
  return { text, unknownTokens: [...missing] };
}

/**
 * Normalise and sanitise an email subject line:
 * - Strip all HTML tags
 * - Decode common named, decimal, and hex HTML entities
 * - Replace CR and LF with space to prevent email header injection (RFC 5321)
 * - Collapse whitespace and trim
 */
export function cleanSubject(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, " ")          // strip HTML tags
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\r\n]+/g, " ")          // prevent CRLF header injection
    .replace(/[ \t]+/g, " ")           // collapse whitespace
    .trim()
    .slice(0, 998);
}

export async function getCustomTemplates(tdb: TenantDb): Promise<EmailTemplateRow[]> {
  return tdb.all<EmailTemplateRow>(
    "SELECT * FROM email_templates WHERE is_custom = 1 ORDER BY label, event_type",
    [],
  );
}

export async function getCustomTemplate(tdb: TenantDb, eventKey: string): Promise<EmailTemplateRow | null> {
  return (
    (await tdb.get<EmailTemplateRow>(
      "SELECT * FROM email_templates WHERE is_custom = 1 AND event_type = ?",
      [eventKey],
    )) ?? null
  );
}
