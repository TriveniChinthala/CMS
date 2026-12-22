-- ---------------------------------------------------------------------------
-- 091 — Publishing / Distribution: channels, publication records, distribution
--       lists and per-recipient tracking.
--
-- THE GAP THIS FILLS. Everything in this system up to now has been about
-- getting material TO approved. Nothing recorded what happened AFTERWARDS:
-- which channels an approved piece actually went out on, in what format, to
-- whom, under which approval code, and until when. That is the question a
-- regulator asks first ("what was in market, where, on the 14th?") and the one
-- this schema exists to answer.
--
-- WHAT IS DELIBERATELY *NOT* REBUILT HERE
-- ---------------------------------------
-- Two neighbouring tables already exist and are NOT superseded:
--
--   * email_distribution_lists / email_distribution_recipients (090) — the
--     Approved Email feature's own audience model. It is EMAIL-ONLY: a row is
--     an address. distribution_lists below is CHANNEL-AGNOSTIC: a member may be
--     a user, a role, a country SPOC or an external contact, and most members
--     of a CLM or brand-portal list have no email address at all. Collapsing
--     the two would have meant either forcing an address onto members that do
--     not have one, or making 090's UNIQUE (list_id, email) — the constraint
--     that stops a campaign mailing the same prescriber twice — unenforceable.
--
--   * crm_distribution_log (032) — one CRM system's push log. This is the
--     cross-channel record; the CRM push remains its own transport.
--
-- ONE ROW PER (DOCUMENT, CHANNEL, PUBLISH ACTION)
-- ----------------------------------------------
-- publication_records is an EVENT LOG, not current state: republishing to the
-- same channel writes a second row rather than updating the first. "Status" is
-- therefore the status of THAT publication, and "what is live on Instagram
-- today" is the most recent non-recalled, non-expired row for that channel.
-- The alternative (one mutable row per document+channel) cannot answer "what
-- was live in March", which is the whole point of keeping the record.
--
-- approval_code IS SNAPSHOTTED as text, exactly as email_sends.approval_code is
-- and for the same reason: the code that was live at the moment of publishing
-- is the material's identity in the market, and a later supersession must not
-- rewrite history. It is NOT a foreign key to approval_codes for that reason.
--
-- ON `expires_at` BEING A TIMESTAMPTZ HERE
-- ---------------------------------------
-- while approval_codes.expiry_date is TEXT. The text column is load-bearing
-- legacy (001_baseline, written against the SQLite-shaped schema, guarded by
-- the append-only trigger in 002) and is not being migrated by this change. A
-- new table gets the right type; the publish path casts once, at the boundary,
-- where services/expiry.ts already establishes the CAST(... AS timestamp)
-- convention for reading that column.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. Where content can go
-- ---------------------------------------------------------------------------
-- Per-tenant so a tenant can disable a channel it does not use, retitle one to
-- its own internal name, and hold its own credentials in `config` — the same
-- shape every other per-tenant rulebook in this schema has.
CREATE TABLE IF NOT EXISTS publishing_channels (
  id                        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                 integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_code              text    NOT NULL,
  channel_name              text    NOT NULL,
  channel_type              text    NOT NULL,
  description               text,
  config                    jsonb   NOT NULL DEFAULT '{}'::jsonb,
  is_active                 boolean NOT NULL DEFAULT true,
  requires_format_conversion boolean NOT NULL DEFAULT false,
  output_format             text,
  max_file_size_mb          integer,
  supported_content_types   jsonb   NOT NULL DEFAULT '[]'::jsonb,
  icon                      text,
  sort_order                integer NOT NULL DEFAULT 0,
  created_at                timestamptz NOT NULL DEFAULT NOW(),
  updated_at                timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, channel_code)
);

CREATE INDEX IF NOT EXISTS idx_pub_channels_tenant
  ON publishing_channels (tenant_id, sort_order, id);


