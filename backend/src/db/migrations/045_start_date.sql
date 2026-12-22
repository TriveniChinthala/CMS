-- Step 33: Add start_date to documents. Required for new Wockhardt docs;
-- existing docs are backfilled from created_at so no rows are NULL.
ALTER TABLE documents ADD COLUMN start_date TEXT;

UPDATE documents
SET start_date = substr(created_at, 1, 10)
WHERE start_date IS NULL;
