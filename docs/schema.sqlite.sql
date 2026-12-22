-- table: annotations
CREATE TABLE annotations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL,
  asset_id        INTEGER NOT NULL,
  page            INTEGER NOT NULL DEFAULT 1,
  x               REAL    NOT NULL,
  y               REAL    NOT NULL,
  comment         TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'open',
  author_id       INTEGER NOT NULL,
  resolved_by_id  INTEGER,
  resolved_at     TEXT,
  created_at      TEXT    DEFAULT CURRENT_TIMESTAMP,
  updated_at      TEXT    DEFAULT CURRENT_TIMESTAMP, timestamp_seconds REAL, time_range_end_seconds REAL, resolved_in_version INTEGER REFERENCES assets(id), annotation_type TEXT NOT NULL DEFAULT 'pin', shape_json TEXT, geometry_json TEXT, color TEXT,
  FOREIGN KEY (tenant_id)       REFERENCES tenants (id),
  FOREIGN KEY (asset_id)        REFERENCES assets (id)  ON DELETE CASCADE,
  FOREIGN KEY (author_id)       REFERENCES users (id),
  FOREIGN KEY (resolved_by_id)  REFERENCES users (id),
  CHECK (status IN ('open', 'resolved', 'wont_fix')),
  CHECK (x >= 0.0 AND x <= 1.0),
  CHECK (y >= 0.0 AND y <= 1.0),
  CHECK (page >= 1)
);

-- table: approval_code_templates
CREATE TABLE approval_code_templates (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id    INTEGER NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  template_string   TEXT NOT NULL,
  is_default        INTEGER NOT NULL DEFAULT 0,
  sequence_counter  INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, triggering_stage_id INTEGER REFERENCES stages(id),
  UNIQUE(tenant_id, object_type_id, name)
);

-- table: approval_codes
CREATE TABLE approval_codes (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  template_id         INTEGER NOT NULL REFERENCES approval_code_templates(id),
  document_id         INTEGER,
  document_version_id INTEGER,
  code                TEXT NOT NULL,
  issued_by           INTEGER REFERENCES users(id),
  issued_at           TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expiry_date         TEXT,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, status TEXT NOT NULL DEFAULT 'active', superseded_at TEXT,
  UNIQUE(tenant_id, code)
);

-- table: asset_fingerprints
CREATE TABLE "asset_fingerprints" (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  asset_id        INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  content_hash    TEXT    NOT NULL,
  file_name       TEXT    NOT NULL,
  file_size       INTEGER NOT NULL,
  mime_type       TEXT    NOT NULL,
  perceptual_hash TEXT,
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, asset_id)
);

-- table: assets
CREATE TABLE assets (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id                 INTEGER NOT NULL,
  document_id               INTEGER NOT NULL,
  document_version_id       INTEGER,
  file_name                 TEXT    NOT NULL,
  mime_type                 TEXT    NOT NULL,
  file_path                 TEXT    NOT NULL,
  file_size                 INTEGER NOT NULL,
  asset_version             INTEGER NOT NULL DEFAULT 1,
  is_locked                 INTEGER NOT NULL DEFAULT 0,
  watermarked_file_path     TEXT,
  watermark_error           TEXT,
  uploaded_by               INTEGER,
  uploaded_at               TEXT    DEFAULT CURRENT_TIMESTAMP,
  created_at                TEXT    DEFAULT CURRENT_TIMESTAMP, converted_pdf_path TEXT, conversion_status  TEXT DEFAULT 'not_applicable', conversion_error   TEXT, root_asset_id INTEGER REFERENCES assets(id), storage_provider TEXT NOT NULL DEFAULT 'local'
  CHECK (storage_provider IN ('local','s3')),
  FOREIGN KEY (tenant_id)            REFERENCES tenants (id),
  FOREIGN KEY (document_id)          REFERENCES documents (id) ON DELETE CASCADE,
  FOREIGN KEY (document_version_id)  REFERENCES document_versions (id),
  FOREIGN KEY (uploaded_by)          REFERENCES users (id)
);

-- table: audit_guard
CREATE TABLE audit_guard (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1
);

-- table: auth_tokens
CREATE TABLE auth_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('otp', 'reset')),
  token_hash  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  used_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- table: brands
CREATE TABLE brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  launch_year INTEGER,
  registered_countries TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: business_units
CREATE TABLE business_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

-- table: claim_approvals
CREATE TABLE claim_approvals (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id               INTEGER NOT NULL REFERENCES tenants(id),
  claim_id                INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  approver_user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approver_name_snapshot  TEXT NOT NULL,
  approver_email_snapshot TEXT NOT NULL,
  intent                  TEXT NOT NULL,
  comment                 TEXT,
  password_verified       INTEGER NOT NULL DEFAULT 0,
  ip_address              TEXT,
  user_agent              TEXT,
  acted_at                TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: claim_pairings
CREATE TABLE claim_pairings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id),
  efficacy_claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  safety_claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pairing_reason    TEXT,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (efficacy_claim_id, safety_claim_id)
);

-- table: claim_pi_sections
CREATE TABLE "claim_pi_sections" (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id),
  claim_id       INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pi_section_id  INTEGER NOT NULL REFERENCES pi_sections(id) ON DELETE RESTRICT,
  document_id    INTEGER NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_reference TEXT,
  created_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: claims
