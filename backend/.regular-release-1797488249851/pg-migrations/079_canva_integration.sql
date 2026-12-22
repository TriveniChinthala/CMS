-- ---------------------------------------------------------------------------
-- 079 — Canva Connect API integration (Roadmap #50)
--
-- "Open in Canva button. Save to CMS. Canva Connect API."
--
-- ---------------------------------------------------------------------------
-- Why this is NOT shaped like tenant_crm_oauth_settings (032)
-- ---------------------------------------------------------------------------
-- The existing third-party OAuth in this codebase — tenant_crm_oauth_settings,
-- consumed by services/crmOAuth.ts — is a SERVER-TO-SERVER client_credentials
-- grant. One row per tenant holds a client id and an encrypted client secret,
-- the server mints a token whenever it likes, and no human is ever involved.
-- That shape works because Salesforce is an org-level integration: the CMS acts
-- as "the tenant", not as any particular person.
--
-- Canva's Connect API is deliberately not that. Per its published docs
-- (canva.dev/docs/connect/authentication) it is OAuth 2.0 Authorization Code
-- with PKCE (SHA-256) — a USER-FACING consent flow. Every access token is
-- minted against a specific Canva account that clicked "Allow", and every API
-- call is scoped to that person's designs, assets and brand templates. There is
-- no client_credentials grant, so there is no way to hold "the tenant's Canva
-- token"; such a thing does not exist.
--
-- So this migration splits what 032 kept in one table:
--
--   tenant_canva_settings    — the tenant's registered Canva Developer app
--                              (client id + encrypted secret + redirect URI).
--                              One row per tenant, configured by an admin.
--
--   user_canva_connections   — the per-USER, per-TENANT tokens minted by that
--                              app after that user consented. One row per
--                              (tenant, user).
--
-- The split is load-bearing, not tidiness. If user tokens lived on the tenant
-- row, then user A's "Open in Canva" would create designs in user B's Canva
-- account, and B's private designs would be exportable by A through this CMS.
-- Keeping them in a table keyed by (tenant_id, user_id) makes that a schema
-- impossibility rather than a code-review promise.
--
-- ---------------------------------------------------------------------------
-- Encryption
-- ---------------------------------------------------------------------------
-- All four secret columns below (the tenant client secret, and each user's
-- access token, refresh token and in-flight PKCE code_verifier) are AES-256-GCM
-- `v1:iv:tag:ciphertext` strings produced by services/canva.ts, using a
-- Canva-specific scrypt salt `sciagen-canva-secret-v1`. That salt is NEW and
-- distinct from every salt already in use:
--   sciagen-s3-secret-v1        (services/storageConfig.ts)
--   sciagen-sso-secret-v1       (services/sso.ts)
--   sciagen-ses-secret-v1       (services/emailConfig.ts)
--   sciagen-smtp-secret-v1      (services/emailConfig.ts)
--   sciagen-ms-graph-secret-v1  (services/emailConfig.ts)
--   sciagen-crm-secret-v1       (services/crmOAuth.ts)
--   sciagen-webhook-secret-v1   (services/webhooks.ts)
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- The tenant's Canva Developer app
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_canva_settings (
  tenant_id          integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,

  -- Canva integration ("client") id from the Canva Developer Portal, e.g.
  -- OCABC12-DeF. Not a secret — it travels in the authorize URL query string.
  client_id          text NOT NULL DEFAULT '',

  -- AES-256-GCM ciphertext of the client secret (Canva's secrets begin with
  -- `cnvca`). NULL means "never set". WRITE-ONLY at the API layer: the admin
  -- GET returns has_client_secret, never the value.
  client_secret_enc  text,

  -- Must byte-for-byte match a redirect URL registered on the Canva app.
  -- Stored rather than derived from the request host because this CMS is
  -- reachable on more than one hostname in some deployments, and Canva
  -- compares the value exactly.
  redirect_uri       text NOT NULL DEFAULT '',

  -- Optional tenant default: the Canva Brand Template that "Open in Canva"
  -- autofills when the caller does not name one. NULL is a fully supported
  -- state — the user then picks a template at the point of use, or (if their
  -- Canva plan has no brand templates at all) gets an empty design instead.
  --
  -- A Canva id, not an FK: these ids live in Canva, not here.
  default_brand_template_id text,

  enabled            integer NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at         text
);


-- ---------------------------------------------------------------------------
-- Per-user, per-tenant OAuth tokens
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_canva_connections (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id            integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  -- Both AES-256-GCM ciphertext. access_token is short-lived (Canva documents
  -- a 4-hour expiry today, and the value is read back from expires_at rather
  -- than assumed), refresh_token is SINGLE USE — Canva invalidates a refresh
  -- token once it has been exchanged, so services/canva.ts rewrites this column
  -- on every refresh. A stale row here means the user must reconnect, which is
  -- the correct and recoverable failure.
  access_token_enc   text NOT NULL,
  refresh_token_enc  text NOT NULL,

  -- Space-separated scopes Canva actually GRANTED, which can be narrower than
  -- what was requested. Stored so a feature can say "reconnect, this account
  -- did not grant brandtemplate:content:read" instead of failing at call time
  -- with an opaque 403.
  scope              text NOT NULL DEFAULT '',

  -- UTC 'YYYY-MM-DD HH24:MI:SS', same text-timestamp convention as every other
  -- table in this schema.
  expires_at         text NOT NULL,

  -- Identity of the Canva account that consented, from the Canva users/me +
  -- profile endpoints. Display-only: it lets the profile page say WHICH Canva
  -- account is connected, so a user who consented with the wrong one can tell.
  canva_user_id      text,
  canva_display_name text,

  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at         text,

  -- One Canva connection per person per tenant. The same human with accounts
  -- in two tenants gets two rows and two independent consents, because the
  -- credentials that minted them are two different tenants' Canva apps.
  CONSTRAINT user_canva_connections_tenant_user_key UNIQUE (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_canva_connections_tenant_user
  ON user_canva_connections (tenant_id, user_id);


-- ---------------------------------------------------------------------------
-- In-flight PKCE authorization attempts
-- ---------------------------------------------------------------------------
-- PKCE needs the code_verifier that produced the code_challenge to survive the
-- round trip to Canva and back. Canva's own docs are explicit that it "must not
-- be accessible by the user or their browser", which rules out a cookie or a
-- hidden form field, and equally explicit that `state` "must not be used to
-- store the code_verifier value", which rules out the obvious shortcut. So it
-- is held server-side, encrypted, for the few minutes the flow takes.
--
-- A table rather than an in-process Map: this API runs multi-process behind a
-- load balancer, and the /callback request is a fresh connection that may land
-- on a different worker than the one that started the flow.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS canva_oauth_states (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id            integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  -- The CSRF `state` echoed back by Canva. UNIQUE across all tenants, not just
  -- within one: this value is the ONLY thing the callback is matched on before
  -- a tenant is known, so a collision between tenants would be a cross-tenant
  -- confusion rather than a mere clash. 32 random bytes, so collisions are
  -- theoretical — the constraint exists to make the lookup provably unambiguous.
  state              text NOT NULL UNIQUE,

  -- AES-256-GCM ciphertext of the code_verifier.
  code_verifier_enc  text NOT NULL,

  -- The exact redirect_uri sent on the authorize request. Canva requires the
  -- token exchange to present the same value, and the tenant's configured URI
  -- could change between the two halves of the flow.
  redirect_uri       text NOT NULL,

  -- Where to send the browser after a successful connect (e.g. back to the
  -- document the user pressed "Open in Canva" on). Validated as a same-site
  -- relative path before use — never used as an open redirect.
  return_to          text,

  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  expires_at         text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_canva_oauth_states_expires
  ON canva_oauth_states (expires_at);


-- ---------------------------------------------------------------------------
-- The link between a CMS document and the Canva design made from it
-- ---------------------------------------------------------------------------
-- "Save to CMS" needs to know which Canva design to export. Canva cannot tell
-- us: see the note on polling below.
--
-- user_id is part of the identity of the row, not decoration. A Canva design
-- belongs to the account that created it, and only a token for THAT account can
-- export it. A row created by user A is therefore unusable by user B even
-- inside the same tenant, and services/canva.ts enforces that rather than
-- discovering it as a 404 from Canva.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_canva_designs (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id        integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id            integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  -- Canva ids. Not FKs — they name rows in Canva's database, not ours.
  canva_design_id    text NOT NULL,
  brand_template_id  text,

  -- The autofill job that produced the design. Kept for support: when a user
  -- says "Open in Canva spun forever", this is the id to quote.
  autofill_job_id    text,

  -- Canva's own URLs for the design. edit_url is what the browser opens.
  -- Canva documents these as temporary (30 days) and user-specific, so they are
  -- cached for convenience, never treated as permanent.
  edit_url           text NOT NULL DEFAULT '',
  view_url           text,
  title              text,

  -- pending  — autofill job created, design not ready yet
  -- ready    — design exists and can be opened / exported
  -- failed   — the autofill job came back failed; error holds Canva's message
  status             text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'ready', 'failed')),
  error              text,

  -- Set when a "Save to CMS" export of this design has been attached back onto
  -- the document, so the UI can say "last saved back at ...".
  last_saved_at      text,

  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at         text,

  CONSTRAINT document_canva_designs_design_key
    UNIQUE (tenant_id, document_id, user_id, canva_design_id)
);

CREATE INDEX IF NOT EXISTS idx_document_canva_designs_doc
  ON document_canva_designs (tenant_id, document_id);


-- ---------------------------------------------------------------------------
-- What is deliberately NOT here: a webhook subscription table
-- ---------------------------------------------------------------------------
-- The obvious design for "Save to CMS" is a callback: the user finishes editing
-- in Canva, Canva tells us, we pull the file down. That is not available.
--
-- Canva Connect DOES have webhooks, and this codebase already has the plumbing
-- to receive them (services/webhooks.ts, 066_webhooks.sql). But the documented
-- event list (canva.dev/docs/connect/webhooks) is entirely about COLLABORATION,
-- not content lifecycle:
--
--     comment, design_access_requested, design_approval_requested,
--     design_approval_response, design_approval_reviewer_invalidated,
--     design_mention, folder_access_requested, share_design, share_folder,
--     suggestion, team_invite
--
-- There is no design.published, no design.updated, no design.created and no
-- export-completed event. Nothing fires when a user finishes editing, because
-- Canva has no concept of "finished" — a design is continuously saved.
--
-- So "Save to CMS" is necessarily USER-TRIGGERED: the user comes back to the
-- CMS and presses the button, which creates an export job and polls it (Canva's
-- export API is asynchronous and offers no completion callback either). The
-- polling in services/canva.ts is a deliberate consequence of that contract,
-- not a shortcut taken instead of a webhook. If Canva later ships a design
-- lifecycle event, a subscription table belongs in its own migration alongside
-- the signature verification that event would need.
-- ---------------------------------------------------------------------------
