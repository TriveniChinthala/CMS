-- Digital Asset Management (DAM) — core schema.
--
-- ARCHITECTURAL NOTE (read before touching the assets table here):
-- `assets` is today a hard 1:1 child of `documents` — routes/assets.ts rejects
-- a second upload per document with 409 "one_asset_limit", and every MLR review
-- flow (annotations, watermark-at-approval, version families, asset locking)
-- depends on that. That constraint is DELIBERATELY LEFT INTACT. The DAM adds a
-- second, parallel path instead:
--   * assets.document_id becomes nullable, so a "library" asset can exist with
--     no owning document. Nothing in the existing document-centric path ever
--     writes NULL there, so its behaviour is unchanged.
--   * asset_usage maps many documents to one library asset (many-to-many),
--     which is how "this document uses that library asset" is expressed
--     WITHOUT going through the one-asset-per-document upload route.
-- Everything below is additive: ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT
-- EXISTS only. No existing column or table is dropped or renamed.

ALTER TABLE assets ALTER COLUMN document_id DROP NOT NULL;

ALTER TABLE assets ADD COLUMN IF NOT EXISTS asset_status TEXT DEFAULT 'draft';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS asset_type TEXT DEFAULT 'document';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approval_code TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approved_by INT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS expiry_date DATE;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS width_px INT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS height_px INT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS resolution_dpi INT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS color_space TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS duration_seconds INT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS orientation TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS has_transparency BOOLEAN DEFAULT false;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approved_countries JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approved_channels JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS approved_audiences JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS regulatory_classification TEXT DEFAULT 'promotional';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS fair_balance_status TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS linked_claim_ids JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS pi_version_referenced TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS alt_text TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS search_vector tsvector;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS extracted_metadata JSONB DEFAULT '{}';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS phash TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS ai_tags JSONB DEFAULT '[]';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS ai_description TEXT;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS dominant_colors JSONB DEFAULT '[]';
-- Library assets (document_id IS NULL) have no owning document to inherit
-- brand/country scope from, so they carry their own.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS brand_id INT REFERENCES brands(id);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS therapy_area_id INT REFERENCES therapy_areas(id);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_asset_search ON assets USING GIN(search_vector);
CREATE INDEX IF NOT EXISTS idx_asset_status ON assets(asset_status);
CREATE INDEX IF NOT EXISTS idx_asset_expiry ON assets(expiry_date);
CREATE INDEX IF NOT EXISTS idx_asset_type ON assets(asset_type);
CREATE INDEX IF NOT EXISTS idx_asset_phash ON assets(phash);

CREATE OR REPLACE FUNCTION update_asset_search_vector()
RETURNS trigger AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', COALESCE(NEW.file_name, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(NEW.description, '')), 'B') ||
    setweight(to_tsvector('english', COALESCE(NEW.alt_text, '')), 'B') ||
    setweight(to_tsvector('english', COALESCE(NEW.ai_description, '')), 'C') ||
    setweight(to_tsvector('english', COALESCE(
      array_to_string(ARRAY(SELECT jsonb_array_elements_text(COALESCE(NEW.tags, '[]'::jsonb))), ' '),
    '')), 'C') ||
    setweight(to_tsvector('english', COALESCE(
      array_to_string(ARRAY(SELECT jsonb_array_elements_text(COALESCE(NEW.ai_tags, '[]'::jsonb))), ' '),
    '')), 'D');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS asset_search_update ON assets;
CREATE TRIGGER asset_search_update
  BEFORE INSERT OR UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION update_asset_search_vector();

-- ---------------------------------------------------------------------------
-- Renditions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS rendition_profiles (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  code           text NOT NULL,
  description    text,
  max_width      integer,
  max_height     integer,
  target_dpi     integer,
  target_format  text,
  quality        integer DEFAULT 85,
  color_space    text,
  fit_mode       text DEFAULT 'inside',
  watermark      boolean DEFAULT false,
  is_active      boolean DEFAULT true,
  is_default     boolean DEFAULT false,
  sort_order     integer DEFAULT 0,
  UNIQUE(tenant_id, code)
);

