/**
 * Country codes — one country, one code (tracker M13).
 *
 * The data carries two ISO 3166-1 code sets side by side: older seed data,
 * countries_in_scope rows and documents use alpha-2 ("IN", "GB", plus the
 * non-ISO "UK" from migration 035), while migration 106 (CMS-241) moved
 * regulatory_rules / terminology_rules to alpha-3 and the admin Countries
 * screen only accepts alpha-3. Pickers listed India twice; filters, facets and
 * reports split one country across two codes.
 *
 * CANONICAL_COUNTRY_CODE_SET is the ONE place that decides which set the
 * application shows and writes. It is alpha-3 because every piece of evidence
 * points that way:
 *   - migration 106 calls alpha-3 "this codebase's established convention" and
 *     rewrote the regulatory / terminology rule tables to it (056 and 060 now
 *     seed alpha-3 directly);
 *   - the admin Countries API (routes/admin/reference/countries.ts) and screen
 *     (ISO_ALPHA3_OPTIONS + toAlpha3() in frontend/src/lib/iso-countries.ts)
 *     only create alpha-3 rows;
 *   - the risk scorer's country tiers, normalizeCountry() and every regulatory
 *     consumer compare in alpha-3; approval-code country tokens are 3 chars;
 *   - alpha-3 has no "UK"/"GB" ambiguity.
 * Changing the constant flips display, writes and the SQL helper together.
 *
 * Equivalence is read-time and non-destructive: stored values are never
 * rewritten by the application (see backend/scripts/normalise-country-codes.ts
 * for the opt-in rewrite). SQL compares through canonicalCountrySql(), backed
 * by migration 124's IMMUTABLE cms_country_alpha3 / cms_country_alpha2.
 */

export type CountryCodeSet = "alpha2" | "alpha3";

/** The code set pickers show and new writes store. See the header. */
export const CANONICAL_COUNTRY_CODE_SET: CountryCodeSet = "alpha3";

/**
 * ISO 3166-1 [alpha-2, alpha-3, English name] — the i18n-iso-countries list the
 * frontend's ISO_ALPHA3_OPTIONS uses. Must match migration 124's SQL tables
 * (tests/countryCodes.test.ts checks every entry against the database).
 */
