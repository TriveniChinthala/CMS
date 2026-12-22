import { Agent as HttpAgent } from "node:http";

export interface RegularAgentDeployment {
  tenantId: number;
  newJobsSince: string;
  toolPins: Record<string, string>;
  account: string;
  region: string;
  sourceBucket: string;
  sourcePrefixes: string[];
}

export function resolveRegularAgentDeployment(c: {
  enabled: boolean; isolated: boolean; account?: string; tenant?: number; since?: string; pins?: string;
  requests?: string; responses?: string; region?: string; pinSources: boolean; verifySources: boolean;
  completionMode?: "sqs" | "database";
  sourceBucket?: string; prefixTemplates?: string;
}): RegularAgentDeployment | null {
  if (!c.enabled) return null;
  const { account, tenant, since, region, requests, responses } = c;
  if (c.isolated || !account || !/^[0-9]{12}$/.test(account) || !tenant || !region || !/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/.test(region) ||
      /^(cn-|us-gov-|us-iso)/.test(region) || !since || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(since) ||
      !Number.isFinite(Date.parse(since)) || !c.pinSources || !c.verifySources) {
    throw new Error("Regular Agent activation requires an explicit tenant, AWS account, region, UTC new-job boundary and immutable source settings");
  }
  const base = `https://sqs.${region}.amazonaws.com/${account}/`;
  if (!requests || (!responses && c.completionMode !== "database") || requests === responses ||
      [requests, ...(responses ? [responses] : [])].some((url) => !url.startsWith(base) || !/^[A-Za-z0-9_-]{1,80}$/.test(url.slice(base.length)))) {
    throw new Error("Regular Agent activation requires distinct standard SQS queues in the configured AWS account and region");
  }
  let toolPins: unknown;
  try { toolPins = JSON.parse(c.pins ?? "null"); } catch { throw new Error("Invalid regular Worker tool fingerprint JSON"); }
  if (!toolPins || typeof toolPins !== "object" || Array.isArray(toolPins) || !Object.keys(toolPins).length ||
      Object.entries(toolPins).some(([pin, digest]) => !/^[a-z][a-z0-9_]*@\d+\.\d+\.\d+$/.test(pin) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
    throw new Error("Regular Agent activation requires exact tool fingerprints from the Worker preflight");
  }
  const bucket = c.sourceBucket;
  let templates: unknown;
  try { templates = JSON.parse(c.prefixTemplates ?? "null"); } catch { throw new Error("Invalid regular Worker source prefix JSON"); }
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes("..") ||
      !Array.isArray(templates) || !templates.length || templates.some((prefix) => typeof prefix !== "string" ||
        !/^(?:[A-Za-z0-9_-]+\/)*\{tenant\}\/(?:[A-Za-z0-9_-]+\/)*$/.test(prefix))) {
    throw new Error("Regular Agent activation requires a source bucket and tenant-scoped source prefixes matching the Worker");
  }
  return {
    tenantId: tenant, newJobsSince: since, toolPins: toolPins as Record<string, string>, account, region,
    sourceBucket: bucket, sourcePrefixes: (templates as string[]).map((prefix) => prefix.replace("{tenant}", String(tenant))),
  };
}

function isLoopbackEndpoint(endpoint: string): boolean {
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(endpoint)?.[1];
  return port !== undefined && Number(port) <= 65535;
}

export function resolveIsolatedAgentAwsEndpoint(c: {
  nodeEnv: string;
  isolatedTest: boolean;
  endpoint: string | null;
  metadataDisabled: boolean;
}): string | null {
  if (!c.isolatedTest && c.endpoint === null) return null;
  if (
    c.nodeEnv !== "test" ||
    !c.isolatedTest ||
    !c.metadataDisabled ||
    c.endpoint === null ||
    !isLoopbackEndpoint(c.endpoint)
  ) {
    throw new Error(
      "Agent AWS isolation requires NODE_ENV=test, explicit opt-in, metadata discovery disabled, and a literal loopback endpoint",
    );
  }
  return c.endpoint;
}

/**
 * Local activation of the shared contracts (exact provider pins, Harvest, D04,
 * approval, cancellation and D03 tools) agreed for local integration only. It is
 * refused outside an isolated test runtime and always in production.
 */
export function resolveAgentLocalActivation(c: {
  nodeEnv: string;
  isolatedTest: boolean;
  requested: boolean;
}): boolean {
  if (!c.requested) return false;
  if (c.nodeEnv === "production" || !c.isolatedTest)
    throw new Error(
      "AGENT_LOCAL_ACTIVATION is permitted only with AGENT_ISOLATED_TEST outside production",
    );
  return true;
}

export function agentAwsClientOverrides(isolatedEndpoint: string | null) {
  if (isolatedEndpoint === null) return { ignoreConfiguredEndpointUrls: true };
  if (!isLoopbackEndpoint(isolatedEndpoint))
    throw new Error("Invalid isolated Agent AWS endpoint");
  return {
    endpoint: isolatedEndpoint,
    credentials: {
      accessKeyId: "isolated-local",
      secretAccessKey: "isolated-local",
    },
    ignoreConfiguredEndpointUrls: true,
    requestHandler: { httpAgent: new HttpAgent({ keepAlive: true }) },
  };
}

export function isIsolatedAgentQueueUrl(
  queueUrl: string,
  endpoint: string,
): boolean {
  if (!isLoopbackEndpoint(endpoint) || !queueUrl.startsWith(endpoint + "/"))
    return false;
  try {
    const url = new URL(queueUrl);
    return (
      url.origin === new URL(endpoint).origin &&
      !!url.pathname.replaceAll("/", "").length &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/** Pure validation: no SDK clients or network operations. */
export function agentRuntimeReadiness(c: {
  requestsQueueUrl: string | null;
  responsesQueueUrl: string | null;
  completionMode?: "sqs" | "database";
  sqsRegion: string | null;
  isolatedAwsEndpoint?: string | null;
}): { ready: boolean; reason: string } {
  if (!c.requestsQueueUrl || (!c.responsesQueueUrl && c.completionMode !== "database") || !c.sqsRegion)
    return { ready: false, reason: "queue_urls_and_region_required" };
  try {
    const a = new URL(c.requestsQueueUrl),
      b = c.responsesQueueUrl ? new URL(c.responsesQueueUrl) : undefined;
    if (c.isolatedAwsEndpoint != null) {
      const endpoint = c.isolatedAwsEndpoint;
      if (
        !isIsolatedAgentQueueUrl(c.requestsQueueUrl, endpoint) ||
        (c.responsesQueueUrl && !isIsolatedAgentQueueUrl(c.responsesQueueUrl, endpoint))
      )
        return {
          ready: false,
          reason: "isolated_queues_must_match_loopback_endpoint",
        };
    } else if (
      [a, ...(b ? [b] : [])].some(
        (u) =>
          u.protocol !== "https:" ||
          u.username ||
          u.password ||
          u.search ||
          u.hash ||
          !u.pathname.replaceAll("/", "").length,
      )
    )
      return { ready: false, reason: "invalid_queue_url" };
    if (a.href.replace(/\/$/, "") === b?.href.replace(/\/$/, ""))
      return { ready: false, reason: "request_response_queues_must_differ" };
  } catch {
    return { ready: false, reason: "invalid_queue_url" };
  }
  return { ready: true, reason: "configured" };
}
