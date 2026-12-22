-- Purge ALL documents, claims, and PI documents (and everything that
-- references them) for a single tenant. Scoped entirely by tenant_id — does
-- not touch any other tenant sharing this database, and does not touch
-- users, roles, workflow/lifecycle configuration, or object types.
--
-- Validated against the live schema (24 tables, all FK-verified via
-- information_schema, not assumed from migration files) and run end-to-end
-- against a local copy before handoff — see backend/scripts/
-- purge-tenant-content.ts for the equivalent, dry-runnable Node version this
-- was derived from.
--
-- document_transitions / esignatures / approval_codes are protected by a
-- 21 CFR Part 11 append-only audit-immutability trigger (pg-migrations/
-- 002_immutability_triggers.sql) — it rejects DELETEs while
-- audit_guard.enabled = 1. This script disables that guard for the duration
-- of this one transaction only and restores it before committing. That is
-- the same mechanism the app's own seed script uses for teardown/rebuild —
-- but know what it means: this is intentionally lifting a regulatory
-- audit-immutability control to remove that history. If document_transitions
-- / esignatures / approval_codes should be preserved instead, delete those
-- three lines (and the two audit_guard lines) from this script.
--
-- Usage: replace <TENANT_ID> below with the target tenant's numeric id,
-- then run the whole file as one script. It is already wrapped in a
-- transaction: if anything fails partway, everything rolls back and nothing
-- is deleted.

BEGIN;

-- Look up the id yourself first if you only know the slug:
--   SELECT id, name, slug FROM tenants WHERE slug = 'wockhardt';

UPDATE audit_guard SET enabled = 0 WHERE id = 1;

DELETE FROM annotation_replies           WHERE tenant_id = <TENANT_ID>;
DELETE FROM annotations                  WHERE tenant_id = <TENANT_ID>;
DELETE FROM asset_fingerprints           WHERE tenant_id = <TENANT_ID>;
DELETE FROM download_requests            WHERE tenant_id = <TENANT_ID>;
DELETE FROM claim_references             WHERE tenant_id = <TENANT_ID>;
DELETE FROM claim_pi_sections            WHERE tenant_id = <TENANT_ID>;
DELETE FROM claim_pairings               WHERE tenant_id = <TENANT_ID>;
DELETE FROM claim_approvals              WHERE tenant_id = <TENANT_ID>;
DELETE FROM claim_anchors                WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_claims              WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_comments            WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_references          WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_methods_of_delivery WHERE tenant_id = <TENANT_ID>;
DELETE FROM in_app_notifications         WHERE tenant_id = <TENANT_ID>;
DELETE FROM email_log                    WHERE tenant_id = <TENANT_ID>;
DELETE FROM assets                       WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_transitions         WHERE tenant_id = <TENANT_ID>;
DELETE FROM esignatures                  WHERE tenant_id = <TENANT_ID>;
DELETE FROM re_review_schedule           WHERE tenant_id = <TENANT_ID>;
DELETE FROM document_versions            WHERE tenant_id = <TENANT_ID>;
DELETE FROM pi_sections                  WHERE tenant_id = <TENANT_ID>;
DELETE FROM approval_codes               WHERE tenant_id = <TENANT_ID>;
DELETE FROM documents                    WHERE tenant_id = <TENANT_ID>;
DELETE FROM claims                       WHERE tenant_id = <TENANT_ID>;
DELETE FROM pi_documents                 WHERE tenant_id = <TENANT_ID>;

UPDATE audit_guard SET enabled = 1 WHERE id = 1;

COMMIT;
