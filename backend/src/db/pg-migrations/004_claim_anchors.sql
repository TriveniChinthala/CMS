-- Claim anchoring: bind an approved claim to a placemark (region) on a
-- document's rendered page. Distinct from annotations — an anchor carries no
-- comment thread; it points at the claim + its substantiation.
-- geometry_json: normalized 0..1 rect {"kind":"rect","x":..,"y":..,"w":..,"h":..}
-- or text range {"kind":"text","x":..,"y":..,"w":..,"h":..,"quote":"..."}.
CREATE TABLE IF NOT EXISTS claim_anchors (
  id                integer  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer  NOT NULL REFERENCES tenants(id),
  document_id       integer  NOT NULL REFERENCES documents(id),
  asset_id          integer  NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  page              integer  NOT NULL DEFAULT 1 CHECK (page >= 1),
  geometry_json     text     NOT NULL,
  claim_id          integer  NOT NULL REFERENCES claims(id),
  document_claim_id integer  REFERENCES document_claims(id) ON DELETE SET NULL,
  created_by        integer  NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_claim_anchors_document ON claim_anchors(document_id);
CREATE INDEX IF NOT EXISTS idx_claim_anchors_asset    ON claim_anchors(asset_id);
CREATE INDEX IF NOT EXISTS idx_claim_anchors_claim    ON claim_anchors(claim_id);
CREATE INDEX IF NOT EXISTS idx_claim_anchors_tenant   ON claim_anchors(tenant_id);
