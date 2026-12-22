/**
 * /api/admin/agencies — the INTERNAL side of the agency portal.
 *
 * Mounted behind requireTenantAdmin in routes/admin/index.ts. Nothing here is
 * reachable by an agency user: the default-deny gate in
 * middleware/blockAgencyUsers.ts refuses them everything outside
 * /portal/agency, and this router additionally sits behind the tenant-admin
 * check, so it takes two independent failures to expose it.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  listAgencies, createAgency, updateAgency,
  listAgencyUsers, createAgencyUser, removeAgencyUser,
  listAgencyPerformance, computeAgencyPerformance,
  AgencyError,
} from "../../services/agency/agency-service.js";

const router: IRouter = Router();

/** AgencyError -> HTTP, in one place so the mapping cannot drift per route. */
function sendAgencyError(res: Response, e: unknown): boolean {
  if (!(e instanceof AgencyError)) return false;
  const status =
    e.code === "not_found" || e.code === "agency_not_found" || e.code === "document_not_found" ? 404
    : e.code === "agency_code_exists" || e.code === "email_already_exists" ? 409
    : 400;
  res.status(status).json({ error: e.code });
  return true;
}

function audit(req: Request, action: string, extra: Record<string, unknown>): void {
  void writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action,
    tenantId: req.tenantId,
    module: "agency",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    ...extra,
  }).catch(() => undefined);
}

function idParam(req: Request, res: Response, name = "id"): number | null {
  const v = Number(req.params[name]);
  if (!Number.isInteger(v) || v <= 0) { res.status(400).json({ error: "invalid_id" }); return null; }
  return v;
}

function numericList(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
}

// --- Agencies ---------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  res.json({ agencies: await listAgencies(req.tenantDb!) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const agency = await createAgency(req.tenantDb!, {
      name: String(body.name ?? ""),
      agencyCode: String(body.agency_code ?? ""),
      primaryContactName: body.primary_contact_name == null ? null : String(body.primary_contact_name),
      primaryContactEmail: body.primary_contact_email == null ? null : String(body.primary_contact_email),
      brandsAuthorized: numericList(body.brands_authorized) ?? [],
    });
    audit(req, "agency.created", {
      entityType: "agency_accounts", entityId: String(agency.id), entityLabel: agency.name,
      targetType: "agency", targetId: agency.id, after: agency,
    });
    res.status(201).json(agency);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id == null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const before = (await listAgencies(req.tenantDb!)).find((a) => a.id === id);
    const agency = await updateAgency(req.tenantDb!, id, {
      name: body.name === undefined ? undefined : String(body.name),
      primaryContactName: body.primary_contact_name === undefined
        ? undefined : (body.primary_contact_name == null ? null : String(body.primary_contact_name)),
      primaryContactEmail: body.primary_contact_email === undefined
        ? undefined : (body.primary_contact_email == null ? null : String(body.primary_contact_email)),
      isActive: body.is_active === undefined ? undefined : Boolean(body.is_active),
      brandsAuthorized: numericList(body.brands_authorized),
    });
    audit(req, "agency.updated", {
      entityType: "agency_accounts", entityId: String(id), entityLabel: agency.name,
      targetType: "agency", targetId: id, before, after: agency,
    });
    res.json(agency);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// --- Agency users -----------------------------------------------------------

router.get("/:id/users", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id == null) return;
  res.json({ users: await listAgencyUsers(req.tenantDb!, id) });
});

/**
 * Create an external agency login.
 *
 * The password is supplied by the administrator provisioning the account, is
 * bcrypt-hashed before storage, and is never echoed back in the response — the
 * admin is expected to hand it over out of band and have the user change it.
 */
router.post("/:id/users", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id == null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const agencyRole = body.agency_role === "lead" ? "lead" : "contributor";
  try {
    const user = await createAgencyUser(rawDb, req.tenantId!, id, {
      email: String(body.email ?? ""),
      name: String(body.name ?? ""),
      password: String(body.password ?? ""),
      agencyRole,
    });
    audit(req, "agency.user_created", {
      entityType: "agency_users", entityId: String(user.agency_user_id),
      entityLabel: `${user.email} (agency ${id})`,
      targetType: "user", targetId: user.user_id,
      // Deliberately no password field, hashed or otherwise, in the audit row.
      after: { agency_id: id, email: user.email, name: user.name, agency_role: user.agency_role },
    });
    res.status(201).json(user);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

router.delete("/:id/users/:userId", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  const userId = idParam(req, res, "userId");
  if (id == null || userId == null) return;
  try {
    await removeAgencyUser(req.tenantDb!, id, userId);
    audit(req, "agency.user_removed", {
      entityType: "agency_users", entityId: String(userId),
      entityLabel: `user ${userId} removed from agency ${id}`,
      targetType: "user", targetId: userId,
      before: { agency_id: id, user_id: userId },
      reason: "agency access revoked",
    });
    res.json({ ok: true });
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// --- Performance ------------------------------------------------------------

router.get("/performance", async (req: Request, res: Response) => {
  const agencyRaw = Number(req.query.agency_id);
  const agencyId = Number.isInteger(agencyRaw) && agencyRaw > 0 ? agencyRaw : null;
  res.json({ periods: await listAgencyPerformance(req.tenantDb!, agencyId) });
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Force a recompute for one agency and period, without waiting for the cron. */
router.post("/:id/performance/recompute", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id == null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const from = String(body.period_start ?? "");
  const to = String(body.period_end ?? "");
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    res.status(400).json({ error: "invalid_period" });
    return;
  }
  res.json(await computeAgencyPerformance(rawDb, req.tenantId!, id, from, to));
});

export default router;
