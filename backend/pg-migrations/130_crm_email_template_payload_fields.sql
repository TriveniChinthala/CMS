-- Migration 130: CRM Approved Email payload fields.
--
-- Stores the Salesforce `/cms/v1/email-template` metadata alongside the
-- immutable content snapshot, so what is pushed to the CRM is exactly what the
-- reviewer approved (no hard-coded brand / SKU / MLR defaults at publish time).
--
--   cms_document_id        – upsert key in Salesforce (Email_Template__c.CMS_Document_Id__c)
--   template_name          – Template_Name__c
--   brand / language       – Brand__c / Language__c (English | Hindi | Other)
--   product_sku_code       – matched to Product__c.SKU_Code__c
--   mlr_reference          – MLR_Reference__c
--   allowed_content_ids    – JSON array of Approved_Content__c cmsDocumentIds
--   asset_url / content_hash / asset_key – template JSON file (schemaVersion 1)
--                            pushed to S3; hash is SHA-256 of that file.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS cms_document_id     text,
  ADD COLUMN IF NOT EXISTS template_name       text,
  ADD COLUMN IF NOT EXISTS brand               text,
  ADD COLUMN IF NOT EXISTS language            text,
  ADD COLUMN IF NOT EXISTS product_sku_code    text,
  ADD COLUMN IF NOT EXISTS mlr_reference       text,
  ADD COLUMN IF NOT EXISTS allowed_content_ids text,
  ADD COLUMN IF NOT EXISTS asset_key           text,
  ADD COLUMN IF NOT EXISTS asset_url           text,
  ADD COLUMN IF NOT EXISTS content_hash        text;

-- One live CRM document id per tenant (a cmsDocumentId is the CRM upsert key).
CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_etl_active_cms_document_id
  ON crm_email_template_lifecycle (tenant_id, cms_document_id)
  WHERE cms_document_id IS NOT NULL
    AND crm_status IN ('pending_approval', 'published');
