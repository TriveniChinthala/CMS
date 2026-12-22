-- 074_lifecycle_designer_history.sql — Undo/Redo history for the Workflow Designer
--
-- Each row is a full snapshot (stages + transitions + stage_permissions) of a
-- lifecycle's graph, taken BEFORE a mutating designer action. `kind` implements
-- the classic two-stack undo/redo model.

CREATE TABLE IF NOT EXISTS lifecycle_designer_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL,
  lifecycle_id  INTEGER NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('undo', 'redo')),
  snapshot_json TEXT    NOT NULL,
  created_at    TEXT    DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (tenant_id)    REFERENCES tenants (id),
  FOREIGN KEY (lifecycle_id) REFERENCES lifecycles (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ldh_lc_kind
  ON lifecycle_designer_history (lifecycle_id, kind, id);
