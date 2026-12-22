-- ---------------------------------------------------------------------------
-- 111 — Compliance package binders and the generated Form 2253 data sheet
--
-- US-FDA specific, so OFF by default: tenant_settings.compliance_package_enabled
-- must be switched on by a tenant admin before any of it is visible.
--
-- A compliance package is a binder (one package per binder) plus the
-- submission fields a Form FDA 2253 transmittal needs. This system holds NO
-- application, applicant, responsible-official or package-insert records, so
-- every such value is USER-ENTERED on the package and nothing is defaulted or
-- invented: a blank stays blank and is printed as NOT PROVIDED.
--
-- Every generation of the data sheet is a new, immutable row in
-- compliance_package_forms (append-only trigger): version_no increments, the
-- exact inputs used are recorded in inputs_snapshot, and the rendered PDF and
-- XML live in the tenant's storage driver. A previous generation is never
-- overwritten.
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS compliance_package_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS compliance_packages (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  binder_id                integer NOT NULL UNIQUE REFERENCES document_binders(id),
  brand_id                 integer REFERENCES brands(id),
  country_code             text    NOT NULL DEFAULT 'US',
  submission_date          date,
  application_number       text,
  package_kind             text    NOT NULL DEFAULT 'standard',
  professional_or_consumer text,
  secondary_brand_ids      jsonb   NOT NULL DEFAULT '[]'::jsonb,
  package_insert_label     text,
  package_insert_date      date,
  applicant_json           jsonb   NOT NULL DEFAULT '{}'::jsonb,
  official_json            jsonb   NOT NULL DEFAULT '{}'::jsonb,
  comments                 text,
  enforce_steady_state     boolean NOT NULL DEFAULT true,
  created_by               integer NOT NULL REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT NOW(),
  updated_by               integer REFERENCES users(id),
  updated_at               timestamptz NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'compliance_packages_country_us') THEN
    ALTER TABLE compliance_packages
      ADD CONSTRAINT compliance_packages_country_us CHECK (country_code = 'US');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'compliance_packages_kind_check') THEN
    ALTER TABLE compliance_packages
      ADD CONSTRAINT compliance_packages_kind_check
      CHECK (package_kind IN ('post_marketing', 'pre_clearance', 'standard'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'compliance_packages_audience_check') THEN
    ALTER TABLE compliance_packages
      ADD CONSTRAINT compliance_packages_audience_check
      CHECK (professional_or_consumer IS NULL OR professional_or_consumer IN ('professional', 'consumer'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_compliance_packages_tenant
  ON compliance_packages(tenant_id, binder_id);

CREATE TABLE IF NOT EXISTS compliance_package_forms (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  package_id       integer NOT NULL REFERENCES compliance_packages(id),
  version_no       integer NOT NULL,
  generated_by     integer NOT NULL REFERENCES users(id),
  generated_at     timestamptz NOT NULL DEFAULT NOW(),
  document_count   integer NOT NULL DEFAULT 0,
  inputs_snapshot  jsonb   NOT NULL,
  pdf_path         text,
  xml_path         text    NOT NULL,
  storage_provider text    NOT NULL,
  status           text    NOT NULL,
  error_message    text,
  UNIQUE (package_id, version_no)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'compliance_package_forms_status_check') THEN
    ALTER TABLE compliance_package_forms
      ADD CONSTRAINT compliance_package_forms_status_check CHECK (status IN ('generated', 'xml_only'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_compliance_package_forms_package
  ON compliance_package_forms(tenant_id, package_id, version_no DESC);

-- Append-only, like binder_versions (migration 109) and the audit tables.
DROP TRIGGER IF EXISTS trg_compliance_package_forms_no_update ON compliance_package_forms;
CREATE TRIGGER trg_compliance_package_forms_no_update
BEFORE UPDATE ON compliance_package_forms
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('compliance_package_forms rows are immutable (append-only)');

DROP TRIGGER IF EXISTS trg_compliance_package_forms_no_delete ON compliance_package_forms;
CREATE TRIGGER trg_compliance_package_forms_no_delete
BEFORE DELETE ON compliance_package_forms
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('compliance_package_forms rows cannot be deleted (append-only)');

-- Package creation from a selection, and form generation, run through the
-- asynchronous bulk-job runner (migration 106).
ALTER TABLE bulk_jobs DROP CONSTRAINT IF EXISTS bulk_jobs_action_check;
ALTER TABLE bulk_jobs
  ADD CONSTRAINT bulk_jobs_action_check
  CHECK (action IN ('transition', 'update', 'archive', 'binder_add', 'legal_hold',
                    'reassign', 'export', 'upload', 'cart_add', 'binder_autofile',
                    'compliance_package_create', 'compliance_package_generate'));
