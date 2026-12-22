-- PostgreSQL baseline schema for wockhardt (translated 1:1 from the SQLite
-- schema at docs/schema.sqlite.sql — 77 SQLite migrations flattened).
--
-- Translation rules (same as the reference PG migration):
--   INTEGER PRIMARY KEY AUTOINCREMENT -> integer GENERATED ALWAYS AS IDENTITY
--   INTEGER (incl. 0/1 booleans)      -> integer
--   TEXT / DATETIME                   -> text
--   REAL                              -> double precision
--   DEFAULT CURRENT_TIMESTAMP
--     / DEFAULT (datetime('now'))     -> DEFAULT to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')
--   strftime ISO defaults preserved with their exact string shape.
-- Tables are ordered so every FK target is created before its referencer.
-- `migrations`, `sqlite_sequence`, and the SQLite append-only triggers are
-- intentionally omitted (runner owns `migrations`; triggers noted in report).

CREATE TABLE tenants (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                text NOT NULL,
  slug                text UNIQUE NOT NULL,
  logo_url            text,
  primary_color       text DEFAULT '#3B3B98',
  status              text DEFAULT 'active',
  company_type        text,
  home_country        text,
  operating_countries text,
  compliance_profile  text,
  settings            text,
  created_at          text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  logo_path           text,
  logo_display_name   text,
  secondary_color     text,
  tagline             text,
  display_name        text,
  updated_at          text
);

CREATE TABLE super_admins (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  name          text,
  created_at    text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE system_audit_log (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id    integer,
  actor_type  text,
  action      text,
  target_type text,
  target_id   integer,
  before_json text,
  after_json  text,
  ip_address  text,
  user_agent  text,
  created_at  text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- CMS-83: hash chain, see pg-migrations/014_system_audit_log_hash_chain.sql.
  prev_hash   text,
  row_hash    text
);

CREATE TABLE audit_guard (
  id      integer PRIMARY KEY CHECK (id = 1),
  enabled integer NOT NULL DEFAULT 1
);

CREATE TABLE roles (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL,
  name        text,
  slug        text,
  description text,
  is_system   integer DEFAULT 0,
  created_at  text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  content_type_access text NOT NULL DEFAULT 'both'
    CHECK (content_type_access IN ('promotional', 'non_promotional', 'both')),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id)
);

CREATE TABLE users (
  id                           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                    integer NOT NULL,
  email                        text NOT NULL,
  password_hash                text NOT NULL,
  name                         text,
  status                       text DEFAULT 'active',
  last_login_at                text,
  created_at                   text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  password_changed_at          text,
  display_name                 text,
  avatar_path                  text,
  timezone                     text NOT NULL DEFAULT 'Asia/Kolkata',
  default_landing              text NOT NULL DEFAULT 'tasks',
  email_notifications_enabled  integer NOT NULL DEFAULT 1,
  notification_prefs_json      text,
  manager_user_id              integer REFERENCES users(id) ON DELETE SET NULL,
  designer_type                text,
  UNIQUE (tenant_id, email),
  CHECK (default_landing IN ('tasks', 'documents', 'insights')),
  CHECK (email_notifications_enabled IN (0, 1)),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id)
);

