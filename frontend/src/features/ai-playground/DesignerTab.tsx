import { NavLink, Route, Routes } from "react-router-dom";
import type { AgentCapabilities, AgentSessionScope } from "@/features/agent-studio";
import { AgentList, AgentVersions, VersionEditor } from "@/features/agent-studio/host/AgentVersions";
import { Catalog, ModelManagement, PromptManagement } from "@/features/agent-studio/host/StudioAdministration";
import { playgroundPath } from "./paths";

/**
 * Task Designer: the existing agent list, metadata, versions and visual/YAML
 * Designer, with AI Designer generation enabled. Generated drafts load into the
 * editor only; saving and publishing stay explicit, confirmed actions.
 */
export function DesignerTab({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const sub = [
    { to: `${playgroundPath}/designer`, label: "Agents", end: true },
    { to: `${playgroundPath}/designer/tools`, label: "Tool registry", end: false },
    { to: `${playgroundPath}/designer/prompts`, label: "Prompts", end: false },
    { to: `${playgroundPath}/designer/models`, label: "Models", end: false },
  ];
  return (
    <div className="grid gap-4">
      <nav aria-label="Task Designer" className="flex flex-wrap gap-2 text-sm">
        {sub.map(({ to, label, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            className={({ isActive }) =>
              "rounded-md border px-3 py-1 " + (isActive ? "bg-muted font-medium" : "hover:bg-muted")
            }
          >
            {label}
          </NavLink>
        ))}
      </nav>
      <Routes>
        <Route index element={<AgentList scope={scope} manage={capabilities.manage} />} />
        <Route path="agents/:agentId" element={<AgentVersions scope={scope} capabilities={capabilities} />} />
        <Route
          path="agents/:agentId/versions/:versionId"
          element={<VersionEditor scope={scope} manage={capabilities.manage} canRun={capabilities.run} allowGeneration />}
        />
        <Route path="tools" element={<Catalog scope={scope} />} />
        <Route path="prompts" element={<PromptManagement scope={scope} />} />
        <Route path="models" element={capabilities.manage && <ModelManagement scope={scope} />} />
      </Routes>
    </div>
  );
}
