import type { JobFilters } from "./types";
export interface AgentSessionScope {
  tenantId: number;
  userId: number;
}
export const agentKeys = {
  all: ["agent-studio"] as const,
  scope: (s: AgentSessionScope) =>
    [...agentKeys.all, s.tenantId, s.userId] as const,
  jobs: (s: AgentSessionScope) => [...agentKeys.scope(s), "jobs"] as const,
  list: (s: AgentSessionScope, filters: JobFilters) =>
    [...agentKeys.jobs(s), "list", filters] as const,
  job: (s: AgentSessionScope, id: string) =>
    [...agentKeys.jobs(s), id] as const,
  resource: (s: AgentSessionScope, id: string, resource: string) =>
    [...agentKeys.job(s, id), resource] as const,
  approvals: (s: AgentSessionScope) =>
    [...agentKeys.scope(s), "approvals"] as const,
  review: (s: AgentSessionScope, id: string) =>
    [...agentKeys.approvals(s), id] as const,
};