CREATE TABLE claims (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id              INTEGER NOT NULL REFERENCES tenants(id),
  claim_text             TEXT NOT NULL,
  claim_type             TEXT NOT NULL,
  brand_id               INTEGER REFERENCES brands(id),
  molecule_id            INTEGER REFERENCES molecules(id),
  approval_status        TEXT NOT NULL DEFAULT 'draft',
  approved_at            TEXT,
  approved_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at             TEXT,
  withdrawn_at           TEXT,
  withdrawn_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason       TEXT,
  version                INTEGER NOT NULL DEFAULT 1,
  superseded_by_claim_id INTEGER REFERENCES claims(id),
  created_by             INTEGER NOT NULL REFERENCES users(id),
  created_at             TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: content_taxonomy
CREATE TABLE content_taxonomy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  type_code TEXT NOT NULL,
  type_label TEXT NOT NULL,
  description TEXT,
  category TEXT,
  display_order INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_standard INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP, content_type_flag TEXT
  CHECK (content_type_flag IN ('promotional', 'non_promotional')),
  UNIQUE (tenant_id, type_code)
);

-- table: countries_in_scope
CREATE TABLE countries_in_scope (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_code TEXT NOT NULL,
  country_name TEXT,
  is_home INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, country_code)
);

-- table: country_calendars
CREATE TABLE country_calendars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_code TEXT NOT NULL,
  country_name TEXT NOT NULL,
  work_week_pattern TEXT NOT NULL,
  alternating_saturday_pattern TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, country_code)
);

-- table: country_holidays
CREATE TABLE country_holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_calendar_id INTEGER NOT NULL REFERENCES country_calendars(id) ON DELETE CASCADE,
  holiday_date TEXT NOT NULL,
  label TEXT NOT NULL,
  is_recurring INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (country_calendar_id, holiday_date)
);

-- table: delegations
CREATE TABLE delegations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  delegator_user_id INTEGER NOT NULL REFERENCES users(id),
  delegate_user_id INTEGER NOT NULL REFERENCES users(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  cancelled_at TEXT,
  cancelled_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (delegator_user_id != delegate_user_id),
  CHECK (start_date <= end_date)
);

-- table: divisions
CREATE TABLE divisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')), business_unit_id INTEGER REFERENCES business_units(id),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

-- table: document_claims
CREATE TABLE document_claims (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id),
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  claim_id    INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  added_by    INTEGER NOT NULL REFERENCES users(id),
  added_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (document_id, claim_id)
);

-- table: document_comments
CREATE TABLE document_comments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  body          TEXT    NOT NULL,
  mentions_json TEXT    NOT NULL DEFAULT '[]',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- table: document_list_views
CREATE TABLE document_list_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, name)
);

-- table: document_methods_of_delivery
CREATE TABLE document_methods_of_delivery (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id)              ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES documents(id)            ON DELETE CASCADE,
  method_id   INTEGER NOT NULL REFERENCES methods_of_delivery(id)  ON DELETE CASCADE,
  UNIQUE(document_id, method_id)
);

-- table: document_references
CREATE TABLE document_references (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  source_document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  reference_type      TEXT,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_document_id, target_document_id)
);

-- table: document_states
CREATE TABLE document_states (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  slug        TEXT    NOT NULL,
  description TEXT,
  color       TEXT    NOT NULL DEFAULT '#64748B',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  status      TEXT    NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

-- table: document_transitions
CREATE TABLE document_transitions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  document_id         INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id INTEGER NOT NULL REFERENCES document_versions(id),
  transition_id       INTEGER NOT NULL REFERENCES transitions(id),
  from_stage_id       INTEGER NOT NULL REFERENCES stages(id),
  to_stage_id         INTEGER NOT NULL REFERENCES stages(id),
  performed_by        INTEGER NOT NULL REFERENCES users(id),
  comment             TEXT,
  esignature_id       INTEGER,             -- FK to esignatures (nullable)
  approval_code_id    INTEGER,             -- FK to approval_codes (nullable)
  performed_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, performed_via_delegation_id INTEGER REFERENCES delegations(id), prev_hash TEXT, row_hash TEXT, assigned_user_id INTEGER);

-- table: document_versions
CREATE TABLE document_versions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  document_id     INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number  INTEGER NOT NULL,
  data_json       TEXT    NOT NULL,
  created_by      INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP, major_version INTEGER, minor_version INTEGER, version_status TEXT NOT NULL DEFAULT 'draft'
  CHECK (version_status IN ('draft','steady_state')), change_reason TEXT,
  UNIQUE (document_id, version_number)
);

