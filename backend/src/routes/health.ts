import { Router, type IRouter, type Request, type Response } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { config } from "../config/env";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok", time: new Date().toISOString() });
  res.json(data);
});

// Public like /healthz, so it reports only up/down: never the service URL or
// the upstream error text.
async function checkPreMlrHealth(_req: Request, res: Response): Promise<void> {
  const preMlrUrl = config.preMlrApiUrl;
  if (!preMlrUrl) {
    res.status(503).json({ status: "not_configured" });
    return;
  }
  try {
    const response = await fetch(`${preMlrUrl}/health`, { signal: AbortSignal.timeout(3000) });
    res.status(response.ok ? 200 : 503).json({ status: response.ok ? "ok" : "degraded" });
  } catch {
    res.status(503).json({ status: "unavailable" });
  }
}

router.get("/health/pre-mlr", checkPreMlrHealth);
router.get("/healthz/pre-mlr", checkPreMlrHealth);

export default router;