export const ISO_COUNTRIES: ReadonlyArray<readonly [string, string, string]> = [
  ["AF", "AFG", "Afghanistan"],
  ["AL", "ALB", "Albania"],
  ["DZ", "DZA", "Algeria"],
  ["AS", "ASM", "American Samoa"],
  ["AD", "AND", "Andorra"],
  ["AO", "AGO", "Angola"],
  ["AI", "AIA", "Anguilla"],
  ["AQ", "ATA", "Antarctica"],
  ["AG", "ATG", "Antigua and Barbuda"],
  ["AR", "ARG", "Argentina"],
  ["AM", "ARM", "Armenia"],
  ["AW", "ABW", "Aruba"],
  ["AU", "AUS", "Australia"],
  ["AT", "AUT", "Austria"],
  ["AZ", "AZE", "Azerbaijan"],
  ["BS", "BHS", "Bahamas"],
  ["BH", "BHR", "Bahrain"],
  ["BD", "BGD", "Bangladesh"],
  ["BB", "BRB", "Barbados"],
  ["BY", "BLR", "Belarus"],
  ["BE", "BEL", "Belgium"],
  ["BZ", "BLZ", "Belize"],
  ["BJ", "BEN", "Benin"],
  ["BM", "BMU", "Bermuda"],
  ["BT", "BTN", "Bhutan"],
  ["BO", "BOL", "Bolivia"],
  ["BA", "BIH", "Bosnia and Herzegovina"],
  ["BW", "BWA", "Botswana"],
  ["BV", "BVT", "Bouvet Island"],
  ["BR", "BRA", "Brazil"],
  ["IO", "IOT", "British Indian Ocean Territory"],
  ["BN", "BRN", "Brunei Darussalam"],
  ["BG", "BGR", "Bulgaria"],
  ["BF", "BFA", "Burkina Faso"],
  ["BI", "BDI", "Burundi"],
  ["KH", "KHM", "Cambodia"],
  ["CM", "CMR", "Cameroon"],
  ["CA", "CAN", "Canada"],
  ["CV", "CPV", "Cape Verde"],
  ["KY", "CYM", "Cayman Islands"],
  ["CF", "CAF", "Central African Republic"],
  ["TD", "TCD", "Chad"],
  ["CL", "CHL", "Chile"],
  ["CN", "CHN", "People's Republic of China"],
  ["CX", "CXR", "Christmas Island"],
  ["CC", "CCK", "Cocos (Keeling) Islands"],
  ["CO", "COL", "Colombia"],
  ["KM", "COM", "Comoros"],
  ["CG", "COG", "Republic of the Congo"],
  ["CD", "COD", "Democratic Republic of the Congo"],
  ["CK", "COK", "Cook Islands"],
  ["CR", "CRI", "Costa Rica"],
  ["CI", "CIV", "Cote d'Ivoire"],
  ["HR", "HRV", "Croatia"],
  ["CU", "CUB", "Cuba"],
  ["CY", "CYP", "Cyprus"],
  ["CZ", "CZE", "Czech Republic"],
  ["DK", "DNK", "Denmark"],
  ["DJ", "DJI", "Djibouti"],
  ["DM", "DMA", "Dominica"],
  ["DO", "DOM", "Dominican Republic"],
  ["EC", "ECU", "Ecuador"],
  ["EG", "EGY", "Egypt"],
  ["SV", "SLV", "El Salvador"],
  ["GQ", "GNQ", "Equatorial Guinea"],
  ["ER", "ERI", "Eritrea"],
  ["EE", "EST", "Estonia"],
  ["ET", "ETH", "Ethiopia"],
  ["FK", "FLK", "Falkland Islands (Malvinas)"],
  ["FO", "FRO", "Faroe Islands"],
  ["FJ", "FJI", "Fiji"],
  ["FI", "FIN", "Finland"],
  ["FR", "FRA", "France"],
  ["GF", "GUF", "French Guiana"],
  ["PF", "PYF", "French Polynesia"],
  ["TF", "ATF", "French Southern Territories"],
  ["GA", "GAB", "Gabon"],
  ["GM", "GMB", "Republic of The Gambia"],
  ["GE", "GEO", "Georgia"],
  ["DE", "DEU", "Germany"],
  ["GH", "GHA", "Ghana"],
  ["GI", "GIB", "Gibraltar"],
  ["GR", "GRC", "Greece"],
  ["GL", "GRL", "Greenland"],
  ["GD", "GRD", "Grenada"],
  ["GP", "GLP", "Guadeloupe"],
  ["GU", "GUM", "Guam"],
  ["GT", "GTM", "Guatemala"],
  ["GN", "GIN", "Guinea"],
  ["GW", "GNB", "Guinea-Bissau"],
  ["GY", "GUY", "Guyana"],
  ["HT", "HTI", "Haiti"],
  ["HM", "HMD", "Heard Island and McDonald Islands"],
  ["VA", "VAT", "Holy See (Vatican City State)"],
  ["HN", "HND", "Honduras"],
  ["HK", "HKG", "Hong Kong"],
  ["HU", "HUN", "Hungary"],
  ["IS", "ISL", "Iceland"],
  ["IN", "IND", "India"],
  ["ID", "IDN", "Indonesia"],
  ["IR", "IRN", "Islamic Republic of Iran"],
  ["IQ", "IRQ", "Iraq"],
  ["IE", "IRL", "Ireland"],
  ["IL", "ISR", "Israel"],
  ["IT", "ITA", "Italy"],
  ["JM", "JAM", "Jamaica"],
  ["JP", "JPN", "Japan"],
  ["JO", "JOR", "Jordan"],
  ["KZ", "KAZ", "Kazakhstan"],
  ["KE", "KEN", "Kenya"],
  ["KI", "KIR", "Kiribati"],
  ["KP", "PRK", "North Korea"],
  ["KR", "KOR", "South Korea"],
  ["KW", "KWT", "Kuwait"],
  ["KG", "KGZ", "Kyrgyzstan"],
  ["LA", "LAO", "Lao People's Democratic Republic"],
  ["LV", "LVA", "Latvia"],
  ["LB", "LBN", "Lebanon"],
  ["LS", "LSO", "Lesotho"],
  ["LR", "LBR", "Liberia"],
  ["LY", "LBY", "Libya"],
  ["LI", "LIE", "Liechtenstein"],
  ["LT", "LTU", "Lithuania"],
  ["LU", "LUX", "Luxembourg"],
  ["MO", "MAC", "Macao"],
  ["MG", "MDG", "Madagascar"],
  ["MW", "MWI", "Malawi"],
  ["MY", "MYS", "Malaysia"],
  ["MV", "MDV", "Maldives"],
  ["ML", "MLI", "Mali"],
  ["MT", "MLT", "Malta"],
  ["MH", "MHL", "Marshall Islands"],
  ["MQ", "MTQ", "Martinique"],
  ["MR", "MRT", "Mauritania"],
  ["MU", "MUS", "Mauritius"],
  ["YT", "MYT", "Mayotte"],
  ["MX", "MEX", "Mexico"],
  ["FM", "FSM", "Micronesia, Federated States of"],
  ["MD", "MDA", "Moldova, Republic of"],
  ["MC", "MCO", "Monaco"],
  ["MN", "MNG", "Mongolia"],
  ["MS", "MSR", "Montserrat"],
  ["MA", "MAR", "Morocco"],
  ["MZ", "MOZ", "Mozambique"],
  ["MM", "MMR", "Myanmar"],
  ["NA", "NAM", "Namibia"],
  ["NR", "NRU", "Nauru"],
  ["NP", "NPL", "Nepal"],
  ["NL", "NLD", "Netherlands"],
  ["NC", "NCL", "New Caledonia"],
  ["NZ", "NZL", "New Zealand"],
  ["NI", "NIC", "Nicaragua"],
  ["NE", "NER", "Niger"],
  ["NG", "NGA", "Nigeria"],
  ["NU", "NIU", "Niue"],
  ["NF", "NFK", "Norfolk Island"],
  ["MP", "MNP", "Northern Mariana Islands"],
  ["MK", "MKD", "The Republic of North Macedonia"],
  ["NO", "NOR", "Norway"],
  ["OM", "OMN", "Oman"],
  ["PK", "PAK", "Pakistan"],
  ["PW", "PLW", "Palau"],
  ["PS", "PSE", "State of Palestine"],
  ["PA", "PAN", "Panama"],
  ["PG", "PNG", "Papua New Guinea"],
  ["PY", "PRY", "Paraguay"],
  ["PE", "PER", "Peru"],
  ["PH", "PHL", "Philippines"],
  ["PN", "PCN", "Pitcairn"],
  ["PL", "POL", "Poland"],
  ["PT", "PRT", "Portugal"],
  ["PR", "PRI", "Puerto Rico"],
  ["QA", "QAT", "Qatar"],
  ["RE", "REU", "Reunion"],
  ["RO", "ROU", "Romania"],
  ["RU", "RUS", "Russian Federation"],
  ["RW", "RWA", "Rwanda"],
  ["SH", "SHN", "Saint Helena"],
  ["KN", "KNA", "Saint Kitts and Nevis"],
  ["LC", "LCA", "Saint Lucia"],
  ["PM", "SPM", "Saint Pierre and Miquelon"],
  ["VC", "VCT", "Saint Vincent and the Grenadines"],
  ["WS", "WSM", "Samoa"],
  ["SM", "SMR", "San Marino"],
  ["ST", "STP", "Sao Tome and Principe"],
  ["SA", "SAU", "Saudi Arabia"],
  ["SN", "SEN", "Senegal"],
  ["SC", "SYC", "Seychelles"],
  ["SL", "SLE", "Sierra Leone"],
  ["SG", "SGP", "Singapore"],
  ["SK", "SVK", "Slovakia"],
  ["SI", "SVN", "Slovenia"],
  ["SB", "SLB", "Solomon Islands"],
  ["SO", "SOM", "Somalia"],
  ["ZA", "ZAF", "South Africa"],
  ["GS", "SGS", "South Georgia and the South Sandwich Islands"],
  ["ES", "ESP", "Spain"],
  ["LK", "LKA", "Sri Lanka"],
  ["SD", "SDN", "Sudan"],
  ["SR", "SUR", "Suriname"],
  ["SJ", "SJM", "Svalbard and Jan Mayen"],
  ["SZ", "SWZ", "Eswatini"],
  ["SE", "SWE", "Sweden"],
  ["CH", "CHE", "Switzerland"],
  ["SY", "SYR", "Syrian Arab Republic"],
  ["TW", "TWN", "Taiwan, Province of China"],
  ["TJ", "TJK", "Tajikistan"],
  ["TZ", "TZA", "United Republic of Tanzania"],
  ["TH", "THA", "Thailand"],
  ["TL", "TLS", "Timor-Leste"],
  ["TG", "TGO", "Togo"],
  ["TK", "TKL", "Tokelau"],
  ["TO", "TON", "Tonga"],
  ["TT", "TTO", "Trinidad and Tobago"],
  ["TN", "TUN", "Tunisia"],
  ["TR", "TUR", "Turkiye"],
  ["TM", "TKM", "Turkmenistan"],
  ["TC", "TCA", "Turks and Caicos Islands"],
  ["TV", "TUV", "Tuvalu"],
  ["UG", "UGA", "Uganda"],
  ["UA", "UKR", "Ukraine"],
  ["AE", "ARE", "United Arab Emirates"],
  ["GB", "GBR", "United Kingdom"],
  ["US", "USA", "United States of America"],
  ["UM", "UMI", "United States Minor Outlying Islands"],
  ["UY", "URY", "Uruguay"],
  ["UZ", "UZB", "Uzbekistan"],
  ["VU", "VUT", "Vanuatu"],
  ["VE", "VEN", "Venezuela"],
  ["VN", "VNM", "Vietnam"],
  ["VG", "VGB", "Virgin Islands, British"],
  ["VI", "VIR", "Virgin Islands, U.S."],
  ["WF", "WLF", "Wallis and Futuna"],
  ["EH", "ESH", "Western Sahara"],
  ["YE", "YEM", "Yemen"],
  ["ZM", "ZMB", "Zambia"],
  ["ZW", "ZWE", "Zimbabwe"],
  ["AX", "ALA", "Aland Islands"],
  ["BQ", "BES", "Bonaire, Sint Eustatius and Saba"],
  ["CW", "CUW", "Curacao"],
  ["GG", "GGY", "Guernsey"],
  ["IM", "IMN", "Isle of Man"],
  ["JE", "JEY", "Jersey"],
  ["ME", "MNE", "Montenegro"],
  ["BL", "BLM", "Saint Barthelemy"],
  ["MF", "MAF", "Saint Martin (French part)"],
  ["RS", "SRB", "Serbia"],
  ["SX", "SXM", "Sint Maarten (Dutch part)"],
  ["SS", "SSD", "South Sudan"],
  ["XK", "XKK", "Kosovo"],
];

