-- 006_lifecycle.sql — Lifecycle engine (stages, transitions, stage permissions)
--
-- NOTE on `roles`: the existing roles table from 002_tenant_core.sql already has
-- description + is_system columns, so no ALTER is needed here. The seed already
-- inserts "Tenant Admin" with is_system = 1.

CREATE TABLE IF NOT EXISTS lifecycles (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id                   INTEGER NOT NULL,
  object_type_id              INTEGER NOT NULL,
  name                        TEXT    NOT NULL,
  slug                        TEXT    NOT NULL,
  version                     INTEGER NOT NULL DEFAULT 1,
  is_active                   INTEGER NOT NULL DEFAULT 0,
  applies_to_conditions_json  TEXT,
  created_at                  TEXT    DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)      REFERENCES tenants (id),
  FOREIGN KEY (object_type_id) REFERENCES object_types (id),
  UNIQUE (tenant_id, object_type_id, slug, version)
);

CREATE TABLE IF NOT EXISTS stages (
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

  created_at                    TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)     REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id)  REFERENCES lifecycles (id) ON DELETE CASCADE,
  FOREIGN KEY (owner_role_id) REFERENCES roles (id),
  UNIQUE (lifecycle_id, slug)
);

CREATE TABLE IF NOT EXISTS transitions (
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

CREATE TABLE IF NOT EXISTS stage_permissions (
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
