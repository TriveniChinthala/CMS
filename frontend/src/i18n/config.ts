/**
 * i18n configuration — Roadmap #68
 *
 * Deliberately free of any import of `i18next`, `react-i18next` or React. This
 * module is the pure, serialisable description of HOW the application is
 * translated: which languages exist, which one is the fallback, and the exact
 * options object handed to `i18next.init()`.
 *
 * It is split out from `./index.ts` for one concrete reason: the backend
 * `node:test` suite is this repository's only test runner, and
 * `backend/tests/i18n.test.ts` imports THIS file so that the behaviour it
 * asserts — fallback, missing-key handling, language switching — is exercised
 * against the options the application actually ships, not a second copy written
 * out in the test. (`backend/tests/briefTypeGuidance.test.ts` reaches into
 * `frontend/src/lib` the same way; the convention already exists.) Importing
 * `./index.ts` from Node would drag in `initReactI18next` and a React renderer
 * for no benefit, so the shared part lives here and `index.ts` is the thin
 * browser-side wiring on top of it.
 */

export interface SupportedLanguage {
  /** BCP-47 code. Must match the folder/file name under ./locales. */
  code: string;
  /** English name, for places that must stay readable to a non-speaker. */
  englishLabel: string;
  /**
   * The language's name IN that language. This is what the switcher shows:
   * somebody who has landed in a language they cannot read needs to find their
   * own language in the list, and "Hindi" is no help to them — "हिन्दी" is.
   */
  nativeLabel: string;
}

/**
 * The languages with a shipped catalogue under ./locales.
 *
 * Kept in step with SUPPORTED_LANGUAGE_CODES in
 * backend/src/services/uiLanguage.ts and with the CHECK constraint in
 * pg-migrations/086_user_ui_language.sql. backend/tests/i18n.test.ts asserts
 * all three agree — adding a language to one and forgetting the others fails
 * the suite rather than producing a preference the server refuses to store.
 */
export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = [
  { code: "en", englishLabel: "English", nativeLabel: "English" },
  { code: "hi", englishLabel: "Hindi", nativeLabel: "हिन्दी" },
] as const;

export const SUPPORTED_LANGUAGE_CODES: readonly string[] = SUPPORTED_LANGUAGES.map(
  (l) => l.code,
);

/**
 * English. Every key in every other catalogue is a translation OF the English
 * one, so `en` is both the default and the fallback, and it is the only
 * catalogue required to be complete.
 */
export const DEFAULT_LANGUAGE = "en";

/** Where a language chosen before sign-in (on the login screen) is remembered. */
export const LANGUAGE_STORAGE_KEY = "app-ui-language";

export function isSupportedLanguage(code: unknown): code is string {
  return typeof code === "string" && SUPPORTED_LANGUAGE_CODES.includes(code);
}

/**
 * The options handed verbatim to `i18next.init()` (with `resources` added by
 * ./index.ts, which is the only part that has to import the catalogues).
 *
 * The three settings that matter for the brief's "a missing key must fall back
 * to English rather than showing a raw key or crashing" requirement are
 * `fallbackLng`, `returnEmptyString` and `parseMissingKeyHandler`; each is
 * commented where it sits, because each covers a different failure.
 */
export const i18nInitOptions = {
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: [...SUPPORTED_LANGUAGE_CODES],
  defaultNS: "translation",
  ns: ["translation"],

  /**
   * Off. With `nonExplicitSupportedLngs` disabled and a flat two-language set,
   * region subtags ("hi-IN") are normalised to their base by `load: "languageOnly"`
   * below, which is all this application needs; leaving `false` here keeps an
   * unrecognised tag falling through to `fallbackLng` instead of silently
   * matching a catalogue that does not exist.
   */
  nonExplicitSupportedLngs: false,

  /**
   * "hi-IN" and "hi" are the same catalogue to us. Browsers and OS settings
   * routinely report the regional form, and without this a user whose device
   * says "hi-IN" would get English despite Hindi being right there.
   */
  load: "languageOnly" as const,

  interpolation: {
    /**
     * React escapes everything it renders already, so i18next escaping on top
     * of it double-escapes: an apostrophe in an interpolated document title
     * would reach the DOM as `&#39;`. This is the standard react-i18next
     * setting and is safe ONLY because React is doing the escaping.
     */
    escapeValue: false,
  },

  /**
   * A key present in `hi.json` but set to "" is treated as UNtranslated, so it
   * falls through to English. Without this, a half-finished catalogue entry
   * renders as blank space — a missing label with no clue why — which is worse
   * than the English word.
   */
  returnEmptyString: false,

  /**
   * The last line of defence, and the one the brief's third test names.
   *
   * `fallbackLng` handles a key that is missing from `hi.json` but present in
   * `en.json`. This handles the other case: a key missing from BOTH, i.e. a
   * `t("nav.dcouments")` typo or a key deleted from the catalogues while a call
   * site still references it. i18next's default is to render the key itself, so
   * the user would read "nav.dcouments" in the middle of the sidebar.
   *
   * Instead we derive something readable from the last dotted segment
   * ("dcouments" → "Dcouments"). That is still visibly wrong to a developer —
   * which is the point, it must not be mistaken for correct — but it is a word
   * rather than a machine token, and it never throws. The `missingKeyHandler`
   * below is what makes it loud in development.
   */
  parseMissingKeyHandler: (key: string): string => {
    const leaf = key.split(".").pop() ?? key;
    const spaced = leaf.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
  },

  /**
   * Log, never throw. A missing string is a cosmetic defect; taking the page
   * down over one would turn it into an outage. `saveMissing` is what causes
   * i18next to call this at all.
   */
  saveMissing: true,
  missingKeyHandler: (lngs: readonly string[], ns: string, key: string): void => {
    if (typeof console !== "undefined") {
      console.warn(`[i18n] missing key "${key}" (ns=${ns}, lng=${lngs?.join(",")})`);
    }
  },

  /**
   * The suite runs these options through a real i18next instance in Node, where
   * there is no `document`. i18next only warns, but the warning is noise in an
   * otherwise clean test run.
   */
  initImmediate: false,
};
