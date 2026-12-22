/**
 * Solution Template — export/import a tenant's configuration as portable JSON
 * so one tenant can stand up another.
 *
 * Structure (always exported):
 *   roles, object types + fields, document types, workflows (lifecycles /
 *   stages / transitions / permissions), approval-code templates, e-sign
 *   meanings, document states, languages, methods of delivery, email templates
 *
 * Catalog data (optional, include_data=true):
 *   organizations, divisions + brand links, therapy areas, molecules, brands,
 *   SKUs, indications, countries, regulators, PI library, claims library
 *
 * NEVER exported: users, documents, versions, assets, annotations, issued
 * approval codes, e-signatures, audit logs, SSO/S3/email secrets, sessions.
 *
 * Numeric ids are remapped on import. Rows that already exist in the target
 * (same natural key) are reused rather than duplicated.
 */
import { type Db, withTransaction } from "../db/pg/index.js";

export const TEMPLATE_VERSION = 1;

type Row = Record<string, unknown>;
export type TemplateTxRunner = <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;

const STRUCTURE_TABLES = [
  "roles",
  "object_types",
  "field_definitions",
  "content_taxonomy",
  "document_states",
  "crm_email_states", // migration 173 — Email Template States, before stages (crm_email_state_id)
  "esignature_meanings",
  "intent_labels",
  "methods_of_delivery",
  "languages",
  "email_templates",
  "lifecycles",
  "stages",
  "transitions",
  "stage_permissions",
  "stage_esignature_meanings",
  "approval_code_templates",
  "role_permissions",
] as const;

/** Dependency order — therapy areas before molecules before brands before SKUs. */
const DATA_TABLES = [
  "countries_in_scope",
  "business_units",
  "therapy_areas",
  "molecules",
  "brands",
  "skus",
  "indications",
  "divisions",
  "division_brands",
  "regulatory_authorities",
  "pi_documents",
  "pi_sections",
  "claims",
  "claim_pi_sections",
  "claim_pairings",
] as const;

export const STRIP_FIELDS = new Set(["id", "tenant_id", "created_at", "updated_at"]);

/** Counters stay at 0 on the target so it issues its own document / code numbers. */
const RESET_FIELDS = new Set(["sequence_counter"]);

/** Binaries and user pointers do not travel with the template. */
const DROP_FIELDS = new Set([
  "file_path",
  "file_name",
  "file_size",
  "updated_by",
  "approved_by",
  "withdrawn_by",
  "created_by",
]);

interface FkSpec {
  table: string;
  /** When the referenced row is missing, null the column instead of skipping the row. */
  optional?: boolean;
}

export const FK_REMAP: Record<string, Record<string, FkSpec>> = {
  field_definitions: {
    object_type_id: { table: "object_types" },
  },
  approval_code_templates: {
    object_type_id: { table: "object_types" },
    triggering_stage_id: { table: "stages", optional: true },
  },
  lifecycles: {
    object_type_id: { table: "object_types" },
  },
  stages: {
    lifecycle_id: { table: "lifecycles" },
    owner_role_id: { table: "roles", optional: true },
    document_state_id: { table: "document_states", optional: true },
    crm_email_state_id: { table: "crm_email_states", optional: true },
  },
  transitions: {
    lifecycle_id: { table: "lifecycles" },
    from_stage_id: { table: "stages" },
    to_stage_id: { table: "stages" },
    required_role_id: { table: "roles", optional: true },
  },
  stage_permissions: {
    stage_id: { table: "stages" },
    role_id: { table: "roles" },
  },
  stage_esignature_meanings: {
    stage_id: { table: "stages" },
    meaning_id: { table: "esignature_meanings" },
  },
  role_permissions: {
    role_id: { table: "roles" },
  },
  therapy_areas: {
    parent_id: { table: "therapy_areas", optional: true },
  },
  molecules: {
    therapy_area_id: { table: "therapy_areas", optional: true },
  },
  brands: {
    molecule_id: { table: "molecules", optional: true },
  },
  skus: {
    brand_id: { table: "brands" },
    molecule_id: { table: "molecules", optional: true },
    therapy_area_id: { table: "therapy_areas", optional: true },
  },
  indications: {
    molecule_id: { table: "molecules" },
  },
  divisions: {
    business_unit_id: { table: "business_units", optional: true },
  },
  division_brands: {
    division_id: { table: "divisions" },
    brand_id: { table: "brands" },
  },
  pi_documents: {
    brand_id: { table: "brands", optional: true },
    supersedes_pi_id: { table: "pi_documents", optional: true },
  },
  pi_sections: {
    pi_document_id: { table: "pi_documents" },
  },
  claims: {
    brand_id: { table: "brands", optional: true },
    molecule_id: { table: "molecules", optional: true },
    superseded_by_claim_id: { table: "claims", optional: true },
  },
  claim_pi_sections: {
    claim_id: { table: "claims" },
    pi_section_id: { table: "pi_sections" },
  },
  claim_pairings: {
    efficacy_claim_id: { table: "claims" },
    safety_claim_id: { table: "claims" },
  },
};

