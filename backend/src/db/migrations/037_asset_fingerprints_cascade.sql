-- Step 29 fix: asset_fingerprints.asset_id needs ON DELETE CASCADE.
-- The original 036 table omitted the cascade, so the pre-existing
-- DELETE /assets/:id endpoint (a raw DELETE FROM assets) began failing with a
-- foreign-key constraint error whenever a fingerprint row existed for the asset.
-- Rebuild the table with ON DELETE CASCADE on asset_id (tenant_id keeps a plain
-- reference — tenants are not deleted at runtime). asset_fingerprints is not
-- referenced by any other table, so the drop/rename is safe under foreign_keys=ON.

CREATE TABLE asset_fingerprints_new (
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

INSERT INTO asset_fingerprints_new
  (id, tenant_id, asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash, created_at)
SELECT
  id, tenant_id, asset_id, content_hash, file_name, file_size, mime_type, perceptual_hash, created_at
FROM asset_fingerprints;

DROP TABLE asset_fingerprints;
ALTER TABLE asset_fingerprints_new RENAME TO asset_fingerprints;

CREATE INDEX idx_asset_fp_hash
  ON asset_fingerprints(tenant_id, content_hash);
CREATE INDEX idx_asset_fp_filename
  ON asset_fingerprints(tenant_id, file_name);
CREATE INDEX idx_asset_fp_phash
  ON asset_fingerprints(tenant_id, perceptual_hash);
