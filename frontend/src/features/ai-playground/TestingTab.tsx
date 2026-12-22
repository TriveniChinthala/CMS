import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  JobsPanel,
  agentKeys,
  type AgentCapabilities,
  type AgentSessionScope,
  type DetailPanel,
} from "@/features/agent-studio";
import { PanelState } from "@/features/agent-studio/PanelState";
import { studioApi, type AgentVersion } from "@/features/agent-studio/host/studioApi";
import { DocumentPicker, HarvestSourceForm, type HarvestSelection } from "./CmsSources";
import {
  TaxonomyInput,
  emptyTaxonomy,
  type TaxonomyValue,
} from "@/features/agent-studio/business/TaxonomyInput";
import type { RuntimeStatus } from "@/features/agent-studio/host/studioApi";
import { playgroundPath } from "./paths";
import {
  buildInputs,
  declaredInputs,
  inputKind,
  isHarvestProfile,
  type InputValue,
} from "./runInputs";

/**
 * Testing: run a published version with inputs generated from its workflow
 * input schema, then monitor steps, logs, results and usage. Every run is a
 * test run (trigger_type "test"); the server refuses to import its results.
 */
export function TestingTab({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const [params, setParams] = useSearchParams();
  const agentId = params.get("agent") ?? "";
  const versionId = params.get("version") ?? "";
  const jobId = params.get("job") ?? undefined;
  const panelParam = params.get("panel");
  const panel: DetailPanel =
    panelParam === "logs" || panelParam === "steps" ? panelParam : "results";
  const set = (next: Record<string, string | undefined>) => {
    const merged = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) merged.set(k, v);
      else merged.delete(k);
    }
    setParams(merged, { replace: true });
  };
  const agents = useQuery({
    queryKey: [...agentKeys.scope(scope), "agents", "testing"],
    queryFn: ({ signal }) => studioApi.allAgents(signal),
    retry: false,
  });
  const versions = useQuery({
    queryKey: [...agentKeys.scope(scope), "agents", agentId, "versions"],
    queryFn: ({ signal }) => studioApi.versions(agentId, signal),
    enabled: Boolean(agentId),
    retry: false,
  });
  const runtime = useQuery({
    queryKey: [...agentKeys.scope(scope), "runtime"],
    queryFn: ({ signal }) => studioApi.runtime(signal),
    retry: false,
    refetchInterval: 30_000,
  });
  const published = (versions.data?.versions ?? []).filter((v) => v.status === "published");
  const version = published.find((v) => v.id === versionId);
  const activeAgents = (agents.data?.agents ?? []).filter((a) => a.status === "active");
  return (
    <div className="grid gap-5">
      <PanelState error={runtime.error} retry={() => void runtime.refetch()} />
      {runtime.data && (!runtime.data.configured || runtime.data.worker.state === "delayed") && (
        <p className="text-sm text-destructive" role="status">
          {runtime.data.configured ? "Some executions are taking longer than expected." : "Test execution is unavailable."}{" "}
          <Link className="underline" to={`${playgroundPath}/operations`}>Check Operations</Link>
        </p>
      )}
      <section className="grid gap-3" aria-labelledby="testing-heading">
        <h2 id="testing-heading" className="text-lg font-semibold">
          Test Agent
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">
            Agent
            <select
              aria-label="Test agent"
              className="h-9 min-w-56 rounded-md border bg-background px-2"
              value={agentId}
              onChange={(e) => set({ agent: e.target.value, version: undefined, job: undefined })}
            >
              <option value="">Choose an agent</option>
              {activeAgents
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="grid gap-1 text-sm">
            Published version
            <select
              aria-label="Test version"
              className="h-9 min-w-40 rounded-md border bg-background px-2"
              value={versionId}
              disabled={!agentId}
              onChange={(e) => set({ version: e.target.value, job: undefined })}
            >
              <option value="">Choose a version</option>
              {published.map((v) => (
                <option key={v.id} value={v.id}>
                  Version {v.version}
                </option>
              ))}
            </select>
          </label>
        </div>
        <PanelState error={agents.error || versions.error} />
        {agents.isSuccess && activeAgents.length === 0 && (
          <p className="text-sm">
            No agents yet.{" "}
            <Link className="underline" to={`${playgroundPath}/designer`}>
              Create one in Task Designer
            </Link>
            , publish it, then test it here.
          </p>
        )}
        {agentId && versions.isSuccess && published.length === 0 && (
          <p className="text-sm">Publish a version in Task Designer before testing it.</p>
        )}
        {version && (
          <RunForm
            key={version.id}
            scope={scope}
            version={version}
            runtime={runtime.data}
            onSubmitted={(id) => set({ job: id, panel: undefined })}
          />
        )}
      </section>
        <section className="grid gap-2" aria-labelledby="history-heading">
          <h3 id="history-heading" className="font-semibold">Recent Test Runs</h3>
          <JobsPanel
            key={agentId}
            scope={scope}
            capabilities={capabilities}
            agentId={agentId || undefined}
            usageScope={{ trigger: "test" }}
            recent={{
              agentNames: new Map((agents.data?.agents ?? []).map((agent) => [agent.id, agent.name])),
              action: "View result",
              empty: "No test runs yet. Select a published version to run a test.",
            }}
            allowImport={false}
            allowCancellation={capabilities.runtime_actions === true}
            selectedJobId={jobId}
            onSelectJob={(id) => set({ job: id ?? undefined, panel: undefined })}
            panel={panel}
            onPanelChange={(next) => set({ panel: next === "results" ? undefined : next })}
          />
        </section>
    </div>
  );
}

