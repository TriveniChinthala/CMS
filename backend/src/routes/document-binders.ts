/**
 * Document binders / folders — Roadmap #15.
 *
 * Mounted at /api/document-binders (see routes/index.ts). A top-level mount
 * rather than a sub-path of /documents on purpose: routes under /documents are
 * already sequenced by hand so that each router claims its /documents/:id/…
 * patterns before routes/documents.ts sees them. Binders are their own
 * resource.
 *
 * ROUTE ORDER: literal paths (/contents, /for-document/…, /order) are declared
 * before the `/:id` routes so a literal segment is never parsed as an id.
 *
 * Authorization: every handler runs behind requireUser and delegates document
 * visibility to services/documentBinder.ts, which in turn uses the existing
 * canRead / buildVisibilityPredicate.
 *
 * MANAGING a binder (rename, move, delete, visibility, lock, lifecycle,
 * filing rules, auto-file, planned slots, ordering, version binding, new
 * sections, removing other people's documents) is NOT open to everyone who can
 * see it: services/binderPermissions.ts allows the owner of the binder tree, a
 * tenant admin, or a role granted the `binders.manage` feature permission.
 * Unlock is the locker or a tenant admin. Filing (adding a document) stays
 * open to anyone who can see the binder and read the document. A refusal is
 * 403 { error: "binder_forbidden" }.
 *
 * BINDER VISIBILITY (migration 112): a binder may be division-only or private.
 * Every route with an `:id` (and `:plannedId`) is gated by router.param below:
 * a binder the caller may not see answers 404 exactly like one that does not
 * exist. Listings (tree, list page, contents, for-document) leave hidden
 * binders out; parent / target binder ids in bodies are checked the same way.
 *
 * AUDIT: every binder mutation is audited against the binder; every
 * membership change (add / remove / move) is ALSO audited against the
 * document itself (auditBinderMembership), so it shows on the document's own
 * Audit tab.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { canRead, type DocumentRow } from "../services/document.js";
import { resolveVisibility } from "../services/documentVisibility.js";
import {
  BinderValidationError,
  isSiblingNameClash,
  addDocumentToBinder,
  addDocumentsToBinder,
  assertBinderUnlocked,
  assertBinderVisible,
  auditBinderMembership,
  binderDocumentCounts,
  binderHiddenFrom,
  createBinder,
  deleteBinder,
  getBinder,
  getBinderDetail,
  getBinderOutline,
  listBinderContents,
  listBinderDocuments,
  listBinderLibrary,
  listBindersForDocument,
  listSectionMembers,
  listViewerPage,
  listVisibleBinders,
  parseIncludeArchived,
  moveBinder,
  moveDocumentBetweenBinders,
  normaliseParentId,
  parseIncludeDescendants,
  removeDocumentFromBinder,
  renameBinder,
  reorderBinders,
  reorderMembers,
  resolveBinderAccess,
  setBinderVisibility,
  updateBinderSettings,
  type BinderAccess,
  type BinderAuditActor,
  type BinderListSort,
  type BinderSettingsPatch,
} from "../services/documentBinder.js";
import {
  getBinderVersion,
  listBinderVersions,
  listDocumentVersionsForBinding,
  lockBinder,
  setBinding,
  unlockBinder,
  type BindingMode,
  type BindingScope,
} from "../services/binderBinding.js";
import { verifySessionPassword } from "../services/passwordVerification.js";
import {
  CRITERIA_FIELDS,
  MAX_RULES_PER_TREE,
  deleteFilingRule,
  effectiveRules,
  getFilingRule,
  listTreeRules,
  setFilingRule,
} from "../services/binderAutoFiling.js";
import {
  createBinderFromTemplate,
  createPlanned,
  deletePlanned,
  fillPlanned,
  getPlanned,
  listTemplates,
} from "../services/binderTemplates.js";
import { BulkJobRejectedError, createBulkJob, startBulkJob } from "../services/bulkJobs.js";
import { notifyBinderMembershipChange } from "../services/binderNotifications.js";
import { NotificationDigest, collectNotificationDigest, sendNotificationDigest } from "../services/notificationDigest.js";
import { activateBinder, archiveBinder, restoreBinder } from "../services/binderLifecycle.js";
import {
  assertCanManageBinder,
  assertCanManageParent,
  assertCanRemoveMember,
  assertCanUnlockBinder,
  binderPermissionsFor,
  canManageBinder,
  resolveBinderManageRights,
  type BinderManageRights,
} from "../services/binderPermissions.js";

const router: IRouter = Router();
router.use(requireUser);

/** Bounded so one request cannot file an unbounded number of documents. */
export const MAX_BULK_BINDER_DOCUMENTS = 500;

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "documents",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api" as const,
  };
}

function actorOf(req: Request): BinderAuditActor {
  return {
    actorId: req.session.userId ?? null,
    tenantId: req.tenantId!,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api",
  };
}