CREATE TABLE brands (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  launch_year integer,
  registered_countries text NOT NULL DEFAULT '[]',
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE molecules (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  inn_name text NOT NULL,
  atc_code text,
  therapeutic_class text,
  route_of_administration text,
  strengths text NOT NULL DEFAULT '[]',
  is_combination integer NOT NULL DEFAULT 0,
  parent_molecule_ids text NOT NULL DEFAULT '[]',
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE therapy_areas (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  parent_id integer REFERENCES therapy_areas(id),
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE object_types (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  slug text NOT NULL,
  icon text,
  id_prefix text NOT NULL,
  default_expiry_months integer NOT NULL DEFAULT 24,
  description text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  sequence_counter integer NOT NULL DEFAULT 0,
  content_type_flag text CHECK (content_type_flag IS NULL OR content_type_flag IN ('promotional', 'non_promotional')),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE content_taxonomy (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  type_code text NOT NULL,
  type_label text NOT NULL,
  description text,
  category text,
  display_order integer NOT NULL,
  is_active integer NOT NULL DEFAULT 1,
  is_standard integer NOT NULL DEFAULT 1,
  created_at text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  content_type_flag text CHECK (content_type_flag IN ('promotional', 'non_promotional')),
  UNIQUE (tenant_id, type_code)
);

CREATE TABLE countries_in_scope (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  country_code text NOT NULL,
  country_name text,
  is_home integer NOT NULL DEFAULT 0,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(tenant_id, country_code)
);

CREATE TABLE country_calendars (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  country_code text NOT NULL,
  country_name text NOT NULL,
  work_week_pattern text NOT NULL,
  alternating_saturday_pattern text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, country_code)
);

CREATE TABLE country_holidays (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  country_calendar_id integer NOT NULL REFERENCES country_calendars(id) ON DELETE CASCADE,
  holiday_date text NOT NULL,
  label text NOT NULL,
  is_recurring integer NOT NULL DEFAULT 0,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (country_calendar_id, holiday_date)
);

CREATE TABLE business_units (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE divisions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  business_unit_id integer REFERENCES business_units(id),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE user_divisions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  division_id integer NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, user_id, division_id)
);

CREATE TABLE regulatory_authorities (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  country_code text,
  framework text,
  region text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE languages (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id),
  name             text NOT NULL,
  slug             text NOT NULL,
  country_association text NOT NULL DEFAULT 'common'
                   CHECK (country_association IN ('common', 'country-specific')),
  countries_json   text,
  status           text NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'inactive')),
  sort_order       integer NOT NULL DEFAULT 0,
  created_at       text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE lifecycles (
  id                          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                   integer NOT NULL,
  object_type_id              integer NOT NULL,
  name                        text NOT NULL,
  slug                        text NOT NULL,
  version                     integer NOT NULL DEFAULT 1,
  is_active                   integer NOT NULL DEFAULT 0,
  applies_to_conditions_json  text,
  created_at                  text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  default_sla_days            integer,
  FOREIGN KEY (tenant_id)      REFERENCES tenants (id),
  FOREIGN KEY (object_type_id) REFERENCES object_types (id),
  UNIQUE (tenant_id, object_type_id, slug, version)
);

CREATE TABLE document_states (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  slug        text NOT NULL,
  description text,
  color       text NOT NULL DEFAULT '#64748B',
  sort_order  integer NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE stages (
  id                            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                     integer NOT NULL,
  lifecycle_id                  integer NOT NULL,
  name                          text NOT NULL,
  slug                          text NOT NULL,
  order_index                   integer NOT NULL DEFAULT 0,
  color                         text DEFAULT '#64748B',
  icon                          text DEFAULT 'Circle',
  owner_role_id                 integer,
  sla_days                      integer,
  sla_warning_pct               integer DEFAULT 80,
  is_medical_review             integer DEFAULT 0,
  is_legal_review               integer DEFAULT 0,
  is_regulatory_review          integer DEFAULT 0,
  issues_approval_code          integer DEFAULT 0,
  requires_esignature           integer DEFAULT 0,
  esign_meaning_required        integer DEFAULT 0,
  applies_watermark             integer DEFAULT 0,
  parallel_approvers_required   integer DEFAULT 1,
  triggers_re_review            integer DEFAULT 0,
  re_review_months              integer DEFAULT 24,
  entry_actions_json            text,
  exit_actions_json             text,
  required_fields_json          text,
  required_attachments_json     text,
  created_at                    text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  layout_x                      double precision NOT NULL DEFAULT 0,
  layout_y                      double precision NOT NULL DEFAULT 0,
  requires_assets_before_entry  integer NOT NULL DEFAULT 0,
  requires_claims_before_entry  integer NOT NULL DEFAULT 0,
  document_state_id             integer REFERENCES document_states(id) ON DELETE SET NULL,
  FOREIGN KEY (tenant_id)     REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id)  REFERENCES lifecycles (id) ON DELETE CASCADE,
  FOREIGN KEY (owner_role_id) REFERENCES roles (id),
  UNIQUE (lifecycle_id, slug)
);

CREATE TABLE transitions (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL,
  lifecycle_id        integer NOT NULL,
  from_stage_id       integer NOT NULL,
  to_stage_id         integer NOT NULL,
  action_label        text NOT NULL,
  action_type         text NOT NULL DEFAULT 'forward',
  required_role_id    integer,
  require_comment     integer DEFAULT 0,
  require_esignature  integer DEFAULT 0,
  conditions_json     text,
  created_at          text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  FOREIGN KEY (tenant_id)         REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id)      REFERENCES lifecycles (id) ON DELETE CASCADE,
  FOREIGN KEY (from_stage_id)     REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (to_stage_id)       REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (required_role_id)  REFERENCES roles (id)
);

