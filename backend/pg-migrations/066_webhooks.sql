-- ---------------------------------------------------------------------------
-- 066 — Outbound webhooks (Roadmap #16)
--
-- Event-driven notification to external systems. A webhook subscribes to a
-- set of services/notifications.ts EventType values; every notification the
-- app already fires is fanned out to the matching webhooks from INSIDE
-- sendNotification(), which is the single choke point all ~23 existing call
-- sites already go through. There is deliberately no second event bus.
--
-- SECRET HANDLING. `secret_enc` is AES-256-GCM encrypted at rest with a key
-- derived from SESSION_SECRET using the salt `sciagen-webhook-secret-v1` —
-- DISTINCT from the SSO, SES, SMTP, MS Graph, CRM and S3 salts, per the rule
-- stated in services/emailConfig.ts.
--
-- Encrypted, NOT hashed, and the difference matters. mcp_api_keys stores a
-- one-way sha256 because only the CALLER ever needs the raw key and the server
-- only has to recognise it. A webhook secret is the opposite: the server needs
-- the plaintext on EVERY delivery to compute the HMAC-SHA256 signature it puts
-- in the X-Webhook-Signature header. A hash could not do that.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS webhooks (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text    NOT NULL,
  url         text    NOT NULL,
  -- Reversibly encrypted — see the note above. Never returned by any API.
  secret_enc  text    NOT NULL,
  -- The EventType strings this webhook wants, e.g.
  -- ["stage_transition_forward", "approval_issued"]. A jsonb array rather than
  -- a child table: the set is small, closed (18 values today) and always read
  -- whole, so a join would buy nothing and cost a second table to keep in step.
  event_types jsonb   NOT NULL DEFAULT '[]',
  is_active   boolean NOT NULL DEFAULT true,
  created_by  integer NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT NOW(),
  updated_at  timestamptz
);

-- The fan-out reads "active webhooks for this tenant" on every notification,
-- so that lookup is the one worth indexing. The event_types membership test is
-- applied in the service rather than in SQL: a GIN index on an array this small
-- would be slower than the array scan, and doing it in TypeScript keeps the
-- statement inside what the tenantDb SQL rewriter can parse (it cannot read a
-- ::jsonb cast — see services/documentSearch.ts for the same constraint).
CREATE INDEX IF NOT EXISTS idx_webhooks_tenant_active
  ON webhooks(tenant_id, is_active);

-- ---------------------------------------------------------------------------
-- Delivery log — one row per ATTEMPT, success or failure.
--
-- Per attempt, not per event: "we retried twice and the second one worked" is
-- exactly what an admin debugging a flaky endpoint needs to see, and collapsing
-- it into a single row with an attempt counter would throw that away.
-- `attempt_count` is the ordinal of this attempt (1, 2, 3), so the log reads
-- chronologically without a self-join.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  webhook_id      integer NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type      text    NOT NULL,
  payload         jsonb   NOT NULL DEFAULT '{}',
  -- NULL when the attempt never got an HTTP response at all (DNS failure,
  -- connection refused, timeout) — last_error carries the reason in that case.
  response_status integer,
  attempt_count   integer NOT NULL DEFAULT 1,
  -- Set only on a 2xx. A row with delivered_at IS NULL is a failed attempt.
  delivered_at    timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT NOW()
);

-- The admin UI reads "recent deliveries for this webhook, newest first".
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook
  ON webhook_deliveries(tenant_id, webhook_id, id DESC);
