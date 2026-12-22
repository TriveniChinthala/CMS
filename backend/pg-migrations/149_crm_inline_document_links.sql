-- Migration 149: put the documents' preview links inside the email body.
--
-- On (the default), publishing a template that places {{attachments}} replaces that element with the labelled
-- CMS preview link of every document (the main one first) in the body Salesforce receives: "label: https://<cms>/v/<token>".
-- Salesforce just sends the body and the iPad needs no attachment picker, so a document can no longer go missing
-- on the way; the file stays schemaVersion 1 and allowedContentCmsDocumentIds is sent empty. Off keeps the earlier
-- way: the {{attachments}} element, ids in the payload and links in the template file for reps to choose from.
ALTER TABLE tenant_crm_oauth_settings ADD COLUMN IF NOT EXISTS inline_document_links_enabled integer NOT NULL DEFAULT 1;
