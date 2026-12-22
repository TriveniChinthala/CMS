import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import {
  getOutboundForUser,
  getActiveInboundForUser,
  listEligibleDelegates,
  createDelegation,
  cancelDelegation,
  getById,
  DelegationValidationError,
} from "../services/delegation";
import { sendNotification, userById } from "../services/notifications";

const router: IRouter = Router();
router.use(requireUser);

// GET /api/my-delegation — current user's outbound + inbound + candidates
router.get("/", async (req: Request, res: Response) => {
  const userId = req.session!.userId!;
  const tdb = req.tenantDb!;
  const outbound = await getOutboundForUser(tdb, userId);
  const inbound = await getActiveInboundForUser(tdb, userId);
  const candidates = await listEligibleDelegates(tdb, userId);
  res.json({ outbound, inbound, candidates });
});

// POST /api/my-delegation
router.post("/", async (req: Request, res: Response) => {
  const userId = req.session!.userId!;
  const tdb = req.tenantDb!;
  const body = req.body ?? {};

  try {
    const created = await createDelegation(tdb, userId, {
      delegateUserId: Number(body.delegateUserId),
      startDate: String(body.startDate ?? ""),
      endDate: String(body.endDate ?? ""),
      reason: typeof body.reason === "string" ? body.reason : null,
    });

    // Fire-and-forget notification to delegate.
    const delegateRow = await userById(tdb, created.delegate_user_id);
    if (delegateRow) {
      try {
        await sendNotification({
          tenant_id: req.tenantId!,
          event_type: "delegation_assigned",
          document_id: null,
          recipient_user_ids: [delegateRow.id],
          context: {
            delegator_name: created.delegator_name,
            delegate_name: created.delegate_name,
            start_date: created.start_date,
            end_date: created.end_date,
            reason: created.reason ?? undefined,
            document_url: undefined,
          },
        });
      } catch (e) {
        req.log?.error?.({ err: (e as Error).message }, "delegation_assigned notification failed");
      }
    }

    res.status(201).json(created);
  } catch (e) {
    if (e instanceof DelegationValidationError) {
      const status = e.code === "WINDOW_CONFLICT" ? 409 : 400;
      res.status(status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

// DELETE /api/my-delegation/:id — cancel
router.delete("/:id", async (req: Request, res: Response) => {
  const userId = req.session!.userId!;
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }

  try {
    const before = await getById(tdb, id);
    const cancelled = await cancelDelegation(tdb, id, userId);

    if (before && before.status === "active") {
      try {
        await sendNotification({
          tenant_id: req.tenantId!,
          event_type: "delegation_cancelled",
          document_id: null,
          recipient_user_ids: [cancelled.delegate_user_id],
          context: {
            delegator_name: cancelled.delegator_name,
            delegate_name: cancelled.delegate_name,
            start_date: cancelled.start_date,
            end_date: cancelled.end_date,
            reason: cancelled.reason ?? undefined,
            document_url: undefined,
          },
        });
      } catch (e) {
        req.log?.error?.({ err: (e as Error).message }, "delegation_cancelled notification failed");
      }
    }

    res.json(cancelled);
  } catch (e) {
    if (e instanceof DelegationValidationError) {
      const status = e.code === "NOT_FOUND" ? 404 : e.code === "NOT_OWNER" ? 403 : 400;
      res.status(status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

export default router;