/** Non-ISO spellings found in this product's data, alpha-2 → its ISO alpha-2. */
const LEGACY_ALPHA2: Record<string, string> = { UK: "GB" };

const A2_TO_A3 = new Map<string, string>(ISO_COUNTRIES.map(([a2, a3]) => [a2, a3]));
const A3_TO_A2 = new Map<string, string>(ISO_COUNTRIES.map(([a2, a3]) => [a3, a2]));
const NAME_BY_A3 = new Map<string, string>(ISO_COUNTRIES.map(([, a3, name]) => [a3, name]));

function clean(code: unknown): string | null {
  if (code === null || code === undefined) return null;
  const s = String(code).trim().toUpperCase();
  return s === "" ? null : s;
}

/** Any spelling → alpha-3. A code that is not ISO comes back trimmed/upper-cased. */
export function toAlpha3(code: unknown): string | null {
  const c = clean(code);
  if (c === null) return null;
  const a2 = LEGACY_ALPHA2[c] ?? c;
  return A2_TO_A3.get(a2) ?? c;
}

/** Any spelling → alpha-2. A code that is not ISO comes back trimmed/upper-cased. */
export function toAlpha2(code: unknown): string | null {
  const c = clean(code);
  if (c === null) return null;
  if (LEGACY_ALPHA2[c]) return LEGACY_ALPHA2[c]!;
  return A3_TO_A2.get(c) ?? c;
}