CREATE TABLE stage_permissions (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL,
  stage_id    integer NOT NULL,
  role_id     integer NOT NULL,
  action      text NOT NULL,
  allowed     integer NOT NULL DEFAULT 1,
  created_at  text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (stage_id)  REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (role_id)   REFERENCES roles (id)  ON DELETE CASCADE,
  UNIQUE (stage_id, role_id, action)
);

CREATE TABLE lifecycle_designer_history (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL,
  lifecycle_id  integer NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('undo', 'redo')),
  snapshot_json text NOT NULL,
  created_at    text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  FOREIGN KEY (tenant_id)    REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id) REFERENCES lifecycles (id) ON DELETE CASCADE
);

CREATE TABLE role_permissions (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL,
  role_id        integer NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key text NOT NULL,
  created_at     text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  UNIQUE (tenant_id, role_id, permission_key)
);

CREATE TABLE permissions (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL,
  role_id    integer,
  action     text,
  scope_json text,
  created_at text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (role_id) REFERENCES roles (id)
);

CREATE TABLE user_roles (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL,
  user_id    integer,
  role_id    integer,
  scope_json text,
  created_at text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (role_id) REFERENCES roles (id)
);

CREATE TABLE delegations (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  delegator_user_id integer NOT NULL REFERENCES users(id),
  delegate_user_id integer NOT NULL REFERENCES users(id),
  start_date text NOT NULL,
  end_date text NOT NULL,
  reason text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  cancelled_at text,
  cancelled_by integer REFERENCES users(id),
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  CHECK (delegator_user_id != delegate_user_id),
  CHECK (start_date <= end_date)
);

CREATE TABLE skus (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  brand_id integer NOT NULL REFERENCES brands(id),
  code text NOT NULL,
  label text NOT NULL,
  strength text,
  dosage_form text,
  pack_size text,
  is_active integer NOT NULL DEFAULT 1,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  molecule_id integer REFERENCES molecules(id),
  therapy_area_id integer REFERENCES therapy_areas(id),
  UNIQUE (tenant_id, brand_id, code)
);

CREATE TABLE indications (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  molecule_id integer NOT NULL REFERENCES molecules(id),
  code text NOT NULL,
  label text NOT NULL,
  display_order integer,
  is_active integer NOT NULL DEFAULT 1,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, molecule_id, code)
);

CREATE TABLE pi_documents (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  brand_id integer REFERENCES brands(id),
  country_code text,
  version text NOT NULL,
  effective_date text,
  source_url text,
  supersedes_pi_id integer REFERENCES pi_documents(id),
  status text NOT NULL DEFAULT 'active',
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- CMS-80: optional attached PDF. See pg-migrations/014_pi_document_attachment.sql.
  file_path text,
  file_name text,
  file_size integer,
  storage_provider text NOT NULL DEFAULT 'local'
);

CREATE TABLE pi_sections (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id),
  pi_document_id  integer NOT NULL REFERENCES pi_documents(id) ON DELETE CASCADE,
  section_name    text NOT NULL,
  section_code    text,
  content         text,
  ordinal         integer NOT NULL DEFAULT 0,
  created_at      text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (pi_document_id, section_name)
);

CREATE TABLE claims (
  id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              integer NOT NULL REFERENCES tenants(id),
  claim_text             text NOT NULL,
  claim_type             text NOT NULL,
  brand_id               integer REFERENCES brands(id),
  molecule_id            integer REFERENCES molecules(id),
  approval_status        text NOT NULL DEFAULT 'draft',
  approved_at            text,
  approved_by            integer REFERENCES users(id) ON DELETE SET NULL,
  expires_at             text,
  withdrawn_at           text,
  withdrawn_by           integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason       text,
  version                integer NOT NULL DEFAULT 1,
  superseded_by_claim_id integer REFERENCES claims(id),
  created_by             integer NOT NULL REFERENCES users(id),
  created_at             text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at             text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE approval_code_templates (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id),
  object_type_id      integer NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name                text NOT NULL,
  template_string     text NOT NULL,
  is_default          integer NOT NULL DEFAULT 0,
  sequence_counter    integer NOT NULL DEFAULT 0,
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  triggering_stage_id integer REFERENCES stages(id),
  UNIQUE(tenant_id, object_type_id, name)
);

