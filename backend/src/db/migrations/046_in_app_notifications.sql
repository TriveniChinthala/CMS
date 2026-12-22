-- Task #14: In-App Notification Center
--
-- Creates `in_app_notifications` for per-user in-app alerts (bell icon).
-- Also adds `notification_prefs_json` to users so they can opt-out per type.
--
-- Preference keys (NULL = all on):
--   workflow, download_requests, document_expiry, sla_breach, delegation
--
-- The `doc_id` FK uses ON DELETE SET NULL so a deleted document doesn't
-- orphan its notification history (the message text is already stored).

ALTER TABLE users ADD COLUMN notification_prefs_json TEXT;

CREATE TABLE IF NOT EXISTS in_app_notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  type        TEXT    NOT NULL,
  message     TEXT    NOT NULL,
  doc_id      INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  read_at     TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_inapp_user_unread
  ON in_app_notifications(user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_inapp_user_created
  ON in_app_notifications(user_id, created_at DESC);
