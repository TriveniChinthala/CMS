-- Per-tenant release control for the AI-assisted claim harvesting workflow.
-- It is deliberately off by default: a super-admin must first arrange the
-- tenant's Anthropic configuration, then explicitly enable this paid feature.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS harvest_claims_enabled boolean NOT NULL DEFAULT false;
