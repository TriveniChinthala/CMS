/**
 * Distribution lists — /api/distribution-lists.
 *
 * A TOP-LEVEL resource, not an /admin one, for the same reason
 * /email-distribution, /document-binders and /review-meetings are: an audience
 * is a shared working object that people running campaigns need, and burying it
 * under /admin would put it out of their reach. The admin PAGE that manages
 * them is a UI placement, not an authorization boundary.
 *
 * THE GATE IS SPLIT, exactly as routes/admin/claims.ts and
 * routes/admin/controlled-vocabularies.ts split theirs:
 *
 *   READS  — any tenant user. The publish dialog (feature 3) is used by every
 *            author and must be able to list lists to pick one. A read-gate
 *            here would make the dialog unusable for exactly the people it is
 *            for.
 *   WRITES — requireTenantAdmin. Creating or editing an audience decides who
 *            receives this tenant's approved material; that is administration.
 *
 * MEMBER READS carry the same gate as list reads, and that is a deliberate
 * choice rather than an oversight: a list's members are colleagues, roles and
 * business contacts, not patients. The genuinely sensitive per-person record —
 * who actually RECEIVED a given piece of approved promotional material — lives
 * in publication_recipients, and that is gated on being able to read the
 * document behind it (see routes/publications.ts).
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { writeAudit } from "../services/audit.js";
import {
  DistributionListError,
  addMembers,
  createDistributionList,
  deleteDistributionList,
  getDistributionList,
  listDistributionLists,
  listMembers,
  removeMember,
  resolveListMembers,
  updateDistributionList,
} from "../services/publishing/distribution-lists.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "publishing",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof DistributionListError) {
      const status =
        e.code === "list_not_found" || e.code === "member_not_found" ? 404
          : e.code === "duplicate_name" || e.code === "list_full" ? 409
            : 400;
      res.status(status).json({ error: e.code, message: e.message, details: e.details });
      return;
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Reads — any tenant user
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  const activeOnly = req.query.active === "true";
  res.json({ lists: await listDistributionLists(req.tenantDb!, { activeOnly }) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const list = await getDistributionList(req.tenantDb!, id);
  if (!list) { res.status(404).json({ error: "list_not_found" }); return; }
  res.json({
    ...list,
    members: await listMembers(req.tenantDb!, id),
    // Honest about the unimplemented half of `list_type` — see the service
    // header. The UI says so rather than implying rules are being applied.
    dynamic_unevaluated: list.list_type === "dynamic",
  });
});

router.get("/:id/members", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    res.json({ members: await listMembers(req.tenantDb!, id) });
  });
});

/**
 * What this list actually expands to RIGHT NOW — roles resolved to holders,
 * duplicates collapsed. The publish dialog shows this so an author can see
 * that "Medical Reviewers" means eleven people before they send to it.
 */
router.get("/:id/resolved", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const recipients = await resolveListMembers(req.tenantDb!, id);
    res.json({ recipients, count: recipients.length });
  });
});

// ---------------------------------------------------------------------------
// Writes — tenant admin
// ---------------------------------------------------------------------------

router.post("/", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  await handle(res, async () => {
    const list = await createDistributionList(req.tenantDb!, {
      name: body.name,
      description: body.description,
      list_type: body.list_type,
      dynamic_rules: body.dynamic_rules,
      createdBy: req.session.userId!,
    });
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "distribution_list_created",
      entityType: "distribution_list",
      entityId: list.id,
      entityLabel: list.name,
      after: list,
      result: "success",
    });
    res.status(201).json(list);
  });
});

router.patch("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getDistributionList(req.tenantDb!, id);
    const list = await updateDistributionList(
      req.tenantDb!, id, (req.body ?? {}) as Record<string, unknown>,
    );
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "distribution_list_updated",
      entityType: "distribution_list",
      entityId: id,
      entityLabel: list.name,
      before, after: list,
      result: "success",
    });
    res.json(list);
  });
});

router.delete("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getDistributionList(req.tenantDb!, id);
    await deleteDistributionList(req.tenantDb!, id);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "distribution_list_deleted",
      entityType: "distribution_list",
      entityId: id,
      entityLabel: before?.name ?? null,
      before,
      result: "success",
    });
    res.status(204).end();
  });
});

/**
 * Bulk add. Reports per-member outcomes rather than failing the batch — an
 * audience is built by pasting a spreadsheet, and a 400 with no indication of
 * which row is wrong is unusable. A single member is accepted as a one-element
 * batch.
 */
router.post("/:id/members", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(body.members)
    ? (body.members as Array<Record<string, unknown>>)
    : body.member_type !== undefined
      ? [body]
      : null;
  if (entries === null) {
    res.status(400).json({ error: "invalid_request", message: "members[] or member_type required." });
    return;
  }
  await handle(res, async () => {
    const result = await addMembers(req.tenantDb!, id, entries);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "distribution_list_members_added",
      entityType: "distribution_list",
      entityId: id,
      after: { added: result.added.length, duplicates: result.duplicates, invalid: result.invalid.length },
      result: result.invalid.length > 0 ? "partial" : "success",
    });
    res.status(201).json(result);
  });
});

router.delete("/:id/members/:memberId", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const memberId = parseId(req.params.memberId);
  if (id === null || memberId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    await removeMember(req.tenantDb!, id, memberId);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "distribution_list_member_removed",
      entityType: "distribution_list",
      entityId: id,
      before: { member_id: memberId },
      result: "success",
    });
    res.status(204).end();
  });
});

export default router;
