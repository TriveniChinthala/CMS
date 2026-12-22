import { memo } from "react";
import { Check, ChevronDown, Palette, RotateCcw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useRemembered } from "./use-remembered";
import { useCrmThemes } from "./use-themes";

interface Props {
  value: string;
  brand: string;
  /** The designer's footer lines (newline separated); empty = the standard address. */
  footer: string;
  disabled?: boolean;
  onChange: (id: string) => void;
  onFooter: (text: string) => void;
}

const logoSrc = (file: string) => `/api/public-brand/${file}`;

/**
 * The brand look of the email, on one line: the logo, the name and a Change button. Opened, it shows the five brands
 * and the footer the designer may rewrite. The colours, claim bar and footer layout are the brand's.
 */
export const ThemePicker = memo(function ThemePicker({ value, brand, footer, disabled, onChange, onFooter }: Props) {
  const { data } = useCrmThemes(brand);
  const [open, setOpen] = useRemembered("crm-editor-look-open", false);
  const themes = data?.themes ?? [];
  const suggested = themes.find((t) => t.id === data?.suggested) ?? null;
  const chosen = themes.find((t) => t.id === value) ?? null;

  // A tenant without a brand theme (most tenants) has the plain email: say so, offer nothing to change.
  if (data && themes.length === 0) {
    return (
      <Card className="p-3" data-testid="theme-picker">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold"><Palette className="h-4 w-4" /> Brand look</span>
          <span className="text-xs text-muted-foreground" data-testid="theme-none">Plain email. No brand look is set up for your organisation yet.</span>
        </div>
      </Card>
    );
  }

  return (
    <Card className="p-3" data-testid="theme-picker">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 text-sm font-semibold"><Palette className="h-4 w-4" /> Brand look</span>
        {chosen ? (
          <span className="inline-flex min-w-0 items-center gap-2" data-testid="theme-current">
            <span className="flex h-8 w-24 shrink-0 items-center justify-center rounded border bg-white px-1.5" style={{ borderBottom: `3px solid ${chosen.primary}` }}>
              <img src={logoSrc(chosen.logo)} alt={chosen.name} className="max-h-6 w-auto max-w-full object-contain" />
            </span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">{chosen.claim ?? "No claim bar"}</span>
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">Plain email: pick a brand to draw it in that brand's colours.</span>
        )}
        <span className="ml-auto inline-flex items-center gap-2">
          {suggested && suggested.id !== value && (
            <Button type="button" size="sm" variant="outline" className="h-8" disabled={disabled} onClick={() => onChange(suggested.id)} data-testid="theme-use-suggested">
              Use {suggested.name}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="h-8 gap-1" onClick={() => setOpen(!open)} aria-expanded={open} data-testid="theme-toggle">
            {open ? "Done" : "Change"} <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
          </Button>
        </span>
      </div>

      {open && (
        <div className="mt-3 space-y-3 border-t pt-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6" role="radiogroup" aria-label="Brand look">
            <button
              type="button" role="radio" aria-checked={value === ""} disabled={disabled} onClick={() => onChange("")} data-testid="theme-plain"
              className={`rounded-lg border px-2 py-2 text-center text-xs ${value === "" ? "ring-2 ring-primary border-primary" : "hover:bg-muted/60"}`}
            >
              <span className="flex h-9 items-center justify-center text-muted-foreground">No brand look</span>
              <span className="block font-medium">Plain</span>
            </button>
            {themes.map((t) => {
              const on = t.id === value;
              return (
                <button
                  key={t.id} type="button" role="radio" aria-checked={on} disabled={disabled} onClick={() => onChange(t.id)} data-testid={`theme-${t.id}`}
                  className={`relative rounded-lg border px-2 py-2 text-center text-xs ${on ? "ring-2 ring-primary border-primary" : "hover:bg-muted/60"}`}
                >
                  <span className="flex h-9 items-center justify-center rounded bg-white px-1" style={{ borderBottom: `3px solid ${t.primary}` }}>
                    <img src={logoSrc(t.logo)} alt="" loading="lazy" className="max-h-7 w-auto max-w-full object-contain" />
                  </span>
                  <span className="mt-1 block truncate font-medium">{t.name}</span>
                  {on && <Check className="absolute right-1.5 top-1.5 h-3.5 w-3.5 text-primary" />}
                </button>
              );
            })}
          </div>

          {chosen && (
            <div className="space-y-1" data-testid="theme-footer">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="crm-footer" className="text-xs font-medium">Footer text <span className="font-normal text-muted-foreground">(optional)</span></label>
                {footer !== "" && (
                  <button type="button" disabled={disabled} onClick={() => onFooter("")} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:underline" data-testid="footer-reset">
                    <RotateCcw className="h-3 w-3" /> Use the standard address
                  </button>
                )}
              </div>
              <textarea
                id="crm-footer" value={footer} rows={3} maxLength={820} disabled={disabled} onChange={(e) => onFooter(e.target.value)}
                placeholder={"Company name · Street and number · Postcode City · Country\nPhone · email · website (leave empty to use the product's approved company address)"}
                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-xs leading-relaxed"
              />
              <p className="text-[11px] text-muted-foreground">Plain text, up to four lines. It replaces the address beside the Allergopharma logo; leave it empty for the standard one.</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
});
