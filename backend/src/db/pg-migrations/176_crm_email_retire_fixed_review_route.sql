-- Migration 176: CRM email templates are reviewed only through the configured CRM Email workflow.
--
-- The fixed Medical -> Legal -> Regulatory route (migrations 157/158) and the assigned final approver
-- are retired. Their three reviewer permissions open nothing any more, so their grants go; the
-- crm_email.approve permission stays and now means "publisher" (publishes what the workflow approved).
--
-- Kept for the record, no longer written: crm_email_template_reviewers, crm_email_review_events,
-- crm_email_template_lifecycle.assigned_approver_id and tenant_crm_oauth_settings.mlr_review_mode.
-- A template still sitting on the old route is withdrawn by its creator and submitted again.
DELETE FROM role_permissions
 WHERE permission_key IN ('crm_email.review_medical', 'crm_email.review_legal', 'crm_email.review_regulatory');
