-- Email template version management: a live (published) email can take its next version through MLR review without
-- being withdrawn first; reps keep the approved email until the new version is approved and published, which then
-- replaces it in the CRM (publishApprovedTemplateToCrm supersedes the published row). So per template there is at
-- most ONE version in progress and at most ONE published version, instead of one of either.
-- The CMS document ID (the Salesforce upsert key) is shared by all versions of a template, so it follows the same
-- split; a different template using the same ID is refused by the submit check (crmEmailTemplates.ts step 4).
DROP INDEX IF EXISTS uidx_crm_etl_one_active;
CREATE UNIQUE INDEX uidx_crm_etl_one_active
  ON crm_email_template_lifecycle (tenant_id, email_template_key)
  WHERE crm_status IN ('pending_approval', 'in_mlr_review', 'returned_to_creator');
CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_etl_one_published
  ON crm_email_template_lifecycle (tenant_id, email_template_key)
  WHERE crm_status = 'published';

DROP INDEX IF EXISTS uidx_crm_etl_active_cms_document_id;
CREATE UNIQUE INDEX uidx_crm_etl_active_cms_document_id
  ON crm_email_template_lifecycle (tenant_id, cms_document_id)
  WHERE cms_document_id IS NOT NULL AND crm_status IN ('pending_approval', 'in_mlr_review', 'returned_to_creator');
CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_etl_published_cms_document_id
  ON crm_email_template_lifecycle (tenant_id, cms_document_id)
  WHERE cms_document_id IS NOT NULL AND crm_status = 'published';
