-- ---------------------------------------------------------------------------
-- 096 — Module e-signatures and module approval codes (OPTIONAL, TENANT-GATED)
--
-- Two things a tenant MAY require when a module is approved:
--   * a 21 CFR Part 11-style electronic signature on the approval, and
--   * a durable approval code printed on the module.
--
-- Both default OFF. A tenant that does not opt in sees the approve flow it
-- already has, byte for byte. That is the primary constraint on this whole
-- migration: it is additive, and it is not a behaviour change for anybody who
-- did not ask for it.
--
--
-- ===========================================================================
-- DECISION 1: A DEDICATED text_asset_esignatures TABLE, NOT `esignatures`
-- ===========================================================================
-- The obvious move is to reuse `esignatures`. It is the wrong one, for reasons
-- that are structural rather than stylistic:
--
--   * esignatures.document_id and .document_version_id are both NOT NULL, and
--     document_version_id is a foreign key to document_versions. A module is
--     not a document and has no document version. Making them nullable would
--     weaken a constraint that currently guarantees every signature in that
--     table is bound to a specific, immutable version of a specific piece of
--     material — which is the entire evidentiary value of the table.
--
--   * services/document.ts's captureEsignature is hard-wired to a document /
--     version / stage-meaning flow. It is not a function a module approval can
--     call.
--
--   * The table is append-only by trigger and hash-chained. Threading a second,
--     differently-shaped kind of row through that chain would mean the chain no
--     longer attests to one homogeneous claim.
--
-- So: the same CONCEPTUAL shape (signer snapshot, meaning, statement text,
-- binding hash, intent, signed_at), scoped to text_asset_id instead of
-- document_id, in its own table.
--
--
-- ===========================================================================
-- DECISION 2: IT *IS* HASH-CHAINED
-- ===========================================================================
-- This was a real choice and it could defensibly have gone the other way,
-- since the feature is optional and tenant-gated. It is chained because the
-- cost turned out to be small and the asymmetry would have been hard to
-- defend:
--
--   * services/audit.ts's chainRow(rawDb, table, rowId) is ALREADY GENERIC over
--     any registered table — it reads CHAIN_SPECS[table], takes that table's
--     advisory lock, and writes prev_hash / row_hash. Registering a fourth
--     table is three small additions (the ChainTable union member, a CHAIN_SPECS
--     entry, an ADVISORY_LOCK_KEYS entry) plus the two columns and two triggers
--     below. No new machinery.
--
--   * An UNCHAINED module signature would be a 21 CFR Part 11 signature that a
--     database administrator could alter without detection, sitting beside
--     document signatures that they could not. A tenant turns this on precisely
--     because they want module approvals to carry the same weight as document
--     approvals; a weaker record would quietly not deliver that.
--
-- The append-only trigger pair below mirrors esignatures' exactly, including
-- the single permitted exception: the one-time hash backfill, allowed only
-- while row_hash IS NULL and only when every other column is unchanged.
-- ===========================================================================

CREATE TABLE IF NOT EXISTS text_asset_esignatures (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  text_asset_id         integer NOT NULL REFERENCES text_assets(id),
  signer_user_id        integer NOT NULL REFERENCES users(id),
  -- SNAPSHOTS, not joins. A signature must still read correctly years later,
  -- after the signer has been renamed, changed email, or left. Same reasoning
  -- esignatures' own signer_*_snapshot columns carry.
  signer_name_snapshot  text NOT NULL,
  signer_email_snapshot text NOT NULL,
  -- What the signer asserted. Defaulted by the service, never by the database,
  -- so the sentence a tenant configures is the one that gets stored.
  meaning               text NOT NULL,
  statement_text        text NOT NULL,
  -- sha256 over the module CONTENT + module_payload at the moment of signing.
  -- This is what makes the signature bind to specific words: an approved module
  -- is immutable, so the hash should never stop matching — and if it ever does,
  -- that is exactly the finding this column exists to produce.
  binding_hash          text NOT NULL,
  intent                text,
  ip_address            text,
  user_agent            text,
  signed_at             timestamptz NOT NULL DEFAULT NOW(),
  created_at            timestamptz NOT NULL DEFAULT NOW(),
  -- Tamper-evidence chain, written once by services/audit.ts's chainRow.
  prev_hash             text,
  row_hash              text
);

CREATE INDEX IF NOT EXISTS idx_text_asset_esignatures_asset
  ON text_asset_esignatures (tenant_id, text_asset_id);

-- Immutable; the sole exception is the one-time hash backfill. A verbatim
-- mirror of esignatures_no_update() in 002_immutability_triggers.sql, over this
-- table's own columns.
CREATE OR REPLACE FUNCTION text_asset_esignatures_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
       OLD.row_hash IS NULL
       AND NEW.id                    IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id             IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.text_asset_id         IS NOT DISTINCT FROM OLD.text_asset_id
       AND NEW.signer_user_id        IS NOT DISTINCT FROM OLD.signer_user_id
       AND NEW.signer_name_snapshot  IS NOT DISTINCT FROM OLD.signer_name_snapshot
       AND NEW.signer_email_snapshot IS NOT DISTINCT FROM OLD.signer_email_snapshot
       AND NEW.meaning               IS NOT DISTINCT FROM OLD.meaning
       AND NEW.statement_text        IS NOT DISTINCT FROM OLD.statement_text
       AND NEW.binding_hash          IS NOT DISTINCT FROM OLD.binding_hash
       AND NEW.intent                IS NOT DISTINCT FROM OLD.intent
       AND NEW.ip_address            IS NOT DISTINCT FROM OLD.ip_address
       AND NEW.user_agent            IS NOT DISTINCT FROM OLD.user_agent
       AND NEW.signed_at             IS NOT DISTINCT FROM OLD.signed_at
       AND NEW.created_at            IS NOT DISTINCT FROM OLD.created_at
     )
  THEN
    RAISE EXCEPTION 'text_asset_esignatures rows are immutable (append-only)';
  END IF;
  RETURN NEW;
