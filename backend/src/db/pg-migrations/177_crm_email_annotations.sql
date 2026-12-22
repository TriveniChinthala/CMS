-- Migration 177: review comments and annotations on a CRM email template.
--
-- The same marks the document review uses (comment pins, sticky notes, highlight / underline /
-- strikethrough, drawing, stamp, line, anchor, permalink, document link — no claims), placed on
-- the frozen email the workflow reviewers judge. Coordinates are 0..1 of the rendered email page.
-- content_hash binds a mark to the email it was made on (reviewContentHash at that time): a
-- resubmitted template is a different email, so its earlier marks stay in the record but leave
-- the canvas. stage_slug names the workflow stage the author was reviewing.
CREATE TABLE IF NOT EXISTS crm_email_annotations (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id),
  lifecycle_id    integer NOT NULL REFERENCES crm_email_template_lifecycle(id) ON DELETE CASCADE,
  content_hash    text    NOT NULL,
  stage_slug      text,
  page            integer NOT NULL DEFAULT 1,
  x               double precision NOT NULL CHECK (x >= 0 AND x <= 1),
  y               double precision NOT NULL CHECK (y >= 0 AND y <= 1),
  comment         text    NOT NULL DEFAULT '',
  status          text    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'wont_fix')),
  annotation_type text    NOT NULL DEFAULT 'comment',
  geometry_json   text,
  color           text,
  author_id       integer NOT NULL REFERENCES users(id),
  resolved_by_id  integer REFERENCES users(id),
  resolved_at     text,
  created_at      text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at      text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_crm_email_annotations_lifecycle ON crm_email_annotations (lifecycle_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_crm_email_annotations_tenant ON crm_email_annotations (tenant_id);

CREATE TABLE IF NOT EXISTS crm_email_annotation_replies (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id),
  annotation_id integer NOT NULL REFERENCES crm_email_annotations(id) ON DELETE CASCADE,
  author_id     integer NOT NULL REFERENCES users(id),
  body          text    NOT NULL CHECK (length(body) > 0),
  created_at    text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_crm_email_annotation_replies_annotation ON crm_email_annotation_replies (annotation_id);
CREATE INDEX IF NOT EXISTS idx_crm_email_annotation_replies_tenant ON crm_email_annotation_replies (tenant_id);
