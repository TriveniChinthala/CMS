-- Task: configurable file storage — Local Disk vs AWS S3 (tenant-admin).
--
-- 1) tenant-wide provider switch on tenant_settings (default 'local' — zero
--    behavior change for every existing tenant until they opt in).
-- 2) per-tenant S3 credentials (secret encrypted at rest, same pattern as
--    tenant_sso_settings.client_secret_enc but a DIFFERENT derived key).
-- 3) per-ASSET provider stamp: the source of truth for "where does asset X
--    actually live" is the assets row, written at upload time. A later
--    tenant-level provider switch never moves historical files, so reads
--    must resolve each asset's own storage_provider, never the tenant's
--    current setting. All variants (watermarked/converted) of an asset
--    follow the asset row's provider so each asset is self-consistent.

ALTER TABLE tenant_settings ADD COLUMN storage_provider TEXT NOT NULL DEFAULT 'local'
  CHECK (storage_provider IN ('local','s3'));

CREATE TABLE IF NOT EXISTS tenant_s3_settings (
  tenant_id             INTEGER PRIMARY KEY REFERENCES tenants(id),
  bucket_name           TEXT,
  region                TEXT,
  access_key_id         TEXT,
  secret_access_key_enc TEXT,
  path_prefix           TEXT NOT NULL DEFAULT '',
  enabled               INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT
);

ALTER TABLE assets ADD COLUMN storage_provider TEXT NOT NULL DEFAULT 'local'
  CHECK (storage_provider IN ('local','s3'));
