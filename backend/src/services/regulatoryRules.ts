// Regulatory rules CRUD. These were originally seed-only (migration 035) —
// every AI/MCP feature that reads them (search_approved_content's country
// screen, check_claim_compliance, the content generator, localization,
// repurposing, compliance scoring) now has a real admin surface to add a new
// country or edit rule text, rather than requiring a migration to change.
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountrySql } from "../lib/countryCodes.js";

// Innovation Feature 4 (migration 056) widened this table with the descriptive
// and automation columns the regulatory checklist engine needs. They are all
// exposed additively here: the original four fields keep their meaning, so the
// five pre-existing readers (MCP compliance tools, AI generator, localization,
// repurposing, brand-voice scoring) are unaffected.
//
// `severity` deliberately keeps its must/should/info vocabulary. The checklist
// UI renders those as Required/Recommended/Informational — see SEVERITY_LABELS
// in services/compliance/regulatory-engine.ts.
export interface RegulatoryRuleRow {
  id: number;
  country_code: string;
  rule_key: string;
  rule_text: string;
  severity: "must" | "should" | "info";
  created_at: string;
  rule_code: string | null;
  rule_name: string | null;
  rule_description: string | null;
  rule_type: string;
  check_method: string;
  regulation_reference: string | null;
  guidance_text: string | null;
  automated_check_config: unknown;
  is_active: number;
  sort_order: number;
}

const COLUMNS =
  "id, country_code, rule_key, rule_text, severity, created_at, " +
  "rule_code, rule_name, rule_description, rule_type, check_method, " +
  "regulation_reference, guidance_text, automated_check_config, is_active, sort_order";

export const RULE_TYPES = [
  "required_element", "prohibited_element", "disclosure_rule",
  "format_rule", "filing_rule", "language_rule",
] as const;
export const CHECK_METHODS = ["manual", "automated_text", "automated_metadata"] as const;
const SLUG_RE = /^[a-z][a-z0-9_]{1,63}$/;

export function isValidRuleKey(key: string): boolean {
  return SLUG_RE.test(key);
}

export async function listRegulatoryRules(
  tdb: TenantDb,
  filter: { countryCode?: string } = {},
): Promise<RegulatoryRuleRow[]> {
  if (filter.countryCode) {
    return tdb.all<RegulatoryRuleRow>(
      // M13 — rules stored under either spelling (IN / IND) are the country's rules.
      `SELECT ${COLUMNS} FROM regulatory_rules
        WHERE ${canonicalCountrySql("country_code")} = ${canonicalCountrySql("?")} ORDER BY severity, rule_key`,
      [filter.countryCode.toUpperCase()],
    );
  }
  return tdb.all<RegulatoryRuleRow>(`SELECT ${COLUMNS} FROM regulatory_rules ORDER BY country_code, severity, rule_key`);
}

export async function getRegulatoryRule(tdb: TenantDb, id: number): Promise<RegulatoryRuleRow | undefined> {
  return tdb.get<RegulatoryRuleRow>(`SELECT ${COLUMNS} FROM regulatory_rules WHERE id = ?`, [id]);
}

export interface CreateRuleArgs {
  countryCode: string;
  ruleKey: string;
  ruleText: string;
  severity: "must" | "should" | "info";
  ruleCode?: string | null;
  ruleName?: string | null;
  ruleDescription?: string | null;
  ruleType?: string;
  checkMethod?: string;
  regulationReference?: string | null;
  guidanceText?: string | null;
  automatedCheckConfig?: unknown;
  sortOrder?: number;
}

