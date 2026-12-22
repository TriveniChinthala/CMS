// Section B/D — a document's design instance: the Fabric.js canvas state a
// user is editing in the Section D template editor, one per document.
import type { TenantDb } from "../db/pg/tenantDb.js";

export interface DesignInstanceRow {
  id: number;
  tenant_id: number;
  document_id: number;
  template_id: number;
  canvas_data: unknown[];
  status: "draft" | "submitted";
  version: number;
  mlr_check_results: Record<string, unknown>;
  last_saved_by: number | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, tenant_id, document_id, template_id, canvas_data, status, version,
  mlr_check_results, last_saved_by, created_at, updated_at`;

export async function getDesignInstance(tdb: TenantDb, documentId: number): Promise<DesignInstanceRow | undefined> {
  return tdb.get<DesignInstanceRow>(`SELECT ${COLUMNS} FROM design_instances WHERE document_id = ?`, [documentId]);
}

export async function createDesignInstance(
  tdb: TenantDb,
  args: { documentId: number; templateId: number; savedBy: number },
): Promise<DesignInstanceRow> {
  return (await tdb.get<DesignInstanceRow>(
    `INSERT INTO design_instances (document_id, template_id, last_saved_by)
     VALUES (?, ?, ?)
     RETURNING ${COLUMNS}`,
    [args.documentId, args.templateId, args.savedBy],
  )) as DesignInstanceRow;
}

export async function saveDesignInstance(
  tdb: TenantDb,
  documentId: number,
  args: { canvasData: unknown[]; savedBy: number },
): Promise<DesignInstanceRow | undefined> {
  return tdb.get<DesignInstanceRow>(
    `UPDATE design_instances SET
       canvas_data = ?, last_saved_by = ?, version = version + 1, updated_at = now()
     WHERE document_id = ?
     RETURNING ${COLUMNS}`,
    [JSON.stringify(args.canvasData), args.savedBy, documentId],
  );
}

export async function setDesignInstanceMlrResults(
  tdb: TenantDb,
  documentId: number,
  mlrCheckResults: Record<string, unknown>,
): Promise<DesignInstanceRow | undefined> {
  return tdb.get<DesignInstanceRow>(
    `UPDATE design_instances SET mlr_check_results = ?, updated_at = now() WHERE document_id = ? RETURNING ${COLUMNS}`,
    [JSON.stringify(mlrCheckResults), documentId],
  );
}

export async function submitDesignInstance(tdb: TenantDb, documentId: number): Promise<DesignInstanceRow | undefined> {
  return tdb.get<DesignInstanceRow>(
    `UPDATE design_instances SET status = 'submitted', updated_at = now() WHERE document_id = ? RETURNING ${COLUMNS}`,
    [documentId],
  );
}
