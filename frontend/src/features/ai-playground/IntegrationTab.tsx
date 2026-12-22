import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { agentKeys, type AgentSessionScope } from "@/features/agent-studio";
import { PanelState } from "@/features/agent-studio/PanelState";
import {
  studioApi,
  type Agent,
  type FeatureCandidate,
  type FeatureIntegration,
} from "@/features/agent-studio/host/studioApi";

const reasonText: Record<string, string> = {
  activated: "The business action uses this mapping.",
  joint_acceptance_required:
    "Ask your CMS administrator to enable Agent execution for this environment.",
  runtime_not_configured: "Agent execution is unavailable. Check Operations for readiness.",
  no_active_binding: "The business action uses built-in processing.",
  incompatible_agent: "The mapped version is not compatible with this feature.",
};

/**
 * Integration: map a published agent version to PI Document Extraction or
 * Harvest Claims (feature_agent_bindings). Lists every active agent so users
 * can see all agents and exact compatibility reasons; the server still checks
 * compatibility and publication before saving a binding.
 */
export function IntegrationTab({ scope }: { scope: AgentSessionScope }) {
  const [params] = useSearchParams();
  const q = useQuery({
    queryKey: [...agentKeys.scope(scope), "features"],
    queryFn: ({ signal }) => studioApi.features(signal),
    retry: false,
  });
  const options = useQuery({
    queryKey: [...agentKeys.scope(scope), "feature-candidates"],
    queryFn: ({ signal }) => studioApi.featureCandidates(signal),
    retry: false,
  });
  const agentsQuery = useQuery({
    queryKey: [...agentKeys.scope(scope), "all-agents"],
    queryFn: ({ signal }) => studioApi.allAgents(signal),
    retry: false,
  });
  const allAgents = (agentsQuery.data?.agents ?? []).filter((a) => a.status === "active");
  return (
    <div className="grid gap-4">
      <h2 className="text-lg font-semibold">Feature Integration</h2>
      <PanelState loading={(q.isPending || options.isPending || agentsQuery.isPending) && !q.error && !options.error && !agentsQuery.error} />
      {(q.error || options.error || agentsQuery.error) && (
        <div role="alert" className="grid gap-2 rounded-md border border-destructive p-4 text-sm">
          <p>{q.error ? "Could not load current feature mappings." : agentsQuery.error ? "Could not load agents." : "Could not check which published Agent versions are compatible."}</p>
          <p className="text-muted-foreground">Retry to refresh the mapping controls.</p>
          <Button className="justify-self-start" variant="outline" disabled={q.isFetching || options.isFetching || agentsQuery.isFetching}
            onClick={() => { void q.refetch(); void options.refetch(); void agentsQuery.refetch(); }}>Retry</Button>
        </div>
      )}
      {q.isSuccess && options.isSuccess && agentsQuery.isSuccess && q.data.features.map((feature) => {
        const candidates = options.data.candidates[feature.feature_key];
        const selection = candidates.find((candidate) => candidate.agent_version_id === params.get("version"));
        return (
          <FeatureCard
            key={feature.feature_key}
            feature={feature}
            allAgents={allAgents}
            candidates={candidates}
            selection={selection}
            scope={scope}
          />
        );
      })}
    </div>
  );
}