const NOT_FOUND_CODES = new Set([
  "binder_not_found", "document_not_found", "parent_not_found", "member_not_found", "version_not_found",
  "template_not_found", "planned_not_found",
]);
const CONFLICT_CODES = new Set([
  "binder_cycle", "binder_not_empty", "binder_name_taken", "same_binder",
  // M10: a move that would widen who sees the binder.
  "binder_move_would_widen",
  // Migration 109: a locked binder refuses changes; a lock needs every member bound.
  "binder_locked", "unbound_members", "binder_not_locked", "locked_by_ancestor", "binder_has_versions",
  "bound_version_not_steady_state",
  // Migration 110.
  "rule_cap_reached", "template_disabled", "planned_filled", "template_name_taken",
  // Migration 113 — lifecycle transitions that do not fit the current state.
  "binder_archived", "binder_draft", "binder_not_draft", "binder_not_active", "binder_not_archived",
]);

/**
 * Map a BinderValidationError onto an HTTP status. `not_found` codes answer
 * 404, the cycle/empty/name rules answer 409 (the request was well-formed but
 * conflicts with the current state of the tree), everything else 400.
 */
function sendBinderError(res: Response, e: BinderValidationError): void {
  const status = NOT_FOUND_CODES.has(e.code)
    ? 404
    : e.code === "document_not_readable" || e.code === "visibility_change_forbidden" || e.code === "binder_forbidden"
      ? 403
      : CONFLICT_CODES.has(e.code)
        ? 409
        : 400;
  res.status(status).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
}

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function withBinderErrors(
  req: Request,
  res: Response,
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof BinderValidationError) {
      sendBinderError(res, e);
      return;
    }
    // Lost a race for a sibling name: same answer as the app-level check.
    if (isSiblingNameClash(e)) {
      sendBinderError(res, new BinderValidationError("binder_name_taken", "A binder with that name already exists here."));
      return;
    }
    req.log?.error({ err: (e as Error).message }, label);
    res.status(500).json({ error: "binder_request_failed" });
  }
}

async function callerVisibility(req: Request) {
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  const visibility = await resolveVisibility(req.tenantDb!, userId, effectiveRoleIds);
  return { userId, effectiveRoleIds, visibility };
}

/** The caller's binder access (migration 112), resolved once per request. */
const accessCache = new WeakMap<Request, Promise<BinderAccess>>();
function callerAccess(req: Request): Promise<BinderAccess> {
  let p = accessCache.get(req);
  if (!p) {
    p = resolveBinderAccess(req.tenantDb!, req.session.userId!);
    accessCache.set(req, p);
  }
  return p;
}

/** The caller's binder MANAGE rights (services/binderPermissions.ts), resolved once per request. */
const rightsCache = new WeakMap<Request, Promise<BinderManageRights>>();
function callerRights(req: Request): Promise<BinderManageRights> {
  let p = rightsCache.get(req);
  if (!p) {
    p = resolveBinderManageRights(req.tenantDb!, req.session.userId!);
    rightsCache.set(req, p);
  }
  return p;
}

async function canManage(req: Request, rights: BinderManageRights, binderId: number): Promise<boolean> {
  return canManageBinder(req.tenantDb!, rights, binderId);
}

/** 403 binder_forbidden unless the caller may manage `binderId`. */
async function requireManage(req: Request, binderId: number): Promise<void> {
  await assertCanManageBinder(req.tenantDb!, await callerRights(req), binderId);
}

/**
 * `can_manage` / `can_unlock` per row for the tree and list responses, from
 * the rows already in hand (no per-row query): a row is managed when the
 * caller manages everything, or created it or any binder above it.
 */
function withRowPermissions<T extends { id: number; parent_binder_id: number | null; created_by: number; locked_by: number | null }>(
  rows: T[],
  rights: BinderManageRights,
  allRows: Array<{ id: number; parent_binder_id: number | null; created_by: number }> = rows,
): Array<T & { can_manage: boolean; can_unlock: boolean }> {
  const byId = new Map(allRows.map((r) => [r.id, r]));
  const owns = (id: number): boolean => {
    let cur = byId.get(id);
    for (let i = 0; cur && i <= 12; i++) {
      if (Number(cur.created_by) === rights.userId) return true;
      cur = cur.parent_binder_id === null ? undefined : byId.get(cur.parent_binder_id);
    }
    return false;
  };
  return rows.map((r) => ({
    ...r,
    can_manage: rights.managesAll || owns(r.id),
    can_unlock: rights.isAdmin || (r.locked_by !== null && Number(r.locked_by) === rights.userId),
  }));
}

/** 404 (as for a missing binder) when a binder id named in a body is hidden from the caller. */
async function assertVisibleIfSet(req: Request, binderId: number | null): Promise<void> {
  if (binderId !== null) await assertBinderVisible(req.tenantDb!, await callerAccess(req), binderId);
}

// Every `:id` route: a binder that exists but is hidden from the caller answers
// 404, indistinguishable from a missing one. A missing binder falls through
// to the handler's own not-found handling, unchanged.
router.param("id", async (req, res, next, raw) => {
  const id = parseId(raw);
  if (id === null) { next(); return; }
  try {
    if (await binderHiddenFrom(req.tenantDb!, await callerAccess(req), id)) {
      res.status(404).json({ error: "binder_not_found", message: "That binder does not exist." });
      return;
    }
    next();
  } catch (e) {
    next(e);
  }
});
router.param("plannedId", async (req, res, next, raw) => {
  const id = parseId(raw);
  if (id === null) { next(); return; }
  try {
    const slot = await req.tenantDb!.get<{ binder_id: number }>("SELECT binder_id FROM binder_planned_documents WHERE id = ?", [id]);
    if (slot && await binderHiddenFrom(req.tenantDb!, await callerAccess(req), Number(slot.binder_id))) {
      res.status(404).json({ error: "planned_not_found" });
      return;
    }
    next();
  } catch (e) {
    next(e);
  }
});