CREATE TABLE IF NOT EXISTS asset_renditions (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_asset_id  integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  profile_id       integer NOT NULL REFERENCES rendition_profiles(id),
  file_path        text NOT NULL,
  file_name        text NOT NULL,
  file_size        integer NOT NULL,
  width_px         integer,
  height_px        integer,
  format           text NOT NULL,
  resolution_dpi   integer,
  color_space      text,
  storage_provider text NOT NULL DEFAULT 'local',
  generated_at     timestamptz DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rendition_source ON asset_renditions(source_asset_id);

-- ---------------------------------------------------------------------------
-- Rights / licensing / consent
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS asset_rights (
  id                         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id                   integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  source_type                text NOT NULL DEFAULT 'internal',
  source_name                text,
  source_reference           text,
  license_type               text,
  license_start_date         date,
  license_expiry_date        date,
  license_cost               decimal(12,2),
  license_currency           text DEFAULT 'INR',
  cost_center                text,
  geographic_restrictions    jsonb DEFAULT '[]',
  channel_restrictions       jsonb DEFAULT '[]',
  duration_restriction       text,
  exclusivity                text,
  max_impressions            integer,
  max_uses                   integer,
  usage_notes                text,
  model_release_status       text DEFAULT 'not_required',
  model_release_file_path    text,
  model_release_expiry       date,
  model_name                 text,
  patient_consent_status     text DEFAULT 'not_required',
  patient_consent_file_path  text,
  patient_consent_scope      text,
  patient_consent_expiry     date,
  consent_withdrawal_date    date,
  third_party_ip_present     boolean DEFAULT false,
  third_party_ip_details     text,
  ip_clearance_status        text DEFAULT 'not_required',
  ip_clearance_notes         text,
  credit_required            boolean DEFAULT false,
  credit_text                text,
  is_active                  boolean DEFAULT true,
  created_at                 timestamptz DEFAULT NOW(),
  updated_at                 timestamptz DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rights_asset ON asset_rights(asset_id);
CREATE INDEX IF NOT EXISTS idx_rights_expiry ON asset_rights(license_expiry_date);

-- ---------------------------------------------------------------------------
-- Pack shots
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS pack_shots (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id           integer NOT NULL REFERENCES brands(id),
  sku_id             integer REFERENCES skus(id),
  country_code       text NOT NULL,
  asset_id           integer NOT NULL REFERENCES assets(id),
  version            integer NOT NULL DEFAULT 1,
  artwork_reference  text,
  is_current         boolean DEFAULT true,
  approval_status    text DEFAULT 'pending',
  submitted_by       integer,
  submitted_at       timestamptz,
  approved_at        timestamptz,
  approved_by        integer,
  reviewed_by        integer,
  review_notes       text,
  superseded_at      timestamptz,
  superseded_by_id   integer,
  notes              text,
  created_at         timestamptz DEFAULT NOW(),
  UNIQUE(tenant_id, brand_id, country_code, version)
);
CREATE INDEX IF NOT EXISTS idx_packshot_brand ON pack_shots(brand_id, country_code);

-- ---------------------------------------------------------------------------
-- Usage / collections
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS asset_usage (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id     integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  usage_type   text DEFAULT 'embedded',
  added_at     timestamptz DEFAULT NOW(),
  added_by     integer,
  removed_at   timestamptz,
  is_active    boolean DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_usage_asset ON asset_usage(asset_id);
CREATE INDEX IF NOT EXISTS idx_usage_doc ON asset_usage(document_id);

CREATE TABLE IF NOT EXISTS asset_collections (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text,
  collection_type  text DEFAULT 'manual',
  smart_rules      jsonb,
  cover_asset_id   integer,
  is_public        boolean DEFAULT true,
  created_by       integer NOT NULL,
  created_at       timestamptz DEFAULT NOW(),
  updated_at       timestamptz DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS asset_collection_items (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  collection_id  integer NOT NULL REFERENCES asset_collections(id) ON DELETE CASCADE,
  asset_id       integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  sort_order     integer DEFAULT 0,
  added_at       timestamptz DEFAULT NOW(),
  added_by       integer,
  UNIQUE(collection_id, asset_id)
);

-- ---------------------------------------------------------------------------
-- Distribution / audit-adjacent
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS asset_downloads (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id         integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  rendition_id     integer,
  downloaded_by    integer NOT NULL REFERENCES users(id),
  download_purpose text,
  ip_address       text,
  downloaded_at    timestamptz DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_downloads_asset ON asset_downloads(asset_id);

CREATE TABLE IF NOT EXISTS asset_share_links (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id          integer,
  collection_id     integer,
  share_token       text NOT NULL UNIQUE,
  shared_by         integer NOT NULL,
  shared_with_email text,
  password_hash     text,
  expires_at        timestamptz NOT NULL,
  max_downloads     integer,
  download_count    integer DEFAULT 0,
  is_active         boolean DEFAULT true,
  created_at        timestamptz DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS asset_expiry_notifications (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id          integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  notification_type text NOT NULL,
  notified_users    jsonb DEFAULT '[]',
  sent_at           timestamptz DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS asset_similarity_cache (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_a_id       integer NOT NULL,
  asset_b_id       integer NOT NULL,
  similarity_score real NOT NULL,
  computed_at      timestamptz DEFAULT NOW(),
  UNIQUE(asset_a_id, asset_b_id)
);

CREATE TABLE IF NOT EXISTS asset_captions (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id           integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  language_code      text NOT NULL,
  language_label     text NOT NULL,
  caption_format     text NOT NULL DEFAULT 'vtt',
  caption_file_path  text NOT NULL,
  caption_text       text,
  is_default         boolean DEFAULT false,
  uploaded_by        integer NOT NULL,
  uploaded_at        timestamptz DEFAULT NOW(),
  UNIQUE(asset_id, language_code)
);

CREATE TABLE IF NOT EXISTS cdn_asset_urls (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id       integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  rendition_id   integer,
  cdn_url        text NOT NULL,
  cdn_path       text NOT NULL,
  is_active      boolean DEFAULT true,
  published_at   timestamptz DEFAULT NOW(),
  invalidated_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Legal hold / privacy
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS legal_holds (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  description    text,
  reason         text NOT NULL,
  status         text DEFAULT 'active',
  placed_by      integer NOT NULL REFERENCES users(id),
  placed_at      timestamptz DEFAULT NOW(),
  released_by    integer,
  released_at    timestamptz,
  release_notes  text
);

CREATE TABLE IF NOT EXISTS legal_hold_items (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legal_hold_id  integer NOT NULL REFERENCES legal_holds(id) ON DELETE CASCADE,
  item_type      text NOT NULL,
  item_id        integer NOT NULL,
  placed_at      timestamptz DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hold_items ON legal_hold_items(item_type, item_id);

CREATE TABLE IF NOT EXISTS privacy_consent_records (
  id                   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  data_subject_name    text NOT NULL,
  data_subject_email   text,
  data_subject_type    text NOT NULL,
  consent_basis        text NOT NULL,
  consent_scope        text,
  consent_given_at     timestamptz,
  consent_expiry       timestamptz,
  consent_withdrawn_at timestamptz,
  related_asset_ids    jsonb DEFAULT '[]',
  related_document_ids jsonb DEFAULT '[]',
  status               text DEFAULT 'active',
  created_at           timestamptz DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dsar_requests (
  id                   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_type         text NOT NULL,
  data_subject_name    text NOT NULL,
  data_subject_email   text,
  status               text DEFAULT 'received',
  due_date             date NOT NULL,
  assigned_to          integer,
  response_notes       text,
  related_asset_ids    jsonb DEFAULT '[]',
  related_document_ids jsonb DEFAULT '[]',
  completed_at         timestamptz,
  created_at           timestamptz DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS brand_portal_config (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  is_enabled        boolean DEFAULT false,
  portal_title      text DEFAULT 'Brand Asset Portal',
  welcome_message   text,
  allowed_brand_ids jsonb DEFAULT '[]',
  require_login     boolean DEFAULT true,
  custom_css        text,
  logo_path         text,
  created_at        timestamptz DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- Seed the standard rendition profiles for every existing tenant.
-- ---------------------------------------------------------------------------

INSERT INTO rendition_profiles
  (tenant_id, name, code, max_width, max_height, target_dpi, target_format, quality, is_default, sort_order)
SELECT t.id, p.name, p.code, p.max_width, p.max_height, p.target_dpi, p.target_format, p.quality, p.is_default, p.sort_order
FROM tenants t
CROSS JOIN (VALUES
  ('Thumbnail',        'thumbnail',        150,  150,  72,  'jpeg', 80,   true,  1),
  ('Web Optimized',    'web',              1200, NULL, 72,  'jpeg', 85,   true,  2),
  ('Email Safe',       'email',            600,  NULL, 72,  'jpeg', 80,   true,  3),
  ('Social Square',    'social_square',    1080, 1080, 72,  'jpeg', 90,   true,  4),
  ('Social Landscape', 'social_landscape', 1200, 630,  72,  'jpeg', 90,   true,  5),
  ('Social Story',     'social_story',     1080, 1920, 72,  'jpeg', 90,   true,  6),
  ('Presentation',     'presentation',     1920, 1080, 150, 'png',  NULL, true,  7),
  ('CLM Tablet',       'clm_tablet',       2048, NULL, 72,  'png',  NULL, true,  8),
  ('Print Ready',      'print',            NULL, NULL, 300, 'tiff', NULL, false, 9),
  ('Draft Watermark',  'draft_watermark',  1200, NULL, 72,  'jpeg', 85,   false, 10)
) AS p(name, code, max_width, max_height, target_dpi, target_format, quality, is_default, sort_order)
ON CONFLICT (tenant_id, code) DO NOTHING;

-- The draft-watermark profile is the one rendition served for unapproved
-- assets, so it must actually be flagged as watermarking.
UPDATE rendition_profiles SET watermark = true WHERE code = 'draft_watermark';
