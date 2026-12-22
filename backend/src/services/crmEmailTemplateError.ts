// The error the CRM email template services throw. It lives in its own file so the MLR review service
// (crmEmailReview.ts) and the lifecycle service (crmEmailTemplates.ts) can both use it without importing each other.

export type CrmEmailTemplateError =
  | "template_not_found"
  | "template_not_custom"
  | "template_too_large"
  | "invalid_crm_metadata"
  | "publish_metadata_missing"
  | "non_promotional_not_supported"
  | "rich_templates_not_enabled"
  | "publish_state_changed"
  | "crm_publish_no_id"
  | "request_id_conflict"
  | "invalid_email_log"
  | "already_pending"
  | "already_published"
  | "lifecycle_not_found"
  | "not_approved"
  | "already_expired"
  | "already_withdrawn"
  | "crm_not_configured"
  | "crm_publish_failed"
  | "publish_bookkeeping_failed"
  | "template_not_yet_valid"
  | "self_approval_not_allowed"
  | "not_assigned_approver"
  | "unsupported_tokens"
  | "document_links_failed"
  | "public_url_required"
  | "invalid_approver"
  | "invalid_date"
  // MLR review
  | "invalid_reviewers"
  | "not_in_review"
  | "not_assigned_reviewer"
  | "review_step_not_pending"
  | "reviewer_not_eligible"
  | "review_comment_required"
  | "invalid_review_target"
  | "not_returned_to_creator"
  // Migration 169 — the approved email is the email that is sent
  | "render_changed"
  // P0-5: the validity reaches past the approved window (publish), or an edit would widen it.
  | "validity_extended"
  | "validity_extension_needs_review"
  // P0-6: required content (ISI, fair balance, PI link, company address) missing, or an invalid required-content row.
  | "mandatory_content_missing"
  | "approval_code_inactive"
  | "invalid_required_content"
  | "document_not_eligible"
  // Migration 170 — templates built on library layouts
  | "design_invalid"
  | "design_locked"
  | "layout_not_found"
  | "stale_draft_design"
  // Migration 172 — the CRM Email workflow runtime
  // Migration 182: the review runs on the document MLR engine.
  | "review_workflow_missing"
  | "review_document_failed"
  | "review_metadata_invalid"
  // P1-1: the chosen workflow lacks separate Medical, Legal and Regulatory stages or a signed approval.
  | "review_workflow_incomplete"
  | "workflow_invalid"
  | "workflow_not_active"
  | "workflow_in_progress"
  | "workflow_not_authorized"
  | "workflow_already_decided"
  | "workflow_comment_required"
  | "workflow_email_comment_required"
  | "workflow_assignee_required"
  | "workflow_assignee_invalid"
  | "workflow_esign_required"
  | "workflow_esign_invalid"
  // G2 (migration 192): staged templates and test sends.
  | "invalid_test_addresses"
  | "not_stageable"
  | "no_test_addresses"
  | "not_a_test_address"
  | "test_send_failed";

export class CrmEmailTemplateServiceError extends Error {
  constructor(
    public readonly code: CrmEmailTemplateError,
    message?: string,
    public readonly details?: unknown,
  ) {
    super(message ?? code);
    this.name = "CrmEmailTemplateServiceError";
  }
}
