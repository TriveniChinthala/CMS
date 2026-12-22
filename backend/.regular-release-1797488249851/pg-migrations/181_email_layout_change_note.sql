-- Migration 181: why a layout was published again.
--
-- The first published version of an email layout needs no note; every later one (a re-publish) records
-- what changed, so the library's history says why templates built on it may now look different.
ALTER TABLE email_layout_versions ADD COLUMN IF NOT EXISTS change_note text;