/** canRead bound to the caller — for thumbnails and other single-document checks. */
function readChecker(req: Request, roleIds: number[]) {
  return async (documentId: number): Promise<boolean> => {
    const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
    return !!doc && (await canRead(req.tenantDb!, roleIds, doc, req.session.userId!));
  };
}

// ---------------------------------------------------------------------------
// GET / — the whole tree the caller may see, flat. The client assembles it.
// `?counts=1` adds the caller-visible direct and recursive document counts per
// binder.
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binders failed", async () => {
    const access = await callerAccess(req);
    // Archived binders (migration 113) only with ?include_archived=1.
    const rights = await callerRights(req);
    const binders = withRowPermissions(
      await listVisibleBinders(req.tenantDb!, access, { includeArchived: parseIncludeArchived(req.query.include_archived) }),
      rights,
    );
    // can_manage_all: top-level ordering, which belongs to no one binder.
    const canManageAll = rights.managesAll;
    if (req.query.counts !== "1" && req.query.counts !== "true") {
      res.json({ binders, can_manage_all: canManageAll });
      return;
    }
    const { visibility } = await callerVisibility(req);
    if (!visibility.usePredicate) {
      // External designers: no predicate form of their rule, so no counts
      // rather than wrong counts.
      res.json({ binders, can_manage_all: canManageAll });
      return;
    }
    const counts = await binderDocumentCounts(req.tenantDb!, visibility, access);
    res.json({
      binders: binders.map((b) => ({
        ...b,
        document_count: counts.get(b.id)?.direct ?? 0,
        document_count_recursive: counts.get(b.id)?.recursive ?? 0,
      })),
      can_manage_all: canManageAll,
    });
  });
});

// ---------------------------------------------------------------------------
// GET /list — the binder list page (/app/binders): top-level binders, paged.
//   ?q=             binder name OR any descendant section name (ILIKE)
//   ?status=        all | locked | unlocked
//   ?brand_id=      binder brand
//   ?created_by=    creator user id
//   ?has_documents= all | with | empty   (caller-visible, recursive)
//   ?sort=          name_asc | name_desc | last_modified | created
//   ?page=&page_size=   (default 20, max 100)
// A literal path, declared before `/:id`. Kept apart from GET / because that
// endpoint's flat-tree shape is what the tree panel and move dialogs read.
// ---------------------------------------------------------------------------
router.get("/list", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing the binder library failed", async () => {
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const status = str(req.query.status);
    const has = str(req.query.has_documents);
    const { visibility } = await callerVisibility(req);
    const access = await callerAccess(req);
    const rows = await listVisibleBinders(req.tenantDb!, access, { includeArchived: parseIncludeArchived(req.query.include_archived) });
    const out = await listBinderLibrary(req.tenantDb!, visibility, rows, {
      access,
      q: str(req.query.q),
      status: status === "locked" || status === "unlocked" ? status : "all",
      brandId: parseId(req.query.brand_id),
      createdBy: parseId(req.query.created_by),
      hasDocuments: has === "with" || has === "empty" ? has : "all",
      sort: str(req.query.sort) as BinderListSort,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.page_size) || undefined,
    });
    // Rows are top-level binders, so ownership is just created_by.
    res.json({ ...out, binders: withRowPermissions(out.binders, await callerRights(req), rows) });
  });
});

// ---------------------------------------------------------------------------
// GET /contents?binder_id= — one level of the tree: sub-binders + documents.
// ---------------------------------------------------------------------------
router.get("/contents", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binder contents failed", async () => {
    const binderId =
      req.query.binder_id === undefined || req.query.binder_id === ""
        ? null
        : parseId(req.query.binder_id);
    if (req.query.binder_id !== undefined && req.query.binder_id !== "" && binderId === null) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    await assertVisibleIfSet(req, binderId);
    const { visibility } = await callerVisibility(req);
    res.json(await listBinderContents(req.tenantDb!, binderId, visibility, await callerAccess(req), {
      includeArchived: parseIncludeArchived(req.query.include_archived),
    }));
  });
});

// ---------------------------------------------------------------------------
// GET /for-document/:documentId — which binders hold this document.
//
// Gated by the caller's own read access to the document, so the binder list
// cannot be used to probe for documents the caller has no path to.
// ---------------------------------------------------------------------------
router.get("/for-document/:documentId", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binders for document failed", async () => {
    const documentId = parseId(req.params.documentId);
    if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const userId = req.session.userId!;
    const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
    const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [
      documentId,
    ]);
    if (!doc || !(await canRead(req.tenantDb!, effectiveRoleIds, doc, userId))) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const binders = await listBindersForDocument(req.tenantDb!, documentId, await callerAccess(req));
    // can_remove: a binder manager, or the user who filed it there.
    const rights = await callerRights(req);
    const filedByMe = new Set((await req.tenantDb!.all<{ binder_id: number }>(
      "SELECT binder_id FROM document_binder_members WHERE document_id = ? AND added_by = ?", [documentId, userId],
    )).map((r) => Number(r.binder_id)));
    const out = [];
    for (const b of binders) {
      out.push({ ...b, can_remove: filedByMe.has(b.id) || (await canManageBinder(req.tenantDb!, rights, b.id)) });
    }
    res.json({ binders: out });
  });
});