-- table: documents
CREATE TABLE documents (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id      INTEGER NOT NULL REFERENCES object_types(id),
  lifecycle_id        INTEGER NOT NULL REFERENCES lifecycles(id),
  document_number     TEXT    NOT NULL,
  title               TEXT    NOT NULL,
  current_stage_id    INTEGER NOT NULL REFERENCES stages(id),
  current_version_id  INTEGER,             -- nullable to break circular FK on insert
  created_by          INTEGER NOT NULL REFERENCES users(id),

  -- Denormalized picker FKs for fast list filtering. Source of truth
  -- stays in document_versions.data_json; these are rebuilt on every write.
  brand_id            INTEGER REFERENCES brands(id),
  molecule_id         INTEGER REFERENCES molecules(id),
  therapy_area_id     INTEGER REFERENCES therapy_areas(id),
  target_country      TEXT,

  created_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP, needs_re_review INTEGER NOT NULL DEFAULT 0, re_review_reason TEXT, sku_id INTEGER REFERENCES skus(id), document_type_id INTEGER REFERENCES content_taxonomy(id), content_type TEXT NOT NULL DEFAULT 'promotional'
  CHECK (content_type IN ('promotional', 'non_promotional')), division_id INTEGER REFERENCES divisions(id), countries_json TEXT, therapy_areas_json TEXT, languages_json TEXT, start_date TEXT, approved_at TEXT, expires_at TEXT, expiry_calendar_id INTEGER REFERENCES country_calendars(id), expiry_notified_days TEXT NOT NULL DEFAULT '[]', is_expired INTEGER NOT NULL DEFAULT 0, parent_document_id INTEGER REFERENCES documents(id), version_number INTEGER NOT NULL DEFAULT 1, restart_reason TEXT, superseded_at TEXT, last_sla_breach_notified_at TEXT, last_sla_manager_escalated_at TEXT, assigned_user_id INTEGER REFERENCES users(id),
  UNIQUE (tenant_id, document_number)
);

-- table: download_requests
CREATE TABLE download_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  requester_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approver_id INTEGER REFERENCES users(id),
  denial_reason TEXT,
  approved_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- table: email_log
CREATE TABLE email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  event_type TEXT NOT NULL,
  document_id INTEGER REFERENCES documents(id),
  recipient_user_id INTEGER REFERENCES users(id),
  recipient_name_snapshot TEXT NOT NULL,
  recipient_email_snapshot TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  outbox_file_path TEXT,
  context_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  error TEXT,
  sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: email_templates
CREATE TABLE email_templates (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id),
  event_type         TEXT    NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1,
  subject_template   TEXT    NOT NULL,
  body_html_template TEXT    NOT NULL,
  headline_template  TEXT,
  preheader_template TEXT,
  cta_label          TEXT,
  updated_by         INTEGER REFERENCES users(id),
  updated_at         TEXT    NOT NULL DEFAULT (datetime('now')), is_custom INTEGER NOT NULL DEFAULT 0, label TEXT,
  UNIQUE (tenant_id, event_type)
);

-- table: esignatures
CREATE TABLE esignatures (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id             INTEGER NOT NULL REFERENCES tenants(id),
  document_id           INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id   INTEGER NOT NULL REFERENCES document_versions(id),
  signer_user_id        INTEGER NOT NULL REFERENCES users(id),
  signer_name_snapshot  TEXT    NOT NULL,  -- §11.50 identity at sign time
  signer_email_snapshot TEXT    NOT NULL,
  meaning               TEXT    NOT NULL,  -- slug: medical_approval | legal_approval | regulatory_approval | general
  statement_text        TEXT    NOT NULL,  -- literal text user saw
  binding_hash          TEXT    NOT NULL,  -- SHA-256(data_json) → tamper-evident
  intent                TEXT    NOT NULL,  -- approve | reject | acknowledge
  ip_address            TEXT,
  user_agent            TEXT,
  signed_at             TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at            TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
, prev_hash TEXT, row_hash TEXT);

-- table: field_definitions
CREATE TABLE field_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id INTEGER NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  field_type TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(object_type_id, slug)
);

-- table: in_app_notifications
CREATE TABLE in_app_notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  type        TEXT    NOT NULL,
  message     TEXT    NOT NULL,
  doc_id      INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  read_at     TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- table: indications
CREATE TABLE indications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  molecule_id INTEGER NOT NULL REFERENCES molecules(id),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  display_order INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, molecule_id, code)
);

-- table: languages
CREATE TABLE languages (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id),
  name             TEXT NOT NULL,
  slug             TEXT NOT NULL,
  country_association TEXT NOT NULL DEFAULT 'common'
                   CHECK (country_association IN ('common', 'country-specific')),
  countries_json   TEXT,   -- JSON array of country_codes; NULL when 'common'
  status           TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'inactive')),
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(tenant_id, slug)
);

-- table: lifecycle_designer_history
CREATE TABLE lifecycle_designer_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL,
  lifecycle_id  INTEGER NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('undo', 'redo')),
  snapshot_json TEXT    NOT NULL,
  created_at    TEXT    DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)    REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id) REFERENCES lifecycles (id) ON DELETE CASCADE
);

-- table: lifecycles
CREATE TABLE lifecycles (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id                   INTEGER NOT NULL,
  object_type_id              INTEGER NOT NULL,
  name                        TEXT    NOT NULL,
  slug                        TEXT    NOT NULL,
  version                     INTEGER NOT NULL DEFAULT 1,
  is_active                   INTEGER NOT NULL DEFAULT 0,
  applies_to_conditions_json  TEXT,
  created_at                  TEXT    DEFAULT CURRENT_TIMESTAMP, default_sla_days INTEGER,
  FOREIGN KEY (tenant_id)      REFERENCES tenants (id),
  FOREIGN KEY (object_type_id) REFERENCES object_types (id),
  UNIQUE (tenant_id, object_type_id, slug, version)
);