function FeatureCard({
  feature,
  scope,
  allAgents,
  candidates,
  selection,
}: {
  feature: FeatureIntegration;
  scope: AgentSessionScope;
  allAgents: Agent[];
  candidates: FeatureCandidate[];
  selection?: FeatureCandidate;
}) {
  const client = useQueryClient();
  const [agentId, setAgentId] = useState(selection?.agent_id ?? feature.binding?.agent_id ?? "");
  const [versionId, setVersionId] = useState(selection?.agent_version_id ?? feature.binding?.agent_version_id ?? "");
  const [confirmDisable, setConfirmDisable] = useState(false);
  const refresh = () =>
    void client.invalidateQueries({ queryKey: [...agentKeys.scope(scope), "features"] });
  const save = useMutation({
    mutationFn: () =>
      studioApi.setBinding(feature.feature_key, { agent_id: agentId, agent_version_id: versionId }),
    onSuccess: refresh,
  });
  const disable = useMutation({
    mutationFn: () => studioApi.deleteBinding(feature.feature_key),
    onSuccess: () => {
      setConfirmDisable(false);
      setAgentId("");
      setVersionId("");
      save.reset();
      refresh();
    },
  });

  const compatibleByAgent = new Map<string, Set<string>>();
  for (const c of candidates) {
    let set = compatibleByAgent.get(c.agent_id);
    if (!set) {
      set = new Set();
      compatibleByAgent.set(c.agent_id, set);
    }
    set.add(c.agent_version_id);
  }
  const agentList = new Map<string, { name: string; compatible: boolean }>();
  if (feature.binding) {
    agentList.set(feature.binding.agent_id, {
      name: feature.binding.agent_name,
      compatible: compatibleByAgent.has(feature.binding.agent_id),
    });
  }
  for (const agent of allAgents) {
    agentList.set(agent.id, {
      name: agent.name,
      compatible: compatibleByAgent.has(agent.id),
    });
  }

  const versionsQuery = useQuery({
    queryKey: [...agentKeys.scope(scope), "agents", agentId, "versions"],
    queryFn: ({ signal }) => studioApi.versions(agentId, signal),
    enabled: Boolean(agentId),
    retry: false,
  });
  const compatibleVersions = candidates.filter((candidate) => candidate.agent_id === agentId);
  const compatibleIds = new Set(compatibleVersions.map((c) => c.agent_version_id));
  const publishedRows = (versionsQuery.data?.versions ?? []).filter((v) => v.status === "published");
  const versionOptions = publishedRows.length
    ? publishedRows.map((v) => ({
        id: v.id,
        version: v.version,
        compatible: compatibleIds.has(v.id),
      }))
    : compatibleVersions.map((v) => ({
        id: v.agent_version_id,
        version: v.version,
        compatible: true,
      }));

  const selectedCompatible = compatibleVersions.find((candidate) => candidate.agent_version_id === versionId);
  const selectedVersionExists = versionOptions.some((v) => v.id === versionId);
  const checkCompatibility = useQuery({
    queryKey: [...agentKeys.scope(scope), "compatibility", feature.feature_key, versionId],
    queryFn: ({ signal }) => studioApi.compatibility(feature.feature_key, versionId, signal),
    enabled: Boolean(versionId) && !selectedCompatible,
    retry: false,
  });

  const unchanged = versionId === (feature.binding?.agent_version_id ?? "");
  const savedAgent = feature.binding;
  const agentIsIncompatible = Boolean(agentId) && !compatibleByAgent.has(agentId);
  return (
    <section
      aria-labelledby={`feature-${feature.feature_key}`}
      className="grid gap-3 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`feature-${feature.feature_key}`} className="font-semibold">
          {feature.label}
        </h3>
        <Badge variant={feature.active ? "default" : "secondary"}>
          {feature.active ? "Active" : feature.binding ? "Mapped, not active" : "Not mapped"}
        </Badge>
      </div>
      <p className="text-sm">
        Business action{" · "}
        <Link className="underline" to={feature.business_path}>
          {feature.feature_key === "pi_extraction" ? "Create from PDF" : "Harvest Claims"}
        </Link>
      </p>
      <p className="text-sm" role="status">
        {reasonText[feature.reason] ?? feature.reason}
      </p>
      {feature.readiness_issues?.map((issue) => <p key={issue} className="text-sm text-destructive">{issue}</p>)}
      {feature.binding && (
        <p className="text-sm">
          Saved mapping{" · "}<strong>{feature.binding.agent_name}</strong> version{" "}
          {feature.binding.agent_version}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          Agent
          <select
            aria-label={`${feature.label} agent`}
            className="h-9 min-w-56 rounded-md border bg-background px-2"
            value={agentId}
            disabled={agentList.size === 0}
            onChange={(e) => {
              setAgentId(e.target.value);
              setVersionId("");
            }}
          >
            <option value="">Select an agent</option>
            {[...agentList].map(([id, info]) => (
              <option key={id} value={id}>
                {info.name}
                {info.compatible ? "" : " (not compatible)"}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Published version
          <select
            aria-label={`${feature.label} version`}
            className="h-9 min-w-40 rounded-md border bg-background px-2"
            value={versionId}
            disabled={!agentId || (!versionOptions.length && !savedAgent)}
            onChange={(e) => setVersionId(e.target.value)}
          >
            <option value="">{agentId && !versionsQuery.isPending && !versionOptions.length ? "No published versions" : "Choose a version"}</option>
            {unchanged && savedAgent && !selectedVersionExists && (
              <option value={savedAgent.agent_version_id}>Version {savedAgent.agent_version}</option>
            )}
            {versionOptions.map((v) => (
              <option key={v.id} value={v.id}>
                Version {v.version}{v.compatible ? "" : " (not compatible)"}
              </option>
            ))}
          </select>
        </label>
        <Button
          disabled={unchanged || save.isPending || !selectedCompatible}
          onClick={() => save.mutate()}
        >
          Save mapping
        </Button>
        {feature.binding && (
          <Button variant="outline" disabled={disable.isPending} onClick={() => setConfirmDisable(true)}>
            Disable mapping
          </Button>
        )}
      </div>
      {selectedCompatible && (
        <p role="status" className="text-sm text-emerald-700">
          {selectedCompatible.result_mode === "review_only"
            ? "Compatible · Review only"
            : selectedCompatible.result_mode === "import_capable"
              ? "Compatible · Eligible results can be reviewed and imported"
              : "Compatible · Result mode unavailable from this CMS version"}
        </p>
      )}
      {!selectedCompatible && versionId && checkCompatibility.data && !checkCompatibility.data.compatible && (
        <div role="alert" className="grid gap-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          <p className="font-medium">This version cannot be mapped to {feature.label}:</p>
          <ul className="list-disc pl-5">
            {checkCompatibility.data.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      {!versionId && agentIsIncompatible && !versionsQuery.isPending && (
        <p className="text-sm text-muted-foreground">
          {versionOptions.length
            ? "Select a published version to see why it is not compatible with this feature."
            : "This agent has no published versions yet. Publish a version in Task Designer before mapping it."}
        </p>
      )}
      {agentList.size === 0 && (
        <p className="text-sm text-muted-foreground">Create and publish an agent in Task Designer to get started.</p>
      )}
      <PanelState error={save.error} />
      <PanelState error={disable.error} />
      {save.isSuccess && <p role="status" className="text-sm">Mapping saved.</p>}
      <ConfirmDialog
        open={confirmDisable}
        onOpenChange={setConfirmDisable}
        title={`Disable the ${feature.label} mapping?`}
        description="The business page stops offering the agent path. Existing jobs and results are kept."
        confirmLabel="Disable mapping"
        onConfirm={() => disable.mutate()}
      />
    </section>
  );
}
