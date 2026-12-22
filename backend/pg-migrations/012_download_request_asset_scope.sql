-- CMS-74: scope source-download requests to a single asset instead of the
-- whole document. Previously an approved request unlocked EVERY asset on the
-- document, including ones uploaded after the approval, because the gate only
-- checked document_id.
--
-- asset_id is nullable on purpose: existing approved rows are grandfathered as
-- document-wide (NULL = wildcard) rather than revoked. They expire naturally
-- within 24h like any other grant. Only NEW requests are asset-scoped.
ALTER TABLE download_requests ADD COLUMN IF NOT EXISTS asset_id integer REFERENCES assets(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_download_requests_doc_asset ON download_requests(document_id, asset_id);
