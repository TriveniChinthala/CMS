/**
 * UI language preference — Roadmap #68
 * (schema: pg-migrations/086_user_ui_language.sql)
 *
 * The server's half of the internationalization feature, which is deliberately
 * small: the server does not translate anything. Every string the user reads is
 * rendered by react-i18next from a catalogue that ships inside the frontend
 * bundle (frontend/src/i18n/locales/*.json). All the server does is REMEMBER
 * which language a given person picked, so the choice survives a reload, a new
 * device and a new session.
 *
 * That split is on purpose. Putting the catalogues on the server would mean
 * either an extra network round-trip before the first paint or a second copy of
 * every string to keep in step with the first; and none of the text being
 * translated here — navigation labels, column headings, button captions — is
 * data the server has any opinion about. The server's contribution is one
 * column and the validation of what may go in it.
 *
 *
 * THIS IS NOT THE `languages` TABLE
 * ---------------------------------
 * `languages` (001_baseline.sql) is the tenant's CONTENT language list: which
 * languages its MATERIAL may be produced in, feeding documents.languages_json,
 * document_translations and the translation-coverage report. A UI language is
 * unrelated — it is which language one PERSON wants the chrome drawn in, it is
 * global rather than tenant-scoped, and it exists only if a catalogue has been
 * shipped for it. See the migration header for the longer version.
 */

/**
 * The languages the interface has a shipped catalogue for.
 *
 * This list is the server's copy of the authority, which is really the frontend
 * bundle — a language exists as a UI language if and only if
 * frontend/src/i18n/locales/<code>.json exists and is complete. It is duplicated
 * here (and in the CHECK constraint in migration 086) because the server has to
 * reject an unknown code at write time, and cannot see the bundle to ask.
 *
 * Three copies of one list is two more than anybody wants, so tests/i18n.test.ts
 * asserts all three agree and fails the build if a language is added to one and
 * forgotten in the others.
 */
export const SUPPORTED_LANGUAGE_CODES = ["en", "hi"] as const;

export type SupportedLanguageCode = (typeof SUPPORTED_LANGUAGE_CODES)[number];

/**
 * English, not Hindi — even though Hindi is the roadmap's named first target.
 * `en` is the language the catalogues are KEYED against and the only one
 * guaranteed complete for every string in the application, so it is what a user
 * with no expressed preference gets. See the migration header.
 */
export const DEFAULT_LANGUAGE_CODE: SupportedLanguageCode = "en";

const SUPPORTED = new Set<string>(SUPPORTED_LANGUAGE_CODES);

export function isSupportedLanguage(value: unknown): value is SupportedLanguageCode {
  return typeof value === "string" && SUPPORTED.has(value);
}

/**
 * Coerce a value read out of the database into a language that certainly has a
 * catalogue.
 *
 * Reads fail soft, writes fail loud — the same asymmetry the rest of this
 * codebase uses for stored preferences. A row holding a code we can no longer
 * render (a language withdrawn in a later release, or a value that predates the
 * CHECK constraint) must not break that user's ability to load the application;
 * they get English. A REQUEST carrying an unknown code is a different thing — a
 * client bug or a hand-rolled call — and `PATCH /api/me` rejects it with
 * `invalid_ui_language` rather than silently storing something else, so the
 * caller finds out.
 */
export function normaliseLanguage(value: unknown): SupportedLanguageCode {
  return isSupportedLanguage(value) ? value : DEFAULT_LANGUAGE_CODE;
}
