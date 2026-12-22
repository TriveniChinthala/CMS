-- Step 17: Video annotations — time-coded comments on video assets.
-- timestamp_seconds  : NULL for PDF/image annotations; required for video annotations.
-- time_range_end_seconds : optional upper bound for range annotations.
ALTER TABLE annotations ADD COLUMN timestamp_seconds REAL;
ALTER TABLE annotations ADD COLUMN time_range_end_seconds REAL;
