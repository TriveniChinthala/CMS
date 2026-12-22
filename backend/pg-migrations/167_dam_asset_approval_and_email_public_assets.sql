-- Migration 167: DAM asset approval and email-ready public copies
-- (docs/approved-email-builder-and-mlr-plan.md, Phase 0 + Phase 1 start).
--
-- Until now any signed-in user could set assets.asset_status through the generic metadata PATCH, and approving also
-- published the files publicly through /cdn. There was no UI for it either, so in practice nothing could be approved.
-- Status changes now go through their own endpoint (POST /api/dam/assets/:id/status) guarded by the
-- `dam.approve_asset` permission (services/dam/asset-approval.ts); the metadata PATCH no longer accepts
-- approval fields. By default an uploader cannot approve their own upload; a tenant admin can allow that in
-- Settings (dam_allow_self_approval).
--
-- email_public_assets holds the email-ready public copies of approved images (services/dam/emailPublicAssets.ts).
-- Publishing an approved image "for email" writes a processed copy (EXIF stripped, capped at 1200 px wide,
-- email-safe format) under email-public/{tenant}/{sha256}.{ext} and serves it at
-- GET /api/public-asset/{token}.{ext} — a CMS address, never a storage (S3) address. The bytes of a row are never
-- overwritten: a new image version gets a new sha256, a new row and a new token, so an already-approved email can
-- never change. Recall flips state and the route answers 404 from then on (mail apps may hold cached copies).

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS dam_allow_self_approval integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS email_public_assets (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  -- Random, unguessable id in the public URL. Global (no tenant in the URL), hence unique on its own.
  token TEXT NOT NULL UNIQUE,
  -- SHA-256 of the processed bytes; also their file name, so identical content is stored once per asset.
  sha256 TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  width_px INTEGER,
  height_px INTEGER,
  storage_path TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'local',
  -- active: served. retired: superseded or its asset left approved. recalled: pulled on purpose (withdrawal).
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'retired', 'recalled')),
  reason TEXT,
  published_by INTEGER,
  published_at timestamptz NOT NULL DEFAULT now(),
  state_changed_by INTEGER,
  state_changed_at timestamptz,
  UNIQUE (tenant_id, asset_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_email_public_assets_asset ON email_public_assets(tenant_id, asset_id);

-- Tenant admins hold the new permission (the Roles page shows it on); other roles get it only when an admin grants
-- it. src/index.ts repeats this idempotently for tenants created later.
INSERT INTO role_permissions (tenant_id, role_id, permission_key)
SELECT r.tenant_id, r.id, 'dam.approve_asset'
  FROM roles r
 WHERE r.slug = 'tenant-admin'
ON CONFLICT (tenant_id, role_id, permission_key) DO NOTHING;
