-- Step 29: duplicate detection for asset uploads.
-- Stores a fingerprint per asset: SHA-256 of the raw file content, the original
-- filename, size + mime, and (for raster images only) a 64-bit average-hash
-- (aHash) used for perceptual near-duplicate matching. Tenant-scoped — duplicate
-- detection never crosses tenants.

CREATE TABLE asset_fingerprints (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  asset_id        INTEGER NOT NULL REFERENCES assets(id),
  content_hash    TEXT    NOT NULL,        -- SHA-256 of file content (hex)
  file_name       TEXT    NOT NULL,        -- original filename
  file_size       INTEGER NOT NULL,        -- bytes
  mime_type       TEXT    NOT NULL,
  perceptual_hash TEXT,                    -- aHash for images only (NULL otherwise)
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, asset_id)
);

CREATE INDEX idx_asset_fp_hash
  ON asset_fingerprints(tenant_id, content_hash);
CREATE INDEX idx_asset_fp_filename
  ON asset_fingerprints(tenant_id, file_name);
CREATE INDEX idx_asset_fp_phash
  ON asset_fingerprints(tenant_id, perceptual_hash);
