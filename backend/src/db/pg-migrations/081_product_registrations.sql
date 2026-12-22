-- ---------------------------------------------------------------------------
-- 081 — Product registration checks (Roadmap #85)
--
-- "Validate products registered in target country. Block distribution to
--  unregistered markets."
--
--
-- WHICH LEVEL: BRAND, NOT MOLECULE
-- --------------------------------
-- A marketing authorisation is granted for a PRODUCT — a trade name with a
-- specific formulation, strength and label — in a specific country, by that
-- country's regulator. It is not granted for a molecule. The same INN can be
-- authorised in a market under one company's brand and not another's, and a
-- company routinely holds an authorisation for a brand in one market while the
-- identical molecule is still under review in the next.
--
-- So registration hangs off `brands`, and the gate reads documents.brand_id.
-- Hanging it off `molecules` would have made "alphacillin is registered in
-- India" the recorded fact, which is not a fact any regulator asserts and which
-- would have passed promotional material for an unauthorised brand.
--
-- The molecule is still reachable through brands.molecule_id (migration 013)
-- for anyone who wants to report across it.
--
--
-- RELATIONSHIP TO brands.registered_countries
-- -------------------------------------------
-- brands.registered_countries has existed since 001_baseline.sql. It is a JSON
-- array of country codes, editable in the brand admin screen
-- (frontend/src/pages/admin/reference/brands.tsx) and surfaced in the master
-- data catalog — and READ BY NOTHING. No gate, no validator, no report
-- consults it. It is an unenforced annotation.
--
-- It is also structurally unable to become the gate's source: a registration
-- has a registration NUMBER (the thing quoted on the artwork and in the filing)
-- and an EFFECTIVE DATE (registrations commence, and a piece approved before
-- commencement is a different compliance question), and a bare array of
-- strings can hold neither. Widening it into an array of objects would change
-- the shape of a column five consumers already parse.
--
-- So this migration adds the table AND BACKFILLS FROM THAT COLUMN, so a tenant
-- who has already recorded their registered markets gets a gate that works the
-- first time they switch it on rather than one that blocks everything. The
-- backfill sets registration_number and effective_date NULL, which is honest:
-- the old column never held them.
--
-- The column is deliberately left in place and untouched. Removing it would
-- break the brand admin screen and the master-data catalog for a cleanup this
-- feature does not need, and the two are not in conflict — the column is the
-- brand's own summary annotation, the table is the authoritative per-country
-- record the gate reads.
--
--
-- THE OPT-IN FLAG
-- ---------------
-- stages.requires_product_registration, integer, DEFAULT 0 — the exact shape
-- and the exact rationale of stages.requires_isi_pi_link (migration 074), and
-- of is_medical_review, requires_esignature and issues_approval_code before it.
--
-- DEFAULT 0 is the load-bearing part. A compliance gate that switched itself on
-- everywhere would block in-flight documents across every tenant on the day it
-- deployed, which for a control like this is the worst possible way to
-- introduce it. A tenant turns it on for the specific stage their SOP says the
-- check belongs at, through the lifecycle designer they already use for the
-- other stage flags.
--
-- A NEW flag rather than a reuse of is_regulatory_review: plenty of lifecycles
-- will want this check at final approval or at a market-release stage rather
-- than at regulatory review, some will want it at more than one, and a
-- regulatory-review stage for non-promotional internal material has no target
-- market to check. Overloading an existing flag would make the gate
-- unconfigurable exactly where it matters.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS product_registrations (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id            integer NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  country_code        text NOT NULL,
  -- Present-and-false is a real, distinct state from absent: "we looked, and
  -- this product is NOT authorised here" is a recorded regulatory fact, and it
  -- is what an admin sets when an authorisation lapses or is withdrawn. The
  -- gate treats absent and false identically (both block), but the audit trail
  -- and the admin screen need to tell them apart.
  is_registered       integer NOT NULL DEFAULT 1 CHECK (is_registered IN (0, 1)),
  registration_number text,
  effective_date      text,
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- One row per product per market. A brand cannot be both registered and not
  -- registered in the same country, and the gate must never have to pick.
  UNIQUE (tenant_id, brand_id, country_code)
);

CREATE INDEX IF NOT EXISTS idx_product_registrations_lookup
  ON product_registrations (tenant_id, brand_id, country_code);

ALTER TABLE stages
  ADD COLUMN IF NOT EXISTS requires_product_registration integer NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- Backfill from brands.registered_countries — see the header.
--
-- Written as a per-brand loop with an EXCEPTION handler rather than one set
-- INSERT. registered_countries is a plain `text` column with no JSON
-- constraint on it and five years of hand-edited values behind it, so a single
-- malformed row would abort the whole migration; a per-row handler skips that
-- brand and keeps going. The obvious alternatives were both rejected: a WHERE
-- clause guarding the cast is not safe, because the planner is free to
-- evaluate the cast before the filter, and pg_input_is_valid() would pin this
-- migration to PostgreSQL 16+.
--
-- ON CONFLICT DO NOTHING so re-running is a no-op and so an admin's later,
-- richer entry is never overwritten by the annotation.
-- ---------------------------------------------------------------------------
DO $backfill$
DECLARE
  b RECORD;
BEGIN
  FOR b IN SELECT id, tenant_id, registered_countries FROM brands
           WHERE registered_countries IS NOT NULL AND btrim(registered_countries) <> ''
  LOOP
    BEGIN
      INSERT INTO product_registrations (tenant_id, brand_id, country_code, is_registered)
      SELECT b.tenant_id, b.id, upper(btrim(c)), 1
        FROM jsonb_array_elements_text(b.registered_countries::jsonb) AS c
       WHERE btrim(c) <> ''
      ON CONFLICT (tenant_id, brand_id, country_code) DO NOTHING;
    EXCEPTION WHEN others THEN
      -- Not an array, not valid JSON, or elements that are not strings. The
      -- annotation was never authoritative; skip this brand and let an admin
      -- enter its registrations properly.
      CONTINUE;
    END;
  END LOOP;
END
$backfill$;
