-- Migration 147: keep the request body of the last publish attempt.
--
-- The exact JSON sent to Salesforce (the 14 fields: cmsDocumentId, subject, bodyText, assetUrl, contentHash, ...)
-- is stored with the template, so what was sent can be read back and compared with what Salesforce and the iPad
-- received, without a log or a packet capture. It holds no secret: the Salesforce token travels in a header.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_publish_payload text;
