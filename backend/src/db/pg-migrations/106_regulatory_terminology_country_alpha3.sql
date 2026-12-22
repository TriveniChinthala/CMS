-- ---------------------------------------------------------------------------
-- 106 — CMS-241: align regulatory_rules / terminology_rules country codes
-- to alpha-3 (this codebase's established convention).
--
-- Migrations 035 and 060 (and 056, before this same change) seeded these
-- tables with ISO 3166-1 alpha-2 codes ('IN', 'US', 'UK', 'DE', 'VN'). 056
-- and 060's seed VALUES are now written alpha-3 directly (see those files),
-- which also fixes the two self-healing re-seeders that read them —
-- ensureBaselineRegulatoryRules() and ensureBaselineTerminologyRules()
-- (services/compliance/regulatory-engine.ts /
-- services/terminologyRules.ts) re-execute those migration files' raw SQL
-- for any tenant still missing rows, so editing the source files fixes
-- future seeding, not just a one-time backfill.
--
-- This migration is the other half: an UPDATE for rows already inserted
-- under the old alpha-2 literals — migration 035's original 9 rows (which
-- have no self-healing re-seeder) on any environment, plus 056/060's rows
-- on any environment that ran them before this fix landed. Editing 035/056/
-- 060 themselves would not reach those — migrations don't re-run once
-- recorded.
--
-- normalizeCountry() (services/analytics/risk-scorer.ts) still bridges
-- alpha-2 and alpha-3 at read time, and stays: real document data
-- (documents.target_country / countries_json) genuinely can be alpha-2 for
-- this tenant, and every consumer of these two tables already normalizes
-- both sides before comparing (regulatory-engine.ts, terminologyRules.ts,
-- content-reuse-engine.ts, velocity-engine.ts, publish-validator.ts,
-- productRegistration.ts). This migration only changes what gets STORED for
-- new reference data, matching the write-side convention the admin UI at
-- frontend/src/pages/admin/reference/countries.tsx already uses
-- (ISO_ALPHA3_OPTIONS + toAlpha3()). 'UK' was also never valid ISO 3166-1
-- alpha-2 (the real code is 'GB'); alpha-3 'GBR' has no such ambiguity.
-- ---------------------------------------------------------------------------

UPDATE regulatory_rules
   SET country_code = CASE country_code
         WHEN 'IN' THEN 'IND'
         WHEN 'US' THEN 'USA'
         WHEN 'UK' THEN 'GBR'
         WHEN 'DE' THEN 'DEU'
         WHEN 'VN' THEN 'VNM'
         ELSE country_code
       END
 WHERE country_code IN ('IN', 'US', 'UK', 'DE', 'VN');

UPDATE terminology_rules
   SET scope_country_code = CASE scope_country_code
         WHEN 'IN' THEN 'IND'
         WHEN 'US' THEN 'USA'
         WHEN 'UK' THEN 'GBR'
         WHEN 'DE' THEN 'DEU'
         WHEN 'VN' THEN 'VNM'
         ELSE scope_country_code
       END
 WHERE scope_country_code IN ('IN', 'US', 'UK', 'DE', 'VN');
