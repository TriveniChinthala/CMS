import { runtimeConfiguration } from "./featureRegistry.js";
import { config } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { AwsSqsAdapter } from "./sqsAdapter.js";
import { dispatchAgentOutbox } from "./outboxDispatcher.js";
import { consumeAgentResponses, finalizeDatabaseCompletions } from "./responseConsumer.js";
import { expireDueApprovals } from "./approvals.js";
import { regularHarvestAllowed } from "./catalog.js";
export function startAgentRuntime(): () => Promise<void> {
  const c = config.agentStudio;
  const readiness = runtimeConfiguration();
  if (!readiness.configured && readiness.reason !== "activation_boundary_in_future") {
    logger.info({ reason: readiness.reason }, "Agent SQS runtime disabled");
    return async () => {};
  }
  const adapter = new AwsSqsAdapter({
    region: c.sqsRegion!,
    isolatedEndpoint: c.isolatedAwsEndpoint,
  });
  let stopped = false;
  const active = new Set<Promise<void>>();
  function poll(kind: string, fn: () => Promise<unknown>, interval: number) {
    let busy = false;
    return setInterval(
      () => {
        if (stopped || busy) return;
        busy = true;
        const p = fn()
          .then(
            (stats) => {
              logger.debug(
                { component: kind, stats },
                "Agent queue poll completed",
              );
            },
            () => {
              logger.error({ component: kind }, "Agent queue poll failed");
            },
          )
          .finally(() => {
            busy = false;
            active.delete(p);
          });
        active.add(p);
      },
      interval,
    ).unref();
  }
  const tenants = c.regular ? [c.regular.tenantId] : undefined;
  const a = poll("outbox", () =>
    dispatchAgentOutbox(adapter, c.requestsQueueUrl!, tenants, c.regular?.newJobsSince),
    c.dispatcherPollMs,
  );
  const b = c.responsesQueueUrl ? poll("responses", () =>
    consumeAgentResponses(adapter, c.responsesQueueUrl!, tenants, c.regular?.newJobsSince),
    c.consumerPollMs,
  ) : undefined;
  const database = poll("database-completion", () =>
    finalizeDatabaseCompletions(tenants, c.regular?.newJobsSince), c.consumerPollMs,
  );
  const tenant = c.regular?.tenantId;
  const approvals = tenant && regularHarvestAllowed(tenant)
    ? poll("approval-expiry", () => expireDueApprovals(tenant), 30_000) : undefined;
  return async () => {
    stopped = true;
    clearInterval(a);
    clearInterval(b);
    clearInterval(database);
    clearInterval(approvals);
    await Promise.allSettled([...active]);
    adapter.destroy();
  };
}
