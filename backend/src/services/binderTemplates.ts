/**
 * Binder templates and planned document slots
 * (schema: pg-migrations/110_binder_autofiling_templates.sql) — Veeva
 * "Managing Binder Templates" parity.
 *
 * A template's structure_json is a tree of sections:
 *
 *   { filing_rule?, planned_documents?, sections: [TemplateSection…] }   (root)
 *   TemplateSection = { name, section_number?, filing_rule?, planned_documents?, sections? }
 *   filing_rule     = { allow_auto_filing?, document_type_id?, criteria?, propagate_to_subsections? }
 *   planned doc     = { title, object_type_id?, document_type_id? }
 *
 * Validation reuses the binder rules exactly (names, section numbers, depth,
 * sibling-unique names) and auto-filing's own rule validation (whitelisted
 * criteria fields, ids that exist in this tenant). Caps: 75 filing rules per
 * template, 50,000 nodes (sections + planned slots).
 *
 * Creating a binder from a template COPIES the structure into real binders,
 * filing rules and planned slots; the new binder never refers back to the
 * template, so editing either afterwards cannot affect the other.
 *
 * PLANNED DOCUMENTS (deliberate simplification of Veeva, which creates empty
 * placeholder documents): a planned slot is a placeholder ROW, not a document.
 * Nothing enters the regulated document library until an author uses the
 * slot's Create action; the new document is then filed as a MANUAL member and
 * fills the slot. Planned slots are untouched by auto-filing.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import {
  BinderValidationError,
  MAX_BINDER_DEPTH,
  addDocumentToBinder,
  assertBinderUnlocked,
  auditBinderMembership,
  createBinder,
  getBinder,
  normaliseBinderName,
  normaliseSectionNumber,
  normaliseCountryCode,
  type BinderAuditActor,
  type BinderRow,
} from "./documentBinder.js";
import { MAX_RULES_PER_TREE, setFilingRule, validateRuleInput, type Criteria } from "./binderAutoFiling.js";
import { notifyBinderMembershipChange } from "./binderNotifications.js";

export const MAX_TEMPLATE_NODES = 50_000;
export const MAX_TEMPLATE_LABEL = 100;
const MAX_PLANNED_TITLE = 200;

export interface TemplateRule {
  allow_auto_filing: boolean;
  document_type_id: number | null;
  criteria: Criteria;
  propagate_to_subsections: boolean;
}
export interface TemplatePlanned { title: string; object_type_id: number | null; document_type_id: number | null }
export interface TemplateSection {
  name: string;
  section_number: string | null;
  filing_rule: TemplateRule | null;
  planned_documents: TemplatePlanned[];
  sections: TemplateSection[];
}
export interface TemplateStructure {
  filing_rule: TemplateRule | null;
  planned_documents: TemplatePlanned[];
  sections: TemplateSection[];
}

export interface BinderTemplateRow {
  id: number;
  label: string;
  name: string;
  status: "active" | "disabled";
  structure_json: TemplateStructure;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  target_country: string | null;
  created_by: number;
  created_at: string;
  updated_by: number | null;
  updated_at: string;
}

const TEMPLATE_COLUMNS =
  "id, label, name, status, structure_json, brand_id, molecule_id, therapy_area_id, target_country, created_by, created_at, updated_by, updated_at";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

async function validatePlanned(tdb: TenantDb, raw: unknown): Promise<TemplatePlanned[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BinderValidationError("invalid_structure", "planned_documents must be a list.");
  const out: TemplatePlanned[] = [];
  for (const p of raw) {
    const r = (p ?? {}) as Record<string, unknown>;
    const title = typeof r.title === "string" ? r.title.trim() : "";
    if (!title || title.length > MAX_PLANNED_TITLE) {
      throw new BinderValidationError("invalid_structure", `A planned document needs a title of at most ${MAX_PLANNED_TITLE} characters.`);
    }
    const ot = r.object_type_id === undefined || r.object_type_id === null || r.object_type_id === "" ? null : Number(r.object_type_id);
    const dt = r.document_type_id === undefined || r.document_type_id === null || r.document_type_id === "" ? null : Number(r.document_type_id);
    if (ot !== null && (!Number.isInteger(ot) || !(await tdb.get("SELECT id FROM object_types WHERE id = ?", [ot])))) {
      throw new BinderValidationError("invalid_structure", `Planned document "${title}": content type does not exist.`);
    }
    if (dt !== null && (!Number.isInteger(dt) || !(await tdb.get("SELECT id FROM content_taxonomy WHERE id = ?", [dt])))) {
      throw new BinderValidationError("invalid_structure", `Planned document "${title}": document type does not exist.`);
    }
    out.push({ title, object_type_id: ot, document_type_id: dt });
  }
  return out;
}

async function validateRule(tdb: TenantDb, raw: unknown): Promise<TemplateRule | null> {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new BinderValidationError("invalid_structure", "filing_rule must be an object.");
  const r = raw as Record<string, unknown>;
  const v = await validateRuleInput(tdb, {
    allow_auto_filing: r.allow_auto_filing, document_type_id: r.document_type_id,
    criteria: r.criteria, propagate_to_subsections: r.propagate_to_subsections,
  });
  return { allow_auto_filing: v.allow, document_type_id: v.documentTypeId, criteria: v.criteria, propagate_to_subsections: v.propagate };
}

/** Validate and normalise a structure; returns it with rule/node counts. */
export async function validateStructure(
  tdb: TenantDb,
  raw: unknown,
): Promise<{ structure: TemplateStructure; rules: number; nodes: number }> {
  const root = (raw ?? { sections: [] }) as Record<string, unknown>;
  if (typeof root !== "object" || Array.isArray(root)) throw new BinderValidationError("invalid_structure", "The structure must be an object.");
  let rules = 0;
  let nodes = 0;
  const bump = (n: number) => {
    nodes += n;
    if (nodes > MAX_TEMPLATE_NODES) {
      throw new BinderValidationError("template_too_large", `A template can hold at most ${MAX_TEMPLATE_NODES.toLocaleString("en-US")} sections and planned documents.`);
    }
  };
  const sectionsOf = async (list: unknown, depth: number): Promise<TemplateSection[]> => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new BinderValidationError("invalid_structure", "sections must be a list.");
    if (list.length > 0 && depth > MAX_BINDER_DEPTH) {
      throw new BinderValidationError("binder_too_deep", `Sections may be nested at most ${MAX_BINDER_DEPTH} levels deep.`);
    }
    const out: TemplateSection[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const s = (item ?? {}) as Record<string, unknown>;
      const name = normaliseBinderName(s.name);
      if (seen.has(name.toLowerCase())) throw new BinderValidationError("binder_name_taken", `Two sections at the same level are both called "${name}".`);
      seen.add(name.toLowerCase());
      bump(1);
      const rule = await validateRule(tdb, s.filing_rule);
      if (rule) rules++;
      const planned = await validatePlanned(tdb, s.planned_documents);
      bump(planned.length);
      out.push({
        name,
        section_number: normaliseSectionNumber(s.section_number ?? null),
        filing_rule: rule,
        planned_documents: planned,
        sections: await sectionsOf(s.sections, depth + 1),
      });
    }
    return out;
  };
  const rootRule = await validateRule(tdb, root.filing_rule);
  if (rootRule) rules++;
  const rootPlanned = await validatePlanned(tdb, root.planned_documents);
  bump(rootPlanned.length);
  const structure: TemplateStructure = {
    filing_rule: rootRule,
    planned_documents: rootPlanned,
    sections: await sectionsOf(root.sections, 2),
  };
  if (rules > MAX_RULES_PER_TREE) {
    throw new BinderValidationError("rule_cap_reached", `A template can hold at most ${MAX_RULES_PER_TREE} filing rules.`);
  }
  return { structure, rules, nodes };
}