// ---------------------------------------------------------------------------
// PATCH /order — reorder sibling binders.
// Body: { parent_binder_id: number | null, binder_ids: number[] } — the full
// sibling list in the new order.
// ---------------------------------------------------------------------------
router.patch("/order", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reordering binders failed", async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parentId = normaliseParentId(body.parent_binder_id);
    await assertVisibleIfSet(req, parentId);
    await assertCanManageParent(req.tenantDb!, await callerRights(req), parentId);
    const ordered = await reorderBinders(req.tenantDb!, parentId, body.binder_ids, await callerAccess(req));
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.reorder_sections",
      targetType: "document_binders",
      targetId: parentId,
      after: { parent_binder_id: parentId, binder_ids: ordered },
    });
    res.json({ binder_ids: ordered });
  });
});

// ---------------------------------------------------------------------------
// GET /templates — ACTIVE binder templates, for the "new binder" dialog.
// Managing templates is a tenant-admin screen (/api/admin/binder-templates).
// ---------------------------------------------------------------------------
router.get("/templates", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binder templates failed", async () => {
    res.json({ templates: await listTemplates(req.tenantDb!, { activeOnly: true }) });
  });
});

// ---------------------------------------------------------------------------
// GET /filing-fields — the document fields a filing rule may match on.
// ---------------------------------------------------------------------------
router.get("/filing-fields", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing filing fields failed", async () => {
    // Language options are included here because the reference-data list is
    // an admin-only screen, while any user may set a filing rule.
    const languages = await req.tenantDb!.all<{ slug: string; name: string }>(
      "SELECT slug, name FROM languages WHERE status = 'active' ORDER BY sort_order ASC, name ASC",
    );
    res.json({
      fields: Object.entries(CRITERIA_FIELDS).map(([key, def]) => ({ key, label: def.label, kind: def.kind, values: def.values ?? null })),
      languages: languages.map((l) => ({ value: l.slug, label: l.name })),
      max_rules_per_binder: MAX_RULES_PER_TREE,
    });
  });
});

// ---------------------------------------------------------------------------
// POST /from-template — { template_id, name, parent_binder_id? }: copy an
// active template's sections, filing rules and planned slots into a new binder.
// ---------------------------------------------------------------------------
router.post("/from-template", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "creating a binder from a template failed", async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const templateId = parseId(body.template_id);
    if (templateId === null) { res.status(400).json({ error: "template_id_required" }); return; }
    const parentBinderId = normaliseParentId(body.parent_binder_id);
    await assertVisibleIfSet(req, parentBinderId);
    // A new SECTION changes the parent binder's structure: manage rights on it.
    if (parentBinderId !== null) await requireManage(req, parentBinderId);
    const out = await createBinderFromTemplate(req.tenantDb!, rawDb, { ...actorOf(req), actorId: req.session.userId! }, {
      templateId, name: String(body.name ?? ""), parentBinderId,
      // Migration 112: who may see the new binder; a brand chosen here
      // overrides the template's own.
      visibilityScope: body.visibility_scope,
      ...(body.brand_id !== undefined && body.brand_id !== null && body.brand_id !== "" ? { brandId: body.brand_id } : {}),
    });
    res.status(201).json(out);
  });
});

// ---------------------------------------------------------------------------
// Planned document slots (literal /planned/… paths).
// ---------------------------------------------------------------------------
router.get("/planned/:plannedId", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading a planned document failed", async () => {
    const plannedId = parseId(req.params.plannedId);
    if (plannedId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const slot = await getPlanned(req.tenantDb!, plannedId);
    if (!slot) { res.status(404).json({ error: "planned_not_found" }); return; }
    res.json({ planned: slot });
  });
});

router.post("/planned/:plannedId/fill", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "filling a planned document failed", async () => {
    const plannedId = parseId(req.params.plannedId);
    const documentId = parseId((req.body ?? {}).document_id);
    if (plannedId === null || documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { effectiveRoleIds } = await callerVisibility(req);
    res.json({ planned: await fillPlanned(req.tenantDb!, rawDb, { ...actorOf(req), actorId: req.session.userId! }, {
      plannedId, documentId, userRoleIds: effectiveRoleIds,
    }) });
  });
});