CREATE TABLE field_definitions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  object_type_id integer NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  field_type text NOT NULL,
  required integer NOT NULL DEFAULT 0,
  order_index integer NOT NULL DEFAULT 0,
  config_json text NOT NULL DEFAULT '{}',
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(object_type_id, slug)
);

CREATE TABLE methods_of_delivery (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text NOT NULL,
  slug       text NOT NULL,
  status     text NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

CREATE TABLE documents (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id),
  object_type_id      integer NOT NULL REFERENCES object_types(id),
  lifecycle_id        integer NOT NULL REFERENCES lifecycles(id),
  document_number     text NOT NULL,
  title               text NOT NULL,
  current_stage_id    integer NOT NULL REFERENCES stages(id),
  current_version_id  integer,
  created_by          integer NOT NULL REFERENCES users(id),
  brand_id            integer REFERENCES brands(id),
  molecule_id         integer REFERENCES molecules(id),
  therapy_area_id     integer REFERENCES therapy_areas(id),
  target_country      text,
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  needs_re_review     integer NOT NULL DEFAULT 0,
  re_review_reason    text,
  sku_id              integer REFERENCES skus(id),
  document_type_id    integer REFERENCES content_taxonomy(id),
  content_type        text NOT NULL DEFAULT 'promotional'
                      CHECK (content_type IN ('promotional', 'non_promotional')),
  division_id         integer REFERENCES divisions(id),
  countries_json      text,
  therapy_areas_json  text,
  languages_json      text,
  start_date          text,
  approved_at         text,
  expires_at          text,
  expiry_calendar_id  integer REFERENCES country_calendars(id),
  expiry_notified_days text NOT NULL DEFAULT '[]',
  is_expired          integer NOT NULL DEFAULT 0,
  parent_document_id  integer REFERENCES documents(id),
  version_number      integer NOT NULL DEFAULT 1,
  restart_reason      text,
  superseded_at       text,
  last_sla_breach_notified_at   text,
  last_sla_manager_escalated_at text,
  assigned_user_id    integer REFERENCES users(id),
  -- CMS-79: one-way flag, set on first exit from the initial (Draft) stage.
  assets_locked       integer NOT NULL DEFAULT 0,
  -- CMS-87: tenant-admin visibility toggle, independent of stage/workflow.
  is_disabled         integer NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, document_number)
);

CREATE TABLE document_versions (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id),
  document_id     integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number  integer NOT NULL,
  data_json       text NOT NULL,
  created_by      integer NOT NULL REFERENCES users(id),
  created_at      text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  major_version   integer,
  minor_version   integer,
  version_status  text NOT NULL DEFAULT 'draft'
                  CHECK (version_status IN ('draft','steady_state')),
  change_reason   text,
  UNIQUE (document_id, version_number)
);

CREATE TABLE approval_codes (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id),
  template_id         integer NOT NULL REFERENCES approval_code_templates(id),
  document_id         integer,
  document_version_id integer,
  code                text NOT NULL,
  issued_by           integer REFERENCES users(id),
  issued_at           text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  expiry_date         text,
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  status              text NOT NULL DEFAULT 'active',
  superseded_at       text,
  UNIQUE(tenant_id, code)
);

CREATE TABLE assets (
  id                        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                 integer NOT NULL,
  document_id               integer NOT NULL,
  document_version_id       integer,
  file_name                 text NOT NULL,
  mime_type                 text NOT NULL,
  file_path                 text NOT NULL,
  file_size                 integer NOT NULL,
  asset_version             integer NOT NULL DEFAULT 1,
  -- Regulated major.minor display version, mirroring document_versions.
  -- See pg-migrations/013_asset_major_minor_version.sql.
  version_major             integer NOT NULL DEFAULT 0,
  version_minor             integer NOT NULL DEFAULT 1,
  is_locked                 integer NOT NULL DEFAULT 0,
  watermarked_file_path     text,
  watermark_error           text,
  uploaded_by               integer,
  uploaded_at               text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  created_at                text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  converted_pdf_path        text,
  conversion_status         text DEFAULT 'not_applicable',
  conversion_error          text,
  root_asset_id             integer REFERENCES assets(id),
  storage_provider          text NOT NULL DEFAULT 'local' CHECK (storage_provider IN ('local','s3')),
  FOREIGN KEY (tenant_id)            REFERENCES tenants (id),
  FOREIGN KEY (document_id)          REFERENCES documents (id) ON DELETE CASCADE,
  FOREIGN KEY (document_version_id)  REFERENCES document_versions (id),
  FOREIGN KEY (uploaded_by)          REFERENCES users (id)
);

