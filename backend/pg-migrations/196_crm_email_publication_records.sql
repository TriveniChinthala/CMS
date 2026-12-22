-- Approved Emails on the Publishing dashboards (services/crmEmailPublication.ts).
-- The dashboards count what is in market from publication_records; the Salesforce push of an Approved Email only
-- changed crm_email_template_lifecycle. From now on every publish, withdraw, expiry and supersede keeps one
-- publication record per published email version (on its review document, channel "email") in step. This records
-- the versions published before that, once: live ones as active, the rest as recalled (withdrawn) or expired.
-- Only versions that reached the CRM (crm_published_at set) and have a review document; idempotent.
-- Each record it adds gets its own system audit row (actor "system", Part 11 §11.10(e)); the boot-time
-- backfillAuditChains() links those rows into the tamper-evidence chain.
WITH added AS (
INSERT INTO publication_records
  (tenant_id, document_id, channel_id, version_published, approval_code, published_format,
   published_by, published_at, expires_at, status, recall_reason, recalled_at, recalled_by,
   publication_notes, metadata)
SELECT l.tenant_id, l.document_id, ch.id, COALESCE(l.version, 1), l.mlr_reference, 'html',
       COALESCE(l.approved_by, l.submitted_by),
       -- Stored as UTC text ("YYYY-MM-DD HH:MM:SS", or ISO); a bare date ends at 23:59:59 UTC.
       CAST(l.crm_published_at AS timestamp) AT TIME ZONE 'UTC',
       CASE WHEN COALESCE(l.approved_valid_until, l.valid_until, '') = '' THEN NULL
            WHEN LENGTH(COALESCE(l.approved_valid_until, l.valid_until)) = 10
            THEN (CAST(COALESCE(l.approved_valid_until, l.valid_until) AS timestamp) + INTERVAL '23 hours 59 minutes 59 seconds') AT TIME ZONE 'UTC'
            ELSE CAST(COALESCE(l.approved_valid_until, l.valid_until) AS timestamp) AT TIME ZONE 'UTC' END,
       CASE l.crm_status WHEN 'published' THEN 'active' WHEN 'withdrawn' THEN 'recalled' ELSE 'expired' END,
       CASE WHEN l.crm_status = 'withdrawn' THEN COALESCE(l.withdrawal_reason, 'Withdrawn from the CRM') END,
       CASE WHEN l.crm_status = 'withdrawn' AND l.withdrawn_at IS NOT NULL
            THEN CAST(l.withdrawn_at AS timestamp) AT TIME ZONE 'UTC' END,
       CASE WHEN l.crm_status = 'withdrawn' THEN l.withdrawn_by END,
       'Approved Email "' || COALESCE(l.template_name, l.email_template_key) || '" v' || COALESCE(l.version, 1) || ' in the CRM',
       jsonb_build_object('source', 'crm_email', 'crm_email_lifecycle_id', l.id,
                          'crm_template_id', l.crm_template_id, 'email_template_key', l.email_template_key)
  FROM crm_email_template_lifecycle l
  JOIN LATERAL (
    SELECT id FROM publishing_channels c
     WHERE c.tenant_id = l.tenant_id AND c.channel_code = 'email'
     ORDER BY c.id LIMIT 1
  ) ch ON true
  JOIN documents d ON d.id = l.document_id AND d.tenant_id = l.tenant_id
 WHERE l.document_id IS NOT NULL
   AND COALESCE(l.crm_published_at, '') <> ''
   AND l.crm_status IN ('published', 'withdrawn', 'expired', 'superseded')
   AND COALESCE(l.approved_by, l.submitted_by) IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM publication_records p
      WHERE p.document_id = l.document_id AND p.channel_id = ch.id
        AND p.metadata ->> 'crm_email_lifecycle_id' = l.id::text
   )
  RETURNING id, tenant_id, document_id, status, metadata
)
INSERT INTO system_audit_log
  (actor_id, actor_type, action, target_type, target_id, after_json, created_at, occurred_at, tenant_id,
   module, entity_type, entity_id, entity_label, reason, source, result)
SELECT NULL, 'system', 'crm_email_publication.' || a.status, 'document', a.document_id,
       jsonb_build_object('status', a.status, 'crmEmailLifecycleId', (a.metadata ->> 'crm_email_lifecycle_id')::int,
                          'crmTemplateId', a.metadata ->> 'crm_template_id', 'backfill', true)::text,
       to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), now(), a.tenant_id,
       'publishing', 'publication_record', a.id::text, a.metadata ->> 'email_template_key',
       'Recorded once for an Approved Email published to the CRM before publication records were kept (migration 196)',
       'system', 'success'
  FROM added a;
