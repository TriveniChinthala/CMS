-- SES templated sends do not store rendered HTML locally; relax the NOT NULL constraint
-- so the email_log row can be inserted without body_html.
ALTER TABLE email_log ALTER COLUMN body_html DROP NOT NULL;
