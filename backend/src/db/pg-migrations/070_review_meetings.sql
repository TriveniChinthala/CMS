-- ---------------------------------------------------------------------------
-- 070 — Review meetings / batch review (Roadmap #24)
--
-- An MLR review committee meets on a schedule and works through a list of
-- materials. Today that list lives in somebody's calendar invite or a
-- spreadsheet, and the outcome is then keyed into the system one document at a
-- time. This models the AGENDA as a first-class object so the list, the notes
-- and the resulting state change all happen in the system that holds the
-- evidence.
--
-- Roadmap dependency (Parallel Review) is already shipped; nothing here
-- duplicates it. A meeting is a container for scheduling and note-taking. It
-- does NOT decide anything: the actual state change runs through the existing,
-- tested services/documentBulk.ts `bulkTransition`, which in turn runs the
-- single-document performTransition per row — so role authorization, required
-- fields, Fair Balance, e-signature capture and the hash-chained audit trail
-- all apply exactly as they do outside a meeting. See services/reviewMeeting.ts.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS review_meetings (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title        text    NOT NULL,
  scheduled_at timestamptz,
  -- Meeting notes capture, deliberately kept as ONE free-text field.
  --
  -- The obvious-looking richer alternative — per-document minutes rows — was
  -- rejected: a per-document decision record ALREADY exists and is the
  -- authoritative one (document_transitions plus its comment, esignatures, and
  -- the audit chain). A second per-document narrative would be a parallel,
  -- unsigned account of the same events that could contradict the signed one,
  -- which in a regulated system is worse than having no notes at all. What is
  -- genuinely missing is the MEETING-level record — attendance, scope,
  -- anything agreed that is not about one specific document — and that is what
  -- this column is.
  notes        text,
  created_by   integer NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT NOW()
);

-- The list screen: this tenant's meetings, soonest first. NULLs (unscheduled
-- drafts) sort last under DESC, which is where they belong.
CREATE INDEX IF NOT EXISTS idx_review_meetings_tenant_scheduled
  ON review_meetings(tenant_id, scheduled_at DESC);

-- ---------------------------------------------------------------------------
-- The agenda.
--
-- Carries its own tenant_id, like document_binder_members does and for the
-- same reason: an agenda row names a DOCUMENT, the most tenant-sensitive
-- object in this schema, so it is worth the column to have the tenantDb
-- wrapper fail closed on it rather than relying on every future query
-- remembering to join through review_meetings.
--
-- ON DELETE CASCADE from documents: a deleted document should not leave a
-- dangling agenda row. From review_meetings likewise — unlike a binder (which
-- refuses deletion while non-empty because it is a filing location), a meeting
-- is an event, and deleting a cancelled meeting should take its agenda with
-- it. The DECISIONS that meeting produced are not stored here at all; they are
-- in document_transitions and the audit chain, and are untouched by this.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review_meeting_documents (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  meeting_id  integer NOT NULL REFERENCES review_meetings(id) ON DELETE CASCADE,
  document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  added_by    integer NOT NULL REFERENCES users(id),
  added_at    timestamptz NOT NULL DEFAULT NOW(),
  -- Adding the same document to the same agenda twice is a no-op, not a second
  -- line item. Enforced here rather than by a read-then-write in the service.
  UNIQUE (meeting_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_review_meeting_documents_meeting
  ON review_meeting_documents(tenant_id, meeting_id);

-- "Which meetings is this document on?" — for the document detail page.
CREATE INDEX IF NOT EXISTS idx_review_meeting_documents_document
  ON review_meeting_documents(tenant_id, document_id);