END;
$$;

-- Postgres has no IF NOT EXISTS for trigger creation, so both are dropped
-- first — that is what makes this migration re-runnable, and the function above
-- already is via CREATE OR REPLACE.
--
-- DO NOT write the two words "create" and "trigger" followed by an identifier
-- anywhere in a comment in this directory. normalizeMigrationSqlForPostgres
-- (db/pg/index.ts) rewrites that pattern into an injected
-- `DROP TRIGGER IF EXISTS <word> ON <table>;` + newline, and it does not know
-- what a comment is — the injected semicolon ends the `--` line and the rest of
-- the sentence is then parsed as SQL. This exact paragraph caused a fatal
-- boot-time migration failure ("syntax error at or near \"no\"") until it was
-- reworded.
DROP TRIGGER IF EXISTS trg_text_asset_esignatures_no_update ON text_asset_esignatures;
CREATE TRIGGER trg_text_asset_esignatures_no_update
BEFORE UPDATE ON text_asset_esignatures
FOR EACH ROW EXECUTE FUNCTION text_asset_esignatures_no_update();

DROP TRIGGER IF EXISTS trg_text_asset_esignatures_no_delete ON text_asset_esignatures;
CREATE TRIGGER trg_text_asset_esignatures_no_delete
BEFORE DELETE ON text_asset_esignatures
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('text_asset_esignatures rows cannot be deleted (append-only)');


-- ===========================================================================
-- DECISION 3: MODULE CODES REUSE THE FORMAT LOGIC, NOT THE TABLES
-- ===========================================================================
-- approval_codes.document_id is nullable, so a module-scoped code COULD have
-- lived there with a new nullable text_asset_id. The blocker is one table
-- further up: approval_code_templates.object_type_id is NOT NULL and is a
-- foreign key to object_types. Issuing module codes through
-- generateAndPersistCode would therefore require inventing an object_types row
-- ("Module") that exists purely to satisfy that FK — and object_types is
-- enumerated directly by the Workflows and Content Types admin screens, so that
-- invented row would appear to administrators as a content type they can build
-- lifecycles for. Creating a visible, configurable, meaningless object in two
-- unrelated admin screens is a considerably worse outcome than a small table
-- here.
--
-- What IS reused is the part worth reusing: services/approvalCode.ts's
-- `interpretTemplate` is a PURE function over a template string and a context.
-- It already implements {BRAND:3}, {COUNTRY:3}, {QTR}, {YY} and {SEQ:4} —
-- every token the module format needs — with the padding and truncation rules
-- the rest of this system's codes follow. Reimplementing that would have been
-- a second {PLACEHOLDER:N} parser that renders MOD- codes almost but not quite
-- like every other code in the product.
--
-- So the FORMAT logic is shared and only the SEQUENCE and the STORAGE are new.
--
-- One row per code shape per tenant. `scope` is the rendered template with the
-- SEQ token removed, exactly the namespacing approvalCode.ts's buildSeqScope
-- uses: MOD-EMP-IND-Q2-26-#### counts independently of MOD-EMP-VNM-Q4-25-####,
-- because a sequence that spanned markets would make the code say less than it
-- appears to.
--
-- Incremented with INSERT ... ON CONFLICT DO UPDATE ... RETURNING, which is
-- atomic under concurrency without needing the advisory lock
-- generateAndPersistCode takes for its more complicated multi-table case.
CREATE TABLE IF NOT EXISTS text_asset_code_sequences (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope      text NOT NULL,
  next_seq   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT text_asset_code_sequences_tenant_scope_key UNIQUE (tenant_id, scope)
);


-- ---------------------------------------------------------------------------
-- What an approved module carries once either feature is on
-- ---------------------------------------------------------------------------
-- Both NULLABLE, and they stay NULL forever for tenants that never opt in —
-- which is every tenant today. A NOT NULL DEFAULT here would have asserted that
-- existing approved modules carry a code or a signature, which they do not.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS esignature_id integer REFERENCES text_asset_esignatures(id);

ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS approval_code text;


-- ---------------------------------------------------------------------------
-- The two tenant switches
-- ---------------------------------------------------------------------------
-- Real typed columns on the existing wide tenant_settings row, following the
-- convention enforce_division_scope / audit_log_enabled / ai_precheck_auto_trigger
-- already set: `integer NOT NULL DEFAULT 0`. tenant_settings is one row per
-- tenant with typed columns, NOT a JSON key-value store, and adding these as
-- JSON would have made them the only two settings in the table that no query
-- can filter on.
--
-- DEFAULT 0 is the whole safety of this migration: every tenant is opted out
-- the moment it runs, and the approve flow is unchanged for all of them.
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS module_esignature_required integer NOT NULL DEFAULT 0;

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS module_approval_code_required integer NOT NULL DEFAULT 0;
