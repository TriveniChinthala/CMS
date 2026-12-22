-- Claim Substantiation Review.
-- 1) claims.name — short human label for a claim (e.g. "25.2 Month PFS");
--    nullable, UI falls back to a truncated claim_text when empty.
-- 2) claim_references — the supporting/reference materials that substantiate
--    a claim (other documents such as visual aids / leave-behinds, or PI
--    sections), each with an optional display version label.
ALTER TABLE claims ADD COLUMN IF NOT EXISTS name text;

CREATE TABLE IF NOT EXISTS claim_references (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id),
  claim_id          integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  ref_type          text    NOT NULL CHECK (ref_type IN ('document','pi_section')),
  ref_document_id   integer REFERENCES documents(id) ON DELETE CASCADE,
  ref_pi_section_id integer REFERENCES pi_sections(id) ON DELETE CASCADE,
  version_label     text,
  sort_order        integer NOT NULL DEFAULT 0,
  CHECK (
    (ref_type = 'document'   AND ref_document_id   IS NOT NULL AND ref_pi_section_id IS NULL) OR
    (ref_type = 'pi_section' AND ref_pi_section_id IS NOT NULL AND ref_document_id   IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_claim_references_claim  ON claim_references(claim_id);
CREATE INDEX IF NOT EXISTS idx_claim_references_tenant ON claim_references(tenant_id);
