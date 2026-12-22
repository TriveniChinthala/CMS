import countries from "i18n-iso-countries";
import enLocale from "i18n-iso-countries/langs/en.json";

countries.registerLocale(enLocale);

export interface IsoCountryOption {
  value: string; // ISO 3166-1 alpha-3
  label: string;
  name: string;
}

/**
 * Strip combining marks so names like "Åland Islands" display as "Aland Islands".
 * ISO English names include diacritics; CMS UIs prefer plain A–Z for operators.
 */
export function toAsciiCountryName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Official ISO 3166-1 alpha-3 options for searchable country pickers. */
export const ISO_ALPHA3_OPTIONS: IsoCountryOption[] = Object.keys(countries.getAlpha3Codes())
  .map((code) => {
    const name = toAsciiCountryName(countries.getName(code, "en") ?? code);
    return {
      value: code,
      name,
      label: `${code} — ${name}`,
    };
  })
  .sort((a, b) => a.name.localeCompare(b.name, "en"));

const BY_ALPHA3 = new Map(ISO_ALPHA3_OPTIONS.map((o) => [o.value, o]));

/** Normalize alpha-2 / alpha-3 input to uppercase alpha-3 when possible. */
export function toAlpha3(code: string | null | undefined): string {
  const raw = (code ?? "").trim().toUpperCase();
  if (!raw) return "";
  if (raw.length === 3) return raw;
  if (raw === "UK") return "GBR"; // legacy non-ISO spelling in older seed data
  if (raw.length === 2) return countries.alpha2ToAlpha3(raw) ?? raw;
  return raw;
}

/**
 * M13 — do two stored country codes name the same country ("IN" / "IND")?
 * Documents saved before the alpha-3 convention still hold alpha-2 codes while
 * pickers offer one canonical option per country.
 */
export function sameCountryCode(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return false;
  const x = toAlpha3(String(a));
  return x !== "" && x === toAlpha3(String(b));
}

export function isoOptionForCode(code: string | null | undefined): IsoCountryOption | null {
  const alpha3 = toAlpha3(code);
  if (!alpha3) return null;
  return BY_ALPHA3.get(alpha3) ?? null;
}

export function isValidAlpha3(code: string): boolean {
  return BY_ALPHA3.has(code.trim().toUpperCase());
}
