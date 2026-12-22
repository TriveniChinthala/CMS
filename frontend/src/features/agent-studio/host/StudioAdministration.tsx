import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { agentKeys, type AgentSessionScope } from "..";
import { formatTime, readableJobStatus } from "../types";
import { objectValue } from "../designer/designerModel";
import { JsonPreview, PanelState } from "../PanelState";
import { studioApi, type Prompt } from "./studioApi";
import { useStudioRoutes } from "./studioRoutes";

export { Catalog } from "./ToolRegistry";

export { ModelManagement } from "./ModelManagement";

export function PromptManagement({ scope }: { scope: AgentSessionScope }) {
  const client = useQueryClient();
  const [error, setError] = useState<Error | null>(null);
  const [prefill, setPrefill] = useState<Prompt | null>(null);
  const key = [...agentKeys.scope(scope), "prompts"];
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => studioApi.prompts(signal),
    retry: false,
  });
  const prompt = useMutation({
    mutationFn: studioApi.createPrompt,
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (prompt.isPending) return;
    prompt.reset();
    setError(null);
    const values = new FormData(event.currentTarget);
    const schema = String(values.get("schema")).trim();
    let variables_schema: Prompt["variables_schema"] = null;
    if (schema) {
      try {
        const parsed: unknown = JSON.parse(schema);
        if (!objectValue(parsed)) throw new Error();
        variables_schema = parsed;
      } catch {
        setError(new Error("Enter the variables schema as a JSON object."));
        return;
      }
    }
    const promptKey = String(values.get("key")).trim();
    const systemPrompt = String(values.get("prompt"));
    if (!promptKey || !systemPrompt.trim()) return;
    prompt.mutate({
      prompt_key: promptKey,
      system_prompt: systemPrompt,
      variables_schema,
    });
  }
  return (
    <section className="grid gap-4">
      <h2 className="text-lg font-semibold">Prompts</h2>
      <form
        key={prefill?.id ?? "new"}
        id="prompt-form"
        className="grid gap-3 rounded-lg border p-4"
        onSubmit={submit}
      >
        {prefill && (
          <p role="status" className="text-sm">
            New version of <code>{prefill.prompt_key}</code> (currently v{prefill.version}).{" "}
            <button type="button" className="underline" onClick={() => setPrefill(null)}>
              Start a new key instead
            </button>
          </p>
        )}
        <label className="grid gap-1 text-sm">
          Prompt key
          <Input name="key" required maxLength={120} defaultValue={prefill?.prompt_key} readOnly={!!prefill} />
        </label>
        <label className="grid gap-1 text-sm">
          System prompt
          <Textarea name="prompt" required maxLength={100000} rows={6} defaultValue={prefill?.system_prompt} />
        </label>
        <details className="rounded-md border p-3 text-sm">
          <summary className="cursor-pointer font-medium">Advanced settings</summary>
          <label className="mt-2 grid gap-1">
            Variables schema (optional JSON object)
            <Textarea name="schema" defaultValue={prefill?.variables_schema ? JSON.stringify(prefill.variables_schema, null, 2) : ""} />
          </label>
        </details>
        <Button className="justify-self-start" disabled={prompt.isPending}>
          Create prompt version
        </Button>
        <PanelState error={error || prompt.error} />
        {prompt.isSuccess && (
          <p role="status" className="text-sm">
            Created {prompt.data.prompt.prompt_key} v
            {prompt.data.prompt.version}.
          </p>
        )}
      </form>
      <PanelState error={query.error} loading={query.isPending} />
      {!query.error &&
        query.data?.prompts.map((row) => (
          <details key={row.id} className="rounded-lg border p-3">
            <summary className="cursor-pointer font-medium">
              {row.prompt_key} v{row.version} ·{" "}
              {row.tenant_id === null ? "Global" : "Tenant"}
            </summary>
            <p className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm">
              {row.system_prompt}
            </p>
            <details className="mt-2 text-sm">
              <summary className="cursor-pointer">Advanced details</summary>
              {row.variables_schema && <JsonPreview value={row.variables_schema} />}
              <p className="break-all text-xs text-muted-foreground">SHA-256 {row.prompt_sha256}</p>
            </details>
            {row.tenant_id !== null && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-2"
                onClick={() => {
                  setPrefill(row);
                  document.getElementById("prompt-form")?.scrollIntoView({ behavior: "smooth" });
                }}
              >
                Create a new version of this key
              </Button>
            )}
          </details>
        ))}
    </section>
  );
}

export function FeatureMappings({ scope }: { scope: AgentSessionScope }) {
  const query = useQuery({
    queryKey: [...agentKeys.scope(scope), "bindings"],
    queryFn: ({ signal }) => studioApi.bindings(signal),
    retry: false,
  });
  return (
    <section className="grid gap-3">
      <h2 className="text-lg font-semibold">Feature mappings</h2>
      <p className="text-sm text-muted-foreground">
        Business entry-point activation is pending joint acceptance.
      </p>
      <PanelState
        error={query.error}
        loading={query.isPending}
        retry={() => void query.refetch()}
      />
      {!query.error && query.data?.bindings.length === 0 && (
        <p>No mapped versions.</p>
      )}
      {!query.error &&
        query.data?.bindings.map((row) => (
          <div className="rounded-lg border p-3 text-sm" key={row.id}>
            <strong>{row.feature_key}</strong> · {row.agent_name} v
            {row.agent_version} ·{" "}
            {row.is_active ? "Current binding" : "Previous binding"}
          </div>
        ))}
    </section>
  );
}

