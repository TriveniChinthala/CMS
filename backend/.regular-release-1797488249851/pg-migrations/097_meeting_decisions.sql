-- ---------------------------------------------------------------------------
-- 097 — CMLR review meeting workspace: per-document decisions + meeting status
--
-- Before this, review_meetings/review_meeting_documents (migration 070) modelled
-- only an AGENDA: a title, a time, and a list of documents. What an MLR
-- committee actually produces is a DECISION per item, plus the discussion that
-- led to it — and until now that lived in somebody's notes, not in the system
-- holding the evidence.
--
-- Two deliberate choices worth recording:
--
--   1. `decision` is advisory, not authoritative. The authoritative record of a
--      document's state is still document_transitions + esignatures; this column
--      records what the committee RESOLVED, which is a separate fact from what
--      the workflow engine then executed. They are reconciled by the batch
--      approval flow (services/reviewMeeting.ts runSignedBatchApproval), which
--      only acts on rows whose decision is 'approved' and reports per-row
--      failures rather than silently diverging.
--
--   2. No check constraint on `decision`. The allowed values are
--      'approved' | 'approved_with_conditions' | 'rejected' | 'deferred' | NULL,
--      enforced in services/reviewMeeting.ts. A committee vocabulary is the kind
--      of thing that grows, and this table already has no constraint on any of
--      its other free-text columns.
-- ---------------------------------------------------------------------------

ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS decision TEXT;
ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS decision_by INT REFERENCES users(id);
ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS decision_at TIMESTAMPTZ;
ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS decision_notes TEXT;
ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS conditions TEXT;
ALTER TABLE review_meeting_documents ADD COLUMN IF NOT EXISTS discussion_summary TEXT;

ALTER TABLE review_meetings ADD COLUMN IF NOT EXISTS meeting_status TEXT NOT NULL DEFAULT 'scheduled';
ALTER TABLE review_meetings ADD COLUMN IF NOT EXISTS ai_meeting_summary TEXT;
ALTER TABLE review_meetings ADD COLUMN IF NOT EXISTS ai_minutes_generated_at TIMESTAMPTZ;
ALTER TABLE review_meetings ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- The workspace's "what still needs a decision?" query.
CREATE INDEX IF NOT EXISTS idx_rmd_decision
  ON review_meeting_documents (tenant_id, meeting_id, decision);