function RunForm({
  scope,
  version,
  runtime,
  onSubmitted,
}: {
  scope: AgentSessionScope;
  version: AgentVersion;
  runtime?: RuntimeStatus;
  onSubmitted: (jobId: string) => void;
}) {
  const [taxonomies, setTaxonomies] = useState<Record<string, TaxonomyValue>>({});
  const client = useQueryClient();
  const declared = declaredInputs(version.spec_json);
  const harvest = isHarvestProfile(declared);
  const needsDocument = harvest || Object.values(declared).some((type) => {
    const kind = inputKind(type);
    return kind === "document" || kind === "documents";
  });
  const sourceBlocked = runtime?.immutable_sources_configured === false && needsDocument;
  const [values, setValues] = useState<Record<string, InputValue>>({});
  const [harvestSel, setHarvestSel] = useState<HarvestSelection | null>(null);
  const harvestSourcesMissing = harvest && !harvestSel;
  const [error, setError] = useState<Error | null>(null);
  const intent = useRef<{ serialized: string; key: string } | null>(null);
  const run = useMutation({
    mutationFn: async () => {
      // Structured taxonomies become the declared JSON value; their required
      // codes fill an empty list[str] input named required_section_codes.
      const merged = { ...values };
      for (const [name, type] of Object.entries(declared)) {
        if (inputKind(type) !== "taxonomy") continue;
        const t = taxonomies[name] ?? emptyTaxonomy;
        if (!t.taxonomy.taxonomy_id.trim() || !t.taxonomy.version.trim() || !t.taxonomy.entries.length)
          throw new Error("Provide the approved taxonomy, including its name, version and sections.");
        merged[name] = { text: JSON.stringify(t.taxonomy) };
        if (declared.required_section_codes && !(values.required_section_codes?.text ?? "").trim())
          merged.required_section_codes = { text: t.required.join(",") };
      }
      const body = harvest
        ? { harvest: harvestSel }
        : { inputs: buildInputs(declared, merged) };
      if (harvest && !harvestSel) throw new Error("Select a document with readable PDF attachments and an applicable approved PI.");
      const serialized = JSON.stringify(body);
      if (intent.current?.serialized !== serialized)
        intent.current = { serialized, key: crypto.randomUUID() };
      return harvest
        ? studioApi.runHarvest({
            ...harvestSel!,
            agent_version_id: version.id,
            test_run: true,
            idempotency_key: intent.current.key,
          })
        : studioApi.run({
            agent_version_id: version.id,
            inputs: (body as { inputs: Record<string, unknown> }).inputs,
            trigger_type: "test",
            idempotency_key: intent.current.key,
          });
    },
    onSuccess: ({ job }) => {
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
      onSubmitted(job.id);
    },
    onError: (e) => setError(e as Error),
  });
  const update = (name: string, patch: InputValue) =>
    setValues((v) => ({ ...v, [name]: { ...v[name], ...patch } }));
  return (
    <form
      className="grid gap-3 rounded-lg border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        if (!run.isPending && runtime?.configured && !sourceBlocked && !harvestSourcesMissing) run.mutate();
      }}
    >
      <h3 className="font-medium">Required Inputs</h3>
      {!Object.keys(declared).length && <p className="text-sm text-muted-foreground">This workflow is ready to run without additional inputs.</p>}
      {harvest ? (
        <HarvestSourceForm scope={scope} onChange={setHarvestSel} />
      ) : (
        Object.entries(declared).map(([name, type]) => {
          const kind = inputKind(type);
          const displayName = name === "file" && kind === "document" ? "Document" :
            name.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
          const v = values[name] ?? {};
          if (kind === "document" || kind === "documents")
            return (
              <DocumentPicker
                key={name}
                scope={scope}
                label={displayName}
                multiple={kind === "documents"}
                value={v.documents ?? []}
                onChange={(documents) => update(name, { documents })}
              />
            );
          if (kind === "taxonomy")
            return (
              <TaxonomyInput
                key={name}
                label={displayName}
                value={taxonomies[name] ?? emptyTaxonomy}
                onChange={(t) => setTaxonomies((all) => ({ ...all, [name]: t }))}
              />
            );
          if (kind === "boolean")
            return (
              <label key={name} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={v.checked === true}
                  onChange={(e) => update(name, { checked: e.target.checked })}
                />
                {displayName}
              </label>
            );
          const multiline = kind === "json" || kind === "strings";
          const fromTaxonomy = name === "required_section_codes" && Object.keys(taxonomies).length > 0;
          return (
            <label key={name} className="grid gap-1 text-sm">
              {displayName}
              {multiline ? (
                <Textarea
                  aria-label={name}
                  rows={kind === "strings" ? 3 : 6}
                  placeholder={
                    kind === "strings"
                      ? fromTaxonomy
                        ? "Leave empty to use the sections ticked as required above"
                        : "One value per line or comma separated"
                      : "JSON"
                  }
                  value={v.text ?? ""}
                  onChange={(e) => update(name, { text: e.target.value })}
                />
              ) : (
                <Input
                  aria-label={name}
                  type={kind === "number" ? "number" : "text"}
                  value={v.text ?? ""}
                  onChange={(e) => update(name, { text: e.target.value })}
                />
              )}
            </label>
          );
        })
      )}
      <PanelState error={error} />
      {runtime && !runtime.configured && (
        <p role="alert" className="text-sm text-destructive">
          Ask the CMS operator to restore Agent execution before running a test.
        </p>
      )}
      {sourceBlocked && <p role="status" className="text-sm text-destructive">
        Ask the CMS operator to enable versioned document storage before testing this workflow.
      </p>}
      {harvestSourcesMissing && !sourceBlocked && <p className="text-sm text-muted-foreground">
        Select a document with a brand and molecule, at least one versioned PDF, and PI sections with evidence text.
      </p>}
      <Button className="justify-self-start" disabled={run.isPending || !runtime?.configured || sourceBlocked || harvestSourcesMissing}>
        {run.isPending ? "Submitting…" : "Run test"}
      </Button>
    </form>
  );
}
