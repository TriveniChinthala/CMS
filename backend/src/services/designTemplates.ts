// Section B — design template CRUD. design_template_zones has no tenant_id
// of its own (see migration 037's header comment), so every zone read/write
// here goes through a template row that was already fetched/verified via a
// tenant-scoped query — never a bare `WHERE template_id = ?` against the raw
// db.
import type { TenantDb } from "../db/pg/tenantDb.js";

export interface DesignTemplateRow {
  id: number;
  tenant_id: number;
  name: string;
  subtype_code: string;
  page_width_mm: number;
  page_height_mm: number;
  page_count: number;
  orientation: "portrait" | "landscape";
  template_data: Record<string, unknown>;
  brand_id: number | null;
  is_standard: number;
  thumbnail_path: string | null;
  is_active: number;
  created_by: number | null;
  version: number;
  created_at: string;
}

export interface DesignTemplateZoneRow {
  id: number;
  template_id: number;
  zone_name: string;
  zone_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  is_editable: number;
  is_required: number;
  constraints: Record<string, unknown>;
  default_content: Record<string, unknown> | null;
  help_text: string | null;
  mlr_checks: number[];
  sort_order: number;
}

const TEMPLATE_COLUMNS = `id, tenant_id, name, subtype_code, page_width_mm, page_height_mm,
  page_count, orientation, template_data, brand_id, is_standard, thumbnail_path,
  is_active, created_by, version, created_at`;

export async function listDesignTemplates(
  tdb: TenantDb,
  filter: { subtypeCode?: string; brandId?: number } = {},
): Promise<DesignTemplateRow[]> {
  const where: string[] = ["is_active = 1"];
  const params: unknown[] = [];
  if (filter.subtypeCode) { where.push("subtype_code = ?"); params.push(filter.subtypeCode); }
  if (filter.brandId != null) { where.push("(brand_id = ? OR brand_id IS NULL)"); params.push(filter.brandId); }
  return tdb.all<DesignTemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS} FROM design_templates WHERE ${where.join(" AND ")} ORDER BY subtype_code, name`,
    params,
  );
}

export async function getDesignTemplate(tdb: TenantDb, id: number): Promise<DesignTemplateRow | undefined> {
  return tdb.get<DesignTemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM design_templates WHERE id = ?`, [id]);
}

export async function getDesignTemplateZones(tdb: TenantDb, templateId: number): Promise<DesignTemplateZoneRow[]> {
  // Ownership check first — design_template_zones has no tenant_id column,
  // so nothing here is auto-scoped by tenantDb.
  const template = await getDesignTemplate(tdb, templateId);
  if (!template) return [];
  return tdb.raw.all<DesignTemplateZoneRow>(
    `SELECT id, template_id, zone_name, zone_type, page_number, x, y, width, height,
            is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order
       FROM design_template_zones WHERE template_id = ? ORDER BY page_number, sort_order`,
    [templateId],
  );
}

export async function getDesignTemplateWithZones(
  tdb: TenantDb,
  id: number,
): Promise<{ template: DesignTemplateRow; zones: DesignTemplateZoneRow[] } | undefined> {
  const template = await getDesignTemplate(tdb, id);
  if (!template) return undefined;
  const zones = await getDesignTemplateZones(tdb, id);
  return { template, zones };
}

export async function createDesignTemplate(
  tdb: TenantDb,
  args: {
    name: string; subtypeCode: string; pageWidthMm: number; pageHeightMm: number;
    pageCount: number; orientation: "portrait" | "landscape"; brandId: number | null; createdBy: number;
  },
): Promise<DesignTemplateRow> {
  return (await tdb.get<DesignTemplateRow>(
    `INSERT INTO design_templates
       (name, subtype_code, page_width_mm, page_height_mm, page_count, orientation, brand_id, created_by, is_standard)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
     RETURNING ${TEMPLATE_COLUMNS}`,
    [args.name, args.subtypeCode, args.pageWidthMm, args.pageHeightMm, args.pageCount, args.orientation, args.brandId, args.createdBy],
  )) as DesignTemplateRow;
}

