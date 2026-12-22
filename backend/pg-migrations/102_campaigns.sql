-- ---------------------------------------------------------------------------
-- 102 — Campaigns (F4)
--
-- A campaign is the unit marketing actually plans in: one objective, one
-- audience, several pieces of material across several channels. Until now this
-- system had no object for it, so "is the Q3 cardiology launch ready?" was a
-- question you answered by filtering the documents list by hand and counting.
--
-- TWO LINKS, ON PURPOSE
-- --------------------
--   documents.campaign_id   — the document's OWN campaign. One campaign per
--                             document, nullable, and the column the documents
--                             list filters on.
--   campaign_documents      — the campaign's membership list, with the CHANNEL
--                             and content type that piece fills.
--
-- These are not redundant. The column answers "which campaign does this
-- document belong to?" cheaply from a row already being read; the join table
-- carries the per-membership facts (channel, content type, when it was added)
-- that have nowhere to live on the document. Both are written together by
-- services/campaign.ts, which is the only place that should touch either.
--
-- brand_id is a real foreign key; therapy_id deliberately is not, matching
-- documents.therapy_area_id, which is also an unconstrained integer in this
-- schema.
-- ---------------------------------------------------------------------------

CREATE TABLE campaigns (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            text    NOT NULL,
  description     text,
  brand_id        integer REFERENCES brands(id),
  therapy_id      integer,
  objective       text,
  target_audience text,
  start_date      date,
  end_date        date,
  status          text    NOT NULL DEFAULT 'planning',
  created_by      integer NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_campaigns_tenant_status
  ON campaigns (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_campaigns_brand
  ON campaigns (tenant_id, brand_id);

CREATE TABLE campaign_documents (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  campaign_id  integer NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  content_type text,
  channel      text,
  added_by     integer REFERENCES users(id),
  added_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_campaign_documents_campaign
  ON campaign_documents (tenant_id, campaign_id);
CREATE INDEX IF NOT EXISTS idx_campaign_documents_document
  ON campaign_documents (tenant_id, document_id);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS campaign_id integer REFERENCES campaigns(id);
CREATE INDEX IF NOT EXISTS idx_documents_campaign
  ON documents (tenant_id, campaign_id)
  WHERE campaign_id IS NOT NULL;
