/**
 * Compliance package binders + generated Form 2253 data sheets (migration 111).
 * Mounted at /api/compliance-packages. US-FDA specific and OFF by default:
 * every route except GET /settings answers 403 compliance_package_disabled
 * until a tenant admin enables it in General Settings.
 *
 * Literal routes (/settings, /by-binder/…, /bulk-create) are declared before
 * the /:id routes. See services/compliancePackage.ts for the field mapping, the
 * no-fabrication rule and the access rule (tenant admin or binder creator who
 * can read every included document).
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { parseDocumentIds } from "../services/documentBulk.js";
import { canRead, type DocumentRow } from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { BinderValidationError, binderHiddenFrom, resolveBinderAccess } from "../services/documentBinder.js";
import { BulkJobRejectedError, createBulkJob, startBulkJob } from "../services/bulkJobs.js";
import { assertCanManageBinder, resolveBinderManageRights } from "../services/binderPermissions.js";
import {
  ComplianceError,
  assertComplianceEnabled,
  checklist,
  createPackage,
  getPackage,
  getPackageByBinder,
  isComplianceEnabled,
  listForms,
  readFormFile,
  updatePackage,
  validatePackageFields,
} from "../services/compliancePackage.js";

const router: IRouter = Router();
router.use(requireUser);

const MAX_PACKAGE_DOCUMENTS = 1000;

// Every package `:id` route: a package whose binder is hidden from the caller
// (division-only / private, migration 112) answers 404 exactly like a missing
// package, so a direct link does not disclose it.
router.param("id", async (req, res, next, raw) => {
  const id = parseId(raw);
  if (id === null) { next(); return; }
  try {
    const pkg = await req.tenantDb!.get<{ binder_id: number }>("SELECT binder_id FROM compliance_packages WHERE id = ?", [id]);
    if (pkg && await binderHiddenFrom(req.tenantDb!, await resolveBinderAccess(req.tenantDb!, req.session.userId!), Number(pkg.binder_id))) {
      res.status(404).json({ error: "package_not_found" });
      return;
    }
    next();
  } catch (e) {
    next(e);
  }
});

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function actorOf(req: Request) {
  return {
    actorId: req.session.userId!,
    tenantId: req.tenantId!,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api" as const,
  };
}

async function handle(req: Request, res: Response, label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ComplianceError) {
      res.status(e.status).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
      return;
    }
    if (e instanceof BinderValidationError) {
      res.status(e.code === "binder_not_found" ? 404 : e.code === "binder_forbidden" ? 403 : 400).json({ error: e.code, message: e.message });
      return;
    }
    if (e instanceof BulkJobRejectedError) {
      res.status(e.status).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, label);
    res.status(500).json({ error: "compliance_package_request_failed" });
  }
}

/** GET /settings — is the feature on for this tenant (any user; drives the UI). */
router.get("/settings", async (req: Request, res: Response) => {
  await handle(req, res, "reading compliance settings failed", async () => {
    res.json({ enabled: await isComplianceEnabled(req.tenantDb!) });
  });
});

/** GET /by-binder/:binderId — the package for a binder, if it is one. */
router.get("/by-binder/:binderId", async (req: Request, res: Response) => {
  await handle(req, res, "reading a compliance package failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const binderId = parseId(req.params.binderId);
    if (binderId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    // A binder hidden from the caller (migration 112) answers like no package.
    if (await binderHiddenFrom(req.tenantDb!, await resolveBinderAccess(req.tenantDb!, req.session.userId!), binderId)) {
      res.status(404).json({ error: "package_not_found" }); return;
    }
    const pkg = await getPackageByBinder(req.tenantDb!, binderId);
    if (!pkg) { res.status(404).json({ error: "package_not_found" }); return; }
    res.json({ package: pkg });
  });
});

/**
 * POST /bulk-create — "Create Compliance Package Binder" from selected
 * documents (async job): { document_ids, binder_name, package: {...}, generate }.
 */
router.post("/bulk-create", async (req: Request, res: Response) => {
  await handle(req, res, "creating a compliance package failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ids = parseDocumentIds(body.document_ids);
    if (ids.length === 0) { res.status(400).json({ error: "document_ids is required" }); return; }
    if (ids.length > MAX_PACKAGE_DOCUMENTS) { res.status(400).json({ error: "too_many_documents" }); return; }
    const name = typeof body.binder_name === "string" ? body.binder_name.trim() : "";
    if (!name) { res.status(400).json({ error: "binder_name_required", message: "Name the package binder." }); return; }
    const pkgFields = (body.package ?? {}) as Record<string, unknown>;
    // Validate up front so a bad field is a 400 here, not a failed job later.
    const v = await validatePackageFields(req.tenantDb!, pkgFields);
    if (typeof v.brand_id !== "number") { res.status(400).json({ error: "product_required", message: "Choose the primary product." }); return; }
    const jobId = await createBulkJob(rawDb, req.tenantId!, req.session.userId!, {
      action: "compliance_package_create", documentIds: ids,
      params: { binder_name: name, package: pkgFields, generate: body.generate === true },
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    startBulkJob(rawDb, req.tenantId!, jobId);
    res.status(202).json({ job_id: jobId, status: "queued", total: ids.length, status_url: `/api/documents/bulk/jobs/${jobId}` });
  });
});

/**
 * POST /selection-products — { document_ids } → the distinct products of the
 * documents the caller can read (for "limit to products on selected
 * documents" in the Create Compliance Package Binder dialog).
 */
router.post("/selection-products", async (req: Request, res: Response) => {
  await handle(req, res, "listing selection products failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const ids = parseDocumentIds((req.body ?? {}).document_ids).slice(0, MAX_PACKAGE_DOCUMENTS);
    const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, req.session.userId!);
    const products = new Map<number, string>();
    for (const id of ids) {
      const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
      if (!doc || doc.brand_id === null || !(await canRead(req.tenantDb!, effectiveRoleIds, doc, req.session.userId!))) continue;
      if (!products.has(doc.brand_id)) {
        const b = await req.tenantDb!.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id]);
        products.set(doc.brand_id, b?.name ?? `#${doc.brand_id}`);
      }
    }
    res.json({ products: Array.from(products, ([id, name]) => ({ id, name })) });
  });
});