export async function createRegulatoryRule(
  tdb: TenantDb,
  args: CreateRuleArgs,
): Promise<RegulatoryRuleRow> {
  const country = args.countryCode.toUpperCase();
  const dup = await tdb.get<{ id: number }>(
    `SELECT id FROM regulatory_rules
      WHERE ${canonicalCountrySql("country_code")} = ${canonicalCountrySql("?")} AND rule_key = ?`,
    [country, args.ruleKey],
  );
  if (dup) throw new Error("rule_key_exists");
  // rule_code is UNIQUE per tenant (migration 056) and defaults to
  // <COUNTRY>_<RULE_KEY> so a rule created through the old three-field form
  // still gets a stable code for the checklist to key on.
  const ruleCode = (args.ruleCode ?? `${country}_${args.ruleKey}`).toUpperCase();
  const dupCode = await tdb.get<{ id: number }>(
    "SELECT id FROM regulatory_rules WHERE rule_code = ?", [ruleCode],
  );
  if (dupCode) throw new Error("rule_code_exists");

  return (await tdb.get<RegulatoryRuleRow>(
    `INSERT INTO regulatory_rules
       (country_code, rule_key, rule_text, severity, rule_code, rule_name, rule_description,
        rule_type, check_method, regulation_reference, guidance_text,
        automated_check_config, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), ?) RETURNING ${COLUMNS}`,
    [
      country, args.ruleKey, args.ruleText, args.severity, ruleCode,
      args.ruleName ?? args.ruleKey, args.ruleDescription ?? args.ruleText,
      args.ruleType ?? "required_element", args.checkMethod ?? "manual",
      args.regulationReference ?? null, args.guidanceText ?? null,
      JSON.stringify(args.automatedCheckConfig ?? {}), args.sortOrder ?? 0,
    ],
  )) as RegulatoryRuleRow;
}

export interface UpdateRuleArgs {
  ruleText?: string;
  severity?: "must" | "should" | "info";
  ruleName?: string;
  ruleDescription?: string;
  ruleType?: string;
  checkMethod?: string;
  regulationReference?: string | null;
  guidanceText?: string | null;
  automatedCheckConfig?: unknown;
  isActive?: number;
  sortOrder?: number;
}

export async function updateRegulatoryRule(
  tdb: TenantDb,
  id: number,
  patch: UpdateRuleArgs,
): Promise<RegulatoryRuleRow | undefined> {
  // Built field-by-field rather than COALESCE(?, col) for every column: a
  // parameterised comparison against a genuinely null value throws "could not
  // determine data type of parameter" on this driver, and the nullable columns
  // here (regulation_reference, guidance_text) must be clearable.
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (sql: string, value: unknown) => { sets.push(sql); params.push(value); };

  if (patch.ruleText !== undefined) {
    set("rule_text = ?", patch.ruleText);
    // rule_text is what the five pre-existing AI/MCP readers consume; keep the
    // new rule_description in step unless the caller sets it explicitly.
    if (patch.ruleDescription === undefined) set("rule_description = ?", patch.ruleText);
  }
  if (patch.severity !== undefined) set("severity = ?", patch.severity);
  if (patch.ruleName !== undefined) set("rule_name = ?", patch.ruleName);
  if (patch.ruleDescription !== undefined) set("rule_description = ?", patch.ruleDescription);
  if (patch.ruleType !== undefined) set("rule_type = ?", patch.ruleType);
  if (patch.checkMethod !== undefined) set("check_method = ?", patch.checkMethod);
  if (patch.regulationReference !== undefined) {
    if (patch.regulationReference == null) sets.push("regulation_reference = NULL");
    else set("regulation_reference = ?", patch.regulationReference);
  }
  if (patch.guidanceText !== undefined) {
    if (patch.guidanceText == null) sets.push("guidance_text = NULL");
    else set("guidance_text = ?", patch.guidanceText);
  }
  if (patch.automatedCheckConfig !== undefined) {
    set("automated_check_config = CAST(? AS jsonb)", JSON.stringify(patch.automatedCheckConfig));
  }
  if (patch.isActive !== undefined) set("is_active = ?", patch.isActive);
  if (patch.sortOrder !== undefined) set("sort_order = ?", patch.sortOrder);

  if (sets.length === 0) return getRegulatoryRule(tdb, id);
  params.push(id);
  return tdb.get<RegulatoryRuleRow>(
    `UPDATE regulatory_rules SET ${sets.join(", ")} WHERE id = ? RETURNING ${COLUMNS}`,
    params,
  );
}

export async function deleteRegulatoryRule(tdb: TenantDb, id: number): Promise<boolean> {
  const result = await tdb.run("DELETE FROM regulatory_rules WHERE id = ?", [id]);
  return (result.changes ?? 0) > 0;
}

export async function listRegulatoryCountries(tdb: TenantDb): Promise<string[]> {
  // M13 — one entry per country (canonical code), whichever spelling is stored.
  const rows = await tdb.all<{ country_code: string }>(
    `SELECT DISTINCT ${canonicalCountrySql("country_code")} AS country_code FROM regulatory_rules ORDER BY 1`,
  );
  return rows.map((r) => r.country_code);
}