/** Any spelling → the canonical code (CANONICAL_COUNTRY_CODE_SET). */
export function canonicalCountryCode(code: unknown): string | null {
  return CANONICAL_COUNTRY_CODE_SET === "alpha3" ? toAlpha3(code) : toAlpha2(code);
}

/** True when `code` is a recognised ISO country (either set, or a legacy alias). */
export function isKnownCountryCode(code: unknown): boolean {
  const a3 = toAlpha3(code);
  return a3 !== null && NAME_BY_A3.has(a3);
}

/** Do two stored codes name the same country? */
export function sameCountry(a: unknown, b: unknown): boolean {
  const x = toAlpha3(a);
  return x !== null && x === toAlpha3(b);
}

/**
 * Every spelling a stored value for this country may have (canonical first):
 * IND → ["IND", "IN"], GB → ["GBR", "GB", "UK"]. For an index-friendly
 * `col IN (...)` where comparing through canonicalCountrySql() is not wanted.
 */
export function countryCodeVariants(code: unknown): string[] {
  const canon = canonicalCountryCode(code);
  if (canon === null) return [];
  const out = new Set<string>([canon]);
  const a2 = toAlpha2(code);
  const a3 = toAlpha3(code);
  if (a2) out.add(a2);
  if (a3) out.add(a3);
  for (const [legacy, iso] of Object.entries(LEGACY_ALPHA2)) if (iso === a2) out.add(legacy);
  return Array.from(out);
}

