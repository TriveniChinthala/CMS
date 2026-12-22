-- CMS-73 — non-medical users could create non-promotional documents.
--
-- "Non-promotional" is expressed on two independent axes:
--   1. content_taxonomy.content_type_flag  (the document type)
--   2. object_types                        (the material class, e.g. the
--      "Non-Promotional Material" type with id_prefix WCK-NP and its own
--      "Non-Promotional Medical Approval" lifecycle)
--
-- documents.content_type is derived from axis 1 only, and roles.content_type_access
-- gated axis 1 only. Axis 2 had no content-type column at all — its nature was
-- implied by slug and prefix. So a promotional-only user could pick the
-- non-promotional OBJECT type, pair it with a promotional DOCUMENT type, and
-- create a WCK-NP document on the medical approval workflow while
-- documents.content_type read 'promotional'.
--
-- Give axis 2 an explicit flag so it can be gated and kept consistent with axis 1.
-- NULL means "unclassified" and stays unrestricted, so existing tenants that
-- never split their object types are unaffected.
ALTER TABLE object_types ADD COLUMN IF NOT EXISTS content_type_flag text;

ALTER TABLE object_types DROP CONSTRAINT IF EXISTS object_types_content_type_flag_check;
ALTER TABLE object_types ADD CONSTRAINT object_types_content_type_flag_check
  CHECK (content_type_flag IS NULL OR content_type_flag IN ('promotional', 'non_promotional'));

-- Backfill the standard pair seeded by the Wockhardt/solution templates. Matched
-- on slug rather than name so it is locale-independent. Anything else is left
-- NULL (unrestricted) — a tenant admin classifies those deliberately.
UPDATE object_types
   SET content_type_flag = 'non_promotional'
 WHERE content_type_flag IS NULL
   AND slug = 'non-promotional-material';

UPDATE object_types
   SET content_type_flag = 'promotional'
 WHERE content_type_flag IS NULL
   AND slug = 'promotional-material';
