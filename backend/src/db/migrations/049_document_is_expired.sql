-- Migration 049: Add is_expired flag to documents
-- Explicitly marks documents whose expires_at <= now so the daily background job
-- can flip the flag and downstream queries / UI can read it without date math.
-- (expires_at remains the source of truth; is_expired is a denormalized snapshot.)
ALTER TABLE documents ADD COLUMN is_expired INTEGER NOT NULL DEFAULT 0;

-- Backfill: mark any already-expired documents.
-- Use datetime(expires_at) to correctly parse the ISO-8601 value with 'T' and 'Z'
-- stored in expires_at (raw string comparison is not chronologically reliable).
UPDATE documents
   SET is_expired = 1
 WHERE expires_at IS NOT NULL
   AND expires_at != ''
   AND datetime(expires_at) <= datetime('now');
