-- RESTORED FILE — this migration was already applied to the live database
-- (recorded in the migrations table) but its .sql file was lost. It is
-- restored so fresh databases (e.g. the test harness, new deploys) replay the
-- same schema. Live DBs skip it via the migrations table.
--
-- Adds a type discriminator + shape payload to annotations. Existing rows
-- default to 'pin' (the original point-comment annotations). shape_json was
-- never populated and is superseded by geometry_json in 062.
ALTER TABLE annotations ADD COLUMN annotation_type TEXT NOT NULL DEFAULT 'pin';
ALTER TABLE annotations ADD COLUMN shape_json TEXT;
