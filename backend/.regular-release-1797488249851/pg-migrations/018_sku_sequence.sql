-- Tenant-wide SKU code numbering (mirrors object_types document numbering).
-- Format: {sku_id_prefix}-{YYYY}-{SEQ:4} e.g. SKU-2026-0001

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS sku_id_prefix text NOT NULL DEFAULT 'SKU';

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS sku_sequence_counter integer NOT NULL DEFAULT 0;
