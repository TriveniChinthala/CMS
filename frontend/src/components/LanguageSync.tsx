/**
 * Applies the signed-in user's stored language — Roadmap #68
 *
 * i18n/index.ts picks a language at module load from localStorage, then the
 * browser, then English. It cannot consult `users.ui_language`, because at that
 * moment nobody is signed in yet: the profile arrives later, on /api/auth/me.
 * This component closes that gap. It renders nothing; it exists to run one
 * effect inside AuthProvider, where the user finally is known.
 *
 * The server's value WINS over the locally-detected one, because it is the only
 * one that is a deliberate statement of preference. localStorage and
 * `navigator.language` are guesses made on this device — a shared workstation,
 * a borrowed laptop, an OS somebody else configured — whereas `ui_language` is
 * what this person chose, and it should follow them to whatever machine they
 * sign in on.
 *
 * The local copy is then written back, so the next cold start of the app on
 * this device shows the right language on the LOGIN screen, before there is a
 * session to ask.
 */

import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/context/AuthContext";
import { isSupportedLanguage } from "@/i18n/config";
import { writeStoredLanguage } from "@/i18n";

export function LanguageSync() {
  const { user, userType } = useAuth();
  const { i18n } = useTranslation();
  const preferred = user?.ui_language;

  useEffect(() => {
    // Super-admins (userType "admin") have no tenant user row and therefore no
    // ui_language; leaving their language alone means the platform surfaces
    // keep whatever the local detection chose.
    if (userType !== "user") return;
    if (!isSupportedLanguage(preferred)) return;
    if (preferred === (i18n.resolvedLanguage ?? i18n.language)) return;
    writeStoredLanguage(preferred);
    void i18n.changeLanguage(preferred);
  }, [preferred, userType, i18n]);

  return null;
}

export default LanguageSync;