CREATE TABLE asset_fingerprints (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id),
  asset_id        integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  content_hash    text NOT NULL,
  file_name       text NOT NULL,
  file_size       integer NOT NULL,
  mime_type       text NOT NULL,
  perceptual_hash text,
  created_at      text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, asset_id)
);

CREATE TABLE annotations (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL,
  asset_id        integer NOT NULL,
  page            integer NOT NULL DEFAULT 1,
  x               double precision NOT NULL,
  y               double precision NOT NULL,
  comment         text NOT NULL,
  status          text NOT NULL DEFAULT 'open',
  author_id       integer NOT NULL,
  resolved_by_id  integer,
  resolved_at     text,
  created_at      text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at      text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  timestamp_seconds double precision,
  time_range_end_seconds double precision,
  resolved_in_version integer REFERENCES assets(id),
  annotation_type text NOT NULL DEFAULT 'pin',
  shape_json      text,
  geometry_json   text,
  color           text,
  FOREIGN KEY (tenant_id)       REFERENCES tenants (id),
  FOREIGN KEY (asset_id)        REFERENCES assets (id)  ON DELETE CASCADE,
  FOREIGN KEY (author_id)       REFERENCES users (id),
  FOREIGN KEY (resolved_by_id)  REFERENCES users (id),
  CHECK (status IN ('open', 'resolved', 'wont_fix')),
  CHECK (x >= 0.0 AND x <= 1.0),
  CHECK (y >= 0.0 AND y <= 1.0),
  CHECK (page >= 1)
);

CREATE TABLE document_claims (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id),
  document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  claim_id    integer NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  added_by    integer NOT NULL REFERENCES users(id),
  added_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (document_id, claim_id)
);

CREATE TABLE claim_pairings (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id),
  efficacy_claim_id integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  safety_claim_id   integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pairing_reason    text,
  created_at        text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (efficacy_claim_id, safety_claim_id)
);

CREATE TABLE claim_pi_sections (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id),
  claim_id       integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pi_section_id  integer NOT NULL REFERENCES pi_sections(id) ON DELETE RESTRICT,
  document_id    integer REFERENCES documents(id) ON DELETE CASCADE,
  page_reference text,
  created_at     text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE claim_approvals (
  id                      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id               integer NOT NULL REFERENCES tenants(id),
  claim_id                integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  approver_user_id        integer REFERENCES users(id) ON DELETE SET NULL,
  approver_name_snapshot  text NOT NULL,
  approver_email_snapshot text NOT NULL,
  intent                  text NOT NULL,
  comment                 text,
  password_verified       integer NOT NULL DEFAULT 0,
  ip_address              text,
  user_agent              text,
  acted_at                text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE document_transitions (
  id                          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                   integer NOT NULL REFERENCES tenants(id),
  document_id                 integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id         integer NOT NULL REFERENCES document_versions(id),
  transition_id               integer NOT NULL REFERENCES transitions(id),
  from_stage_id               integer NOT NULL REFERENCES stages(id),
  to_stage_id                 integer NOT NULL REFERENCES stages(id),
  performed_by                integer NOT NULL REFERENCES users(id),
  comment                     text,
  esignature_id               integer,
  approval_code_id            integer,
  performed_at                text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  performed_via_delegation_id integer REFERENCES delegations(id),
  prev_hash                   text,
  row_hash                    text,
  assigned_user_id            integer
);

CREATE TABLE esignatures (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id),
  document_id           integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id   integer NOT NULL REFERENCES document_versions(id),
  signer_user_id        integer NOT NULL REFERENCES users(id),
  signer_name_snapshot  text NOT NULL,
  signer_email_snapshot text NOT NULL,
  meaning               text NOT NULL,
  statement_text        text NOT NULL,
  binding_hash          text NOT NULL,
  intent                text NOT NULL,
  ip_address            text,
  user_agent            text,
  signed_at             text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  created_at            text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  prev_hash             text,
  row_hash              text
);

