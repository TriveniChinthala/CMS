-- ---------------------------------------------------------------------------
-- 088 — Events management (Roadmap #103)
--
-- "Content for congresses, advisory boards. Event-specific lifecycle."
--
-- A congress, an advisory board or a symposium generates a BUNDLE of material —
-- booth panels, invitations, agendas, posters, a slide deck, a leave-piece —
-- that is authored to a single date and a single venue and is worthless after
-- it. Today that grouping lives in a folder name or a document title prefix,
-- which means nobody can answer "what are we taking to ESC 2027, and is all of
-- it approved yet?" without reading titles.
--
--
-- WHY A NEW TABLE RATHER THAN A BINDER OR A REVIEW MEETING
-- -------------------------------------------------------
-- Both were considered, because both are already "a named thing with documents
-- attached", and both are the wrong shape:
--
--   * document_binders (065) is a FILING LOCATION. It has no dates and no
--     venue, refuses deletion while non-empty precisely because it is where
--     things live, and its whole point is that membership is durable. An event
--     is the opposite: it happens, it ends, and its bundle stops mattering.
--
--   * review_meetings (070) is an AGENDA — a list of material to DECIDE on, in
--     one sitting, by a committee. An event's content list is not an agenda:
--     the documents on it are not being reviewed together, they are being
--     shipped together.
--
-- The distinguishing data is what settles it. An event needs a type, a start
-- and end date, and a location, and those three are what every question about
-- it is asked by ("what is running this quarter", "what did we take to that
-- congress", "which materials expire before the event is over"). Neither
-- existing table has anywhere to put them, and widening one to carry them would
-- make it two things at once.
--
--
-- "EVENT-SPECIFIC LIFECYCLE" IS NOT A NEW WORKFLOW ENGINE
-- ------------------------------------------------------
-- The roadmap line's third phrase is the one worth being careful about. This
-- migration adds NO lifecycles, NO stages and NO transitions, and the linked
-- documents keep running through the tenant's ordinary MLR workflow. Inventing
-- a parallel approval path for "event content" would mean material shipped to a
-- congress had cleared a different bar from the same material shipped anywhere
-- else, which is exactly the thing an MLR system exists to prevent.
--
-- What IS event-specific is the event's own state — planned, active, completed,
-- cancelled — which describes the EVENT, not the approval of its content. That
-- is the `status` column below, and it is deliberately a small CHECK rather
-- than a reference table, for the same reason text_assets.asset_type is (073):
-- a fixed four-value vocabulary the application already knows does not earn a
-- join and an admin screen.
--
-- event_type is likewise a CHECK. 'congress' and 'advisory_board' are the two
-- the roadmap names; 'symposium', 'speaker_program' and 'internal_meeting'
-- cover the rest of what a medical affairs team runs, and 'other' means the
-- vocabulary never blocks somebody recording a real event.
--
-- NOTE on the adjacent content_taxonomy row: 'event_resources' (037) already
-- exists as a content SUBTYPE — "materials and resources created for events
-- such as congresses, conventions, symposia". That is what a document IS; this
-- is which event it is FOR. They are orthogonal, and deliberately not linked:
-- a slide deck taken to a congress is still a presentation, and forcing every
-- document on an event to carry the event_resources subtype would misfile it.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS events (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text    NOT NULL,
  event_type  text    NOT NULL,
  -- Dates are `date`, not timestamptz: a congress runs on days, in its own
  -- city, and storing an instant would force a timezone decision that the
  -- business fact does not contain. An end_date equal to start_date is a
  -- one-day event; a NULL end_date means the same thing and is allowed so a
  -- planner can record a date before the programme is fixed.
  start_date  date    NOT NULL,
  end_date    date,
  location    text,
  status      text    NOT NULL DEFAULT 'planned',
  description text,
  created_by  integer NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  updated_at  timestamptz NOT NULL DEFAULT NOW(),
  -- Two events with the same name in one tenant are almost always a duplicate
  -- record rather than two real events; the year is part of the name people
  -- actually use ("ESC 2027"), so this does not collide across editions.
  UNIQUE (tenant_id, name)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_type_check') THEN
    ALTER TABLE events ADD CONSTRAINT events_type_check
      CHECK (event_type IN ('congress', 'advisory_board', 'symposium',
                            'speaker_program', 'internal_meeting', 'other'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_status_check') THEN
    ALTER TABLE events ADD CONSTRAINT events_status_check
      CHECK (status IN ('planned', 'active', 'completed', 'cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_date_order_check') THEN
    -- An end before the start is always a typo, and one that would silently
    -- break every "what is running now" query.
    ALTER TABLE events ADD CONSTRAINT events_date_order_check
      CHECK (end_date IS NULL OR end_date >= start_date);
  END IF;
END $$;

-- The list screen: this tenant's events, soonest first, optionally by status.
CREATE INDEX IF NOT EXISTS idx_events_tenant_start
  ON events (tenant_id, start_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_tenant_status
  ON events (tenant_id, status, start_date DESC);


-- ---------------------------------------------------------------------------
-- The content bundle.
--
-- Carries its own tenant_id, like review_meeting_documents and
-- document_binder_members do and for the same reason: the row names a
-- DOCUMENT, the most tenant-sensitive object in this schema, so it gets the
-- tenantDb wrapper's fail-closed predicate rather than relying on every future
-- query remembering to join through `events`.
--
-- ON DELETE CASCADE from both sides. From documents, so a deleted document
-- leaves no dangling link. From events, because an event is an occurrence
-- rather than a filing location: deleting a cancelled event should take its
-- content list with it, and the DOCUMENTS are untouched — they exist in the
-- library on their own terms and their approval history is in
-- document_transitions, which this table has nothing to do with.
--
-- `role` records what the document is FOR at this event (booth panel, invite,
-- slide deck). Free text, mirroring text_asset_usages.usage_context and
-- asset_usage.usage_type: the vocabulary differs per therapeutic area and per
-- event format, and a CHECK here would be wrong within a quarter.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS event_documents (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id    integer NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  role        text,
  added_by    integer NOT NULL REFERENCES users(id),
  added_at    timestamptz NOT NULL DEFAULT NOW(),
  -- Adding the same document to the same event twice is a no-op, not a second
  -- entry. Enforced here rather than by a read-then-write race in the service.
  UNIQUE (event_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_event_documents_event
  ON event_documents (tenant_id, event_id);

-- "Which events is this document going to?" — for the document detail page.
CREATE INDEX IF NOT EXISTS idx_event_documents_document
  ON event_documents (tenant_id, document_id);