export function OperationsDashboard({ scope }: { scope: AgentSessionScope }) {
  const routes = useStudioRoutes();
  const query = useQuery({
    queryKey: [...agentKeys.scope(scope), "operations"],
    queryFn: ({ signal }) => studioApi.operations(signal),
    retry: false,
    refetchInterval: 30000,
  });
  const runtime = useQuery({
    queryKey: [...agentKeys.scope(scope), "runtime"],
    queryFn: ({ signal }) => studioApi.runtime(signal),
    retry: false,
    refetchInterval: 30000,
  });
  const data = query.error ? undefined : query.data;
  return (
    <section className="grid gap-3">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Operations</h2>
        <Button
          variant="outline"
          disabled={query.isFetching || runtime.isFetching}
          onClick={() => { void query.refetch(); void runtime.refetch(); }}
        >
          Refresh
        </Button>
      </div>
      <PanelState error={runtime.error} loading={runtime.isPending} />
      {runtime.data && (
        <div className="grid gap-2 rounded-lg border p-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">Agent runtime</h3>
            <Badge variant={runtime.data.configured ? "secondary" : "destructive"}>
              {runtime.data.configured ? "Configured" : "Action required"}
            </Badge>
          </div>
          {!runtime.data.configured && <p>{runtime.data.message}</p>}
          <p>{runtime.data.worker.state === "active" ? "Recent Worker activity observed." : runtime.data.worker.message}</p>
          {runtime.data.worker.last_activity_at && <p className="text-muted-foreground">Last activity {formatTime(runtime.data.worker.last_activity_at)}</p>}
          <p>Versioned document sources {runtime.data.immutable_sources_configured ? "enabled" : "require configuration"}.</p>
        </div>
      )}
      <PanelState error={query.error} loading={query.isPending} />
      {data && (
        <>
          <section className="grid gap-2 rounded-lg border p-4">
            <h3 className="font-semibold">Job activity</h3>
            {data.jobs.length ? (
              <ul className="flex flex-wrap gap-2 text-sm">
                {data.jobs.map((job) => <li key={job.status}>
                  <Badge variant={job.status === "FAILED" ? "destructive" : "outline"}>{readableJobStatus(job.status)} · {job.count}</Badge>
                </li>)}
              </ul>
            ) : <p className="text-sm text-muted-foreground">No executions reported.</p>}
            {(data.dispatch_events.length > 0 || !!data.response_outbox?.failed) &&
              <p className="text-sm">Some events need attention. Open diagnostics for delivery details.</p>}
          </section>
          <details className="space-y-3 rounded-lg border p-4 text-sm">
          <summary className="cursor-pointer font-semibold">Delivery diagnostics</summary>
          <dl className="grid gap-3 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt>Pending dispatch</dt>
              <dd>{data.outbox.pending}</dd>
            </div>
            <div>
              <dt>Retrying dispatch</dt>
              <dd>{data.outbox.retrying}</dd>
            </div>
            <div>
              <dt>Failed dispatch</dt>
              <dd>{data.outbox.failed}</dd>
            </div>
            <div>
              <dt>Oldest pending dispatch</dt>
              <dd>{formatTime(data.outbox.oldest_pending_at)}</dd>
            </div>
            {data.response_outbox && (
              <>
                <div>
                  <dt>Pending Worker responses</dt>
                  <dd>{data.response_outbox.pending}</dd>
                </div>
                <div>
                  <dt>Retrying Worker responses</dt>
                  <dd>{data.response_outbox.retrying}</dd>
                </div>
                <div>
                  <dt>Failed Worker responses</dt>
                  <dd>{data.response_outbox.failed}</dd>
                </div>
                <div>
                  <dt>Oldest pending Worker response</dt>
                  <dd>{formatTime(data.response_outbox.oldest_pending_at)}</dd>
                </div>
              </>
            )}
            <div>
              <dt>Expired execution leases</dt>
              <dd>{data.leases.expired}</dd>
            </div>
            <div>
              <dt>Expired pending approvals</dt>
              <dd>{data.approvals.expired_pending}</dd>
            </div>
          </dl>
          <h3 className="font-semibold">Undelivered dispatch events</h3>
          {data.dispatch_events.length === 0 && (
            <p>No undelivered events reported.</p>
          )}
          {data.dispatch_events.map((event) => (
            <div
              key={event.id}
              className="grid gap-1 rounded-lg border p-3 text-sm"
            >
              <Link
                className="break-all underline"
                to={routes.job(event.job_id)}
              >
                {event.job_id}
              </Link>
              <p>
                {event.status} · Attempts: {event.attempts} · Next attempt:{" "}
                {formatTime(event.next_attempt_at)}
              </p>
              {event.last_error && (
                <p>Open the job logs for failure details.</p>
              )}
            </div>
          ))}
          </details>
        </>
      )}
    </section>
  );
}
