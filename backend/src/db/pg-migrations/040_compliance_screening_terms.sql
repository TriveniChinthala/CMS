-- Makes the compliance-screening "unqualified superlative" term list
-- (previously a hardcoded JS array in services/complianceScreen.ts, shared
-- by the MCP check_claim_compliance tool, AI content generation,
-- localization, repurposing, and compliance scoring) tenant-configurable.
-- Seeded with the same starting list every tenant already had, so existing
-- behavior is unchanged until an admin edits it.
CREATE TABLE IF NOT EXISTS compliance_screening_terms (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  term       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, term)
);

INSERT INTO compliance_screening_terms (tenant_id, term)
SELECT t.id, term
FROM tenants t
CROSS JOIN (VALUES
  ('best'), ('safest'), ('most effective'), ('no side effects'), ('completely safe'), ('guaranteed'), ('cure')
) AS d(term)
ON CONFLICT (tenant_id, term) DO NOTHING;
