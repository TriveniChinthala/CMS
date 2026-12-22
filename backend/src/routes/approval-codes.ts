import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { verifySessionPassword } from "../services/passwordVerification.js";
import {
  searchApprovalCodes,
  getApprovalCodeDetail,
  revokeApprovalCode,
  ApprovalCodeValidationError,
} from "../services/approvalCodeRegistry.js";

const router: IRouter = Router();
router.use(requireUser);

// ---------------------------------------------------------------------------
// GET /api/approval-codes — searchable, filterable, paginated registry.
//
// Read access is intentionally tenant-wide rather than per-document: an
// approval code is the artefact a regulator or a field team asks about by
// number ("what is HET-GLY-0042?"), usually without knowing which document it
// belongs to. Every row is still tenant-scoped by the tenantDb wrapper.
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const num = (v: string | undefined): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  try {
    const page = await searchApprovalCodes(req.tenantDb!, {
      q: q.q ?? null,
      status: q.status ?? null,
      brandId: num(q.brand_id),
      countryCode: q.country_code ?? null,
      dateFrom: q.date_from ?? null,
      dateTo: q.date_to ?? null,
      page: num(q.page) ?? 1,
      pageSize: num(q.page_size) ?? 25,
    });
    res.json(page);
  } catch (e) {
    req.log?.error({ err: (e as Error).message }, "approval code registry search failed");
    res.status(500).json({ error: "search_failed" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/approval-codes/:code — full detail for one code.
// ---------------------------------------------------------------------------
router.get("/:code", async (req: Request, res: Response) => {
  const code = String(req.params.code);
  const detail = await getApprovalCodeDetail(req.tenantDb!, code);
  if (!detail) { res.status(404).json({ error: "not_found" }); return; }
  res.json(detail);
});

// ---------------------------------------------------------------------------
// POST /api/approval-codes/:code/revoke — tenant-admin + password re-auth.
//
// Revoking voids the approval the code represents, so it cascades a
// "needs attention" flag onto the document, anything citing it, and its
// translations — reusing the flags this codebase already has for that, not a
// new one. See services/approvalCodeRegistry.ts.
// ---------------------------------------------------------------------------
router.post("/:code/revoke", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { reason?: unknown; password?: unknown };
  const reason = typeof body.reason === "string" ? body.reason : "";

  const outcome = await verifySessionPassword(
    rawDb, req.session.id, req.session.userId!, req.tenantId!,
    typeof body.password === "string" ? body.password : "",
  );
  if (!outcome.ok) { res.status(outcome.status).json({ error: outcome.error }); return; }

  try {
    const result = await revokeApprovalCode(
      rawDb, req.tenantId!, req.session.userId!, String(req.params.code), reason,
    );
    res.json(result);
  } catch (e) {
    if (e instanceof ApprovalCodeValidationError) {
      res.status(400).json({ error: "revoke_invalid", message: e.message }); return;
    }
    req.log?.error({ err: (e as Error).message }, "approval code revoke failed");
    res.status(500).json({ error: (e as Error).message });
  }
});

export default router;