function normaliseLabel(raw: unknown): string {
  const label = typeof raw === "string" ? raw.trim() : "";
  if (!label || label.length > MAX_TEMPLATE_LABEL) {
    throw new BinderValidationError("invalid_label", `A template label of 1–${MAX_TEMPLATE_LABEL} characters is required.`);
  }
  return label;
}

/** API name: lower-case letters, digits and underscores; derived from the label when absent. */
function normaliseName(raw: unknown, label: string): string {
  const base = typeof raw === "string" && raw.trim() ? raw.trim() : label;
  const name = base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  if (!name) throw new BinderValidationError("invalid_name", "A template name is required.");
  return name;
}

async function validateTemplateDefaults(tdb: TenantDb, body: Record<string, unknown>) {
  const id = async (k: string, table: string) => {
    const v = body[k];
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0 || !(await tdb.get(`SELECT id FROM ${table} WHERE id = ?`, [n]))) {
      throw new BinderValidationError(`invalid_${k}`, `That ${k.replace("_id", "").replace("_", " ")} does not exist.`);
    }
    return n;
  };
  return {
    brand_id: await id("brand_id", "brands"),
    molecule_id: await id("molecule_id", "molecules"),
    therapy_area_id: await id("therapy_area_id", "therapy_areas"),
    target_country: normaliseCountryCode(body.target_country),
  };
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function listTemplates(tdb: TenantDb, opts: { activeOnly?: boolean } = {}): Promise<Array<Omit<BinderTemplateRow, "structure_json"> & { section_count: number; rule_count: number; planned_count: number }>> {
  const rows = await tdb.all<BinderTemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM binder_templates ${opts.activeOnly ? "WHERE status = 'active'" : ""} ORDER BY label, id`,
  );
  return rows.map(({ structure_json, ...r }) => {
    let sections = 0; let rules = structure_json?.filing_rule ? 1 : 0; let planned = structure_json?.planned_documents?.length ?? 0;
    const walk = (list: TemplateSection[] | undefined) => {
      for (const s of list ?? []) {
        sections++; if (s.filing_rule) rules++; planned += s.planned_documents?.length ?? 0;
        walk(s.sections);
      }
    };
    walk(structure_json?.sections);
    return { ...r, section_count: sections, rule_count: rules, planned_count: planned };
  });
}

export async function getTemplate(tdb: TenantDb, id: number): Promise<BinderTemplateRow | null> {
  return (await tdb.get<BinderTemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM binder_templates WHERE id = ?`, [id])) ?? null;
}

