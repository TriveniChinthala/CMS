/**
 * Language switcher — Roadmap #68
 *
 * Two placements, one component:
 *   - `variant="compact"` — an icon button with a popover, for the login screen
 *     and anywhere else with no room for a labelled control.
 *   - `variant="full"` — a labelled row, for the profile / settings page.
 *
 * The list shows each language's NATIVE name ("हिन्दी", not "Hindi"). Somebody
 * who has arrived in a language they cannot read has to be able to find their
 * own language in the list, and the English name is no help to them.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Languages, Check } from "lucide-react";
import { SUPPORTED_LANGUAGES } from "@/i18n/config";
import { setLanguage } from "@/i18n";
import { apiPatch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

export function LanguageSwitcher({
  variant = "compact",
  className,
}: {
  variant?: "compact" | "full";
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const { userType, refresh } = useAuth();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const current = i18n.resolvedLanguage ?? i18n.language;

  const choose = async (code: string) => {
    if (code === current) {
      setOpen(false);
      return;
    }
    setBusy(true);
    // Switch the UI FIRST, then persist. The visible change is the thing the
    // user asked for and it must not wait on — or be lost to — a network round
    // trip; the PATCH below is how the choice outlives this browser.
    await setLanguage(code);
    setOpen(false);

    // Only a signed-in tenant user has a row to write to. On the login screen
    // there is no session, and the localStorage half of setLanguage() is the
    // whole of the persistence until they sign in.
    if (userType === "user") {
      try {
        await apiPatch("/api/me", { ui_language: code });
        // Keep AuthContext's copy of the user in step, so anything reading
        // `user.ui_language` (and <LanguageSync>) sees the new value rather
        // than reverting to the stale one on the next refresh.
        await refresh();
      } catch {
        // The UI is already in the new language and localStorage has it, so
        // this is degraded, not broken: the choice simply will not follow them
        // to another device. Say so rather than silently reverting.
        toast({ title: t("language.changeFailed"), variant: "destructive" });
      }
    }
    setBusy(false);
  };

  const options = (
    <div className="min-w-[10rem]">
      {SUPPORTED_LANGUAGES.map((lang) => (
        <button
          key={lang.code}
          type="button"
          role="menuitemradio"
          aria-checked={lang.code === current}
          disabled={busy}
          onClick={() => void choose(lang.code)}
          data-testid={`button-language-${lang.code}`}
          className={cn(
            "flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-sm transition-colors",
            lang.code === current
              ? "bg-primary/10 text-primary font-medium"
              : "text-foreground hover:bg-muted",
          )}
        >
          <span>{lang.nativeLabel}</span>
          {lang.code === current && <Check className="h-3.5 w-3.5 shrink-0" />}
        </button>
      ))}
    </div>
  );

  if (variant === "full") {
    return (
      <div className={cn("space-y-1.5", className)} data-testid="language-switcher-full">
        <p className="text-xs font-medium text-muted-foreground">{t("language.label")}</p>
        {options}
      </div>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn("gap-1.5", className)}
          aria-label={t("language.switcherLabel")}
          data-testid="button-language-switcher"
        >
          <Languages className="h-4 w-4" />
          <span className="text-xs">
            {SUPPORTED_LANGUAGES.find((l) => l.code === current)?.nativeLabel ?? current}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-1">
        {options}
      </PopoverContent>
    </Popover>
  );
}

export default LanguageSwitcher;