-- table: methods_of_delivery
CREATE TABLE methods_of_delivery (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  slug       TEXT    NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

-- table: migrations
CREATE TABLE migrations (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  filename  TEXT UNIQUE NOT NULL,
  run_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

-- table: molecules
CREATE TABLE molecules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  inn_name TEXT NOT NULL,
  atc_code TEXT,
  therapeutic_class TEXT,
  route_of_administration TEXT,
  strengths TEXT NOT NULL DEFAULT '[]',
  is_combination INTEGER NOT NULL DEFAULT 0,
  parent_molecule_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: object_types
CREATE TABLE object_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  icon TEXT,
  id_prefix TEXT NOT NULL,
  default_expiry_months INTEGER NOT NULL DEFAULT 24,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, sequence_counter INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tenant_id, slug)
);

-- table: permissions
CREATE TABLE permissions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL,
  role_id    INTEGER,
  action     TEXT,
  scope_json TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (role_id) REFERENCES roles (id)
);

-- table: pi_documents
CREATE TABLE pi_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  brand_id INTEGER REFERENCES brands(id),
  country_code TEXT,
  version TEXT NOT NULL,
  effective_date TEXT,
  source_url TEXT,
  supersedes_pi_id INTEGER REFERENCES pi_documents(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: pi_sections
CREATE TABLE pi_sections (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  pi_document_id  INTEGER NOT NULL REFERENCES pi_documents(id) ON DELETE CASCADE,
  section_name    TEXT NOT NULL,
  section_code    TEXT,
  content         TEXT,
  ordinal         INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (pi_document_id, section_name)
);

-- table: re_review_schedule
CREATE TABLE re_review_schedule (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  document_id         INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id INTEGER NOT NULL REFERENCES document_versions(id),
  due_date            TEXT    NOT NULL,
  status              TEXT    NOT NULL DEFAULT 'pending',
  created_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: regulatory_authorities
CREATE TABLE regulatory_authorities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  country_code TEXT,
  framework TEXT,
  region TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: role_permissions
CREATE TABLE role_permissions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL,
  role_id        INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key TEXT    NOT NULL,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (tenant_id, role_id, permission_key)
);

-- table: roles
CREATE TABLE roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL,
  name        TEXT,
  slug        TEXT,
  description TEXT,
  is_system   INTEGER DEFAULT 0,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants (id)
);

-- table: skus
CREATE TABLE skus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  strength TEXT,
  dosage_form TEXT,
  pack_size TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, brand_id, code)
);

-- table: sqlite_sequence
CREATE TABLE sqlite_sequence(name,seq);

-- table: stage_permissions
CREATE TABLE stage_permissions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL,
  stage_id    INTEGER NOT NULL,
  role_id     INTEGER NOT NULL,
  action      TEXT    NOT NULL,
  allowed     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (stage_id)  REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (role_id)   REFERENCES roles (id)  ON DELETE CASCADE,
  UNIQUE (stage_id, role_id, action)
);

-- table: stages
CREATE TABLE stages (
  id                            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id                     INTEGER NOT NULL,
  lifecycle_id                  INTEGER NOT NULL,
  name                          TEXT    NOT NULL,
  slug                          TEXT    NOT NULL,
  order_index                   INTEGER NOT NULL DEFAULT 0,
  color                         TEXT    DEFAULT '#64748B',
  icon                          TEXT    DEFAULT 'Circle',
  owner_role_id                 INTEGER,
  sla_days                      INTEGER,
  sla_warning_pct               INTEGER DEFAULT 80,

  -- pharma flags (data, not code)
  is_medical_review             INTEGER DEFAULT 0,
  is_legal_review               INTEGER DEFAULT 0,
  is_regulatory_review          INTEGER DEFAULT 0,
  issues_approval_code          INTEGER DEFAULT 0,
  requires_esignature           INTEGER DEFAULT 0,
  esign_meaning_required        INTEGER DEFAULT 0,
  applies_watermark             INTEGER DEFAULT 0,
  parallel_approvers_required   INTEGER DEFAULT 1,
  triggers_re_review            INTEGER DEFAULT 0,
  re_review_months              INTEGER DEFAULT 24,

  -- structured actions (JSON blobs, schema-light)
  entry_actions_json            TEXT,
  exit_actions_json             TEXT,
  required_fields_json          TEXT,
  required_attachments_json     TEXT,

  created_at                    TEXT DEFAULT CURRENT_TIMESTAMP, layout_x REAL NOT NULL DEFAULT 0, layout_y REAL NOT NULL DEFAULT 0, requires_assets_before_entry INTEGER NOT NULL DEFAULT 0, requires_claims_before_entry INTEGER NOT NULL DEFAULT 0, document_state_id INTEGER REFERENCES document_states(id) ON DELETE SET NULL,
  FOREIGN KEY (tenant_id)     REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id)  REFERENCES lifecycles (id) ON DELETE CASCADE,
  FOREIGN KEY (owner_role_id) REFERENCES roles (id),
  UNIQUE (lifecycle_id, slug)
);

