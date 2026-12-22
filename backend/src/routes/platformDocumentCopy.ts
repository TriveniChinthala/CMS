// Super Admin — cross-tenant document copy (Roadmap #100).
// Mounted at /api/platform (requireSuperAdmin on this router), mirroring
// routes/platformCrmOAuth.ts.
//
// GET  /tenants/:id/copyable-documents        — pick a source
// GET  /cross-tenant-copy/plan                — what must be mapped
// POST /cross-tenant-copy                     — perform the copy
// GET  /cross-tenant-copy/history             — the platform log
//
// WHY THIS IS A PLATFORM ROUTER AND NOT A TENANT ONE
// --------------------------------------------------
// Every tenant-facing router in this codebase runs behind `requireUser`, which
// pins req.tenantId from the session and hands the handler a TenantDb scoped to
// it. There is no way to express "and also that other tenant" inside that
// contract, and adding one would weaken the single mechanism the whole
// application relies on for isolation.
//
// So this sits with the other platform routers: a super-admin session
// (userType="admin" + a live super_admins row), both tenant ids named
// explicitly in the request, and the raw Db only ever reached through
// services/crossTenantCopy.ts, which builds its own per-tenant TenantDb for
// each side.

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";
import { requireSuperAdmin } from "../middleware/auth";
import { writeAudit } from "../services/audit";
import {
  CrossTenantCopyError,
  copyDocumentAcrossTenants,
  listCrossTenantCopies,
  planCrossTenantCopy,
  type ReferenceMap,
} from "../services/crossTenantCopy";

const router: IRouter = Router();
router.use(requireSuperAdmin);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Map a CrossTenantCopyError onto an HTTP status, in the `code`-string style
 * routes/review-meetings.ts and routes/briefs.ts use.
 *
 * `unmapped_reference` and `invalid_target_reference` are 422 rather than 400:
 * the request is well-formed and the operator's intent is clear, it is the
 * mapping that is incomplete or wrong, and the body carries the full list of
 * what to fix. A 400 would read as "malformed JSON" to a client.
 */
function sendCopyError(res: Response, e: CrossTenantCopyError): void {
  const status =
    e.code === "source_not_found" || e.code === "target_user_not_found"
      ? 404
      : e.code === "unmapped_reference" || e.code === "invalid_target_reference"
        ? 422
        : 400;
  res.status(status).json({ error: e.code, message: e.message, details: e.details });
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof CrossTenantCopyError) { sendCopyError(res, e); return; }
    throw e;
  }
}

async function tenantExists(id: number): Promise<boolean> {
  const row = (await rawDb.get("SELECT id FROM tenants WHERE id = ?", [id])) as
    | { id: number }
    | undefined;
  return Boolean(row);
}

// ---------------------------------------------------------------------------
// GET /tenants/:id/copyable-documents
//
// The source picker. Deliberately a thin list — number, title, type, stage —
// and NOT filtered by canRead: a super admin has no roles in this tenant, so
// there is no role set to evaluate, and the platform module already reads
// across every tenant by design (see requireSuperAdmin's own comment).
// ---------------------------------------------------------------------------
router.get("/tenants/:id/copyable-documents", async (req: Request, res: Response) => {
  const tenantId = parseId(req.params.id);
  if (tenantId === null) { res.status(400).json({ error: "invalid_tenant_id" }); return; }
  if (!(await tenantExists(tenantId))) { res.status(404).json({ error: "tenant_not_found" }); return; }

  const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const tdb = getTenantDb(rawDb, tenantId);
  const params: unknown[] = [];
  let where = "";
  if (search) {
    where = "WHERE (d.title ILIKE ? OR d.document_number ILIKE ?)";
    params.push(`%${search}%`, `%${search}%`);
  }
  const documents = await tdb.all(
    `SELECT d.id, d.document_number, d.title, d.object_type_id, d.document_type_id,
            d.content_type, d.created_at,
            (SELECT o.name FROM object_types o WHERE o.id = d.object_type_id) AS object_type_name,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS stage_name
       FROM documents d
      ${where}
      ORDER BY d.created_at DESC, d.id DESC
      LIMIT 200`,
    params,
  );
  res.json({ tenant_id: tenantId, documents });
});

// ---------------------------------------------------------------------------
// GET /cross-tenant-copy/plan?source_tenant_id=&source_document_id=
//
// Read-only. Returns every tenant-scoped reference the source carries, with the
// source-side label, so the mapping form can be built. Mounted BEFORE the
// POST/history paths for readability only — they do not collide.
// ---------------------------------------------------------------------------
router.get("/cross-tenant-copy/plan", async (req: Request, res: Response) => {
  const sourceTenantId = parseId(req.query.source_tenant_id);
  const sourceDocumentId = parseId(req.query.source_document_id);
  if (sourceTenantId === null || sourceDocumentId === null) {
    res.status(400).json({ error: "invalid_source" });
    return;
  }
  if (!(await tenantExists(sourceTenantId))) {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }
  await handle(res, async () => {
    res.json(await planCrossTenantCopy(rawDb, sourceTenantId, sourceDocumentId));
  });
});

// ---------------------------------------------------------------------------
// GET /cross-tenant-copy/history
// ---------------------------------------------------------------------------
router.get("/cross-tenant-copy/history", async (req: Request, res: Response) => {
  const sourceTenantId = parseId(req.query.source_tenant_id) ?? undefined;
  const targetTenantId = parseId(req.query.target_tenant_id) ?? undefined;
  const limit = parseId(req.query.limit) ?? undefined;
  res.json({
    copies: await listCrossTenantCopies(rawDb, { sourceTenantId, targetTenantId, limit }),
  });
});

// ---------------------------------------------------------------------------
// POST /cross-tenant-copy
//
// Body: { source_tenant_id, source_document_id, target_tenant_id,
//         target_created_by, title?, references: { <kind>: { <src>: <tgt> } } }
// ---------------------------------------------------------------------------
router.post("/cross-tenant-copy", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sourceTenantId = parseId(body.source_tenant_id);
  const sourceDocumentId = parseId(body.source_document_id);
  const targetTenantId = parseId(body.target_tenant_id);
  const targetCreatedBy = parseId(body.target_created_by);
  if (sourceTenantId === null || sourceDocumentId === null
      || targetTenantId === null || targetCreatedBy === null) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  const references = (body.references ?? {}) as ReferenceMap;
  if (typeof references !== "object" || Array.isArray(references)) {
    res.status(400).json({ error: "invalid_references" });
    return;
  }

  await handle(res, async () => {
    const result = await copyDocumentAcrossTenants(rawDb, {
      sourceTenantId,
      sourceDocumentId,
      targetTenantId,
      targetCreatedBy,
      title: typeof body.title === "string" ? body.title : undefined,
      performedBy: req.session.adminId!,
      references,
    });

    // Audited against the TARGET tenant — that is where a new document now
    // exists, and that is the tenant whose administrators need to be able to
    // find out where it came from. The source side is recoverable from the
    // platform log row the service writes.
    await writeAudit(rawDb, {
      actorId: req.session.adminId!,
      actorType: "admin",
      tenantId: targetTenantId,
      module: "documents",
      action: "cross_tenant_copy",
      entityType: "document",
      entityId: result.targetDocumentId,
      after: {
        source_tenant_id: sourceTenantId,
        source_document_id: sourceDocumentId,
        target_document_number: result.targetDocumentNumber,
        dropped_fields: result.droppedFields,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });

    res.status(201).json(result);
  });
});

export default router;
