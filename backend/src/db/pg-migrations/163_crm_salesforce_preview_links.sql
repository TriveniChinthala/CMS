-- Migration 163: has Salesforce been changed to use the CMS preview links of documents sent as ids?
--
-- A template can send its documents two ways (migration 149): written into the email body as CMS preview links
-- ("inline", the default), or as ids for the rep to pick on the iPad. For ids, Salesforce still builds the doctor's link
-- from the document's storage address until it reads the preview link the CMS sends with each id (`attachments[].url`).
--
-- This switch (platform admin, Integrations > Salesforce) says that Salesforce has that change. It only changes what the
-- publish checklist and the payload check say: off (the default, today's behaviour) shows a warning for a template that
-- sends documents as ids; on shows it as fine. It never blocks a publish and changes nothing in what is sent.
ALTER TABLE tenant_crm_oauth_settings ADD COLUMN IF NOT EXISTS salesforce_preview_links_enabled integer NOT NULL DEFAULT 0;
