// ---------------------------------------------------------------------------
// SKU code templates (Reference Data > SKU Code Templates)
//
// A tenant writes, once, how the code of a Custom SKU is built, as a template string such as {BRAND:3}-{SKU} or
// {BRAND:3}-{SEQ:4}. Creating a Custom SKU (services/skuCustomCodes.ts) renders the template for the chosen brand and the
// variant label typed on the SKU form, and stores the result together with a copy of the template text. Editing a
// template later never touches a code already made.
//
// The token scanner is the one of the approval code templates (services/approvalCode.ts); only the meaning of the tokens
// is defined here:
//
//   {BRAND} {BRAND:N}       the brand name (its first N characters)
//   {SKU}                   the SKU variant label typed on the SKU form (AB, ABB, B ...; skus.sku_variant, migration 166)
//   {SEQ:N}                 a running number, zero-padded to N digits (4 when :N is left out), counted per template and brand
//   {YY} {YYYY}             the year the SKU is created
//
// A template from the earlier design could also name a product ({PRODUCT}, {PRODUCT_CODE}). Those placeholders are gone:
// such a template is kept, listed with its problems, and cannot make a SKU until it is edited. SKUs made from it keep their
// codes.
//
// Rules: known placeholders only; the template contains {SKU} or {SEQ}; outside placeholders only letters, digits and
// - _ . / ; a value is upper-cased, its spaces become "-" and characters a code cannot hold are dropped; a code is at most
// 40 characters.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";
import { renderSeq, renderTemplateTokens, scanTemplate } from "./approvalCode.js";

export const SKU_CODE_MAX_LENGTH = 40;
export const SKU_TEMPLATE_NAME_MAX = 80;
export const SKU_TEMPLATE_STRING_MAX = 100;
const NAME_WIDTH_RANGE = [1, 20] as const;
const SEQ_WIDTH_RANGE = [1, 9] as const;
const DEFAULT_SEQ_WIDTH = 4;

/** What the template dialog offers as chips (the token text is inserted as it is). */
export const SKU_PLACEHOLDERS: ReadonlyArray<{ token: string; label: string; description: string }> = [
  { token: "{BRAND}", label: "Brand", description: "The brand name." },
  { token: "{BRAND:3}", label: "Brand, N characters", description: "The first N characters of the brand name, e.g. {BRAND:3}." },
  { token: "{SKU}", label: "SKU variant", description: "The SKU variant label typed on the SKU form, e.g. AB." },
  { token: "{SEQ:4}", label: "Number, N digits", description: "A running number per template and brand, e.g. {SEQ:4} gives 0001." },
  { token: "{YY}", label: "Year (2 digits)", description: "The year the SKU is created, e.g. 26." },
  { token: "{YYYY}", label: "Year (4 digits)", description: "The year the SKU is created, e.g. 2026." },
];

/** Placeholders that take a length (:N), and the range it may have. */
const WIDTH_TOKENS: Record<string, readonly [number, number]> = {
  BRAND: NAME_WIDTH_RANGE,
  SEQ: SEQ_WIDTH_RANGE,
};
const KNOWN_TOKENS: ReadonlySet<string> = new Set(["BRAND", "SKU", "SEQ", "YY", "YYYY"]);
const PLACEHOLDER_LIST = "{BRAND}, {BRAND:N}, {SKU}, {SEQ:N}, {YY} or {YYYY}";

/** The fixed values the template dialog shows its "Example" line with. */
export const SAMPLE_SKU_INPUT = { brand: "ACAROID", variant: "AB" } as const;