async function assertNameFree(tdb: TenantDb, name: string, exceptId: number | null): Promise<void> {
  const clash = await tdb.get<{ id: number }>("SELECT id FROM binder_templates WHERE name = ?", [name]);
  if (clash && clash.id !== exceptId) {
    throw new BinderValidationError("template_name_taken", "A template with that name already exists.");
  }
}

function templateAudit(rawDb: Db, actor: BinderAuditActor, action: string, id: number, before?: unknown, after?: unknown) {
  return writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action, targetType: "binder_template", targetId: id, before, after,
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
}

export async function createTemplate(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, body: Record<string, unknown>,
): Promise<BinderTemplateRow> {
  const label = normaliseLabel(body.label);
  const name = normaliseName(body.name, label);
  await assertNameFree(tdb, name, null);
  const status = body.status === "disabled" ? "disabled" : "active";
  const { structure } = await validateStructure(tdb, body.structure ?? { sections: [] });
  const d = await validateTemplateDefaults(tdb, body);
  const res = await tdb.run(
    `INSERT INTO binder_templates (label, name, status, structure_json, brand_id, molecule_id, therapy_area_id, target_country, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [label, name, status, JSON.stringify(structure), d.brand_id, d.molecule_id, d.therapy_area_id, d.target_country, actor.actorId],
  );
  const row = (await getTemplate(tdb, Number(res.lastInsertRowid)))!;
  await templateAudit(rawDb, actor, "binder_template.create", row.id, undefined, { label, name, status });
  return row;
}

export async function updateTemplate(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, id: number, body: Record<string, unknown>,
): Promise<BinderTemplateRow> {
  const before = await getTemplate(tdb, id);
  if (!before) throw new BinderValidationError("template_not_found", "That template does not exist.");
  const label = body.label === undefined ? before.label : normaliseLabel(body.label);
  const name = body.name === undefined ? before.name : normaliseName(body.name, label);
  await assertNameFree(tdb, name, id);
  const status = body.status === undefined ? before.status : body.status === "disabled" ? "disabled" : body.status === "active" ? "active" : null;
  if (!status) throw new BinderValidationError("invalid_status", "Status must be active or disabled.");
  const structure = body.structure === undefined ? before.structure_json : (await validateStructure(tdb, body.structure)).structure;
  const defaultsBody: Record<string, unknown> = {
    brand_id: "brand_id" in body ? body.brand_id : before.brand_id,
    molecule_id: "molecule_id" in body ? body.molecule_id : before.molecule_id,
    therapy_area_id: "therapy_area_id" in body ? body.therapy_area_id : before.therapy_area_id,
    target_country: "target_country" in body ? body.target_country : before.target_country,
  };
  const d = await validateTemplateDefaults(tdb, defaultsBody);
  await tdb.run(
    `UPDATE binder_templates
        SET label = ?, name = ?, status = ?, structure_json = ?, brand_id = ?, molecule_id = ?, therapy_area_id = ?,
            target_country = ?, updated_by = ?, updated_at = now()
      WHERE id = ?`,
    [label, name, status, JSON.stringify(structure), d.brand_id, d.molecule_id, d.therapy_area_id, d.target_country, actor.actorId, id],
  );
  const row = (await getTemplate(tdb, id))!;
  await templateAudit(rawDb, actor, "binder_template.update", id,
    { label: before.label, name: before.name, status: before.status },
    { label: row.label, name: row.name, status: row.status, structure_changed: body.structure !== undefined });
  return row;
}

/** Save As: a new, independent template with the same structure and defaults. */
export async function copyTemplate(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, id: number, body: Record<string, unknown>,
): Promise<BinderTemplateRow> {
  const src = await getTemplate(tdb, id);
  if (!src) throw new BinderValidationError("template_not_found", "That template does not exist.");
  const row = await createTemplate(tdb, rawDb, actor, {
    label: body.label ?? `Copy of ${src.label}`.slice(0, MAX_TEMPLATE_LABEL),
    name: body.name,
    status: src.status,
    structure: src.structure_json,
    brand_id: src.brand_id, molecule_id: src.molecule_id, therapy_area_id: src.therapy_area_id, target_country: src.target_country,
  });
  await templateAudit(rawDb, actor, "binder_template.copy", row.id, undefined, { copied_from: id });
  return row;
}

export async function deleteTemplate(tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, id: number): Promise<void> {
  const before = await getTemplate(tdb, id);
  if (!before) throw new BinderValidationError("template_not_found", "That template does not exist.");
  await tdb.run("DELETE FROM binder_templates WHERE id = ?", [id]);
  await templateAudit(rawDb, actor, "binder_template.delete", id, { label: before.label, name: before.name, structure: before.structure_json });
}

// ---------------------------------------------------------------------------
// Create a binder from a template
// ---------------------------------------------------------------------------

export async function createBinderFromTemplate(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor & { actorId: number },
  opts: {
    templateId: number; name: string; parentBinderId: number | null;
    /** Migration 112 — who may see the new binder (default tenant). */
    visibilityScope?: unknown;
    /** Overrides the template's brand (a division-only binder needs one). */
    brandId?: unknown;
  },
): Promise<{ binder: BinderRow; sections: number; rules: number; planned: number }> {
  const tpl = await getTemplate(tdb, opts.templateId);
  if (!tpl) throw new BinderValidationError("template_not_found", "That template does not exist.");
  if (tpl.status !== "active") throw new BinderValidationError("template_disabled", "That template is disabled.");
  // Re-validate: reference data may have changed since the template was saved.
  const { structure } = await validateStructure(tdb, tpl.structure_json);
  const root = await createBinder(tdb, {
    name: opts.name,
    parentBinderId: opts.parentBinderId,
    createdBy: actor.actorId,
    defaults: {
      brandId: (opts.brandId as number | null | undefined) ?? tpl.brand_id,
      moleculeId: tpl.molecule_id, therapyAreaId: tpl.therapy_area_id, targetCountry: tpl.target_country,
    },
    visibilityScope: opts.visibilityScope,
  });
  let sections = 0; let rules = 0; let planned = 0;
  const apply = async (binderId: number, node: { filing_rule: TemplateRule | null; planned_documents: TemplatePlanned[] }) => {
    if (node.filing_rule) {
      await setFilingRule(tdb, rawDb, actor, binderId, {
        allow_auto_filing: node.filing_rule.allow_auto_filing,
        document_type_id: node.filing_rule.document_type_id,
        criteria: node.filing_rule.criteria,
        propagate_to_subsections: node.filing_rule.propagate_to_subsections,
      });
      rules++;
    }
    let pos = 0;
    for (const p of node.planned_documents) {
      await tdb.run(
        `INSERT INTO binder_planned_documents (binder_id, title, object_type_id, document_type_id, position, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [binderId, p.title, p.object_type_id, p.document_type_id, ++pos, actor.actorId],
      );
      planned++;
    }
  };
  await apply(root.id, structure);
  const build = async (parentId: number, list: TemplateSection[]) => {
    for (const s of list) {
      const b = await createBinder(tdb, { name: s.name, parentBinderId: parentId, createdBy: actor.actorId, sectionNumber: s.section_number });
      sections++;
      await apply(b.id, s);
      await build(b.id, s.sections);
    }
  };
  await build(root.id, structure.sections);
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.create_from_template", targetType: "document_binders", targetId: root.id,
    after: {
      message: `Binder created from template "${tpl.label}"`,
      template_id: tpl.id, template_label: tpl.label, sections, filing_rules: rules, planned_documents: planned,
    },
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return { binder: (await getBinder(tdb, root.id))!, sections, rules, planned };
}

