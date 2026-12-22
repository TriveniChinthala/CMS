import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  ApprovalsPanel,
  type AgentCapabilities,
  type AgentSessionScope,
} from "@/features/agent-studio";
import { OperationsDashboard } from "@/features/agent-studio/host/StudioAdministration";
import { studioPath } from "@/features/agent-studio/host/studioApi";

/**
 * Approvals in the Playground: the same eligible-task inbox and review panel
 * business reviewers use. Eligibility, self-approval, expiry and
 * re-authentication are enforced by the server exactly as before; reviewer
 * deep links under the Agent Studio path keep working.
 */
export function ApprovalsTab({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const task = params.get("task");
  return (
    <div className="grid gap-3">
      {!capabilities.approve && <p className="text-sm text-muted-foreground">
        Reviewers can open{" "}
        <Link className="underline" to={`${studioPath}/approvals`}>
          the approvals workspace
        </Link>
        .
      </p>}
      <ApprovalsPanel
        scope={scope}
        capabilities={capabilities}
        readOnly={capabilities.runtime_actions !== true}
        selectedTaskId={task}
        onSelectTask={(id) => {
          const next = new URLSearchParams(params);
          if (id) next.set("task", id);
          else next.delete("task");
          setParams(next, { replace: true });
        }}
        onOpenJob={(id) => navigate(`${studioPath}/jobs/${encodeURIComponent(id)}`)}
      />
    </div>
  );
}

export function OperationsTab({ scope }: { scope: AgentSessionScope }) {
  return <OperationsDashboard scope={scope} />;
}
