-- ---------------------------------------------------------------------------
-- 086 — Per-user UI language (Roadmap #68)
--
-- "Internationalization framework. UI in Hindi first, then additional
-- languages."
--
-- One column, on `users`, holding the BCP-47 code of the language this person
-- wants the interface drawn in.
--
--
-- WHY A COLUMN ON `users` AND NOT A NEW TABLE
-- -------------------------------------------
-- Because that is already this codebase's convention for a per-user interface
-- preference, and there are three of them sitting in this same table to prove
-- it: `timezone`, `default_landing` and `email_notifications_enabled`. All
-- three are read on the same `SELECT` that loads the profile, all three are
-- written through the same `PATCH /api/me`, and all three are returned by
-- `/api/auth/me` so the client has them before it renders. A separate
-- `user_ui_preferences` table would buy nothing here — the value is a single
-- short scalar with exactly one row per user — and would cost a join on the
-- hottest read in the application.
--
--
-- WHY THIS IS *NOT* THE `languages` TABLE (001_baseline.sql:240)
-- -------------------------------------------------------------
-- This is the single most likely thing to be confused later, so: the tenant
-- `languages` table is CONTENT metadata. It is the set of languages a tenant's
-- MATERIAL may be produced in — it feeds `documents.languages_json`, the
-- `document_translations` workflow and the translation-coverage report, and a
-- tenant administrator curates it. Whether Wockhardt publishes a leave-behind
-- in Marathi has nothing whatever to do with whether one of its reviewers
-- wants the buttons in Hindi.
--
-- They are also differently shaped. A content language is tenant-scoped, added
-- and removed at will, and unbounded. A UI language is a global property of
-- the BUILD: it exists only if somebody has written and shipped a translation
-- catalogue for it (frontend/src/i18n/locales/*.json). A tenant admin cannot
-- conjure a Tamil interface by adding a row. That is why the permitted set is
-- a CHECK constraint here rather than a foreign key to `languages`: the
-- authority for "which UI languages exist" is the frontend bundle, and the
-- constraint is the database's copy of it. `frontend/src/i18n/config.ts` holds
-- the same list, and tests/i18n.test.ts fails if the two ever drift.
--
--
-- DEFAULT 'en'
-- ------------
-- English, not Hindi, and deliberately even though Hindi is the roadmap's
-- named first target. English is the fallback language the catalogues are
-- keyed against and the only one guaranteed to be complete for every string in
-- the application, translated or not. A user who has never expressed a
-- preference gets the surface that is certain to be whole; Hindi is a choice
-- somebody makes, not something they are opted into by a migration. NOT NULL
-- with a default also means every existing row is backfilled to a valid value
-- by this statement alone, so no read path ever has to handle a NULL here.
-- ---------------------------------------------------------------------------

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS ui_language text NOT NULL DEFAULT 'en';

-- Kept in step with SUPPORTED_LANGUAGE_CODES in backend/src/services/uiLanguage.ts
-- and with frontend/src/i18n/config.ts. Adding a language means: ship its
-- catalogue, add it to those two lists, and widen this constraint in a new
-- migration. The constraint is what stops a typo'd or unshipped code being
-- persisted and then failing to resolve on every subsequent page load.
--
-- Added separately and guarded, because ADD COLUMN IF NOT EXISTS is a no-op on
-- a re-run but ADD CONSTRAINT is not — Postgres has no IF NOT EXISTS for it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_ui_language_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_ui_language_check CHECK (ui_language IN ('en', 'hi'));
  END IF;
END $$;
