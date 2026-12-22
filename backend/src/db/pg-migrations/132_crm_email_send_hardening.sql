-- Migration 132: CRM email send hardening + payload content type.
--
--  * crm_email_template_lifecycle.content_type — promotional | non_promotional,
--    taken from the distributed source document and frozen with the snapshot;
--    decides the approvalStatus pushed to Salesforce.
--  * crm_email_send_log.request_fingerprint — SHA-256 of (recipient, template
--    row, sorted placeholder values). Re-using a requestId with a different
--    fingerprint is rejected with request_id_conflict.
--  * Email publishing no longer guesses its URL from api_url. Existing tenants
--    that relied on that keep working: where no explicit email URL is set, the
--    URL the old fallback would have produced is stored in email_api_url once.
--    Nothing is deleted.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS content_type text;

ALTER TABLE crm_email_template_lifecycle
  DROP CONSTRAINT IF EXISTS crm_etl_content_type_check;
ALTER TABLE crm_email_template_lifecycle
  ADD CONSTRAINT crm_etl_content_type_check
    CHECK (content_type IS NULL OR content_type IN ('promotional', 'non_promotional'));

ALTER TABLE crm_email_send_log
  ADD COLUMN IF NOT EXISTS request_fingerprint text;

UPDATE tenant_crm_oauth_settings
   SET email_api_url = CASE
         WHEN api_url ~* '/email-template'      THEN api_url
         WHEN api_url ~* '/cms/v1/content'      THEN regexp_replace(api_url, '/cms/v1/content', '/cms/v1/email-template', 'i')
         WHEN api_url ~* '/presentations'       THEN regexp_replace(api_url, '/presentations', '/cms/v1/email-template', 'i')
         ELSE ''
       END
 WHERE COALESCE(email_api_url, '') = ''
   AND COALESCE(api_url, '') <> ''
   AND COALESCE(endpoints_json, '{}') NOT LIKE '%"email_template"%';
