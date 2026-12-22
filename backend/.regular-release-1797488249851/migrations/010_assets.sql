-- 010_assets.sql — Asset uploads + pinned annotations + watermark lock
--
-- Tier 1 file types (Step 12A): pdf, png, jpg, jpeg, gif, svg, webp.
-- file_path is a tenant-scoped relative path under the uploads root:
--   "<tenant_id>/<doc_id>/<asset_id>.<ext>"
-- Cross-tenant access is prevented by tenant_id checks at the route layer
-- (NOT by trusting the path on disk).

CREATE TABLE IF NOT EXISTS assets (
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
  created_at                TEXT    DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)            REFERENCES tenants (id),
  FOREIGN KEY (document_id)          REFERENCES documents (id) ON DELETE CASCADE,
  FOREIGN KEY (document_version_id)  REFERENCES document_versions (id),
  FOREIGN KEY (uploaded_by)          REFERENCES users (id)
);

CREATE INDEX IF NOT EXISTS idx_assets_doc      ON assets (document_id);
CREATE INDEX IF NOT EXISTS idx_assets_tenant   ON assets (tenant_id);

CREATE TABLE IF NOT EXISTS annotations (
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
  updated_at      TEXT    DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)       REFERENCES tenants (id),
  FOREIGN KEY (asset_id)        REFERENCES assets (id)  ON DELETE CASCADE,
  FOREIGN KEY (author_id)       REFERENCES users (id),
  FOREIGN KEY (resolved_by_id)  REFERENCES users (id),
  CHECK (status IN ('open', 'resolved', 'wont_fix')),
  CHECK (x >= 0.0 AND x <= 1.0),
  CHECK (y >= 0.0 AND y <= 1.0),
  CHECK (page >= 1)
);

CREATE INDEX IF NOT EXISTS idx_annotations_asset ON annotations (asset_id);