-- table: super_admins
CREATE TABLE super_admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT,
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

-- table: support_requests
CREATE TABLE support_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  issue_type TEXT NOT NULL CHECK (issue_type IN ('bug', 'feature', 'other')),
  subject TEXT,
  message TEXT NOT NULL,
  page_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, screenshot_path TEXT, screenshot_name TEXT, screenshot_mime TEXT);

-- table: system_audit_log
CREATE TABLE system_audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_type  TEXT,
  action      TEXT,
  target_type TEXT,
  target_id   INTEGER,
  before_json TEXT,
  after_json  TEXT,
  ip_address  TEXT,
  user_agent  TEXT,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

-- table: tenant_s3_settings
CREATE TABLE tenant_s3_settings (
  tenant_id             INTEGER PRIMARY KEY REFERENCES tenants(id),
  bucket_name           TEXT,
  region                TEXT,
  access_key_id         TEXT,
  secret_access_key_enc TEXT,
  path_prefix           TEXT NOT NULL DEFAULT '',
  enabled               INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT
);

-- table: tenant_settings
CREATE TABLE tenant_settings (
  tenant_id INTEGER PRIMARY KEY NOT NULL,
  restrict_source_download INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
, support_request_email TEXT, enforce_division_scope INTEGER NOT NULL DEFAULT 0, storage_provider TEXT NOT NULL DEFAULT 'local'
  CHECK (storage_provider IN ('local','s3')), apv_metadata_config TEXT);

-- table: tenant_sso_settings
CREATE TABLE tenant_sso_settings (
  tenant_id          INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  issuer_url         TEXT NOT NULL DEFAULT '',
  client_id          TEXT NOT NULL DEFAULT '',
  client_secret_enc  TEXT NOT NULL DEFAULT '',
  enabled            INTEGER NOT NULL DEFAULT 0,
  enforce            INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- table: tenants
CREATE TABLE tenants (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,
  slug                TEXT UNIQUE NOT NULL,
  logo_url            TEXT,
  primary_color       TEXT DEFAULT '#3B3B98',
  status              TEXT DEFAULT 'active',
  company_type        TEXT,
  home_country        TEXT,
  operating_countries TEXT,
  compliance_profile  TEXT,
  settings            TEXT,
  created_at          TEXT DEFAULT CURRENT_TIMESTAMP
, logo_path TEXT, logo_display_name TEXT, secondary_color TEXT, tagline TEXT, display_name TEXT, updated_at TEXT);

-- table: therapy_areas
CREATE TABLE therapy_areas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES therapy_areas(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- table: transitions
CREATE TABLE transitions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL,
  lifecycle_id        INTEGER NOT NULL,
  from_stage_id       INTEGER NOT NULL,
  to_stage_id         INTEGER NOT NULL,
  action_label        TEXT    NOT NULL,
  action_type         TEXT    NOT NULL DEFAULT 'forward',
  required_role_id    INTEGER,
  require_comment     INTEGER DEFAULT 0,
  require_esignature  INTEGER DEFAULT 0,
  conditions_json     TEXT,
  created_at          TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)         REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id)      REFERENCES lifecycles (id) ON DELETE CASCADE,
  FOREIGN KEY (from_stage_id)     REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (to_stage_id)       REFERENCES stages (id) ON DELETE CASCADE,
  FOREIGN KEY (required_role_id)  REFERENCES roles (id)
);

-- table: user_divisions
CREATE TABLE user_divisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  division_id INTEGER NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, division_id)
);

-- table: user_roles
CREATE TABLE user_roles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL,
  user_id    INTEGER,
  role_id    INTEGER,
  scope_json TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (role_id) REFERENCES roles (id)
);

-- table: users
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT,
  status        TEXT DEFAULT 'active',
  last_login_at TEXT,
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP, password_changed_at TEXT, display_name TEXT, avatar_path TEXT, timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata', default_landing TEXT NOT NULL DEFAULT 'tasks'
  CHECK (default_landing IN ('tasks', 'documents', 'insights')), email_notifications_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (email_notifications_enabled IN (0, 1)), notification_prefs_json TEXT, manager_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, designer_type TEXT,
  UNIQUE (tenant_id, email),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id)
);

-- index: idx_ac_document
CREATE INDEX idx_ac_document ON approval_codes(document_id);

-- index: idx_ac_template
CREATE INDEX idx_ac_template ON approval_codes(template_id);

-- index: idx_ac_tenant
CREATE INDEX idx_ac_tenant ON approval_codes(tenant_id);

-- index: idx_act_object_type
CREATE INDEX idx_act_object_type ON approval_code_templates(object_type_id);

-- index: idx_act_tenant
CREATE INDEX idx_act_tenant ON approval_code_templates(tenant_id);

-- index: idx_act_triggering_stage
CREATE INDEX idx_act_triggering_stage ON approval_code_templates(triggering_stage_id);

-- index: idx_annotations_asset
CREATE INDEX idx_annotations_asset ON annotations (asset_id);

-- index: idx_annotations_asset_status
CREATE INDEX idx_annotations_asset_status
  ON annotations (asset_id, status);

