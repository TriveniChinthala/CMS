/**
 * EU and EEA country configuration for regulatory rules resolution.
 *
 * Scope: EU-27 Member States + 3 EEA EFTA States (Iceland, Liechtenstein, Norway).
 * In pharmaceutical regulation (EMA centralized procedure, SmPC alignment),
 * centralized authorizations and pharmacovigilance directives apply across
 * the full European Economic Area (EEA).
 */

export const EU_MEMBER_STATES: readonly string[] = [
  "AUT", "BEL", "BGR", "CYP", "CZE", "DEU", "DNK", "ESP", "EST", "FIN",
  "FRA", "GRC", "HRV", "HUN", "IRL", "ITA", "LTU", "LUX", "LVA", "MLT",
  "NLD", "POL", "PRT", "ROU", "SVK", "SVN", "SWE",
] as const;

export const EEA_EFTA_STATES: readonly string[] = [
  "ISL", "LIE", "NOR",
] as const;

export const EU_AND_EEA_STATES: readonly string[] = [
  ...EU_MEMBER_STATES,
  ...EEA_EFTA_STATES,
] as const;

const EU_SET = new Set<string>(EU_MEMBER_STATES);
const EU_EEA_SET = new Set<string>(EU_AND_EEA_STATES);

/** Returns true if the ISO alpha-3 code is an EU Member State. */
export function isEuMember(countryCode: string | null | undefined): boolean {
  if (!countryCode) return false;
  return EU_SET.has(countryCode.trim().toUpperCase());
}

/** Returns true if the ISO alpha-3 code is in the EU or EEA (Iceland, Liechtenstein, Norway). */
export function isEuOrEeaMember(countryCode: string | null | undefined): boolean {
  if (!countryCode) return false;
  return EU_EEA_SET.has(countryCode.trim().toUpperCase());
}

