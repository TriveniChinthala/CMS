-- ---------------------------------------------------------------------------
-- 069 — Controlled vocabularies (Roadmap #23)
--
-- Admin-managed picklist values, shared across metadata fields.
--
-- Today a select-type field_definitions row carries its options inline in
-- config_json (`{"options": [...]}` for single_select/multi_select,
-- `{"choices": [...]}` for audience_picker/channel_picker — see
-- resolvePickerOptions in routes/object-types.ts). That works, but every field
-- owns its own private copy: "Audience" on the Brochure content type and
-- "Audience" on the Detail Aid content type are unrelated lists that drift
-- apart, and there is no place an admin can go to see or govern the tenant's
-- terminology. In an MLR system that drift is not cosmetic — it is what makes
-- "HCP" and "Healthcare Professional" two different values in the same report.
--
-- These two tables are the shared, governed source. The link from a field to a
-- vocabulary is an OPTIONAL `vocabulary_id` added to the field's existing
-- config_json, NOT a new column and NOT a replacement for inline options:
-- every existing row with inline options and no vocabulary_id keeps resolving
-- exactly as it does today. See services/controlledVocabulary.ts.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS controlled_vocabularies (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text    NOT NULL,
  -- The stable handle. Names get renamed for presentation ("Audience" ->
  -- "Target Audience"); a slug that survives that rename is what makes it safe
  -- to reference a vocabulary from somewhere other than its primary key later.
  slug       text    NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, slug),
  UNIQUE (tenant_id, name)
);

-- ---------------------------------------------------------------------------
-- The values.
--
-- `is_active` rather than DELETE is the whole point of the table.
--
-- Documents store the VALUE string in their data_json, not a foreign key to
-- this table (that is how select fields have always worked, and changing it
-- would mean rewriting every historical data_json). So a value that is hard
-- deleted leaves every document that already selected it displaying a bare,
-- unlabelled string — in a regulated library, approved material silently
-- losing the label it was approved under. Deactivating instead keeps the row,
-- and therefore the label, available for display forever while removing it
-- from the options offered on new documents.
--
-- UNIQUE(vocabulary_id, value) is on VALUE, not label: the value is what lands
-- in data_json and what reporting groups by, so it is the thing that must be
-- unambiguous. Two values may share a label.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS controlled_vocabulary_values (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Carries its own tenant_id, like document_binder_members does, so it can be
  -- registered in TENANT_SCOPED_TABLES and get the automatic tenant predicate
  -- rather than being scoped only through its parent row.
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vocabulary_id integer NOT NULL REFERENCES controlled_vocabularies(id) ON DELETE CASCADE,
  value         text    NOT NULL,
  label         text    NOT NULL,
  order_index   integer NOT NULL DEFAULT 0,
  is_active     integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (vocabulary_id, value)
);

-- The resolver's only query: the ordered active values of one vocabulary.
CREATE INDEX IF NOT EXISTS idx_controlled_vocabulary_values_vocab
  ON controlled_vocabulary_values(tenant_id, vocabulary_id, order_index);
