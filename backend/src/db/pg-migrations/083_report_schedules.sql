-- ---------------------------------------------------------------------------
-- 083 — Scheduled report delivery (Roadmap #101)
--
-- "Email reports on schedule (daily/weekly/monthly)."
--
-- A schedule is a standing instruction to run a saved_reports row (migration
-- 082) and email the output. It owns no report definition of its own — it
-- names one — so a report edited by its author changes what every schedule on
-- it delivers, which is the behaviour anyone setting this up expects.
--
--
-- WHOSE EYES DOES THE ATTACHMENT SHOW?
-- ------------------------------------
-- `created_by` is not bookkeeping here; it is the access decision. A scheduled
-- run has no session behind it, so the report has to be run AS somebody, and
-- the only defensible answer is the person who set the schedule up: the rows
-- they receive are the rows they could already pull up on screen.
--
-- The consequence has to be stated plainly, because it is the one sharp edge in
-- this feature: the recipients then see that person's view of the library,
-- whatever their own permissions are. That is the same trust an email
-- attachment always carries — the sender chose to send it — and it is why the
-- scheduling UI names the running user on the schedule, and why the delivered
-- document says "Run as …" on its face.
--
-- ON DELETE CASCADE from saved_reports: deleting a report deletes its
-- schedules. A schedule pointing at a report that no longer exists is not
-- recoverable state, it is a job that will fail every night forever.
--
--
-- next_run_at IS THE QUEUE
-- ------------------------
-- The nightly tick asks one question — "which active schedules are due?" — and
-- that is `is_active AND next_run_at <= now()`. Storing the NEXT due time
-- rather than deriving it from last_run_at + frequency on every tick means the
-- due check is an indexable comparison rather than per-row arithmetic, and it
-- means a schedule's next fire is visible in the admin UI without recomputing
-- it.
--
-- It defaults to now(), so a newly created schedule goes out on the next tick
-- rather than waiting a full period. Someone who has just configured a daily
-- report wants to see one.
--
-- CATCH-UP IS DELIBERATELY NOT DONE. After a run, next_run_at advances from the
-- RUN time, not from the time it was previously due. If the process was down
-- for three days, the schedule fires once when it comes back and then resumes
-- — it does not deliver three days of backlog into somebody's inbox at once.
-- For an emailed report, one current copy is the useful outcome; three stale
-- ones are a mess the recipient has to sort out.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS report_schedules (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  saved_report_id  integer NOT NULL REFERENCES saved_reports(id) ON DELETE CASCADE,
  frequency        text NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  -- A jsonb array of plain address strings. Deliberately NOT a join to users:
  -- a compliance report routinely goes to an auditor, an agency contact or a
  -- shared mailbox that has no account in this system, and a schedule that
  -- could only address existing users would be unusable for exactly the
  -- recipients it exists for.
  recipient_emails jsonb NOT NULL DEFAULT '[]',
  format           text NOT NULL DEFAULT 'csv' CHECK (format IN ('csv', 'pdf')),
  created_by       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_run_at      timestamptz,
  next_run_at      timestamptz NOT NULL DEFAULT NOW(),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT NOW()
);

-- The tick's only query. Partial on is_active because an inactive schedule is
-- never due, however old its next_run_at is.
CREATE INDEX IF NOT EXISTS idx_report_schedules_due
  ON report_schedules (next_run_at) WHERE is_active;

-- The admin list: "what is scheduled on this report / in this tenant".
CREATE INDEX IF NOT EXISTS idx_report_schedules_tenant
  ON report_schedules (tenant_id, saved_report_id);
