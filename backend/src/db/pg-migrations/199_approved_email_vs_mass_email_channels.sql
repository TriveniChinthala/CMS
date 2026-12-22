-- Two kinds of email, two channels.
--   email          : HEAD OFFICE MASS EMAIL. The CMS itself sends the approved material to a distribution list
--                    (publish-engine.ts, channel_type 'email'). Unchanged; its default label "Approved Email" was
--                    wrong for it and becomes "Mass Email (Head Office)" (only where a tenant has not renamed it).
--   approved_email : APPROVED EMAIL, sent one to one by sales reps from Salesforce / the iPad. Published only through
--                    Publish Content → CRM · Email (the Salesforce push); channel_type 'crm' so the CMS never mass-sends
--                    it, and the generic publish dialog never offers it. Its publication records, calendar entries
--                    and Publishing Analytics activity are kept apart from mass email.
-- Approved Email records written on "email" before this (services/crmEmailPublication.ts, migration 196) move to
-- approved_email, each with a system audit row (Part 11 §11.10(e)). Idempotent; services/publishing/channels.ts
-- ensureApprovedEmailChannel() gives tenants created later the same.

INSERT INTO publishing_channels
  (tenant_id, channel_code, channel_name, channel_type, description,
   is_active, requires_format_conversion, output_format, max_file_size_mb, supported_content_types, sort_order)
SELECT t.id, 'approved_email', 'Approved Email (rep-sent via CRM)', 'crm',
       'MLR-approved email template that sales reps send one to one from Salesforce or the iPad. Published through Publish Content → CRM · Email.',
       true, false, 'html', NULL, '["email"]'::jsonb, 2
  FROM tenants t
ON CONFLICT (tenant_id, channel_code) DO NOTHING;

UPDATE publishing_channels
   SET channel_name = 'Mass Email (Head Office)',
       description  = 'Head-office email the CMS sends to a distribution list (HCPs or patients). Inline CSS, 600px width. For rep-sent emails use Approved Email.',
       updated_at   = NOW()
 WHERE channel_code = 'email' AND channel_name = 'Approved Email';

WITH moved AS (
  UPDATE publication_records p
     SET channel_id = ae.id, updated_at = NOW()
    FROM publishing_channels ae, publishing_channels old
   WHERE ae.tenant_id = p.tenant_id AND ae.channel_code = 'approved_email'
     AND old.id = p.channel_id AND old.channel_code = 'email'
     AND p.metadata ->> 'source' = 'crm_email'
  RETURNING p.id, p.tenant_id, p.document_id, p.status, p.metadata
)
INSERT INTO system_audit_log
  (actor_id, actor_type, action, target_type, target_id, before_json, after_json, created_at, occurred_at, tenant_id,
   module, entity_type, entity_id, entity_label, reason, source, result)
SELECT NULL, 'system', 'crm_email_publication.channel_changed', 'document', m.document_id,
       jsonb_build_object('channel', 'email')::text,
       jsonb_build_object('channel', 'approved_email', 'status', m.status,
                          'crmEmailLifecycleId', (m.metadata ->> 'crm_email_lifecycle_id')::int)::text,
       to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), now(), m.tenant_id,
       'publishing', 'publication_record', m.id::text, m.metadata ->> 'email_template_key',
       'Approved Email (rep-sent) separated from Head Office mass email (migration 199)',
       'system', 'success'
  FROM moved m;