-- index: idx_asset_fp_filename
CREATE INDEX idx_asset_fp_filename
  ON asset_fingerprints(tenant_id, file_name);

-- index: idx_asset_fp_hash
CREATE INDEX idx_asset_fp_hash
  ON asset_fingerprints(tenant_id, content_hash);

-- index: idx_asset_fp_phash
CREATE INDEX idx_asset_fp_phash
  ON asset_fingerprints(tenant_id, perceptual_hash);

-- index: idx_assets_doc
CREATE INDEX idx_assets_doc      ON assets (document_id);

-- index: idx_assets_root
CREATE INDEX idx_assets_root ON assets (root_asset_id);

-- index: idx_assets_tenant
CREATE INDEX idx_assets_tenant   ON assets (tenant_id);

-- index: idx_auth_tokens_hash
CREATE INDEX idx_auth_tokens_hash ON auth_tokens (token_hash);

-- index: idx_auth_tokens_user_kind
CREATE INDEX idx_auth_tokens_user_kind ON auth_tokens (user_id, kind);

-- index: idx_brands_tenant
CREATE INDEX idx_brands_tenant ON brands (tenant_id);

-- index: idx_business_units_tenant_status
CREATE INDEX idx_business_units_tenant_status
  ON business_units (tenant_id, status);

-- index: idx_ca_claim
CREATE INDEX idx_ca_claim ON claim_approvals(claim_id);

-- index: idx_ca_intent
CREATE INDEX idx_ca_intent ON claim_approvals(intent);

-- index: idx_ca_tenant
CREATE INDEX idx_ca_tenant ON claim_approvals(tenant_id);

-- index: idx_claims_brand
CREATE INDEX idx_claims_brand ON claims(brand_id);

-- index: idx_claims_molecule
CREATE INDEX idx_claims_molecule ON claims(molecule_id);

-- index: idx_claims_status
CREATE INDEX idx_claims_status ON claims(approval_status);

-- index: idx_claims_tenant
CREATE INDEX idx_claims_tenant ON claims(tenant_id);

-- index: idx_claims_type
CREATE INDEX idx_claims_type ON claims(claim_type);

-- index: idx_content_taxonomy_active
CREATE INDEX idx_content_taxonomy_active
  ON content_taxonomy(tenant_id, is_active, display_order);

-- index: idx_countries_tenant
CREATE INDEX idx_countries_tenant ON countries_in_scope (tenant_id);

-- index: idx_country_calendars_tenant
CREATE INDEX idx_country_calendars_tenant
  ON country_calendars (tenant_id, country_code);

-- index: idx_country_holidays_date
CREATE INDEX idx_country_holidays_date
  ON country_holidays (country_calendar_id, holiday_date);

-- index: idx_cp_eff
CREATE INDEX idx_cp_eff ON claim_pairings(efficacy_claim_id);

-- index: idx_cp_saf
CREATE INDEX idx_cp_saf ON claim_pairings(safety_claim_id);

-- index: idx_cp_tenant
CREATE INDEX idx_cp_tenant ON claim_pairings(tenant_id);

-- index: idx_cps_claim
CREATE INDEX idx_cps_claim    ON claim_pi_sections(claim_id);

-- index: idx_cps_doc
CREATE UNIQUE INDEX idx_cps_doc ON claim_pi_sections(claim_id, pi_section_id, document_id)
  WHERE document_id IS NOT NULL;

-- index: idx_cps_document
CREATE INDEX idx_cps_document ON claim_pi_sections(document_id)
  WHERE document_id IS NOT NULL;

-- index: idx_cps_lib
CREATE UNIQUE INDEX idx_cps_lib ON claim_pi_sections(claim_id, pi_section_id)
  WHERE document_id IS NULL;

-- index: idx_cps_section
CREATE INDEX idx_cps_section  ON claim_pi_sections(pi_section_id);

-- index: idx_cps_tenant
CREATE INDEX idx_cps_tenant   ON claim_pi_sections(tenant_id);

-- index: idx_dc_claim
CREATE INDEX idx_dc_claim ON document_claims(claim_id);

-- index: idx_dc_doc
CREATE INDEX idx_dc_doc ON document_claims(document_id);

-- index: idx_dc_tenant
CREATE INDEX idx_dc_tenant ON document_claims(tenant_id);

-- index: idx_delegations_delegate_window
CREATE INDEX idx_delegations_delegate_window
  ON delegations(delegate_user_id, status, start_date, end_date);

-- index: idx_delegations_delegator_window
CREATE INDEX idx_delegations_delegator_window
  ON delegations(delegator_user_id, status, start_date, end_date);

-- index: idx_divisions_tenant_status
CREATE INDEX idx_divisions_tenant_status
  ON divisions (tenant_id, status);

-- index: idx_dlv_tenant_user
CREATE INDEX idx_dlv_tenant_user
  ON document_list_views (tenant_id, user_id);

-- index: idx_dmod_document
CREATE INDEX idx_dmod_document ON document_methods_of_delivery(document_id);

-- index: idx_dmod_tenant
CREATE INDEX idx_dmod_tenant   ON document_methods_of_delivery(tenant_id);

-- index: idx_doc_creator
CREATE INDEX idx_doc_creator     ON documents(created_by);