/** POST / — make an existing binder a compliance package. */
router.post("/", async (req: Request, res: Response) => {
  await handle(req, res, "creating a compliance package failed", async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const binderId = parseId(body.binder_id);
    if (binderId === null) { res.status(400).json({ error: "binder_id_required" }); return; }
    if (await binderHiddenFrom(req.tenantDb!, await resolveBinderAccess(req.tenantDb!, req.session.userId!), binderId)) {
      res.status(404).json({ error: "binder_not_found" }); return;
    }
    // Turning a binder into a package changes that binder: binder manage rights.
    await assertComplianceEnabled(req.tenantDb!);
    await assertCanManageBinder(req.tenantDb!, await resolveBinderManageRights(req.tenantDb!, req.session.userId!), binderId);
    res.status(201).json({ package: await createPackage(req.tenantDb!, rawDb, actorOf(req), binderId, body) });
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  await handle(req, res, "reading a compliance package failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const pkg = await getPackage(req.tenantDb!, id);
    if (!pkg) { res.status(404).json({ error: "package_not_found" }); return; }
    res.json({ package: pkg });
  });
});

router.patch("/:id", async (req: Request, res: Response) => {
  await handle(req, res, "updating a compliance package failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const pkg = await req.tenantDb!.get<{ binder_id: number }>("SELECT binder_id FROM compliance_packages WHERE id = ?", [id]);
    if (pkg) {
      await assertComplianceEnabled(req.tenantDb!);
      await assertCanManageBinder(req.tenantDb!, await resolveBinderManageRights(req.tenantDb!, req.session.userId!), Number(pkg.binder_id));
    }
    res.json({ package: await updatePackage(req.tenantDb!, rawDb, actorOf(req), id, (req.body ?? {}) as Record<string, unknown>) });
  });
});

/** GET /:id/checklist — pre-generation checklist: blockers, missing fields, pieces. */
router.get("/:id/checklist", async (req: Request, res: Response) => {
  await handle(req, res, "building the checklist failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const pkg = await getPackage(req.tenantDb!, id);
    if (!pkg) { res.status(404).json({ error: "package_not_found" }); return; }
    res.json(await checklist(req.tenantDb!, pkg));
  });
});

/** POST /:id/generate — Generate 2253 (async job + notification). */
router.post("/:id/generate", async (req: Request, res: Response) => {
  await handle(req, res, "starting generation failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getPackage(req.tenantDb!, id))) { res.status(404).json({ error: "package_not_found" }); return; }
    const jobId = await createBulkJob(rawDb, req.tenantId!, req.session.userId!, {
      action: "compliance_package_generate", documentIds: [], params: { package_id: id },
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    startBulkJob(rawDb, req.tenantId!, jobId);
    res.status(202).json({ job_id: jobId, status: "queued", status_url: `/api/documents/bulk/jobs/${jobId}` });
  });
});

/** GET /:id/forms — every generated version (never overwritten). */
router.get("/:id/forms", async (req: Request, res: Response) => {
  await handle(req, res, "listing data sheets failed", async () => {
    await assertComplianceEnabled(req.tenantDb!);
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getPackage(req.tenantDb!, id))) { res.status(404).json({ error: "package_not_found" }); return; }
    res.json({ forms: await listForms(req.tenantDb!, id) });
  });
});

async function sendFile(req: Request, res: Response, kind: "pdf" | "xml"): Promise<void> {
  await handle(req, res, "downloading a data sheet failed", async () => {
    const id = parseId(req.params.id);
    const formId = parseId(req.params.formId);
    if (id === null || formId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const f = await readFormFile(rawDb, req.tenantId!, req.session.userId!, id, formId, kind, {
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Content-Disposition", `${req.query.inline === "1" ? "inline" : "attachment"}; filename="${f.fileName}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(f.buffer);
  });
}

router.get("/:id/forms/:formId/pdf", (req, res) => sendFile(req, res, "pdf"));
router.get("/:id/forms/:formId/xml", (req, res) => sendFile(req, res, "xml"));

export default router;
