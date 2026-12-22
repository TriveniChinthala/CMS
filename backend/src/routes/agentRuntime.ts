import { json, Router } from "express";
import { config } from "../config/env.js";
import { AgentStudioError } from "../services/agentStudio/agents.js";
import {
  completeViaTenantAnthropic,
  executePinnedCompletionWithReplay,
  verifyWorkerCompletionToken,
  type AuthenticatedCompletionWorker,
} from "../services/agentStudio/pinnedCompletion.js";

type CompletionScope = AuthenticatedCompletionWorker & { secret: string };
const parseCompletion = json({ limit: "2mb", inflate: false });

/**
 * Authenticated internal Worker completion endpoint.
 * The supplied key is bound to one server-configured tenant and Worker identity.
 */
export function createAgentRuntimeRouter(
  scope: () => CompletionScope | null,
  complete: typeof completeViaTenantAnthropic = completeViaTenantAnthropic,
) {
  const router = Router();
  router.post("/completions", async (req, res) => {
    try {
      const allowed = scope();
      const worker = verifyWorkerCompletionToken(req.headers.authorization, allowed?.secret);
      if (!allowed || worker.tenantId !== allowed.tenantId || worker.workerId !== allowed.workerId) {
        throw new AgentStudioError(403, "completion_worker_scope_mismatch", "The completion key is scoped to a different Worker identity.");
      }
      await new Promise<void>((resolve, reject) => {
        parseCompletion(req, res, (err?: { status?: number }) => {
          if (!err) return resolve();
          if (err.status === 413) {
            return reject(new AgentStudioError(413, "completion_request_too_large", "The completion request exceeds the 2 MB limit."));
          }
          reject(new AgentStudioError(400, "invalid_completion_json", "The completion request must contain uncompressed JSON."));
        });
      });
      const result = await executePinnedCompletionWithReplay({ ...worker, release: allowed.release }, req.body, complete);
      res.json(result);
    } catch (err) {
      if (err instanceof AgentStudioError) {
        res.status(err.status).json({ error: err.code, detail: err.message });
        return;
      }
      req.log?.error(
        {
          errorType: err instanceof Error ? err.name : "UnknownError",
          errorStatus: (err as { status?: number })?.status ?? null,
          errorMessage: err instanceof Error ? err.message.slice(0, 240) : null,
        },
        "Agent completion failed",
      );
      res.status(500).json({ error: "internal_error" });
    }
  });
  return router;
}

export default createAgentRuntimeRouter(() => {
  const {
    regular,
    localActivation,
    isolatedTest,
    workerCompletionSecret: secret,
    workerCompletionWorkerId: workerId,
    workerCompletionTenantId,
  } = config.agentStudio;
  if (!secret || !workerId) return null;
  if (regular) return { secret, tenantId: regular.tenantId, workerId, release: regular };
  if (localActivation && isolatedTest && workerCompletionTenantId) {
    return { secret, tenantId: workerCompletionTenantId, workerId };
  }
  return null;
});
