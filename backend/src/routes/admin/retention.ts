/**
 * Retention policies and the retention dashboard (F16 / F19).
 *
 * Mounted at /api/admin/retention-policies and /api/admin/retention behind
 * requireTenantAdmin — a retention policy decides how long a company keeps the
 * evidence of what it put in market, which is not a per-user preference.
 *
 * NOTHING HERE DELETES A DOCUMENT. `POST /retention/sweep` runs the same sweep
 * the nightly job runs, which flags for review and never destroys; see
 * services/retention.ts.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  CLASSIFICATIONS,
  RETENTION_ACTIONS,
  RETENTION_APPLIES_TO,
  RETENTION_SCOPE_TYPES,
  RetentionError,
  createPolicy,
  getPolicy,
  getRetentionStatus,
  listPolicies,
  listReviewItems,
  resolveReviewItem,
  runRetentionSweepForTenant,
  updatePolicy,
} from "../../services/retention.js";

const router: IRouter = Router();

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sendRetentionError(res: Response, e: RetentionError): void {
  const status = e.code === "policy_not_found" ? 404 : e.code === "duplicate_scope" ? 409 : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "compliance",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

router.get("/policies/vocabulary", (_req: Request, res: Response) => {
  res.json({
    scope_types: RETENTION_SCOPE_TYPES,
    actions: RETENTION_ACTIONS,
    applies_to: RETENTION_APPLIES_TO,
    classifications: CLASSIFICATIONS,
  });
});

router.get("/policies", async (req: Request, res: Response) => {
  res.json({ policies: await listPolicies(req.tenantDb!) });
});

router.post("/policies", async (req: Request, res: Response) => {
  try {
    const policy = await createPolicy(req.tenantDb!, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "retention_policy.create",
      entityType: "retention_policy",
      entityId: String(policy.id),
      entityLabel: policy.name,
      targetType: "retention_policy",
      targetId: policy.id,
      after: {
        name: policy.name, scope_type: policy.scope_type, scope_value: policy.scope_value,
        retention_period_days: policy.retention_period_days, retention_action: policy.retention_action,
      },
    }).catch(() => undefined);
    res.status(201).json({ policy });
  } catch (e) {
    if (e instanceof RetentionError) { sendRetentionError(res, e); return; }
    throw e;
  }
});

router.patch("/policies/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getPolicy(req.tenantDb!, id);
  try {
    const policy = await updatePolicy(req.tenantDb!, id, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "retention_policy.update",
      entityType: "retention_policy",
      entityId: String(id),
      entityLabel: policy.name,
      targetType: "retention_policy",
      targetId: id,
      // The period itself is audited: shortening a retention period is a
      // records-management decision somebody may later have to account for.
      before: before
        ? { retention_period_days: before.retention_period_days, retention_action: before.retention_action, is_active: before.is_active }
        : undefined,
      after: {
        retention_period_days: policy.retention_period_days,
        retention_action: policy.retention_action,
        is_active: policy.is_active,
      },
    }).catch(() => undefined);
    res.json({ policy });
  } catch (e) {
    if (e instanceof RetentionError) { sendRetentionError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Status / dashboard
// ---------------------------------------------------------------------------

router.get("/status", async (req: Request, res: Response) => {
  res.json(await getRetentionStatus(rawDb, req.tenantId!));
});

router.get("/review-items", async (req: Request, res: Response) => {
  const status = typeof req.query.status === "string" ? req.query.status : "open";
  res.json({ items: await listReviewItems(req.tenantDb!, { status }) });
});

router.post("/review-items/:id/resolve", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const resolution = typeof (req.body ?? {}).resolution === "string"
    ? req.body.resolution.trim() : "";
  if (!resolution) {
    res.status(400).json({ error: "resolution_required", message: "Record what was decided." });
    return;
  }
  await resolveReviewItem(req.tenantDb!, id, req.session.userId!, resolution);
  void writeAudit(rawDb, {
    ...auditCtx(req),
    action: "retention_review.resolve",
    entityType: "retention_review_item",
    entityId: String(id),
    targetType: "retention_review_item",
    targetId: id,
    after: { resolution },
  }).catch(() => undefined);
  res.json({ ok: true });
});

/**
 * Run the sweep now, for this tenant only. Same function the nightly job calls,
 * so it cannot behave differently — and like the job, it flags and never deletes.
 */
router.post("/sweep", async (req: Request, res: Response) => {
  const result = await runRetentionSweepForTenant(rawDb, req.tenantId!);
  void writeAudit(rawDb, {
    ...auditCtx(req),
    action: "retention.sweep",
    targetType: "tenant",
    targetId: req.tenantId ?? null,
    after: result,
  }).catch(() => undefined);
  res.json(result);
});

// ---------------------------------------------------------------------------
// Aliases for the /retention-policies mount
//
// This one router is mounted at BOTH /api/admin/retention-policies and
// /api/admin/retention (see routes/admin/index.ts), so that the policy CRUD
// reads as /retention-policies — matching every other reference-data mount in
// that file — while the dashboard reads as /retention/status.
//
// Registered LAST on purpose: "/:id" would otherwise swallow "/status",
// "/policies", "/review-items" and "/sweep", which Express matches in
// registration order.
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  res.json({ policies: await listPolicies(req.tenantDb!) });
});

router.post("/", async (req: Request, res: Response) => {
  try {
    res.status(201).json({ policy: await createPolicy(req.tenantDb!, req.body ?? {}) });
  } catch (e) {
    if (e instanceof RetentionError) { sendRetentionError(res, e); return; }
    throw e;
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    res.json({ policy: await updatePolicy(req.tenantDb!, id, req.body ?? {}) });
  } catch (e) {
    if (e instanceof RetentionError) { sendRetentionError(res, e); return; }
    throw e;
  }
});

export default router;
