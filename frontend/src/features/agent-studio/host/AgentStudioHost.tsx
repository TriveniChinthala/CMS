import {
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import { pageAllowed } from "@/lib/tenantMenu";
import { ApprovalsPanel, JobsPanel } from "..";
import type { AgentCapabilities, AgentSessionScope, DetailPanel } from "..";
import { canReadJobs } from "../types";
import { AgentList, AgentVersions, VersionEditor } from "./AgentVersions";
import { RunWorkflow } from "./RunWorkflow";
import {
  Catalog,
  ModelManagement,
  PromptManagement,
  FeatureMappings,
  OperationsDashboard,
} from "./StudioAdministration";
import { studioPath } from "./studioApi";

export function AgentStudioHost() {
  const { user, tenant } = useAuth();
  const capabilities = user?.agent_capabilities;
  if (
    !user ||
    !tenant ||
    !capabilities ||
    !canReadJobs(capabilities) ||
    !pageAllowed(studioPath, tenant.enabled_menu_items)
  ) {
    return (
      <p role="alert" className="p-6">
        Agent Studio is unavailable for this session.
      </p>
    );
  }
  return (
    <StudioRoutes
      key={`${tenant.id}:${user.id}`}
      scope={{ tenantId: tenant.id, userId: user.id }}
      capabilities={capabilities}
    />
  );
}

function StudioRoutes({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const deny = (
    <p role="alert">Your session does not have access to this page.</p>
  );
  const links = [
    { path: "agents", label: "Agents", enabled: true },
    { path: "tools", label: "Tools", enabled: true },
    { path: "jobs", label: "Jobs", enabled: true },
    { path: "approvals", label: "Approvals", enabled: capabilities.approve },
    { path: "models", label: "Models", enabled: capabilities.manage },
    { path: "prompts", label: "Prompts", enabled: capabilities.manage },
    {
      path: "bindings",
      label: "Feature mappings",
      enabled: capabilities.manage,
    },
    { path: "operations", label: "Operations", enabled: capabilities.manage },
  ];
  return (
    <div className="mx-auto grid w-full max-w-[96rem] gap-5">
      <header className="space-y-3 border-b pb-3">
        <h1 className="text-2xl font-semibold">Agent Studio</h1>
        <nav aria-label="Agent Studio" className="flex flex-wrap gap-2">
          {links
            .filter(({ enabled }) => enabled)
            .map(({ path, label }) => (
              <NavLink
                key={path}
                to={`${studioPath}/${path}`}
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
        <Route
          index
          element={<Navigate to={`${studioPath}/agents`} replace />}
        />
        <Route
          path="agents"
          element={<AgentList scope={scope} manage={capabilities.manage} />}
        />
        <Route
          path="agents/:agentId"
          element={<AgentVersions scope={scope} capabilities={capabilities} />}
        />
        <Route
          path="agents/:agentId/versions/:versionId"
          element={<VersionEditor scope={scope} manage={capabilities.manage} canRun={capabilities.run} />}
        />
        <Route
          path="agents/:agentId/versions/:versionId/run"
          element={capabilities.run ? <RunWorkflow scope={scope} /> : deny}
        />
        <Route path="tools" element={<Catalog scope={scope} />} />
        <Route
          path="jobs"
          element={<JobRoute scope={scope} capabilities={capabilities} />}
        />
        <Route
          path="jobs/:jobId"
          element={<JobRoute scope={scope} capabilities={capabilities} />}
        />
        <Route
          path="approvals"
          element={
            capabilities.approve ? (
              <ApprovalRoute scope={scope} capabilities={capabilities} />
            ) : (
              deny
            )
          }
        />
        <Route
          path="approvals/:taskId"
          element={
            capabilities.approve ? (
              <ApprovalRoute scope={scope} capabilities={capabilities} />
            ) : (
              deny
            )
          }
        />
        <Route
          path="models"
          element={
            capabilities.manage ? <ModelManagement scope={scope} /> : deny
          }
        />
        <Route
          path="prompts"
          element={
            capabilities.manage ? <PromptManagement scope={scope} /> : deny
          }
        />
        <Route
          path="bindings"
          element={
            capabilities.manage ? <FeatureMappings scope={scope} /> : deny
          }
        />
        <Route
          path="operations"
          element={
            capabilities.manage ? <OperationsDashboard scope={scope} /> : deny
          }
        />
        <Route
          path="*"
          element={
            <p>
              Page not found.{" "}
              <Link className="underline" to={studioPath}>
                Open Agent Studio
              </Link>
            </p>
          }
        />
      </Routes>
    </div>
  );
}

function JobRoute({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const { jobId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const tab = params.get("panel");
  const panel: DetailPanel =
    tab === "logs" || tab === "results" ? tab : "steps";
  return (
    <JobsPanel
      scope={scope}
      capabilities={capabilities}
      // Cancellation and reviewer-confirmed import are offered only in an
      // activated runtime (server capability); the routes enforce them again.
      allowCancellation={capabilities.runtime_actions === true}
      allowImport={capabilities.runtime_actions === true}
      selectedJobId={jobId}
      onSelectJob={(id) =>
        navigate(
          id
            ? `${studioPath}/jobs/${encodeURIComponent(id)}`
            : `${studioPath}/jobs`,
        )
      }
      panel={panel}
      onPanelChange={(next) =>
        setParams(next === "steps" ? {} : { panel: next }, { replace: true })
      }
    />
  );
}

function ApprovalRoute({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const { taskId } = useParams();
  const navigate = useNavigate();
  return (
    <ApprovalsPanel
      scope={scope}
      capabilities={capabilities}
      readOnly={capabilities.runtime_actions !== true}
      selectedTaskId={taskId}
      onSelectTask={(id) =>
        navigate(
          id
            ? `${studioPath}/approvals/${encodeURIComponent(id)}`
            : `${studioPath}/approvals`,
        )
      }
      onOpenJob={(id) =>
        navigate(`${studioPath}/jobs/${encodeURIComponent(id)}`)
      }
    />
  );
}
