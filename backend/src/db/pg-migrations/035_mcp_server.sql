-- Phase 1 — MCP (Model Context Protocol) server: lets an external AI client
-- (e.g. Claude Desktop) call a fixed set of read/write tools against a
-- tenant's own CMS data over an API key, instead of a browser session.
--
-- mcp_api_keys        — per-tenant API keys (hashed; the raw key is shown once)
-- mcp_audit_log       — every tool call, append-only (mirrors system_audit_log's
--                        immutability pattern, scoped down to just this feature)
-- mcp_server_config   — per-tenant on/off switch + rate limit + tool allowlist
-- brand_voice_guidelines — tone/vocabulary rules a brand's content should follow
--                        (used by getBrandGuidelines and, in a later phase, by
--                        the AI content-generation/scoring features)
-- regulatory_rules    — country-level promotional-claim rules (used by
--                        getRegulatoryRules / checkClaimCompliance)
--
-- All five are tenant-scoped and are added to TENANT_SCOPED_TABLES in
-- src/db/pg/tenantDb.ts so tenantDb auto-injects tenant_id like every other
-- tenant table.

CREATE TABLE IF NOT EXISTS mcp_api_keys (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  key_prefix    text NOT NULL,
  key_hash      text NOT NULL,
  scopes        jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  created_by    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_tenant ON mcp_api_keys (tenant_id, revoked_at);
-- Key lookup on every MCP request is by prefix (cheap) then hash-compared in
-- application code — never a plaintext key column, never queried by hash.
CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_prefix ON mcp_api_keys (key_prefix);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  api_key_id     integer REFERENCES mcp_api_keys(id) ON DELETE SET NULL,
  tool_name      text NOT NULL,
  request_json   jsonb,
  response_status text NOT NULL DEFAULT 'success' CHECK (response_status IN ('success', 'error')),
  error_message  text,
  duration_ms    integer,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mcp_audit_log_tenant_time ON mcp_audit_log (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_log_key ON mcp_audit_log (api_key_id, created_at DESC);

-- Append-only, same pattern as system_error_log (027).
CREATE TRIGGER trg_mcp_audit_log_no_update
BEFORE UPDATE ON mcp_audit_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('mcp_audit_log is append-only (updates rejected)');

CREATE TRIGGER trg_mcp_audit_log_no_delete
BEFORE DELETE ON mcp_audit_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('mcp_audit_log is append-only (deletes rejected)');

CREATE TABLE IF NOT EXISTS mcp_server_config (
  tenant_id            integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled              integer NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  rate_limit_per_min   integer NOT NULL DEFAULT 60,
  allowed_tools        jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz
);

CREATE TABLE IF NOT EXISTS brand_voice_guidelines (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id           integer NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  tone               text,
  preferred_terms    jsonb NOT NULL DEFAULT '[]'::jsonb,
  prohibited_terms   jsonb NOT NULL DEFAULT '[]'::jsonb,
  sample_text        text,
  created_by         integer REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz,
  UNIQUE (tenant_id, brand_id)
);

CREATE TABLE IF NOT EXISTS regulatory_rules (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  country_code  text NOT NULL,
  rule_key      text NOT NULL,
  rule_text     text NOT NULL,
  severity      text NOT NULL DEFAULT 'must' CHECK (severity IN ('must', 'should', 'info')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, country_code, rule_key)
);

CREATE INDEX IF NOT EXISTS idx_regulatory_rules_tenant_country ON regulatory_rules (tenant_id, country_code);

-- Seed a starting set of regulatory rules per existing tenant for the three
-- countries already referenced in this codebase's demo data (India, USA,
-- UK — see countries_in_scope). These are illustrative starting points for
-- checkClaimCompliance, not a substitute for real medical/legal review.
INSERT INTO regulatory_rules (tenant_id, country_code, rule_key, rule_text, severity)
SELECT t.id, c.code, c.rule_key, c.rule_text, c.severity
FROM tenants t
CROSS JOIN (VALUES
  ('IN', 'substantiation_required', 'Every efficacy or safety claim must be substantiated by an approved, referenced source (label, study, or PI section).', 'must'),
  ('IN', 'no_superlatives_unqualified', 'Superlative or absolute claims ("best", "safest", "no side effects") are not permitted unless directly quoted from approved labeling.', 'must'),
  ('IN', 'pi_reference_required', 'Promotional material referencing indication or dosage must carry a Prescribing Information reference.', 'must'),
  ('US', 'fair_balance_required', 'Any efficacy claim must be fairly balanced with associated risk information in the same piece.', 'must'),
  ('US', 'indication_must_match_label', 'Claims may not promote a use, population, or dosage outside the FDA-approved label (off-label promotion).', 'must'),
  ('US', 'substantiation_required', 'Every efficacy or safety claim must be substantiated by an approved, referenced source.', 'must'),
  ('UK', 'abpi_code_compliance', 'Promotional claims must comply with the ABPI Code of Practice, including accuracy, balance, and no disguised promotion.', 'must'),
  ('UK', 'no_direct_to_consumer', 'Prescription-only medicines may not be promoted directly to the public.', 'must'),
  ('UK', 'substantiation_required', 'Every efficacy or safety claim must be substantiated by an approved, referenced source.', 'must')
) AS c(code, rule_key, rule_text, severity)
ON CONFLICT (tenant_id, country_code, rule_key) DO NOTHING;
