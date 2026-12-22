import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { formatDocumentNumber, getContentTypeScopeForUser } from "../services/document.js";
// Roadmap #23 — resolvePickerOptions is the SINGLE server-side option resolver
// every consumer goes through (the create wizard, the detail page's
// value->label display, list columns, and the CSV-manifest bulk upload); it
// lives in services/fieldPickerOptions.ts so a service can call it too.
import { resolvePickerOptions } from "../services/fieldPickerOptions.js";
import { fieldTypeAllowed, isProductsEnabledFor } from "../services/productsFeature";

// ---------------------------------------------------------------------------
// Runtime (non-admin) reads about ObjectTypes — used by the document Create
// wizard and detail page to render dynamic forms. Admin CRUD remains under
// /api/admin/object-types.
// ---------------------------------------------------------------------------

const router: IRouter = Router();
router.use(requireUser);

interface ObjectTypeRow {
  id: number; name: string; slug: string; id_prefix: string;
  icon: string | null; description: string | null;
  content_type_flag?: string | null;
}

interface FieldRow {
  id: number; object_type_id: number; name: string; slug: string;
  field_type: string; required: number; order_index: number; config_json: string;
}

function safeJson<T>(s: string | null | undefined, fb: T): T {
  try { return JSON.parse(s ?? "null") ?? fb; } catch { return fb; }
}

// resolvePickerOptions (and its PickerOption shape) now live in
// services/fieldPickerOptions.ts so non-route callers can share them.

// GET /api/object-types/:id/schema — fields in render order + picker options
router.get("/:id/schema", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const ot = await req.tenantDb!.get<ObjectTypeRow>(
    "SELECT id, name, slug, id_prefix, icon, description FROM object_types WHERE id = ?",
    [id],
  );
  if (!ot) { res.status(404).json({ error: "not_found" }); return; }

  // A Product field (migration 155) exists for the forms only while the tenant's product master is on
  // (services/productsFeature.ts); off, the form is exactly what it was before products.
  const productsOn = await isProductsEnabledFor(req.tenantDb!);
  const rows = (await req.tenantDb!.all<FieldRow>(
    `SELECT id, object_type_id, name, slug, field_type, required, order_index, config_json
       FROM field_definitions
      WHERE object_type_id = ?
      ORDER BY order_index ASC, id ASC`,
    [id],
  )).filter((r) => fieldTypeAllowed(r.field_type, productsOn));

  const fields = await Promise.all(rows.map(async (r) => {
    const config = safeJson<Record<string, unknown>>(r.config_json, {});
    const options = await resolvePickerOptions(req.tenantDb!, r.field_type, config);
    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      field_type: r.field_type,
      required: !!r.required,
      order_index: r.order_index,
      config,
      ...(options !== null ? { options } : {}),
    };
  }));

  res.json({ object_type: ot, fields });
});

// GET /api/object-types/:id/lifecycles — active workflows for this OT.
// Powers the creation-wizard workflow picker (shown only when >1 exists).
// Ordered by version ascending so the original workflow (V1) is the default.
router.get("/:id/lifecycles", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const rows = await req.tenantDb!.all<{ id: number; name: string; slug: string; version: number }>(
    "SELECT id, name, slug, version FROM lifecycles WHERE object_type_id = ? AND is_active = 1 ORDER BY version ASC, id ASC",
    [id],
  );
  res.json(rows);
});

// GET /api/object-types/:id/creation-preview?lifecycle_id= — read-only peek at what
// creating a document of this type will do: next number in the series (NOT reserved
// — concurrent creates may take it) and the workflow + stages the doc will enter.
// Powers the amber confirmation panel on the Review step.
router.get("/:id/creation-preview", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const ot = await req.tenantDb!.get<{
    id: number; name: string; id_prefix: string; sequence_counter: number;
  }>(
    "SELECT id, name, id_prefix, sequence_counter FROM object_types WHERE id = ?",
    [id],
  );
  if (!ot) { res.status(404).json({ error: "not_found" }); return; }

  // Resolve lifecycle the same way createDocument does: explicit selection
  // (validated) or lowest active version for this OT.
  const rawLc = req.query.lifecycle_id;
  let lifecycle: { id: number; name: string; version: number } | undefined;
  if (rawLc != null && rawLc !== "") {
    const lcId = Number(rawLc);
    if (!Number.isFinite(lcId)) { res.status(400).json({ error: "invalid_lifecycle_id" }); return; }
    lifecycle = await req.tenantDb!.get<{ id: number; name: string; version: number }>(
      "SELECT id, name, version FROM lifecycles WHERE id = ? AND object_type_id = ? AND is_active = 1",
      [lcId, id],
    );
    if (!lifecycle) { res.status(400).json({ error: "invalid_lifecycle_for_object_type" }); return; }
  } else {
    lifecycle = await req.tenantDb!.get<{ id: number; name: string; version: number }>(
      "SELECT id, name, version FROM lifecycles WHERE object_type_id = ? AND is_active = 1 ORDER BY version ASC, id ASC LIMIT 1",
      [id],
    );
  }
  if (!lifecycle) { res.status(409).json({ error: "no_active_workflow" }); return; }

  const stages = await req.tenantDb!.all<{ id: number; name: string }>(
    "SELECT id, name FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC",
    [lifecycle.id],
  );
  if (stages.length === 0) { res.status(409).json({ error: "workflow_has_no_stages" }); return; }

  const year = new Date().getFullYear();
  res.json({
    object_type_id: ot.id,
    object_type_name: ot.name,
    id_prefix: ot.id_prefix,
    number_series: `${ot.id_prefix}-${year}-####`,
    next_document_number: formatDocumentNumber(ot.id_prefix, year, ot.sequence_counter + 1),
    workflow: { id: lifecycle.id, name: lifecycle.name, version: lifecycle.version },
    first_stage_name: stages[0].name,
    stages: stages.map((s) => s.name),
  });
});

// GET /api/object-types — minimal list for the wizard step 1 picker
router.get("/", async (req: Request, res: Response) => {
  // CMS-73 — object types carry their own content-type nature (e.g. the
  // "Non-Promotional Material" type). Never offer one the user's roles are not
  // permitted to work in, otherwise a promotional-only user can start a
  // non-promotional document by choosing the object type instead of the
  // document type. NULL flag = unclassified = always offered.
  const scope = await getContentTypeScopeForUser(req.tenantDb!, req.session.userId!);

  const where: string[] = [];
  const params: unknown[] = [];
  if (scope !== null) {
    if (scope.length === 0) {
      where.push("1 = 0");
    } else {
      const ph = scope.map(() => "?").join(",");
      where.push(`(content_type_flag IS NULL OR content_type_flag IN (${ph}))`);
      params.push(...scope);
    }
  }

  const rows = await req.tenantDb!.all<ObjectTypeRow>(
    `SELECT id, name, slug, id_prefix, icon, description, content_type_flag
       FROM object_types
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY name ASC`,
    params,
  );
  res.json(rows);
});

export default router;
