import type { ReactElement } from "react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { FlaskConical } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import type { AgentCapabilities, AgentSessionScope } from "@/features/agent-studio";
import { StudioRoutesProvider, type StudioRoutes } from "@/features/agent-studio/host/studioRoutes";
import { McpToolsTab } from "./McpToolsTab";
import { DesignerTab } from "./DesignerTab";
import { IntegrationTab } from "./IntegrationTab";
import { TestingTab } from "./TestingTab";
import { UsageTab } from "./UsageTab";
import { ApprovalsTab, OperationsTab } from "./ApprovalsTab";

import { playgroundPath } from "./paths";
export { playgroundPath };
const enc = encodeURIComponent;

/** Shared Agent Studio screens link inside the Playground tabs. */
const playgroundRoutes: StudioRoutes = {
  agents: `${playgroundPath}/designer`,
  agent: (id) => `${playgroundPath}/designer/agents/${enc(id)}`,
  version: (a, v) => `${playgroundPath}/designer/agents/${enc(a)}/versions/${enc(v)}`,
  run: (a, v) => `${playgroundPath}/testing?agent=${enc(a)}&version=${enc(v)}`,
  job: (id) => `${playgroundPath}/testing?job=${enc(id)}`,
  runsAnyVersion: true,
  integration: `${playgroundPath}/integration`,
};

const tabs = [
  { path: "designer", label: "Task Designer" },
  { path: "integration", label: "Integration" },
  { path: "testing", label: "Testing" },
  { path: "usage", label: "Usage" },
  { path: "mcp-tools", label: "MCP Tools" },
  { path: "approvals", label: "Approvals" },
  { path: "operations", label: "Operations" },
] as const;

/**
 * Centralized AI Playground (tenant administrators, as before). Agent tabs
 * reuse the Agent Studio components and APIs; every action is re-checked by
 * the backend (requireTenantAdmin for MCP tools, agent permissions elsewhere).
 */
export default function AiPlaygroundPage() {
  const { user, userType, tenant } = useAuth();
  const isTenantAdmin =
    userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  if (!isTenantAdmin || !user || !tenant) {
    return (
      <p role="alert" className="p-8">
        The AI Playground is available to tenant administrators.
      </p>
    );
  }
  const scope: AgentSessionScope = { tenantId: tenant.id, userId: user.id };
  const capabilities = user.agent_capabilities as AgentCapabilities | undefined;
  const agentTab = (node: (c: AgentCapabilities) => ReactElement) =>
    capabilities && capabilities.manage ? (
      node(capabilities)
    ) : (
      <p role="alert">
        Agent Studio management is unavailable for this session.
      </p>
    );
  return (
    <StudioRoutesProvider value={playgroundRoutes}>
      <div
        key={`${tenant.id}:${user.id}`}
        className="mx-auto grid w-full max-w-[96rem] gap-5 p-6"
      >
        <header className="space-y-3 border-b pb-3">
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <FlaskConical className="h-5 w-5" /> AI Playground
          </h1>
          <p className="text-sm text-muted-foreground">
            Configure models, design and publish agents, map them to CMS
            features, test them on synthetic or CMS content, review usage, and
            try the MCP tools.
          </p>
          <nav
            aria-label="AI Playground"
            role="tablist"
            className="flex flex-wrap gap-2"
          >
            {tabs.map(({ path, label }) => (
              <NavLink
                key={path}
                role="tab"
                to={`${playgroundPath}/${path}`}
                className={({ isActive }) =>
                  "rounded-md px-3 py-2 text-sm " +
                  (isActive
                    ? "bg-primary text-primary-foreground"
                    : "hover:bg-muted")
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
        </header>
        <Routes>
          <Route index element={<Navigate to="designer" replace />} />
          <Route
            path="providers"
            element={<Navigate to="../designer/models" replace />}
          />
          <Route
            path="designer/*"
            element={agentTab((c) => (
              <DesignerTab scope={scope} capabilities={c} />
            ))}
          />
          <Route
            path="integration"
            element={agentTab(() => <IntegrationTab scope={scope} />)}
          />
          <Route
            path="testing"
            element={agentTab((c) => (
              <TestingTab scope={scope} capabilities={c} />
            ))}
          />
          <Route
            path="usage"
            element={agentTab((c) => <UsageTab scope={scope} capabilities={c} />)}
          />
          <Route path="mcp-tools" element={<McpToolsTab />} />
          <Route
            path="approvals"
            element={agentTab((c) => <ApprovalsTab scope={scope} capabilities={c} />)}
          />
          <Route path="operations" element={agentTab(() => <OperationsTab scope={scope} />)} />
          <Route path="*" element={<Navigate to="designer" replace />} />
        </Routes>
      </div>
    </StudioRoutesProvider>
  );
}
