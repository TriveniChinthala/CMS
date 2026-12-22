-- ---------------------------------------------------------------------------
-- 122 — Per-recipient notification digest for bulk jobs (tracker M7)
--
-- A bulk job used to send one in-app notification and one email per document
-- (binder filing, task reassignment), so a 1,000-document job meant 1,000
-- emails to the same owner. (Bulk state changes sent none; they now send the
-- same digest to the people the single-document transition notifies.) The runner now collects those notices and sends
-- each recipient one digest when the job ends (services/notificationDigest.ts).
--
--   bulk_jobs.notification_digest — the collected notices, appended as each
--     document is processed (same cadence as `results`). It is what lets a job
--     interrupted by a restart still send the digest for what it actually did:
--     recoverOrphanedBulkJobs reads it back. Holds recipient user ids, so it
--     is never returned by the API.
--
-- Additive and idempotent: existing rows get an empty list.
-- ---------------------------------------------------------------------------

ALTER TABLE bulk_jobs
  ADD COLUMN IF NOT EXISTS notification_digest jsonb NOT NULL DEFAULT '[]'::jsonb;