const JSON_FK_ARRAYS: Record<string, Record<string, string>> = {
  molecules: { parent_molecule_ids: "molecules" },
};

function isSelfFk(table: string, col: string): boolean {
  return FK_REMAP[table]?.[col]?.table === table || JSON_FK_ARRAYS[table]?.[col] === table;
}

function tableHasSelfFk(table: string): boolean {
  return Object.keys(FK_REMAP[table] ?? {}).some((col) => isSelfFk(table, col))
    || Object.keys(JSON_FK_ARRAYS[table] ?? {}).some((col) => JSON_FK_ARRAYS[table][col] === table);
}

export const NATURAL_KEY: Record<string, readonly string[]> = {
  object_types: ["slug"],
  field_definitions: ["object_type_id", "slug"],
  roles: ["slug"],
  approval_code_templates: ["object_type_id", "name"],
  lifecycles: ["object_type_id", "slug"],
  stages: ["lifecycle_id", "slug"],
  transitions: ["lifecycle_id", "from_stage_id", "to_stage_id", "action_label"],
  stage_permissions: ["stage_id", "role_id", "action"],
  content_taxonomy: ["type_code"],
  document_states: ["slug"],
  crm_email_states: ["slug"],
  esignature_meanings: ["slug"],
  stage_esignature_meanings: ["stage_id", "meaning_id"],
  intent_labels: ["intent_key"],
  methods_of_delivery: ["slug"],
  languages: ["slug"],
  email_templates: ["event_type"],
  role_permissions: ["role_id", "permission_key"],
  countries_in_scope: ["country_code"],
  business_units: ["slug"],
  divisions: ["slug"],
  division_brands: ["division_id", "brand_id"],
  therapy_areas: ["name"],
  molecules: ["inn_name"],
  brands: ["name"],
  skus: ["brand_id", "code"],
  indications: ["molecule_id", "code"],
  regulatory_authorities: ["country_code", "name"],
  pi_documents: ["brand_id", "country_code", "version"],
  pi_sections: ["pi_document_id", "section_name"],
  claims: ["claim_text"],
  claim_pi_sections: ["claim_id", "pi_section_id"],
  claim_pairings: ["efficacy_claim_id", "safety_claim_id"],
};

const IMPORT_ORDER = [...STRUCTURE_TABLES, ...DATA_TABLES] as const;

function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchAll(db: Db, table: string, tenantId: number): Promise<Row[]> {
  return (await db.all(
    `SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY id`,
    [tenantId],
  )) as Row[];
}

function stripAndKeepId(rows: Row[]): { _old_id: number; row: Row }[] {
  return rows.map((r) => {
    const out: Row = {};
    for (const [k, v] of Object.entries(r)) {
      if (STRIP_FIELDS.has(k) || DROP_FIELDS.has(k)) continue;
      out[k] = v;
    }
    return { _old_id: Number(r.id), row: out };
  });
}

export interface SolutionTemplate {
  template_version: number;
  exported_at: string;
  source_tenant_slug: string;
  include_data: boolean;
  structure: Record<string, { _old_id: number; row: Row }[]>;
  data?: Record<string, { _old_id: number; row: Row }[]>;
}

export async function exportSolutionTemplate(
  db: Db,
  tenantId: number,
  tenantSlug: string,
  includeData: boolean,
): Promise<SolutionTemplate> {
  const structure: Record<string, { _old_id: number; row: Row }[]> = {};
  for (const t of STRUCTURE_TABLES) {
    structure[t] = stripAndKeepId(await fetchAll(db, t, tenantId));
  }
  const out: SolutionTemplate = {
    template_version: TEMPLATE_VERSION,
    exported_at: new Date().toISOString(),
    source_tenant_slug: tenantSlug,
    include_data: includeData,
    structure,
  };
  if (includeData) {
    const data: Record<string, { _old_id: number; row: Row }[]> = {};
    for (const t of DATA_TABLES) {
      data[t] = stripAndKeepId(await fetchAll(db, t, tenantId));
    }
    out.data = data;
  }
  return out;
}

export interface ImportResult {
  inserted: Record<string, number>;
  reused: Record<string, number>;
  skipped: Record<string, number>;
  total: number;
}