-- index: idx_doc_object_type
CREATE INDEX idx_doc_object_type ON documents(object_type_id);

-- index: idx_doc_refs_source
CREATE INDEX idx_doc_refs_source  ON document_references(source_document_id);

-- index: idx_doc_refs_target
CREATE INDEX idx_doc_refs_target  ON document_references(target_document_id);

-- index: idx_doc_refs_tenant
CREATE INDEX idx_doc_refs_tenant  ON document_references(tenant_id);

-- index: idx_doc_stage
CREATE INDEX idx_doc_stage       ON documents(current_stage_id);

-- index: idx_doc_tenant
CREATE INDEX idx_doc_tenant      ON documents(tenant_id);

-- index: idx_doccomments_doc
CREATE INDEX idx_doccomments_doc ON document_comments(document_id, created_at);

-- index: idx_docstates_tenant
CREATE INDEX idx_docstates_tenant ON document_states(tenant_id, status, sort_order);

-- index: idx_documents_assigned_user
CREATE INDEX idx_documents_assigned_user ON documents(assigned_user_id);

-- index: idx_download_requests_doc
CREATE INDEX idx_download_requests_doc ON download_requests(document_id);

-- index: idx_download_requests_requester
CREATE INDEX idx_download_requests_requester ON download_requests(requester_id, status);

-- index: idx_dt_doc
CREATE INDEX idx_dt_doc    ON document_transitions(document_id);

-- index: idx_dt_doc_actor
CREATE INDEX idx_dt_doc_actor
  ON document_transitions(document_id, performed_by);

-- index: idx_dt_tenant
CREATE INDEX idx_dt_tenant ON document_transitions(tenant_id);

-- index: idx_dv_doc
CREATE INDEX idx_dv_doc    ON document_versions(document_id);

-- index: idx_dv_doc_status
CREATE INDEX idx_dv_doc_status
  ON document_versions (document_id, version_status, version_number);

-- index: idx_dv_tenant
CREATE INDEX idx_dv_tenant ON document_versions(tenant_id);

-- index: idx_email_log_document
CREATE INDEX idx_email_log_document ON email_log(document_id);

-- index: idx_email_log_event
CREATE INDEX idx_email_log_event ON email_log(event_type);

-- index: idx_email_log_tenant_sent
CREATE INDEX idx_email_log_tenant_sent ON email_log(tenant_id, sent_at DESC);

-- index: idx_email_templates_tenant
CREATE INDEX idx_email_templates_tenant
  ON email_templates (tenant_id, event_type);

-- index: idx_es_doc
CREATE INDEX idx_es_doc    ON esignatures(document_id);

-- index: idx_es_tenant
CREATE INDEX idx_es_tenant ON esignatures(tenant_id);

-- index: idx_field_definitions_object_type
CREATE INDEX idx_field_definitions_object_type ON field_definitions(object_type_id);

-- index: idx_field_definitions_tenant
CREATE INDEX idx_field_definitions_tenant ON field_definitions(tenant_id);

-- index: idx_inapp_user_created
CREATE INDEX idx_inapp_user_created
  ON in_app_notifications(user_id, created_at DESC);

-- index: idx_inapp_user_unread
CREATE INDEX idx_inapp_user_unread
  ON in_app_notifications(user_id, read_at);

-- index: idx_indications_tenant_molecule
CREATE INDEX idx_indications_tenant_molecule
  ON indications (tenant_id, molecule_id, is_active);

-- index: idx_languages_tenant_status
CREATE INDEX idx_languages_tenant_status
  ON languages (tenant_id, status, sort_order);

-- index: idx_ldh_lc_kind
CREATE INDEX idx_ldh_lc_kind
  ON lifecycle_designer_history (lifecycle_id, kind, id);

-- index: idx_mod_tenant_status
CREATE INDEX idx_mod_tenant_status ON methods_of_delivery(tenant_id, status);

-- index: idx_molecules_tenant
CREATE INDEX idx_molecules_tenant ON molecules (tenant_id);

-- index: idx_object_types_tenant
CREATE INDEX idx_object_types_tenant ON object_types(tenant_id);

-- index: idx_pi_docs_brand
CREATE INDEX idx_pi_docs_brand ON pi_documents (brand_id);

-- index: idx_pi_docs_tenant
CREATE INDEX idx_pi_docs_tenant ON pi_documents (tenant_id);

-- index: idx_pi_sections_pi_doc
CREATE INDEX idx_pi_sections_pi_doc ON pi_sections(pi_document_id);

-- index: idx_pi_sections_tenant
CREATE INDEX idx_pi_sections_tenant ON pi_sections(tenant_id);

-- index: idx_regulatory_tenant
CREATE INDEX idx_regulatory_tenant ON regulatory_authorities (tenant_id);

-- index: idx_role_permissions_tenant
CREATE INDEX idx_role_permissions_tenant
  ON role_permissions (tenant_id, permission_key);

-- index: idx_rrs_doc
CREATE INDEX idx_rrs_doc    ON re_review_schedule(document_id);

-- index: idx_rrs_due
CREATE INDEX idx_rrs_due    ON re_review_schedule(due_date, status);

-- index: idx_rrs_tenant
CREATE INDEX idx_rrs_tenant ON re_review_schedule(tenant_id);

