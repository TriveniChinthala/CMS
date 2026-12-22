import { Router, type IRouter } from "express";
import { z } from "zod";
import { pipeline } from "node:stream/promises";
import { requireUser } from "../middleware/auth.js";
import { agentAccess, studioErrors } from "../services/agentStudio/http.js";
import {
  getApprovalReview,
  listApprovals,
  decideApproval,
  openApprovalSource,
} from "../services/agentStudio/approvals.js";
import { verifySessionPassword } from "../services/passwordVerification.js";
import { db } from "../db/pg/index.js";
const router: IRouter = Router();
router.use(requireUser, agentAccess("agents.approve"));
router.get("/", async (req, res) => {
  res.json({
    tasks: await listApprovals(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
    ),
  });
});
router.get("/:taskId/review", async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.taskId).success) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  res.json(
    await getApprovalReview(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
      String(req.params.taskId),
    ),
  );
});
const body = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    comment: z.string().max(4000).optional(),
    decision_payload: z.record(z.unknown()).optional(),
    password: z.string().max(1024).optional(),
  })
  .strict();
router.get("/:taskId/source/:index", async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.taskId);
  const index = z.coerce.number().int().min(0).max(7).safeParse(req.params.index);
  if (!id.success || !index.success) {
    res.status(400).json({ error: "invalid_source" });
    return;
  }
  const stream = await openApprovalSource(req.tenantDb!, req.tenantId!, req.session.userId!, id.data, index.data);
  res.set({ "Content-Type": "application/pdf", "Cache-Control": "private, no-store", "Content-Disposition": "inline" });
  await pipeline(stream, res);
});
router.post("/:taskId/decide", async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.taskId).success) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const p = body.safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  let verified = false;
  if (p.data.password) {
    const v = await verifySessionPassword(
      db,
      req.sessionID,
      req.session.userId!,
      req.tenantId!,
      p.data.password,
    );
    if (!v.ok) {
      res.status(v.status).json({ error: v.error });
      return;
    }
    verified = true;
  }
  res.json(
    await decideApproval(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
      String(req.params.taskId),
      p.data,
      verified,
    ),
  );
});
router.use(studioErrors);
export default router;
