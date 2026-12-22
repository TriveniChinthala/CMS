-- ---------------------------------------------------------------------------
-- 090 — Approved Email distribution (Roadmap #102)
--
-- "Create, review, approve, distribute compliant emails. BEE template editor."
--
-- READ THIS BEFORE BUILDING AN EMAIL WORKFLOW. Three of those four verbs are
-- ALREADY SHIPPED and nothing here rebuilds them.
--
-- 'email' has been a real content_taxonomy subtype since 037_content_taxonomy
-- _and_design_tables.sql — "Electronic mail communication and attachments.
-- Includes marketing automation email, Veeva approved email, templates, and
-- fragments". And document creation does not special-case content types:
-- services/document.ts's createDocument takes an object type, a title and a
-- data payload, and the subtype is just documents.document_type_id pointing at
-- a content_taxonomy row. So creating, reviewing and approving an email-type
-- document already works end to end through the generic document/workflow
-- pipeline, with the same stages, the same e-signatures, the same approval
-- codes and the same audit chain as every other material.
--
-- THE REAL GAP IS DISTRIBUTION. There was no way to send an approved email to
-- anybody. The only outbound mail in this system is the transactional
-- notification pipeline (services/notifications.ts) — stage alerts, OTPs,
-- support-request replies — which sends to USERS of the application about
-- events inside it. That is a different thing from delivering approved
-- promotional material to a list of HCPs, and the difference is not cosmetic:
-- one is addressed by user id and carries no compliance question, the other is
-- addressed by external email and may not leave the building until the material
-- is approved.
--
-- What IS reused, deliberately, is the TRANSPORT. sendRawEmail already resolves
-- the tenant's configured provider (SES / SMTP / MS Graph, per-tenant
-- credentials, with a filedrop fallback) through one driver abstraction. A
-- second transport for campaign mail would mean a tenant configuring their mail
-- provider twice, and two places for a deliverability problem to hide.
--
-- ON "BEE TEMPLATE EDITOR". Not attempted, and this is a substitution rather
-- than a silent omission: BEE is a specific third-party commercial SDK
-- requiring its own account and licence, which this environment does not have
-- and cannot obtain. The editor is the block-based builder from Roadmap #96
-- (services/emailBuilder.ts), which fills the same role — a visual way to
-- assemble an email from approved content — using the module library this
-- system already owns.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. Who to send to
-- ---------------------------------------------------------------------------
-- A named, reusable audience.
--
-- NOT a join to `users`, for the same reason report_schedules.recipient_emails
-- is not (083): the recipients of an approved email are HCPs, congress
-- attendees and agency contacts who have no account in this system, and a list
-- that could only address existing users would be unusable for exactly the
-- people it exists for.
--
-- But UNLIKE report_schedules, this is a TABLE rather than a jsonb array of
-- strings, and the difference is the use case. A report schedule addresses
-- three or four colleagues and is edited as a whole. A distribution list is a
-- standing audience of potentially thousands that is added to and removed from
-- one row at a time, needs per-recipient attributes (a display name today, an
-- opt-out timestamp tomorrow), and has to be joined against a per-recipient
-- send log. A jsonb array supports none of that.
CREATE TABLE IF NOT EXISTS email_distribution_lists (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text    NOT NULL,
  description text,
  created_by  integer NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  updated_at  timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE INDEX IF NOT EXISTS idx_email_distribution_lists_tenant
  ON email_distribution_lists (tenant_id, name);

-- UNIQUE (list_id, email) so the same address cannot be on one list twice —
-- sending a person the same email twice because a spreadsheet was imported
-- twice is the single most common way a campaign becomes a complaint.
--
-- The email is stored lowercased by the service (addresses are
-- case-insensitive in the part that routes them), so the UNIQUE actually bites.
CREATE TABLE IF NOT EXISTS email_distribution_recipients (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  list_id      integer NOT NULL REFERENCES email_distribution_lists(id) ON DELETE CASCADE,
  email        text    NOT NULL,
  display_name text,
  created_at   timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (list_id, email)
);

CREATE INDEX IF NOT EXISTS idx_email_distribution_recipients_list
  ON email_distribution_recipients (tenant_id, list_id);


-- ---------------------------------------------------------------------------
-- 2. What was sent
-- ---------------------------------------------------------------------------
-- One row per SEND ACTION: somebody pressed send, for this document, to this
-- list, at this moment.
--
-- subject and html are SNAPSHOTTED rather than re-derived from the document's
-- modules on demand. That is the whole point of the row. The modules can be
-- withdrawn, the composition reordered and the document amended, and none of
-- that may change the answer to "what did we actually put in front of a
-- prescriber on the 14th". A regulator asking that question is asking about the
-- message, not about the current state of the library.
--
-- approval_code likewise: the code that was live at the moment of sending is
-- the material's identity in the market, and a later supersession must not
-- rewrite history.
--
-- ON DELETE CASCADE from documents but NOT from email_distribution_lists: a
-- list can be retired while the record of what was sent to it must survive —
-- the same reasoning 073 gives for not cascading text_asset_usages from
-- text_assets. list_id is therefore ON DELETE SET NULL and list_name is
-- denormalised so the log stays readable.
CREATE TABLE IF NOT EXISTS email_sends (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id     integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  list_id         integer REFERENCES email_distribution_lists(id) ON DELETE SET NULL,
  list_name       text,
  subject         text NOT NULL,
  html            text NOT NULL,
  approval_code   text,
  recipient_count integer NOT NULL DEFAULT 0,
  sent_count      integer NOT NULL DEFAULT 0,
  failed_count    integer NOT NULL DEFAULT 0,
  initiated_by    integer NOT NULL REFERENCES users(id),
  initiated_at    timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_sends_document
  ON email_sends (tenant_id, document_id, initiated_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_sends_tenant_time
  ON email_sends (tenant_id, initiated_at DESC, id DESC);


-- ---------------------------------------------------------------------------
-- 3. What happened to each recipient
-- ---------------------------------------------------------------------------
-- ONE ROW PER RECIPIENT PER SEND, success or failure — the same contract
-- webhook_deliveries states (066) and crm_distribution_log follows (032). This
-- is the table that makes "was it delivered?" answerable per person rather than
-- as an aggregate, which is what a compliance question about a specific
-- prescriber needs.
--
-- The address is denormalised here rather than joined to
-- email_distribution_recipients, and that is deliberate: a recipient can be
-- removed from a list, and the record of what was sent to them must not become
-- a dangling id. It is also simply the truth — this is the address the message
-- went to, whatever the list says today.
--
-- `error` holds the transport's own message. sendRawEmail returns
-- { sent, error } rather than throwing, so a bad address fails ONE recipient and
-- the send continues; a provider outage produces a row per recipient with the
-- same error and a send that is honestly reported as failed rather than
-- silently half-done.
CREATE TABLE IF NOT EXISTS email_send_recipients (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  send_id    integer NOT NULL REFERENCES email_sends(id) ON DELETE CASCADE,
  email      text    NOT NULL,
  status     text    NOT NULL CHECK (status IN ('sent', 'failed')),
  error      text,
  sent_at    timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_send_recipients_send
  ON email_send_recipients (tenant_id, send_id, id);

-- "Has this person been sent anything, and what?" — the per-recipient audit.
CREATE INDEX IF NOT EXISTS idx_email_send_recipients_email
  ON email_send_recipients (tenant_id, email, sent_at DESC);