-- index: idx_skus_brand
CREATE INDEX idx_skus_brand
  ON skus (brand_id, is_active);

-- index: idx_super_admins_email
CREATE INDEX idx_super_admins_email ON super_admins (email);

-- index: idx_support_requests_tenant
CREATE INDEX idx_support_requests_tenant ON support_requests(tenant_id, created_at);

-- index: idx_tenants_slug
CREATE INDEX idx_tenants_slug ON tenants(slug);

-- index: idx_therapy_areas_tenant
CREATE INDEX idx_therapy_areas_tenant ON therapy_areas (tenant_id);

-- index: idx_user_divisions_user
CREATE INDEX idx_user_divisions_user
  ON user_divisions (user_id, tenant_id);

-- index: idx_users_status
CREATE INDEX idx_users_status ON users (status);

-- index: idx_users_tenant_email
CREATE INDEX idx_users_tenant_email ON users (tenant_id, email);

-- index: users_tenant_email_unique
CREATE UNIQUE INDEX users_tenant_email_unique
  ON users (tenant_id, LOWER(email));

-- trigger: trg_approval_codes_no_delete
CREATE TRIGGER trg_approval_codes_no_delete
BEFORE DELETE ON approval_codes
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'approval_codes rows cannot be deleted (append-only)');
END;

-- trigger: trg_approval_codes_no_update
CREATE TRIGGER trg_approval_codes_no_update
BEFORE UPDATE ON approval_codes
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
       NEW.id                   = OLD.id
   AND NEW.tenant_id            = OLD.tenant_id
   AND NEW.template_id          = OLD.template_id
   AND NEW.document_id         IS OLD.document_id
   AND NEW.document_version_id IS OLD.document_version_id
   AND NEW.code                 = OLD.code
   AND NEW.issued_by           IS OLD.issued_by
   AND NEW.issued_at            = OLD.issued_at
   AND NEW.expiry_date         IS OLD.expiry_date
   AND NEW.created_at           = OLD.created_at
 )
BEGIN
  SELECT RAISE(ABORT, 'approval_codes rows are immutable except status/superseded_at');
END;

-- trigger: trg_document_transitions_no_delete
CREATE TRIGGER trg_document_transitions_no_delete
BEFORE DELETE ON document_transitions
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'document_transitions rows cannot be deleted (append-only)');
END;

-- trigger: trg_document_transitions_no_update
CREATE TRIGGER trg_document_transitions_no_update
BEFORE UPDATE ON document_transitions
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
   OLD.row_hash IS NULL
   AND NEW.id                          = OLD.id
   AND NEW.tenant_id                   = OLD.tenant_id
   AND NEW.document_id                 = OLD.document_id
   AND NEW.document_version_id         = OLD.document_version_id
   AND NEW.transition_id               = OLD.transition_id
   AND NEW.from_stage_id               = OLD.from_stage_id
   AND NEW.to_stage_id                 = OLD.to_stage_id
   AND NEW.performed_by                = OLD.performed_by
   AND NEW.comment                    IS OLD.comment
   AND NEW.esignature_id              IS OLD.esignature_id
   AND NEW.approval_code_id           IS OLD.approval_code_id
   AND NEW.performed_at                = OLD.performed_at
   AND NEW.performed_via_delegation_id IS OLD.performed_via_delegation_id
 )
BEGIN
  SELECT RAISE(ABORT, 'document_transitions rows are immutable (append-only)');
END;

-- trigger: trg_esignatures_no_delete
CREATE TRIGGER trg_esignatures_no_delete
BEFORE DELETE ON esignatures
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'esignatures rows cannot be deleted (append-only)');
END;

-- trigger: trg_esignatures_no_update
CREATE TRIGGER trg_esignatures_no_update
BEFORE UPDATE ON esignatures
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
   OLD.row_hash IS NULL
   AND NEW.id                    = OLD.id
   AND NEW.tenant_id             = OLD.tenant_id
   AND NEW.document_id           = OLD.document_id
   AND NEW.document_version_id   = OLD.document_version_id
   AND NEW.signer_user_id        = OLD.signer_user_id
   AND NEW.signer_name_snapshot  = OLD.signer_name_snapshot
   AND NEW.signer_email_snapshot = OLD.signer_email_snapshot
   AND NEW.meaning               = OLD.meaning
   AND NEW.statement_text        = OLD.statement_text
   AND NEW.binding_hash          = OLD.binding_hash
   AND NEW.intent                = OLD.intent
   AND NEW.ip_address           IS OLD.ip_address
   AND NEW.user_agent           IS OLD.user_agent
   AND NEW.signed_at             = OLD.signed_at
   AND NEW.created_at            = OLD.created_at
 )
BEGIN
  SELECT RAISE(ABORT, 'esignatures rows are immutable (append-only)');
END;

-- trigger: trg_system_audit_log_no_delete
CREATE TRIGGER trg_system_audit_log_no_delete
BEFORE DELETE ON system_audit_log
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'system_audit_log is append-only (deletes rejected)');
END;

-- trigger: trg_system_audit_log_no_update
CREATE TRIGGER trg_system_audit_log_no_update
BEFORE UPDATE ON system_audit_log
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'system_audit_log is append-only (updates rejected)');
END;