-- ---------------------------------------------------------------------------
-- 2. What went out
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS publication_records (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id         integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  channel_id          integer NOT NULL REFERENCES publishing_channels(id),
  -- Not a FK: the asset may be a generated rendition that is later cleaned up,
  -- and the record of what was published must not become undeletable as a
  -- result. Same reasoning email_sends applies to its snapshotted html.
  asset_id            integer,
  version_published   integer NOT NULL DEFAULT 1,
  approval_code       text    NOT NULL,
  published_format    text    NOT NULL,
  published_file_path text,
  published_file_size integer,
  published_url       text,
  published_by        integer NOT NULL REFERENCES users(id),
  published_at        timestamptz,
  scheduled_at        timestamptz,
  expires_at          timestamptz,
  status              text    NOT NULL DEFAULT 'draft',
  recall_reason       text,
  recalled_at         timestamptz,
  recalled_by         integer REFERENCES users(id),
  target_countries    jsonb   NOT NULL DEFAULT '[]'::jsonb,
  target_audiences    jsonb   NOT NULL DEFAULT '[]'::jsonb,
  publication_notes   text,
  metadata            jsonb   NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT NOW(),
  updated_at          timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pub_doc      ON publication_records (document_id);
CREATE INDEX IF NOT EXISTS idx_pub_channel  ON publication_records (channel_id);
CREATE INDEX IF NOT EXISTS idx_pub_status   ON publication_records (status);
CREATE INDEX IF NOT EXISTS idx_pub_expiry   ON publication_records (expires_at);
CREATE INDEX IF NOT EXISTS idx_pub_tenant   ON publication_records (tenant_id, status);
-- The scheduled-publish processor's exact predicate (feature 8).
CREATE INDEX IF NOT EXISTS idx_pub_scheduled
  ON publication_records (scheduled_at) WHERE status = 'scheduled';


-- ---------------------------------------------------------------------------
-- 3. Who it went to
-- ---------------------------------------------------------------------------
-- The name/email are DENORMALISED off distribution_list_members on purpose: a
-- member can be removed from a list, and the record of what was sent to them
-- must not become a dangling id. It is also simply the truth — this is the
-- address the material went to, whatever the list says today. Same argument
-- 090 makes for email_send_recipients.
CREATE TABLE IF NOT EXISTS publication_recipients (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  publication_id  integer NOT NULL REFERENCES publication_records(id) ON DELETE CASCADE,
  recipient_type  text    NOT NULL,
  recipient_id    integer,
  recipient_name  text,
  recipient_email text,
  country_code    text,
  delivery_status text    NOT NULL DEFAULT 'pending',
  delivered_at    timestamptz,
  opened_at       timestamptz,
  failed_reason   text,
  created_at      timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pub_recip ON publication_recipients (publication_id);


-- ---------------------------------------------------------------------------
-- 4. Reusable audiences (channel-agnostic — see the header)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS distribution_lists (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text    NOT NULL,
  description   text,
  list_type     text    NOT NULL DEFAULT 'static',
  dynamic_rules jsonb,
  is_active     boolean NOT NULL DEFAULT true,
  created_by    integer NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT NOW(),
  updated_at    timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

-- No tenant_id column: a member is scoped entirely through its parent list,
-- the same way asset_collection_items is scoped through asset_collections.
-- Deliberately NOT registered in TENANT_SCOPED_TABLES for that reason.
--
-- UNIQUE (list_id, member_type, member_id) stops the same user/role landing on
-- one list twice. It does NOT constrain free-text external contacts, whose
-- member_id is NULL — Postgres treats NULLs as distinct in a UNIQUE — so the
-- service adds its own case-insensitive email check for those.
CREATE TABLE IF NOT EXISTS distribution_list_members (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  list_id      integer NOT NULL REFERENCES distribution_lists(id) ON DELETE CASCADE,
  member_type  text    NOT NULL,
  member_id    integer,
  member_name  text,
  member_email text,
  country_code text,
  added_at     timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (list_id, member_type, member_id)
);

CREATE INDEX IF NOT EXISTS idx_dist_list_members ON distribution_list_members (list_id);


-- ---------------------------------------------------------------------------
-- 5. What happened after it went out
-- ---------------------------------------------------------------------------
-- recipient_id is TEXT here, unlike publication_recipients.recipient_id which
-- is an integer. That is deliberate rather than an inconsistency: events on
-- this table are ingested from OUTSIDE the application (a CLM app on a tablet,
-- a website tag, an email pixel), and the identifier those systems carry is
-- their own — a device id, a Veeva account key, an opaque token. Coercing it
-- to an integer would either lose it or reject the event.
CREATE TABLE IF NOT EXISTS distribution_tracking (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  publication_id   integer NOT NULL REFERENCES publication_records(id) ON DELETE CASCADE,
  channel          text    NOT NULL,
  recipient_type   text,
  recipient_id     text,
  recipient_name   text,
  country_code     text,
  action           text    NOT NULL,
  action_at        timestamptz NOT NULL DEFAULT NOW(),
  duration_seconds integer,
  device_type      text,
  metadata         jsonb   NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_dist_pub  ON distribution_tracking (publication_id);
CREATE INDEX IF NOT EXISTS idx_dist_time ON distribution_tracking (tenant_id, action_at DESC);
-- The engagement rollup groups by action within a window.
CREATE INDEX IF NOT EXISTS idx_dist_action
  ON distribution_tracking (tenant_id, action, action_at DESC);


-- ---------------------------------------------------------------------------
-- 6. Seed: the twelve channels, per tenant
-- ---------------------------------------------------------------------------
-- Same INSERT ... SELECT FROM tenants CROSS JOIN (VALUES ...) idempotent shape
-- migration 060 uses for its default terminology rules, rather than a DO $$
-- loop: one statement, re-runnable, and the UNIQUE (tenant_id, channel_code)
-- carries the idempotency via ON CONFLICT.
--
-- The last four are seeded INACTIVE (is_active=false). They each need an
-- integration this deployment does not have — an LMS endpoint, a CRM content
-- library, a WhatsApp Business account, a SharePoint/Drive connection — and a
-- channel that is offered but cannot deliver is worse than one a tenant has to
-- turn on deliberately.
INSERT INTO publishing_channels
  (tenant_id, channel_code, channel_name, channel_type, description,
   is_active, requires_format_conversion, output_format, max_file_size_mb,
   supported_content_types, sort_order)
SELECT t.id, d.channel_code, d.channel_name, d.channel_type, d.description,
       d.is_active, d.requires_conv, d.output_format, d.max_mb,
       d.content_types::jsonb, d.sort_order
FROM tenants t
CROSS JOIN (VALUES
  ('clm', 'CLM / Tablet Detailing', 'clm',
   'Interactive HTML package for iPad/tablet field detailing. Offline-capable.',
   true, true, 'html_zip', 50, '["electronic_detail_aid","presentation"]', 1),
  ('email', 'Approved Email', 'email',
   'HTML email for HCP/patient communication. Inline CSS, 600px width.',
   true, true, 'html', 5, '["email"]', 2),
  ('website', 'Website / Portal', 'website',
   'Content published to brand websites or patient portals.',
   true, false, 'html', NULL, '["website","brochure"]', 3),
  ('social_instagram', 'Social Media — Instagram', 'social',
   'Square 1080x1080 or portrait 1080x1350 image with caption.',
   true, true, 'jpeg', 8, '["social_media"]', 4),
  ('social_linkedin', 'Social Media — LinkedIn', 'social',
   'Landscape 1200x630 image with professional caption.',
   true, true, 'jpeg', 10, '["social_media"]', 5),
  ('social_facebook', 'Social Media — Facebook', 'social',
   'Landscape 1200x630 image with caption. Text under 20% of image.',
   true, true, 'jpeg', 10, '["social_media"]', 6),
  ('print', 'Print Production', 'print',
   'CMYK PDF at 300dpi with bleed and crop marks for offset printing.',
   true, true, 'pdf', 200,
   '["brochure","print_advertising","mailing_letter","promotional_aid"]', 7),
  ('brand_portal', 'Brand Portal', 'portal',
   'Internal brand asset portal for field force download.',
   true, false, NULL, NULL, '[]', 8),
  ('lms', 'Learning Management System', 'lms',
   'SCORM/xAPI package for sales rep training and certification.',
   false, true, 'scorm_zip', 100, '["presentation","video"]', 9),
  ('crm', 'CRM / Field Force', 'crm',
   'Content pushed to Salesforce/CRM content library for rep access.',
   false, false, 'pdf', 50,
   '["electronic_detail_aid","brochure","email"]', 10),
  ('whatsapp', 'WhatsApp / Messaging', 'messaging',
   'Mobile-optimized image with short caption for messaging channels.',
   false, true, 'jpeg', 5, '["social_media","text_communication"]', 11),
  ('file_share', 'File Share (SharePoint/Drive)', 'file_share',
   'Upload to connected SharePoint or Google Drive folder.',
   false, false, NULL, NULL, '[]', 12)
) AS d(channel_code, channel_name, channel_type, description,
       is_active, requires_conv, output_format, max_mb,
       content_types, sort_order)
ON CONFLICT (tenant_id, channel_code) DO NOTHING;