CREATE TABLE re_review_schedule (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id),
  document_id         integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id integer NOT NULL REFERENCES document_versions(id),
  due_date            text NOT NULL,
  status              text NOT NULL DEFAULT 'pending',
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE email_log (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  event_type text NOT NULL,
  document_id integer REFERENCES documents(id),
  recipient_user_id integer REFERENCES users(id),
  recipient_name_snapshot text NOT NULL,
  recipient_email_snapshot text NOT NULL,
  subject text NOT NULL,
  body_html text NOT NULL,
  outbox_file_path text,
  context_json text NOT NULL,
  status text NOT NULL DEFAULT 'sent',
  error text,
  sent_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE email_templates (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id),
  event_type         text NOT NULL,
  enabled            integer NOT NULL DEFAULT 1,
  subject_template   text NOT NULL,
  body_html_template text NOT NULL,
  headline_template  text,
  preheader_template text,
  cta_label          text,
  updated_by         integer REFERENCES users(id),
  updated_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  is_custom          integer NOT NULL DEFAULT 0,
  label              text,
  UNIQUE (tenant_id, event_type)
);

CREATE TABLE in_app_notifications (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     integer NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  type        text NOT NULL,
  message     text NOT NULL,
  doc_id      integer REFERENCES documents(id) ON DELETE SET NULL,
  read_at     text,
  created_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE document_comments (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id   integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id       integer NOT NULL REFERENCES users(id),
  body          text NOT NULL,
  mentions_json text NOT NULL DEFAULT '[]',
  created_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE document_references (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id),
  source_document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  reference_type      text,
  created_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (source_document_id, target_document_id)
);

CREATE TABLE document_list_views (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  user_id integer NOT NULL REFERENCES users(id),
  name text NOT NULL,
  config_json text NOT NULL,
  is_default integer NOT NULL DEFAULT 0,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, user_id, name)
);

CREATE TABLE document_methods_of_delivery (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id)              ON DELETE CASCADE,
  document_id integer NOT NULL REFERENCES documents(id)            ON DELETE CASCADE,
  method_id   integer NOT NULL REFERENCES methods_of_delivery(id)  ON DELETE CASCADE,
  UNIQUE(document_id, method_id)
);

CREATE TABLE download_requests (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL,
  document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  requester_id integer NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  approver_id integer REFERENCES users(id),
  denial_reason text,
  approved_at text,
  expires_at text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- CMS-74: NULL = document-wide (legacy). New requests always set this.
  asset_id integer REFERENCES assets(id) ON DELETE CASCADE
);

CREATE TABLE support_requests (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  user_id integer NOT NULL REFERENCES users(id),
  issue_type text NOT NULL CHECK (issue_type IN ('bug', 'feature', 'other')),
  subject text,
  message text NOT NULL,
  page_url text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  screenshot_path text,
  screenshot_name text,
  screenshot_mime text
);

CREATE TABLE auth_tokens (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('otp', 'reset')),
  token_hash  text NOT NULL,
  expires_at  text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  used_at     text,
  created_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE tenant_s3_settings (
  tenant_id             integer PRIMARY KEY REFERENCES tenants(id),
  bucket_name           text,
  region                text,
  access_key_id         text,
  secret_access_key_enc text,
  path_prefix           text NOT NULL DEFAULT '',
  enabled               integer NOT NULL DEFAULT 0,
  updated_at            text
);

CREATE TABLE tenant_settings (
  tenant_id integer PRIMARY KEY NOT NULL,
  restrict_source_download integer NOT NULL DEFAULT 1,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  support_request_email text,
  enforce_division_scope integer NOT NULL DEFAULT 0,
  storage_provider text NOT NULL DEFAULT 'local' CHECK (storage_provider IN ('local','s3')),
  apv_metadata_config text,
  max_upload_mb integer NOT NULL DEFAULT 5
    CHECK (max_upload_mb >= 1 AND max_upload_mb <= 2048)
);

