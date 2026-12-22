import { useAuth } from "@/context/AuthContext";

/**
 * Which CRM functions the platform admin has switched on for this tenant. They
 * come with the session (/auth/me), so the menu never flashes an entry that is
 * about to disappear. Both are opt-in: when the server does not say, nothing of
 * CRM is shown.
 */
export function useCrmFunctions(): { distribution: boolean; email_template: boolean; rich_templates: boolean; inline_document_links: boolean } {
  const { tenant } = useAuth();
  return {
    distribution: tenant?.crm_functions?.distribution ?? false,
    email_template: tenant?.crm_functions?.email_template ?? false,
    // Rep fields and attached documents are on unless the platform admin switched them off.
    rich_templates: tenant?.crm_functions?.rich_templates ?? true,
    // Document preview links are written into the email body: documents then need no rich (schemaVersion 2) template.
    inline_document_links: tenant?.crm_functions?.inline_document_links ?? true,
  };
}

/** Is the CRM Email (Approved Email) workspace switched on for this tenant? */
export function useCrmEmailFeature(_active = true): boolean {
  return useCrmFunctions().email_template;
}

/**
 * Who may open CRM Email. A tenant admin does everything. A PUBLISHER (a role holding the CRM Email
 * Publisher permission, crm_email.approve) follows the reviews and publishes what the workflow
 * approved. A WORKFLOW REVIEWER (a role that owns a stage of a CRM Email workflow) reviews,
 * comments and decides at their stage. The server enforces all of it; this only shapes the screens.
 */
export function useCrmEmailAccess(): { isTenantAdmin: boolean; isReviewer: boolean; isPublisher: boolean; isWorkflowOnly: boolean; canOpen: boolean } {
  const { user, userType } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const isPublisher = !isTenantAdmin && user?.can_approve_crm_email === true;
  // Migration 182: MLR reviewers decide in the review document, never in the CRM Email workspace.
  const isWorkflowReviewer = false;
  const isReviewer = !isTenantAdmin && (isPublisher || isWorkflowReviewer);
  const isWorkflowOnly = !isTenantAdmin && !isPublisher && isWorkflowReviewer;
  return { isTenantAdmin, isReviewer, isPublisher, isWorkflowOnly, canOpen: isTenantAdmin || isReviewer };
}
