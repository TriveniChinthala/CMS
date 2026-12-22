-- Custom (admin-created) email templates ride the same email_templates table.
-- is_custom=1 rows are not tied to a system event; they are sent on demand
-- from the admin UI. label is the human-readable name shown in the editor.
ALTER TABLE email_templates ADD COLUMN is_custom INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email_templates ADD COLUMN label TEXT;
