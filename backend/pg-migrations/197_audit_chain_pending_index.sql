-- services/audit.ts chainRowLocked chains every earlier row still waiting for its hash before the row it was
-- called for, so the tamper-evidence chains stay in id order when audit rows are chained out of order. These
-- partial indexes keep that "still waiting" lookup to the handful of unchained rows instead of the whole table.
CREATE INDEX IF NOT EXISTS idx_system_audit_log_unchained ON system_audit_log (id) WHERE row_hash IS NULL;
CREATE INDEX IF NOT EXISTS idx_document_transitions_unchained ON document_transitions (tenant_id, id) WHERE row_hash IS NULL;
CREATE INDEX IF NOT EXISTS idx_esignatures_unchained ON esignatures (tenant_id, id) WHERE row_hash IS NULL;
CREATE INDEX IF NOT EXISTS idx_text_asset_esignatures_unchained ON text_asset_esignatures (tenant_id, id) WHERE row_hash IS NULL;