router.delete("/planned/:plannedId", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "removing a planned document failed", async () => {
    const plannedId = parseId(req.params.plannedId);
    if (plannedId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const slot = await getPlanned(req.tenantDb!, plannedId);
    if (slot) await requireManage(req, Number(slot.binder_id));
    await deletePlanned(req.tenantDb!, rawDb, actorOf(req), plannedId);
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// POST / — create. Optional section_number and context defaults.
// ---------------------------------------------------------------------------
router.post("/", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "creating a binder failed", async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parentBinderId = normaliseParentId(body.parent_binder_id);
    await assertVisibleIfSet(req, parentBinderId);
    // A top-level binder is anyone's to create; a section needs manage rights on its parent.
    if (parentBinderId !== null) await requireManage(req, parentBinderId);
    const binder = await createBinder(req.tenantDb!, {
      name: String(body.name ?? ""),
      parentBinderId,
      createdBy: req.session.userId!,
      sectionNumber: body.section_number as string | null | undefined,
      visibilityScope: body.visibility_scope,
      defaults: {
        brandId: body.brand_id as number | null | undefined,
        moleculeId: body.molecule_id as number | null | undefined,
        therapyAreaId: body.therapy_area_id as number | null | undefined,
        targetCountry: body.target_country as string | null | undefined,
      },
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.create",
      targetType: "document_binders",
      targetId: binder.id,
      after: {
        name: binder.name, parent_binder_id: binder.parent_binder_id,
        section_number: binder.section_number, visibility_scope: binder.visibility_scope,
        brand_id: binder.brand_id,
      },
    });
    res.status(201).json({ binder });
  });
});

// ---------------------------------------------------------------------------
// GET /:id — the binder page header: row, breadcrumbs, root numbering flag,
// thumbnail (only when the caller can read the thumbnail document).
// ---------------------------------------------------------------------------
router.get("/:id", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { effectiveRoleIds } = await callerVisibility(req);
    const detail = await getBinderDetail(req.tenantDb!, id, { canReadDocument: readChecker(req, effectiveRoleIds) });
    res.json({ ...detail, permissions: await binderPermissionsFor(req.tenantDb!, await callerRights(req), id) });
  });
});

// ---------------------------------------------------------------------------
// PATCH /:id — rename, move, section number, numbering switch, context
// defaults, thumbnail. Any subset in one request.
// ---------------------------------------------------------------------------
router.patch("/:id", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "updating a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const before = await getBinder(req.tenantDb!, id);
    if (!before) { res.status(404).json({ error: "binder_not_found" }); return; }
    const rights = await callerRights(req);
    if (!(await canManage(req, rights, id))) {
      // A visibility change keeps its historic, more specific code.
      if ("visibility_scope" in body) {
        throw new BinderValidationError("visibility_change_forbidden", "Only the binder's owner, a tenant admin or a user with the Manage Binders permission can change who sees it.");
      }
      await requireManage(req, id);
    }
    let touched = false;

    if (body.name !== undefined) {
      await renameBinder(req.tenantDb!, id, String(body.name));
      touched = true;
    }
    if ("parent_binder_id" in body) {
      const newParent = normaliseParentId(body.parent_binder_id);
      await assertVisibleIfSet(req, newParent);
      // Moving INTO another binder restructures that binder too.
      if (newParent !== null) await requireManage(req, newParent);
      await moveBinder(req.tenantDb!, id, newParent);
      touched = true;
    }
    // Visibility (migration 112): creator or tenant admin only; applied before
    // the settings below so a brand change in the same request is validated
    // against the new scope. Audited as its own action.
    let brandHandled = false;
    if ("visibility_scope" in body) {
      const v = await setBinderVisibility(req.tenantDb!, id, await callerAccess(req), {
        scope: body.visibility_scope,
        ...("brand_id" in body ? { brandId: body.brand_id } : {}),
      }, { canManage: true });
      brandHandled = "brand_id" in body;
      if (v.before.visibility_scope !== v.after.visibility_scope || v.before.brand_id !== v.after.brand_id) {
        void writeAudit(rawDb, {
          ...auditCtx(req),
          action: "document.binder.visibility_change",
          targetType: "document_binders",
          targetId: id,
          before: { visibility_scope: v.before.visibility_scope, brand_id: v.before.brand_id },
          after: { visibility_scope: v.after.visibility_scope, brand_id: v.after.brand_id },
        });
      }
      touched = true;
    }
    const patch: BinderSettingsPatch = {};
    const map: Array<[string, keyof BinderSettingsPatch]> = [
      ["section_number", "sectionNumber"],
      ["show_section_numbers", "showSectionNumbers"],
      ["brand_id", "brandId"],
      ["molecule_id", "moleculeId"],
      ["therapy_area_id", "therapyAreaId"],
      ["target_country", "targetCountry"],
      ["thumbnail_document_id", "thumbnailDocumentId"],
    ];
    for (const [k, p] of map) if (k in body && !(k === "brand_id" && brandHandled)) patch[p] = body[k];
    if (Object.keys(patch).length > 0) {
      const { effectiveRoleIds } = await callerVisibility(req);
      await updateBinderSettings(req.tenantDb!, id, patch, { canReadDocument: readChecker(req, effectiveRoleIds) });
      touched = true;
    }
    if (!touched) {
      res.status(400).json({ error: "nothing_to_update" });
      return;
    }
    const binder = (await getBinder(req.tenantDb!, id))!;
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.update",
      targetType: "document_binders",
      targetId: id,
      before,
      after: binder,
    });
    res.json({ binder });
  });
});