export async function importSolutionTemplate(
  _db: Db,
  targetTenantId: number,
  template: SolutionTemplate,
  opts: { actorId?: number | null; runTx?: TemplateTxRunner } = {},
): Promise<ImportResult> {
  if (template.template_version !== TEMPLATE_VERSION) {
    throw new Error(
      `template_version ${template.template_version} not supported (expected ${TEMPLATE_VERSION})`,
    );
  }
  const runTx = opts.runTx ?? withTransaction;
  const actorId = opts.actorId ?? null;

  const inserted: Record<string, number> = {};
  const reused: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const idMap: Record<string, Map<number, number>> = {};

  await runTx(async (tx) => {
    for (const table of IMPORT_ORDER) {
      inserted[table] = 0;
      reused[table] = 0;
      skipped[table] = 0;
      idMap[table] = new Map<number, number>();

      const src =
        (template.structure[table] as { _old_id: number; row: Row }[] | undefined) ??
        (template.data?.[table] as { _old_id: number; row: Row }[] | undefined) ??
        [];
      if (src.length === 0) continue;

      if (table === "claims" && actorId == null) {
        skipped[table] = src.length;
        continue;
      }

      for (const item of src) {
        const remapped = prepareRow(table, item.row, idMap, targetTenantId, actorId, true);
        if (!remapped) {
          skipped[table]++;
          continue;
        }
        const result = await upsertRow(tx, table, remapped, targetTenantId);
        if (result == null) {
          skipped[table]++;
          continue;
        }
        idMap[table].set(item._old_id, result.id);
        if (result.reused) reused[table]++;
        else inserted[table]++;
      }
    }

    for (const table of IMPORT_ORDER) {
      if (!tableHasSelfFk(table)) continue;
      const src =
        (template.structure[table] as { _old_id: number; row: Row }[] | undefined) ??
        (template.data?.[table] as { _old_id: number; row: Row }[] | undefined) ??
        [];
      for (const item of src) {
        const newId = idMap[table]?.get(item._old_id);
        if (newId == null) continue;
        const patch = selfFkPatch(table, item.row, idMap);
        if (Object.keys(patch).length === 0) continue;
        const sets = Object.keys(patch).map((c) => `${c} = ?`).join(", ");
        await tx.run(
          `UPDATE ${table} SET ${sets} WHERE tenant_id = ? AND id = ?`,
          [...Object.values(patch), targetTenantId, newId],
        );
      }
    }
  });

  const total = Object.values(inserted).reduce((a, b) => a + b, 0);
  return { inserted, reused, skipped, total };
}

function prepareRow(
  table: string,
  row: Row,
  idMap: Record<string, Map<number, number>>,
  targetTenantId: number,
  actorId: number | null,
  skipSelf: boolean,
): Row | null {
  const remapped: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (STRIP_FIELDS.has(k) || DROP_FIELDS.has(k)) continue;
    remapped[k] = RESET_FIELDS.has(k) ? 0 : v;
  }
  remapped.tenant_id = targetTenantId;
  if (table === "claims" && actorId != null) remapped.created_by = actorId;
  // A CRM Email workflow arrives INACTIVE: only one may be active per tenant, and activating it
  // re-runs the runnability checks (staffed roles, single forward line) against THIS tenant.
  if (table === "lifecycles" && remapped.applies_to === "crm_email") remapped.is_active = 0;

  for (const [col, fk] of Object.entries(FK_REMAP[table] ?? {})) {
    if (skipSelf && isSelfFk(table, col)) {
      remapped[col] = null;
      continue;
    }
    const oldFk = remapped[col];
    if (oldFk == null) continue;
    const newFk = idMap[fk.table]?.get(Number(oldFk));
    if (newFk == null) {
      if (fk.optional) {
        remapped[col] = null;
        continue;
      }
      return null;
    }
    remapped[col] = newFk;
  }

  for (const [col, refTable] of Object.entries(JSON_FK_ARRAYS[table] ?? {})) {
    if (skipSelf && refTable === table) {
      remapped[col] = JSON.stringify([]);
      continue;
    }
    const mapped = parseJsonArray(row[col])
      .map((v) => idMap[refTable]?.get(Number(v)))
      .filter((n): n is number => n != null);
    remapped[col] = JSON.stringify(mapped);
  }

  return remapped;
}

function selfFkPatch(
  table: string,
  original: Row,
  idMap: Record<string, Map<number, number>>,
): Row {
  const patch: Row = {};
  for (const [col, fk] of Object.entries(FK_REMAP[table] ?? {})) {
    if (fk.table !== table) continue;
    const oldFk = original[col];
    if (oldFk == null) continue;
    patch[col] = idMap[table]?.get(Number(oldFk)) ?? null;
  }
  for (const [col, refTable] of Object.entries(JSON_FK_ARRAYS[table] ?? {})) {
    if (refTable !== table) continue;
    const mapped = parseJsonArray(original[col])
      .map((v) => idMap[table]?.get(Number(v)))
      .filter((n): n is number => n != null);
    patch[col] = JSON.stringify(mapped);
  }
  return patch;
}

async function upsertRow(
  tx: Db,
  table: string,
  remapped: Row,
  tenantId: number,
): Promise<{ id: number; reused: boolean } | null> {
  const natural = NATURAL_KEY[table];
  if (natural) {
    const where = natural.map((c) => `${c} IS NOT DISTINCT FROM ?`).join(" AND ");
    const existing = (await tx.get(
      `SELECT id FROM ${table} WHERE tenant_id = ? AND ${where}`,
      [tenantId, ...natural.map((c) => remapped[c] ?? null)],
    )) as { id: number } | undefined;
    if (existing) return { id: Number(existing.id), reused: true };
  }
  const cols = Object.keys(remapped).filter((c) => remapped[c] !== undefined);
  const result = await tx.run(
    `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    cols.map((c) => remapped[c]),
  );
  const id = Number(result.lastInsertRowid);
  return id > 0 ? { id, reused: false } : null;
}