/** The ISO English name of a country code (either set), or null. */
export function isoCountryName(code: unknown): string | null {
  const a3 = toAlpha3(code);
  return a3 === null ? null : NAME_BY_A3.get(a3) ?? null;
}

/** Canonical, de-duplicated codes, order kept (first occurrence wins). */
export function canonicalCountryList(codes: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const c of codes) {
    const k = canonicalCountryCode(c);
    if (k !== null && !out.includes(k)) out.push(k);
  }
  return out;
}

/**
 * A country picker's stored value (a code, or an array of codes for a
 * multi-picker) with every code canonical. Anything else is returned as is.
 */
export function canonicaliseCountryValue(v: unknown): unknown {
  if (Array.isArray(v)) {
    if (!v.every((x) => typeof x === "string")) return v;
    return canonicalCountryList(v);
  }
  if (typeof v === "string") return v.trim() === "" ? v : canonicalCountryCode(v);
  return v;
}

/**
 * SQL expression folding a country-code expression onto the canonical set
 * (migration 124). Use it on both sides of a comparison, in GROUP BY and in
 * facet values, so "IN" and "IND" are one country.
 */
export function canonicalCountrySql(expr: string): string {
  return CANONICAL_COUNTRY_CODE_SET === "alpha3" ? `cms_country_alpha3(${expr})` : `cms_country_alpha2(${expr})`;
}

/** text[] expression → the same array, canonical and de-duplicated. */
export function canonicalCountryArraySql(arrayExpr: string): string {
  return `ARRAY(SELECT DISTINCT ${canonicalCountrySql("cc_x")} FROM unnest(${arrayExpr}) AS cc_x WHERE cc_x IS NOT NULL AND cc_x <> '')`;
}

export interface CountryRowLike {
  id?: number;
  country_code: string;
  country_name: string | null;
  is_home?: number | boolean;
}

export type MergedCountryRow<T extends CountryRowLike> = T & {
  country_code: string;
  /** The other stored spellings folded into this entry (e.g. ["IN"]). */
  alias_codes: string[];
  /** Ids of every countries_in_scope row folded into this entry. */
  row_ids: number[];
};

/**
 * One entry per country from countries_in_scope-shaped rows, keyed by the
 * canonical code. The row already stored under the canonical code is the
 * representative (its id and name); otherwise the first row. The name falls
 * back to another row's name, then the ISO name; is_home is true when any of
 * the folded rows is the home country. Input order is kept.
 */
export function mergeCountryRows<T extends CountryRowLike>(rows: readonly T[]): Array<MergedCountryRow<T>> {
  const byCode = new Map<string, T[]>();
  for (const r of rows) {
    const k = canonicalCountryCode(r.country_code);
    if (k === null) continue;
    const list = byCode.get(k) ?? [];
    list.push(r);
    byCode.set(k, list);
  }
  const out: Array<MergedCountryRow<T>> = [];
  for (const [code, list] of byCode) {
    const rep = list.find((r) => r.country_code.trim().toUpperCase() === code) ?? list[0]!;
    const name = rep.country_name ?? list.find((r) => r.country_name)?.country_name ?? isoCountryName(code);
    const merged = {
      ...rep,
      country_code: code,
      country_name: name,
      alias_codes: Array.from(new Set(list.map((r) => r.country_code.trim().toUpperCase()).filter((c) => c !== code))),
      row_ids: list.map((r) => r.id).filter((id): id is number => typeof id === "number"),
    } as MergedCountryRow<T>;
    if (rep.is_home !== undefined) {
      const home = list.some((r) => Boolean(r.is_home));
      (merged as CountryRowLike).is_home = typeof rep.is_home === "boolean" ? home : (home ? 1 : 0);
    }
    out.push(merged);
  }
  return out;
}