// ---------------------------------------------------------------------------
// DELETE /:id — refuses a non-empty binder (409). See deleteBinder's comment.
// ---------------------------------------------------------------------------
router.delete("/:id", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "deleting a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    const before = await getBinder(req.tenantDb!, id);
    await deleteBinder(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.delete",
      targetType: "document_binders",
      targetId: id,
      before,
    });
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// GET /:id/outline?q= — every section of the binder with caller-visible
// direct/recursive counts and the first page of each section's documents.
// ---------------------------------------------------------------------------
router.get("/:id/outline", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading a binder outline failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { visibility } = await callerVisibility(req);
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : undefined;
    res.json(await getBinderOutline(req.tenantDb!, id, visibility, { q, access: await callerAccess(req) }));
  });
});

// ---------------------------------------------------------------------------
// GET /:id/viewer?page=&include_descendants= — one page (25) of the binder's
// documents for the multi-document viewer.
// ---------------------------------------------------------------------------
router.get("/:id/viewer", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading the binder viewer failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { visibility } = await callerVisibility(req);
    res.json(await listViewerPage(req.tenantDb!, id, visibility, {
      includeDescendants: parseIncludeDescendants(req.query.include_descendants),
      page: Number(req.query.page) || 1,
      access: await callerAccess(req),
    }));
  });
});

// ---------------------------------------------------------------------------
// GET /:id/documents — the binder's member documents the caller may read.
//   ?page=&per_page=           one page of DIRECT members in position order
//                              (outline paging): { members, total, … }
//   ?include_descendants=true  every document in the subtree
//   (neither)                  every direct member (historic shape)
// ---------------------------------------------------------------------------
router.get("/:id/documents", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binder documents failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { visibility } = await callerVisibility(req);
    if (req.query.page !== undefined) {
      res.json(await listSectionMembers(req.tenantDb!, id, visibility, Number(req.query.page) || 1, Number(req.query.per_page) || undefined));
      return;
    }
    const includeDescendants = req.query.include_descendants === "true" || req.query.include_descendants === "1";
    res.json({ documents: await listBinderDocuments(req.tenantDb!, id, visibility, { includeDescendants, access: await callerAccess(req) }) });
  });
});

// ---------------------------------------------------------------------------
// POST /:id/documents — file one document, or many (≤ 500).
// ---------------------------------------------------------------------------
router.post("/:id/documents", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "adding documents to a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = Array.isArray(body.document_ids)
      ? body.document_ids
      : body.document_id !== undefined
        ? [body.document_id]
        : [];
    const documentIds = Array.from(
      new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (documentIds.length === 0) {
      res.status(400).json({ error: "no_documents" });
      return;
    }
    if (documentIds.length > MAX_BULK_BINDER_DOCUMENTS) {
      res.status(400).json({
        error: "too_many_documents",
        message: `At most ${MAX_BULK_BINDER_DOCUMENTS} documents can be filed in one request.`,
      });
      return;
    }

    const userId = req.session.userId!;
    const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
    const actor = actorOf(req);

    // A single-document add reports an authorisation failure as 403, because
    // the caller named exactly one document and deserves a straight answer.
    // The bulk path skips-and-counts instead (see addDocumentsToBinder).
    if (documentIds.length === 1) {
      const created = await addDocumentToBinder(req.tenantDb!, {
        binderId: id,
        documentId: documentIds[0]!,
        addedBy: userId,
        userRoleIds: effectiveRoleIds,
      });
      if (created) {
        await auditBinderMembership(rawDb, actor, {
          action: "document.binder.add_document", binderId: id, documentId: documentIds[0]!,
        });
        // Manual filing: tell the document's owner (never the actor themself).
        await notifyBinderMembershipChange(rawDb, req.tenantId!, {
          change: "filed", documentId: documentIds[0]!, actorId: userId, binderId: id,
        });
      }
      res.status(created ? 201 : 200).json({ added: created ? 1 : 0, alreadyPresent: created ? 0 : 1, skipped: 0 });
      return;
    }

    // Up to 500 in one request: each owner gets ONE digest for the whole
    // request rather than a notification per document (tracker M7), sent in
    // the background so email delivery never holds the response.
    const digest = new NotificationDigest();
    const result = await collectNotificationDigest(digest, () => addDocumentsToBinder(req.tenantDb!, {
      binderId: id,
      documentIds,
      addedBy: userId,
      userRoleIds: effectiveRoleIds,
      onAdded: async (documentId) => {
        await auditBinderMembership(rawDb, actor, {
          action: "document.binder.add_document", binderId: id, documentId,
        });
        await notifyBinderMembershipChange(rawDb, req.tenantId!, {
          change: "filed", documentId, actorId: userId, binderId: id,
        });
      },
    }));
    void sendNotificationDigest(rawDb, req.tenantId!, digest.entries, { actorId: userId, actionLabel: "Add to binder" });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.add_documents",
      targetType: "document_binders",
      targetId: id,
      after: { requested: documentIds.length, ...result },
    });
    res.status(200).json(result);
  });
});

// ---------------------------------------------------------------------------
// PATCH /:id/documents/order — reorder members. Body: { document_ids: [...] }
// ---------------------------------------------------------------------------
router.patch("/:id/documents/order", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reordering binder documents failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    const ordered = await reorderMembers(req.tenantDb!, id, (req.body ?? {}).document_ids);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.reorder_documents",
      targetType: "document_binders",
      targetId: id,
      after: { document_ids: ordered },
    });
    res.json({ document_ids: ordered });
  });
});