CREATE TABLE tenant_sso_settings (
  tenant_id          integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  issuer_url         text NOT NULL DEFAULT '',
  client_id          text NOT NULL DEFAULT '',
  client_secret_enc  text NOT NULL DEFAULT '',
  enabled            integer NOT NULL DEFAULT 0,
  enforce            integer NOT NULL DEFAULT 0,
  updated_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

-- Indexes ------------------------------------------------------------------
CREATE INDEX idx_ac_document ON approval_codes(document_id);
CREATE INDEX idx_ac_template ON approval_codes(template_id);
CREATE INDEX idx_ac_tenant ON approval_codes(tenant_id);
CREATE INDEX idx_act_object_type ON approval_code_templates(object_type_id);
CREATE INDEX idx_act_tenant ON approval_code_templates(tenant_id);
CREATE INDEX idx_act_triggering_stage ON approval_code_templates(triggering_stage_id);
CREATE INDEX idx_annotations_asset ON annotations (asset_id);
CREATE INDEX idx_annotations_asset_status ON annotations (asset_id, status);
CREATE INDEX idx_asset_fp_filename ON asset_fingerprints(tenant_id, file_name);
CREATE INDEX idx_asset_fp_hash ON asset_fingerprints(tenant_id, content_hash);
CREATE INDEX idx_asset_fp_phash ON asset_fingerprints(tenant_id, perceptual_hash);
CREATE INDEX idx_assets_doc ON assets (document_id);
CREATE INDEX idx_assets_root ON assets (root_asset_id);
CREATE INDEX idx_assets_tenant ON assets (tenant_id);
CREATE INDEX idx_auth_tokens_hash ON auth_tokens (token_hash);
CREATE INDEX idx_auth_tokens_user_kind ON auth_tokens (user_id, kind);
CREATE INDEX idx_brands_tenant ON brands (tenant_id);
CREATE INDEX idx_business_units_tenant_status ON business_units (tenant_id, status);
CREATE INDEX idx_ca_claim ON claim_approvals(claim_id);
CREATE INDEX idx_ca_intent ON claim_approvals(intent);
CREATE INDEX idx_ca_tenant ON claim_approvals(tenant_id);
CREATE INDEX idx_claims_brand ON claims(brand_id);
CREATE INDEX idx_claims_molecule ON claims(molecule_id);
CREATE INDEX idx_claims_status ON claims(approval_status);
CREATE INDEX idx_claims_tenant ON claims(tenant_id);
CREATE INDEX idx_claims_type ON claims(claim_type);
CREATE INDEX idx_content_taxonomy_active ON content_taxonomy(tenant_id, is_active, display_order);
CREATE INDEX idx_countries_tenant ON countries_in_scope (tenant_id);
CREATE INDEX idx_country_calendars_tenant ON country_calendars (tenant_id, country_code);
CREATE INDEX idx_country_holidays_date ON country_holidays (country_calendar_id, holiday_date);
CREATE INDEX idx_cp_eff ON claim_pairings(efficacy_claim_id);
CREATE INDEX idx_cp_saf ON claim_pairings(safety_claim_id);
CREATE INDEX idx_cp_tenant ON claim_pairings(tenant_id);
CREATE INDEX idx_cps_claim ON claim_pi_sections(claim_id);
CREATE UNIQUE INDEX idx_cps_doc ON claim_pi_sections(claim_id, pi_section_id, document_id) WHERE document_id IS NOT NULL;
CREATE INDEX idx_cps_document ON claim_pi_sections(document_id) WHERE document_id IS NOT NULL;
CREATE UNIQUE INDEX idx_cps_lib ON claim_pi_sections(claim_id, pi_section_id) WHERE document_id IS NULL;
CREATE INDEX idx_cps_section ON claim_pi_sections(pi_section_id);
CREATE INDEX idx_cps_tenant ON claim_pi_sections(tenant_id);
CREATE INDEX idx_dc_claim ON document_claims(claim_id);
CREATE INDEX idx_dc_doc ON document_claims(document_id);
CREATE INDEX idx_dc_tenant ON document_claims(tenant_id);
CREATE INDEX idx_delegations_delegate_window ON delegations(delegate_user_id, status, start_date, end_date);
CREATE INDEX idx_delegations_delegator_window ON delegations(delegator_user_id, status, start_date, end_date);
CREATE INDEX idx_divisions_tenant_status ON divisions (tenant_id, status);
CREATE INDEX idx_dlv_tenant_user ON document_list_views (tenant_id, user_id);
CREATE INDEX idx_dmod_document ON document_methods_of_delivery(document_id);
CREATE INDEX idx_dmod_tenant ON document_methods_of_delivery(tenant_id);
CREATE INDEX idx_doc_creator ON documents(created_by);
CREATE INDEX idx_doc_object_type ON documents(object_type_id);
CREATE INDEX idx_doc_refs_source ON document_references(source_document_id);
CREATE INDEX idx_doc_refs_target ON document_references(target_document_id);
CREATE INDEX idx_doc_refs_tenant ON document_references(tenant_id);
CREATE INDEX idx_doc_stage ON documents(current_stage_id);
CREATE INDEX idx_doc_tenant ON documents(tenant_id);
CREATE INDEX idx_doccomments_doc ON document_comments(document_id, created_at);
CREATE INDEX idx_docstates_tenant ON document_states(tenant_id, status, sort_order);
CREATE INDEX idx_documents_assigned_user ON documents(assigned_user_id);
CREATE INDEX idx_download_requests_doc ON download_requests(document_id);
CREATE INDEX idx_download_requests_requester ON download_requests(requester_id, status);
CREATE INDEX idx_download_requests_doc_asset ON download_requests(document_id, asset_id);
CREATE INDEX idx_dt_doc ON document_transitions(document_id);
CREATE INDEX idx_dt_doc_actor ON document_transitions(document_id, performed_by);
CREATE INDEX idx_dt_tenant ON document_transitions(tenant_id);
CREATE INDEX idx_dv_doc ON document_versions(document_id);
CREATE INDEX idx_dv_doc_status ON document_versions (document_id, version_status, version_number);
CREATE INDEX idx_dv_tenant ON document_versions(tenant_id);
CREATE INDEX idx_email_log_document ON email_log(document_id);
CREATE INDEX idx_email_log_event ON email_log(event_type);
CREATE INDEX idx_email_log_tenant_sent ON email_log(tenant_id, sent_at DESC);
CREATE INDEX idx_email_templates_tenant ON email_templates (tenant_id, event_type);
CREATE INDEX idx_es_doc ON esignatures(document_id);
CREATE INDEX idx_es_tenant ON esignatures(tenant_id);
CREATE INDEX idx_field_definitions_object_type ON field_definitions(object_type_id);
CREATE INDEX idx_field_definitions_tenant ON field_definitions(tenant_id);
CREATE INDEX idx_inapp_user_created ON in_app_notifications(user_id, created_at DESC);
CREATE INDEX idx_inapp_user_unread ON in_app_notifications(user_id, read_at);
CREATE INDEX idx_indications_tenant_molecule ON indications (tenant_id, molecule_id, is_active);
CREATE INDEX idx_languages_tenant_status ON languages (tenant_id, status, sort_order);
CREATE INDEX idx_ldh_lc_kind ON lifecycle_designer_history (lifecycle_id, kind, id);
CREATE INDEX idx_mod_tenant_status ON methods_of_delivery(tenant_id, status);
CREATE INDEX idx_molecules_tenant ON molecules (tenant_id);
CREATE INDEX idx_object_types_tenant ON object_types(tenant_id);
CREATE INDEX idx_pi_docs_brand ON pi_documents (brand_id);
CREATE INDEX idx_pi_docs_tenant ON pi_documents (tenant_id);
CREATE INDEX idx_pi_sections_pi_doc ON pi_sections(pi_document_id);
CREATE INDEX idx_pi_sections_tenant ON pi_sections(tenant_id);
CREATE INDEX idx_regulatory_tenant ON regulatory_authorities (tenant_id);
CREATE INDEX idx_role_permissions_tenant ON role_permissions (tenant_id, permission_key);
CREATE INDEX idx_rrs_doc ON re_review_schedule(document_id);
CREATE INDEX idx_rrs_due ON re_review_schedule(due_date, status);
CREATE INDEX idx_rrs_tenant ON re_review_schedule(tenant_id);
CREATE INDEX idx_skus_brand ON skus (brand_id, is_active);
CREATE INDEX idx_super_admins_email ON super_admins (email);
CREATE INDEX idx_support_requests_tenant ON support_requests(tenant_id, created_at);
CREATE INDEX idx_tenants_slug ON tenants(slug);
CREATE INDEX idx_therapy_areas_tenant ON therapy_areas (tenant_id);
CREATE INDEX idx_user_divisions_user ON user_divisions (user_id, tenant_id);
CREATE INDEX idx_users_status ON users (status);
CREATE INDEX idx_users_tenant_email ON users (tenant_id, email);
CREATE UNIQUE INDEX users_tenant_email_unique ON users (tenant_id, LOWER(email));
