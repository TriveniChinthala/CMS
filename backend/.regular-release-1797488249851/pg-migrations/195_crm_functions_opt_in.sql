-- CRM is opt-in. A tenant that never saved CRM credentials has nothing to publish with, so both
-- functions are switched off for it. Only the switches change: no setting or credential is removed,
-- and the platform admin can switch a function on again at any time.
UPDATE tenant_crm_oauth_settings
   SET distribution_enabled = 0,
       email_template_enabled = 0
 WHERE COALESCE(TRIM(client_id), '') = ''
    OR COALESCE(client_secret_enc, '') = '';