// ---------------------------------------------------------------------------
// POST /:id/documents/:documentId/move — move a document to another binder,
// atomically. Body: { to_binder_id }.
// ---------------------------------------------------------------------------
router.post("/:id/documents/:documentId/move", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "moving a binder document failed", async () => {
    const id = parseId(req.params.id);
    const documentId = parseId(req.params.documentId);
    const toId = parseId((req.body ?? {}).to_binder_id);
    if (id === null || documentId === null || toId === null) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    await assertVisibleIfSet(req, toId);
    // Taking a document OUT of the source is a removal (manager or filer);
    // putting it into the target is filing (visible + canRead, checked below).
    await assertCanRemoveMember(req.tenantDb!, await callerRights(req), id, documentId);
    const userId = req.session.userId!;
    const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
    const result = await moveDocumentBetweenBinders(req.tenantDb!, {
      fromBinderId: id, toBinderId: toId, documentId, userId, userRoleIds: effectiveRoleIds,
    });
    await auditBinderMembership(rawDb, actorOf(req), {
      action: "document.binder.move_document",
      binderId: toId,
      documentId,
      before: { binder_id: id },
      after: { from_binder_id: id, to_binder_id: toId, already_in_target: result.already_in_target },
    });
    await notifyBinderMembershipChange(rawDb, req.tenantId!, {
      change: "moved", documentId, actorId: userId, binderId: toId, fromBinderId: id,
    });
    res.json(result);
  });
});

// ---------------------------------------------------------------------------
// DELETE /:id/documents/:documentId — unfile.
// ---------------------------------------------------------------------------
router.delete("/:id/documents/:documentId", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "removing a document from a binder failed", async () => {
    const id = parseId(req.params.id);
    const documentId = parseId(req.params.documentId);
    if (id === null || documentId === null) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    await assertCanRemoveMember(req.tenantDb!, await callerRights(req), id, documentId);
    const removed = await removeDocumentFromBinder(req.tenantDb!, id, documentId);
    if (removed === 0) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    await auditBinderMembership(rawDb, actorOf(req), {
      action: "document.binder.remove_document", binderId: id, documentId,
    });
    await notifyBinderMembershipChange(rawDb, req.tenantId!, {
      change: "removed", documentId, actorId: req.session.userId ?? null, binderId: id,
    });
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// Version binding (migration 109) — approved-only.
//
// GET  /:id/documents/:documentId/versions — the document's versions, each
//      flagged bindable (steady_state) or not. Requires read access.
// POST /:id/binding — { scope: tree|section|document, mode: unbind |
//      latest_steady_state | specific, document_id?, version_id?, overwrite }
// ---------------------------------------------------------------------------
router.get("/:id/documents/:documentId/versions", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing versions for binding failed", async () => {
    const id = parseId(req.params.id);
    const documentId = parseId(req.params.documentId);
    if (id === null || documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { effectiveRoleIds } = await callerVisibility(req);
    if (!(await readChecker(req, effectiveRoleIds)(documentId))) { res.status(404).json({ error: "not_found" }); return; }
    const member = await req.tenantDb!.get<{ bound_version_id: number | null }>(
      "SELECT bound_version_id FROM document_binder_members WHERE binder_id = ? AND document_id = ?", [id, documentId],
    );
    if (!member) { res.status(404).json({ error: "member_not_found" }); return; }
    res.json({
      bound_version_id: member.bound_version_id,
      versions: await listDocumentVersionsForBinding(req.tenantDb!, documentId),
    });
  });
});

router.post("/:id/binding", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "setting version binding failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { visibility } = await callerVisibility(req);
    const result = await setBinding(req.tenantDb!, rawDb, actorOf(req), {
      binderId: id,
      scope: String(body.scope ?? "section") as BindingScope,
      mode: String(body.mode ?? "") as BindingMode,
      documentId: body.document_id === undefined ? undefined : Number(body.document_id),
      versionId: body.version_id === undefined ? undefined : Number(body.version_id),
      overwrite: body.overwrite === true,
      visibility,
    });
    res.json(result);
  });
});

// ---------------------------------------------------------------------------
// Lock / Create Draft (unlock) — password re-authentication + mandatory reason.
// ---------------------------------------------------------------------------
async function reauthenticate(req: Request, res: Response): Promise<{ reason: string } | null> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) { res.status(400).json({ error: "reason_required", message: "A reason is required." }); return null; }
  const outcome = await verifySessionPassword(
    rawDb, req.session.id, req.session.userId!, req.tenantId!,
    typeof body.password === "string" ? body.password : "",
  );
  if (!outcome.ok) {
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document.binder.reauth_failed",
      targetType: "document_binders",
      targetId: parseId(req.params.id),
      result: "failed",
      errorMessage: outcome.error,
    });
    res.status(outcome.status).json({ error: outcome.error, message: "Password verification failed." });
    return null;
  }
  return { reason };
}