// ---------------------------------------------------------------------------
// Planned document slots
// ---------------------------------------------------------------------------

export interface PlannedRow {
  id: number;
  binder_id: number;
  title: string;
  object_type_id: number | null;
  document_type_id: number | null;
  position: number;
  resulting_document_id: number | null;
}

export async function getPlanned(tdb: TenantDb, id: number): Promise<PlannedRow | null> {
  return (await tdb.get<PlannedRow>(
    "SELECT id, binder_id, title, object_type_id, document_type_id, position, resulting_document_id FROM binder_planned_documents WHERE id = ?",
    [id],
  )) ?? null;
}

export async function createPlanned(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor & { actorId: number }, binderId: number, body: Record<string, unknown>,
): Promise<PlannedRow> {
  if (!(await getBinder(tdb, binderId))) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  await assertBinderUnlocked(tdb, binderId);
  const [p] = await validatePlanned(tdb, [body]);
  const pos = Number((await tdb.get<{ n: number | null }>(
    "SELECT MAX(position) AS n FROM binder_planned_documents WHERE binder_id = ?", [binderId],
  ))?.n ?? 0) + 1;
  const res = await tdb.run(
    `INSERT INTO binder_planned_documents (binder_id, title, object_type_id, document_type_id, position, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [binderId, p!.title, p!.object_type_id, p!.document_type_id, pos, actor.actorId],
  );
  const row = (await getPlanned(tdb, Number(res.lastInsertRowid)))!;
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.planned.create", targetType: "document_binders", targetId: binderId,
    after: { planned_id: row.id, title: row.title }, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return row;
}

export async function deletePlanned(tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, id: number): Promise<void> {
  const slot = await getPlanned(tdb, id);
  if (!slot) throw new BinderValidationError("planned_not_found", "That planned document does not exist.");
  await assertBinderUnlocked(tdb, slot.binder_id);
  if (slot.resulting_document_id !== null) {
    throw new BinderValidationError("planned_filled", "This slot has been filled; remove the document from the binder instead.");
  }
  await tdb.run("DELETE FROM binder_planned_documents WHERE id = ?", [id]);
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.planned.delete", targetType: "document_binders", targetId: slot.binder_id,
    before: { planned_id: id, title: slot.title }, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
}

/**
 * Fill a planned slot with a newly created document: file it as a MANUAL
 * member (canRead-gated, lock-checked by addDocumentToBinder) and record the
 * link. A slot is filled once.
 */
export async function fillPlanned(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor & { actorId: number },
  opts: { plannedId: number; documentId: number; userRoleIds: number[] },
): Promise<PlannedRow> {
  const slot = await getPlanned(tdb, opts.plannedId);
  if (!slot) throw new BinderValidationError("planned_not_found", "That planned document does not exist.");
  if (slot.resulting_document_id !== null) throw new BinderValidationError("planned_filled", "This slot has already been filled.");
  const created = await addDocumentToBinder(tdb, {
    binderId: slot.binder_id, documentId: opts.documentId, addedBy: actor.actorId, userRoleIds: opts.userRoleIds,
  });
  await tdb.run(
    "UPDATE binder_planned_documents SET resulting_document_id = ?, filled_by = ?, filled_at = now() WHERE id = ? AND resulting_document_id IS NULL",
    [opts.documentId, actor.actorId, opts.plannedId],
  );
  if (created) {
    await auditBinderMembership(rawDb, actor, {
      action: "document.binder.add_document", binderId: slot.binder_id, documentId: opts.documentId,
      after: { planned_id: slot.id, planned_title: slot.title },
    });
    await notifyBinderMembershipChange(rawDb, actor.tenantId, {
      change: "filed", documentId: opts.documentId, actorId: actor.actorId, binderId: slot.binder_id,
    });
  }
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.planned.fill", targetType: "document_binders", targetId: slot.binder_id,
    after: { planned_id: slot.id, document_id: opts.documentId }, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return (await getPlanned(tdb, opts.plannedId))!;
}
