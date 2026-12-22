-- CMS-79: Draft -> Review flow requirements.
--
-- assets_locked is a ONE-WAY flag: set to 1 the first time a document leaves
-- its lifecycle's initial (order_index = 0, i.e. "Draft") stage, and never
-- reset — even if the document is later sent back to Draft for rework. Once
-- set, no new distinct asset may be uploaded and no asset may be deleted;
-- "Upload new version" of the existing asset remains the sanctioned way to
-- make a correction (see services/document.ts and routes/assets.ts).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS assets_locked integer NOT NULL DEFAULT 0;
