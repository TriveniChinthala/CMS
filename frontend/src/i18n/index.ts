/**
 * i18n runtime — Roadmap #68
 *
 * The browser-side wiring: take the pure options from ./config.ts, attach the
 * catalogues, and hand the result to i18next once, at module load, before
 * anything renders. `main.tsx` imports this module for its side effect, which
 * is why there is no `init()` function to call and no chance of a component
 * mounting against an uninitialised instance.
 *
 *
 * HOW A LANGUAGE IS CHOSEN, IN ORDER
 * ----------------------------------
 *   1. The signed-in user's stored `ui_language` (users.ui_language, arriving
 *      on /api/auth/me). This is the real preference and it wins — it follows
 *      the person to a new browser or device.
 *   2. localStorage, under LANGUAGE_STORAGE_KEY. This covers the window before
 *      anyone is signed in: the login screen is translated too, and a Hindi
 *      speaker who picked Hindi last time should not be shown English while
 *      typing their password.
 *   3. The browser's own `navigator.language`, if it names a language we ship.
 *   4. English.
 *
 * Steps 2–4 are handled here at init. Step 1 cannot be — the user is not known
 * until an API call has resolved — so it is applied afterwards by
 * <LanguageSync> (components/LanguageSync.tsx), which is mounted inside
 * AuthProvider and calls `changeLanguage` when the profile arrives.
 *
 *
 * WHY THE CATALOGUES ARE BUNDLED AND NOT FETCHED
 * ----------------------------------------------
 * i18next-http-backend would load `hi.json` on demand and keep it out of the
 * main chunk. We import both statically instead, because the whole translated
 * surface is presently ~90 short strings — a few kilobytes — and a fetched
 * catalogue introduces a state this application would otherwise never have: a
 * first paint with no translations, then a flash as they arrive. Swapping to a
 * lazy backend later is a change to this file alone; nothing downstream knows
 * where the resources came from. Revisit it when the catalogues are large
 * enough for the transfer to cost more than the flash does.
 */

import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { i18nInitOptions, DEFAULT_LANGUAGE, LANGUAGE_STORAGE_KEY, isSupportedLanguage } from "./config";
import en from "./locales/en.json";
import hi from "./locales/hi.json";

/**
 * Read the pre-sign-in language choice.
 *
 * Wrapped because `localStorage` is not merely empty but THROWS in a Safari
 * private window and under a blocked-cookies policy, and a language preference
 * is not worth a blank application. Same reason the sidebar's collapsed-state
 * read in components/app-sidebar.tsx is a plain read of a value it can live
 * without.
 */
export function readStoredLanguage(): string | null {
  try {
    const v = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return isSupportedLanguage(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeStoredLanguage(code: string): void {
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, code);
  } catch {
    /* Private mode / blocked storage — the server-side preference still holds. */
  }
}

/** navigator.language ("hi-IN") reduced to a code we ship ("hi"), or null. */
function detectBrowserLanguage(): string | null {
  if (typeof navigator === "undefined") return null;
  const candidates = [...(navigator.languages ?? []), navigator.language].filter(Boolean);
  for (const tag of candidates) {
    const base = String(tag).split("-")[0].toLowerCase();
    if (isSupportedLanguage(base)) return base;
  }
  return null;
}

export const initialLanguage =
  readStoredLanguage() ?? detectBrowserLanguage() ?? DEFAULT_LANGUAGE;

void i18n.use(initReactI18next).init({
  ...i18nInitOptions,
  lng: initialLanguage,
  resources: {
    en: { translation: en },
    hi: { translation: hi },
  },
});

/**
 * Change the language and remember it locally.
 *
 * The SERVER-side persistence is deliberately not done here. Writing the
 * preference is a `PATCH /api/me`, which only makes sense for a signed-in
 * tenant user — the login screen has no session to write to, and firing a 401
 * every time somebody switches language before signing in would be noise in the
 * error log. The switcher component decides whether to persist; this function
 * just does the local half, which always applies.
 */
export async function setLanguage(code: string): Promise<void> {
  if (!isSupportedLanguage(code)) return;
  writeStoredLanguage(code);
  await i18n.changeLanguage(code);
}

export default i18n;