/** An error a SKU or template screen can show: an HTTP status, a stable code, a message and, optionally, per-field messages. */
export class SkuCodeError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly fields?: Record<string, string>,
  ) {
    super(message);
    this.name = "SkuCodeError";
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** A value as it appears in a code: upper case, spaces as "-", only letters, digits and - _ . kept. */
export function cleanForCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "-")
    .replace(/[^A-Z0-9._-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface SkuCodeInput {
  brand: string;
  /** The SKU variant label typed on the SKU form. Needed when the template has {SKU}. */
  variant?: string | null;
  /** Needed when the template has {SEQ}. */
  sequence?: number;
  now?: Date;
}

const usesToken = (templateString: string, name: string) => scanTemplate(templateString).some((t) => t.name === name);
export const templateUsesSku = (t: string) => usesToken(t, "SKU");
export const templateUsesSequence = (t: string) => usesToken(t, "SEQ");

/**
 * Render a template for one SKU. This is the only function that makes a Custom SKU code: the preview, the Example line and
 * the creation of the SKU all call it. Throws SkuCodeError when the template cannot be rendered with these values.
 */
export function renderSkuCode(templateString: string, input: SkuCodeInput): string {
  const now = input.now ?? new Date();
  const part = (label: string, field: string, raw: string, width: number | undefined): string => {
    const cleaned = cleanForCode(raw);
    if (!cleaned) {
      throw new SkuCodeError(400, "sku_code_unrenderable", `The ${label} has no letters or digits to build a code from.`, {
        [field]: `The ${label} has no letters or digits to build a code from.`,
      });
    }
    return width ? cleaned.slice(0, width).replace(/-+$/, "") : cleaned;
  };
  let text: string;
  try {
    ({ text } = renderTemplateTokens(templateString, KNOWN_TOKENS, (name, width) => {
      switch (name) {
        case "BRAND": return part("brand name", "brand_id", input.brand, width);
        case "SKU": {
          if (!input.variant || !input.variant.trim()) {
            throw new SkuCodeError(400, "sku_variant_missing", "The template uses {SKU}: type the SKU variant label (e.g. AB).", {
              sku_variant: "Type the SKU variant label; the template needs one ({SKU}).",
            });
          }
          return part("SKU variant", "sku_variant", input.variant, undefined);
        }
        case "SEQ": return renderSeq(input.sequence ?? 1, width ?? DEFAULT_SEQ_WIDTH);
        case "YY": return String(now.getUTCFullYear() % 100).padStart(2, "0");
        case "YYYY": return String(now.getUTCFullYear());
        default: throw new SkuCodeError(400, "invalid_sku_template", `Unknown placeholder {${name}}.`);
      }
    }));
  } catch (err) {
    if (err instanceof SkuCodeError) throw err;
    throw new SkuCodeError(400, "invalid_sku_template", err instanceof Error ? err.message : "The template cannot be rendered.");
  }
  if (text.length > SKU_CODE_MAX_LENGTH) {
    throw new SkuCodeError(
      400,
      "sku_code_too_long",
      `The code ${text} has ${text.length} characters; a SKU code has at most ${SKU_CODE_MAX_LENGTH}. Shorten the template, or use {BRAND:N}.`,
      { template_string: `Renders ${text.length} characters (at most ${SKU_CODE_MAX_LENGTH}).` },
    );
  }
  return text;
}

/** The "Example" line: the template rendered with the fixed sample values. */
export function exampleSkuCode(templateString: string, now = new Date()): string {
  return renderSkuCode(templateString, { ...SAMPLE_SKU_INPUT, sequence: 1, now });
}

// ---------------------------------------------------------------------------
// Validation (the screen and the server apply the same rules: these)
// ---------------------------------------------------------------------------

/** Every reason a template string cannot be saved, in plain words; empty when it is fine. */
export function skuTemplateProblems(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return ["Template string is required."];
  const template = raw.trim();
  const problems: string[] = [];
  if (template.length > SKU_TEMPLATE_STRING_MAX) problems.push(`The template is at most ${SKU_TEMPLATE_STRING_MAX} characters.`);

  const tokens = scanTemplate(template);
  const names = new Set<string>();
  for (const t of tokens) {
    if (!KNOWN_TOKENS.has(t.name)) {
      problems.push(
        ["PRODUCT", "PRODUCT_CODE"].includes(t.name)
          ? `${t.full} is no longer a placeholder: a Custom SKU code is made from the brand, the SKU variant, a number and the year. Use ${PLACEHOLDER_LIST}.`
          : `Unknown placeholder ${t.full}. Use ${PLACEHOLDER_LIST}.`,
      );
      continue;
    }
    names.add(t.name);
    const range = WIDTH_TOKENS[t.name];
    if (t.width !== undefined) {
      if (!range) problems.push(`${t.full}: {${t.name}} does not take a length.`);
      else if (t.width < range[0] || t.width > range[1]) problems.push(`${t.full}: the length must be ${range[0]} to ${range[1]}.`);
    }
  }
  if (!names.has("SKU") && !names.has("SEQ")) problems.push("The template must contain {SKU} or {SEQ}, or two SKUs could get the same code.");

  // What is left outside the placeholders is the literal text of the code.
  let literal = template;
  for (const t of [...tokens].reverse()) literal = literal.slice(0, t.start) + literal.slice(t.end);
  if (/[{}]/.test(literal)) problems.push("A { or } is not part of a placeholder (write placeholders like {SKU} or {SEQ:4}).");
  const bad = [...new Set(literal.replace(/[{}]/g, "").replace(/[A-Za-z0-9._/-]/g, "").split(""))];
  if (bad.length > 0) {
    problems.push(`Only letters, digits and - _ . / may be used outside placeholders (not ${bad.map((c) => (c === " " ? "a space" : `"${c}"`)).join(", ")}).`);
  }

  if (problems.length === 0) {
    try {
      exampleSkuCode(template);
    } catch (err) {
      problems.push(err instanceof SkuCodeError ? err.message : "The template cannot be rendered.");
    }
  }
  return problems;
}

/** The template string as it is stored: trimmed, placeholders in upper case. */
export function normaliseSkuTemplate(raw: string): string {
  let out = raw.trim();
  for (const t of [...scanTemplate(out)].reverse()) out = out.slice(0, t.start) + t.full.toUpperCase() + out.slice(t.end);
  return out;
}

// ---------------------------------------------------------------------------
// The templates
// ---------------------------------------------------------------------------

export interface SkuCodeTemplate {
  id: number;
  name: string;
  template_string: string;
  /** The template rendered with the fixed sample values; null when it cannot be rendered. */
  example: string | null;
  /** Why the stored template cannot make a SKU today (a template from the earlier design naming a product); empty when fine. */
  problems: string[];
  is_active: boolean;
  /** SKUs made from this template. A used template can be deactivated but not deleted. */
  used_by: number;
  counter: number;
  created_at: string;
}

interface TemplateDbRow {
  id: number;
  name: string;
  template_string: string;
  is_active: number;
  counter: number;
  created_at: string;
  used_by: number;
}

const TEMPLATE_SELECT = `SELECT t.id, t.name, t.template_string, t.is_active, t.counter, t.created_at,
                                (SELECT COUNT(*) FROM skus s WHERE s.sku_template_id = t.id) AS used_by
                           FROM sku_code_templates t`;

function toTemplate(r: TemplateDbRow): SkuCodeTemplate {
  let example: string | null = null;
  try {
    example = exampleSkuCode(r.template_string);
  } catch {
    example = null;
  }
  return {
    id: Number(r.id),
    name: r.name,
    template_string: r.template_string,
    example,
    problems: skuTemplateProblems(r.template_string),
    is_active: Number(r.is_active) === 1,
    used_by: Number(r.used_by),
    counter: Number(r.counter),
    created_at: r.created_at,
  };
}

export async function listSkuTemplates(tdb: TenantDb): Promise<SkuCodeTemplate[]> {
  return (await tdb.all<TemplateDbRow>(`${TEMPLATE_SELECT} ORDER BY lower(t.name), t.id`)).map(toTemplate);
}

export async function getSkuTemplate(tdb: TenantDb, id: number): Promise<SkuCodeTemplate | null> {
  const row = await tdb.get<TemplateDbRow>(`${TEMPLATE_SELECT} WHERE t.id = ?`, [id]);
  return row ? toTemplate(row) : null;
}

async function requireTemplate(tdb: TenantDb, id: number): Promise<SkuCodeTemplate> {
  const t = await getSkuTemplate(tdb, id);
  if (!t) throw new SkuCodeError(404, "sku_template_not_found", "This SKU code template does not exist.");
  return t;
}

export interface SkuTemplateInput {
  name: string;
  template_string: string;
  /** Absent = keep the current state (a new template starts active). */
  is_active?: boolean;
}

/** Check a request body (`name`, `template_string`, `is_active`) and report every wrong field at once. */
export function parseSkuTemplateInput(body: unknown): SkuTemplateInput {
  const src = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const name = typeof src.name === "string" ? src.name.replace(/\s+/g, " ").trim() : "";
  if (!name) fields.name = "Name is required.";
  else if (name.length > SKU_TEMPLATE_NAME_MAX) fields.name = `Name must be at most ${SKU_TEMPLATE_NAME_MAX} characters.`;
  else if (/[\u0000-\u001f\u007f]/.test(name)) fields.name = "Name cannot contain control characters.";

  const problems = skuTemplateProblems(src.template_string);
  if (problems.length > 0) fields.template_string = problems.join(" ");

  let is_active: boolean | undefined;
  if (src.is_active !== undefined && src.is_active !== null) {
    if (typeof src.is_active === "boolean") is_active = src.is_active;
    else if (src.is_active === 0 || src.is_active === 1) is_active = src.is_active === 1;
    else fields.is_active = "Active must be true or false.";
  }
  if (Object.keys(fields).length > 0) throw new SkuCodeError(400, "invalid_sku_template", "The SKU code template is invalid.", fields);
  return { name, template_string: normaliseSkuTemplate(src.template_string as string), ...(is_active === undefined ? {} : { is_active }) };
}

const nameTaken = (name: string) =>
  new SkuCodeError(409, "sku_template_name_exists", `A SKU code template named "${name}" already exists.`, { name: "This name is already used." });
const isUniqueViolation = (err: unknown) => (err as { code?: string } | null)?.code === "23505";

export async function createSkuTemplate(tdb: TenantDb, input: SkuTemplateInput): Promise<SkuCodeTemplate> {
  if (await tdb.get("SELECT id FROM sku_code_templates WHERE lower(name) = lower(?)", [input.name])) throw nameTaken(input.name);
  try {
    const id = Number(
      (await tdb.run("INSERT INTO sku_code_templates (name, template_string, is_active) VALUES (?, ?, ?)", [
        input.name, input.template_string, input.is_active === false ? 0 : 1,
      ])).lastInsertRowid,
    );
    return requireTemplate(tdb, id);
  } catch (err) {
    if (isUniqueViolation(err)) throw nameTaken(input.name);
    throw err;
  }
}

/** Edit a template. SKUs made from it keep the code and the text they were made with: only later SKUs follow the edit. */
export async function updateSkuTemplate(
  tdb: TenantDb,
  id: number,
  input: SkuTemplateInput,
): Promise<{ before: SkuCodeTemplate; after: SkuCodeTemplate }> {
  const before = await requireTemplate(tdb, id);
  if (await tdb.get("SELECT id FROM sku_code_templates WHERE lower(name) = lower(?) AND id <> ?", [input.name, id])) throw nameTaken(input.name);
  try {
    await tdb.run("UPDATE sku_code_templates SET name = ?, template_string = ?, is_active = ? WHERE id = ?", [
      input.name, input.template_string, input.is_active === undefined ? (before.is_active ? 1 : 0) : input.is_active ? 1 : 0, id,
    ]);
  } catch (err) {
    if (isUniqueViolation(err)) throw nameTaken(input.name);
    throw err;
  }
  return { before, after: await requireTemplate(tdb, id) };
}

export async function setSkuTemplateActive(tdb: TenantDb, id: number, active: boolean): Promise<{ before: SkuCodeTemplate; after: SkuCodeTemplate }> {
  const before = await requireTemplate(tdb, id);
  await tdb.run("UPDATE sku_code_templates SET is_active = ? WHERE id = ?", [active ? 1 : 0, id]);
  return { before, after: await requireTemplate(tdb, id) };
}

/** Delete an unused template. One that SKUs were made from can only be deactivated. */
export async function deleteSkuTemplate(tdb: TenantDb, id: number): Promise<SkuCodeTemplate> {
  const template = await requireTemplate(tdb, id);
  const used = () =>
    new SkuCodeError(409, "sku_template_in_use", `Cannot delete "${template.name}": ${template.used_by} SKU${template.used_by === 1 ? " was" : "s were"} made from it. Deactivate it instead.`);
  if (template.used_by > 0) throw used();
  try {
    await tdb.run("DELETE FROM sku_code_templates WHERE id = ?", [id]);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "23503") throw used();
    throw err;
  }
  return template;
}
