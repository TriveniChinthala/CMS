-- Platform-scoped application version registry (not tenant-scoped).
-- Singleton current row (id = 1) + append-only history for auditability.
-- Format: YYRQ.N (e.g. 26R3.1) — year + release/quarter + patch.
-- Legacy SQLite parity with pg-migrations/016_app_version.sql.

CREATE TABLE IF NOT EXISTS platform_app_version (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  version         TEXT NOT NULL,
  display_label   TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('manual', 'auto', 'seed')),
  notes           TEXT,
  updated_by      INTEGER REFERENCES super_admins(id),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS platform_app_version_history (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  version         TEXT NOT NULL,
  display_label   TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('manual', 'auto', 'seed')),
  notes           TEXT,
  changed_by      INTEGER REFERENCES super_admins(id),
  changed_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_platform_app_version_history_changed_at
  ON platform_app_version_history (changed_at DESC);

INSERT OR IGNORE INTO platform_app_version (id, version, display_label, source, notes)
VALUES (1, '26R3.1', 'v26R3.1', 'seed', 'Initial production launch track');

INSERT INTO platform_app_version_history (version, display_label, source, notes)
SELECT '26R3.1', 'v26R3.1', 'seed', 'Initial production launch track'
WHERE NOT EXISTS (SELECT 1 FROM platform_app_version_history LIMIT 1);