router.post("/:id/lock", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "locking a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getBinder(req.tenantDb!, id))) { res.status(404).json({ error: "binder_not_found" }); return; }
    // Authorised BEFORE the password check: a caller who may not lock never
    // gets to spend a re-auth attempt (or learn whether the password was right).
    await requireManage(req, id);
    const auth = await reauthenticate(req, res);
    if (!auth) return;
    const { visibility } = await callerVisibility(req);
    const out = await lockBinder(req.tenantDb!, rawDb, actorOf(req), {
      binderId: id, userId: req.session.userId!, reason: auth.reason, visibility,
    });
    res.status(201).json(out);
  });
});

router.post("/:id/unlock", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "unlocking a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getBinder(req.tenantDb!, id))) { res.status(404).json({ error: "binder_not_found" }); return; }
    await assertCanUnlockBinder(req.tenantDb!, await callerRights(req), id);
    const auth = await reauthenticate(req, res);
    if (!auth) return;
    res.json(await unlockBinder(req.tenantDb!, rawDb, actorOf(req), { binderId: id, reason: auth.reason }));
  });
});

// ---------------------------------------------------------------------------
// Lifecycle (migration 113): activate a draft, archive, restore. Lock / unlock
// (above) are the active ⇄ locked transitions. See services/binderLifecycle.ts.
// ---------------------------------------------------------------------------
router.patch("/:id/activate", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "activating a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    res.json({ binder: await activateBinder(req.tenantDb!, rawDb, actorOf(req), id) });
  });
});

router.patch("/:id/archive", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "archiving a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(await archiveBinder(req.tenantDb!, rawDb, { ...actorOf(req), actorId: req.session.userId! }, { binderId: id, reason: body.reason }));
  });
});

router.patch("/:id/restore", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "restoring a binder failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    res.json(await restoreBinder(req.tenantDb!, rawDb, { ...actorOf(req), actorId: req.session.userId! }, id));
  });
});

// ---------------------------------------------------------------------------
// Version history — immutable snapshots recorded at each lock.
// ---------------------------------------------------------------------------
router.get("/:id/versions", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "listing binder versions failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getBinder(req.tenantDb!, id))) { res.status(404).json({ error: "binder_not_found" }); return; }
    res.json({ versions: await listBinderVersions(req.tenantDb!, id) });
  });
});

router.get("/:id/versions/:versionId", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading a binder version failed", async () => {
    const id = parseId(req.params.id);
    const versionId = parseId(req.params.versionId);
    if (id === null || versionId === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const { visibility } = await callerVisibility(req);
    res.json(await getBinderVersion(req.tenantDb!, id, versionId, visibility));
  });
});

// ---------------------------------------------------------------------------
// Filing rules + auto-filing refresh (migration 110).
// ---------------------------------------------------------------------------
router.get("/:id/filing-rule", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "reading a filing rule failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getBinder(req.tenantDb!, id))) { res.status(404).json({ error: "binder_not_found" }); return; }
    const [effective] = await effectiveRules(req.tenantDb!, [id]);
    res.json({
      rule: await getFilingRule(req.tenantDb!, id),
      effective: effective ?? null,
      tree_rule_count: (await listTreeRules(req.tenantDb!, id)).length,
      max_rules: MAX_RULES_PER_TREE,
    });
  });
});

router.put("/:id/filing-rule", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "saving a filing rule failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    res.json({ rule: await setFilingRule(req.tenantDb!, rawDb, actorOf(req), id, (req.body ?? {}) as Record<string, unknown>) });
  });
});

router.delete("/:id/filing-rule", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "removing a filing rule failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    const removed = await deleteFilingRule(req.tenantDb!, rawDb, actorOf(req), id);
    if (!removed) { res.status(404).json({ error: "not_found" }); return; }
    res.status(204).end();
  });
});

/**
 * POST /:id/auto-file — "Auto-File Documents" / "Refresh Auto-Filing".
 * Always user-triggered; runs as an asynchronous bulk job as the caller (whose
 * visibility decides what may be filed) with an in-app + email notification.
 */
router.post("/:id/auto-file", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "starting auto-filing failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    if (!(await getBinder(req.tenantDb!, id))) { res.status(404).json({ error: "binder_not_found" }); return; }
    await requireManage(req, id);
    // Refused up front for a locked binder (deliberate deviation from Veeva,
    // which auto-files into locked binders: here a lock freezes contents).
    await assertBinderUnlocked(req.tenantDb!, id);
    try {
      const jobId = await createBulkJob(rawDb, req.tenantId!, req.session.userId!, {
        action: "binder_autofile", documentIds: [], params: { binder_id: id },
        ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
      });
      startBulkJob(rawDb, req.tenantId!, jobId);
      res.status(202).json({ job_id: jobId, status: "queued", status_url: `/api/documents/bulk/jobs/${jobId}` });
    } catch (e) {
      if (e instanceof BulkJobRejectedError) { res.status(e.status).json({ error: e.code, message: e.message }); return; }
      throw e;
    }
  });
});

// POST /:id/planned — add a planned document slot to a section.
router.post("/:id/planned", async (req: Request, res: Response) => {
  await withBinderErrors(req, res, "adding a planned document failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await requireManage(req, id);
    res.status(201).json({ planned: await createPlanned(req.tenantDb!, rawDb, { ...actorOf(req), actorId: req.session.userId! }, id, (req.body ?? {}) as Record<string, unknown>) });
  });
});

export default router;
