-- ---------------------------------------------------------------------------
-- 058 — Activity feed (Innovation Feature 6, Mission Control)
--
-- A denormalised, 30-day, read-optimised stream for the live dashboard.
--
-- This is NOT a replacement for system_audit_log or document_transitions and
-- must never be treated as one:
--
--   * system_audit_log is the tamper-evident, hash-chained compliance record.
--     It is append-only, immutable, and never purged.
--   * document_transitions is the 21 CFR Part 11 workflow trail, with its own
--     no-update / no-delete triggers.
--   * activity_feed is a CACHE. Rows are purged after 30 days, carry
--     denormalised copies of the actor's and document's names so the dashboard
--     needs no joins, and are written fire-and-forget — a dropped row costs a
--     line on a dashboard, never an audit gap.
--
-- Hence no immutability trigger here, deliberately: a purge job has to be able
-- to delete from it.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS activity_feed (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type     text    NOT NULL,
  event_data     jsonb   NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id  integer,
  -- Denormalised at write time on purpose: a renamed or deactivated user must
  -- not rewrite history on the feed, and the dashboard must not need a join.
  actor_name     text,
  document_id    integer,
  document_title text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- The only access path the dashboard uses: this tenant, newest first.
CREATE INDEX IF NOT EXISTS idx_activity_feed_tenant_time
  ON activity_feed(tenant_id, created_at DESC);
-- Filtering the feed by event type, and the "recent activity for this document"
-- lookup on the document detail page.
CREATE INDEX IF NOT EXISTS idx_activity_feed_type
  ON activity_feed(tenant_id, event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_feed_doc
  ON activity_feed(document_id, created_at DESC);

-- No FK on actor_user_id / document_id: the feed must survive the deletion of
-- either without cascading a compliance-irrelevant cache row into a blocking
-- constraint, and the denormalised name columns already preserve what the row
-- needs to render.
