import { createContext, useContext } from "react";
import { studioPath } from "./studioApi";

/**
 * Where the shared Agent Studio screens link to. The standalone Agent Studio
 * keeps its own paths (job deep links and notification links depend on them);
 * the AI Playground supplies its tab paths so the same components run there.
 */
export interface StudioRoutes {
  agents: string;
  agent: (agentId: string) => string;
  version: (agentId: string, versionId: string) => string;
  /** Run a published version; `null` hides the action. */
  run: ((agentId: string, versionId: string) => string) | null;
  job: (jobId: string) => string;
  /** The Playground runs any published version through its Testing tab. */
  runsAnyVersion: boolean;
  integration?: string;
}

const enc = encodeURIComponent;
export const defaultStudioRoutes: StudioRoutes = {
  agents: `${studioPath}/agents`,
  agent: (id) => `${studioPath}/agents/${enc(id)}`,
  version: (a, v) => `${studioPath}/agents/${enc(a)}/versions/${enc(v)}`,
  run: (a, v) => `${studioPath}/agents/${enc(a)}/versions/${enc(v)}/run`,
  job: (id) => `${studioPath}/jobs/${enc(id)}`,
  runsAnyVersion: false,
};

const StudioRoutesContext = createContext<StudioRoutes>(defaultStudioRoutes);
export const StudioRoutesProvider = StudioRoutesContext.Provider;
export const useStudioRoutes = () => useContext(StudioRoutesContext);