export async function updateDesignTemplate(
  tdb: TenantDb,
  id: number,
  patch: { name?: string; templateData?: Record<string, unknown>; isActive?: boolean },
): Promise<DesignTemplateRow | undefined> {
  return tdb.get<DesignTemplateRow>(
    `UPDATE design_templates SET
       name = COALESCE(?, name),
       template_data = COALESCE(?, template_data),
       is_active = COALESCE(?, is_active),
       version = version + 1
     WHERE id = ?
     RETURNING ${TEMPLATE_COLUMNS}`,
    [
      patch.name ?? null,
      patch.templateData ? JSON.stringify(patch.templateData) : null,
      patch.isActive == null ? null : (patch.isActive ? 1 : 0),
      id,
    ],
  );
}

// Replaces a template's entire zone list in one call — how the visual zone
// editor (pages/admin/TemplateZoneEditor.tsx) saves: it always sends the
// full, current set of zones for the template rather than incremental
// add/move/delete calls. Sequential delete + re-insert, not wrapped in an
// explicit transaction: tdb.raw may be the shared pool (each .run() call
// gets its own connection from it) rather than a single reserved client, so
// a manual BEGIN/COMMIT here would not actually span both statements. A
// crash between the two would leave the template's zones empty until the
// next save — an acceptable, narrow risk for an admin-only, easily-retried
// action, not one worth threading a dedicated connection through this
// service for.
export interface ZoneInput {
  zoneName: string;
  zoneType: string;
  pageNumber: number;
  x: number; y: number; width: number; height: number;
  isEditable: boolean;
  isRequired: boolean;
  constraints: Record<string, unknown>;
  defaultContent: Record<string, unknown> | null;
  helpText: string | null;
  mlrChecks: number[];
  sortOrder: number;
}

export async function replaceDesignTemplateZones(
  tdb: TenantDb,
  templateId: number,
  zones: ZoneInput[],
): Promise<DesignTemplateZoneRow[]> {
  const template = await getDesignTemplate(tdb, templateId);
  if (!template) throw new Error(`design template ${templateId} not found`);

  await tdb.raw.run("DELETE FROM design_template_zones WHERE template_id = ?", [templateId]);
  for (const z of zones) {
    await tdb.raw.run(
      `INSERT INTO design_template_zones
         (template_id, zone_name, zone_type, page_number, x, y, width, height,
          is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        templateId, z.zoneName, z.zoneType, z.pageNumber, z.x, z.y, z.width, z.height,
        z.isEditable ? 1 : 0, z.isRequired ? 1 : 0, JSON.stringify(z.constraints),
        z.defaultContent ? JSON.stringify(z.defaultContent) : null, z.helpText, JSON.stringify(z.mlrChecks), z.sortOrder,
      ],
    );
  }
  return getDesignTemplateZones(tdb, templateId);
}

// Copies a standard template (and its zones) into a new brand-specific
// template a designer can then customize independently.
export async function duplicateDesignTemplate(
  tdb: TenantDb,
  id: number,
  args: { brandId: number; name: string; createdBy: number },
): Promise<{ template: DesignTemplateRow; zones: DesignTemplateZoneRow[] } | undefined> {
  const source = await getDesignTemplateWithZones(tdb, id);
  if (!source) return undefined;

  const copy = await createDesignTemplate(tdb, {
    name: args.name,
    subtypeCode: source.template.subtype_code,
    pageWidthMm: source.template.page_width_mm,
    pageHeightMm: source.template.page_height_mm,
    pageCount: source.template.page_count,
    orientation: source.template.orientation,
    brandId: args.brandId,
    createdBy: args.createdBy,
  });

  for (const z of source.zones) {
    await tdb.raw.run(
      `INSERT INTO design_template_zones
         (template_id, zone_name, zone_type, page_number, x, y, width, height,
          is_editable, is_required, constraints, default_content, help_text, mlr_checks, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        copy.id, z.zone_name, z.zone_type, z.page_number, z.x, z.y, z.width, z.height,
        z.is_editable, z.is_required, JSON.stringify(z.constraints), z.default_content ? JSON.stringify(z.default_content) : null,
        z.help_text, JSON.stringify(z.mlr_checks), z.sort_order,
      ],
    );
  }

  const zones = await getDesignTemplateZones(tdb, copy.id);
  return { template: copy, zones };
}
