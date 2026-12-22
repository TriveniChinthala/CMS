import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  JobsPanel,
  agentKeys,
  type AgentCapabilities,
  type AgentSessionScope,
} from "@/features/agent-studio";
import { PanelState } from "@/features/agent-studio/PanelState";
import { studioApi, type UsageRow } from "@/features/agent-studio/host/studioApi";

const day = 86_400_000;
const fmt = (n: number | null | undefined) =>
  n == null ? "—" : new Intl.NumberFormat().format(n);
const dur = (ms: number | null | undefined) =>
  ms == null ? "—" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

/**
 * Usage: tenant totals and breakdowns from Agent Studio jobs and their
 * Worker-reported token counters, with synchronous CMS AI usage shown
 * separately. No prices are computed or invented.
 */
export function UsageTab({
  scope,
  capabilities,
}: {
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const [days, setDays] = useState(30);
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const [trigger, setTrigger] = useState<"all" | "business" | "test">("all");
  const [drill, setDrill] = useState<string | null>(null);
  const [job, setJob] = useState<string | null>(null);
  const range = useMemo(() => {
    if (custom) return { from: new Date(custom.from).toISOString(), to: new Date(new Date(custom.to).getTime() + day).toISOString() };
    const to = new Date();
    return { from: new Date(to.getTime() - days * day).toISOString(), to: to.toISOString() };
  }, [days, custom]);
  const q = useQuery({
    queryKey: [...agentKeys.scope(scope), "usage", range.from, range.to, trigger],
    queryFn: ({ signal }) => studioApi.usage({ ...range, trigger }, signal),
    retry: false,
  });
  const t = q.data?.agent_jobs.totals;
  const [fromText, setFromText] = useState("");
  const [toText, setToText] = useState("");
  return (
    <div className="grid gap-5">
      <h2 className="text-lg font-semibold">Usage</h2>
      <div className="flex flex-wrap items-end gap-2">
        {[7, 30, 90].map((d) => (
          <Button
            key={d}
            variant={!custom && days === d ? "default" : "outline"}
            size="sm"
            onClick={() => {
              setJob(null);
              setCustom(null);
              setDays(d);
            }}
          >
            Last {d} days
          </Button>
        ))}
        <label className="grid gap-1 text-sm">
          From
          <Input type="date" aria-label="From date" value={fromText} onChange={(e) => setFromText(e.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">
          To
          <Input type="date" aria-label="To date" value={toText} onChange={(e) => setToText(e.target.value)} />
        </label>
        <Button
          size="sm"
          variant="outline"
          disabled={!fromText || !toText || fromText > toText}
          onClick={() => { setJob(null); setCustom({ from: fromText, to: toText }); }}
        >
          Apply range
        </Button>
        <label className="grid gap-1 text-sm">
          Runs
          <select
            aria-label="Run type"
            className="h-9 rounded-md border bg-background px-2"
            value={trigger}
            onChange={(e) => {
              setJob(null);
              setTrigger(e.target.value as typeof trigger);
            }}
          >
            <option value="all">All runs</option>
            <option value="business">Business runs</option>
            <option value="test">Test runs</option>
          </select>
        </label>
      </div>
      <PanelState loading={q.isPending} error={q.error} retry={() => void q.refetch()} />
      {t && (
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          {[
            ["Total executions", fmt(t.jobs)],
            ["Completed", fmt(t.succeeded)],
            ["Failed", fmt(t.failed)],
            ["Pending approvals", fmt(t.pending_approvals)],
            ["Average duration", dur(t.duration_ms_avg)],
          ].map(([label, value]) => (
            <Card key={label}><CardContent className="space-y-1 p-4">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums">{value}</dd>
            </CardContent></Card>
          ))}
        </dl>
      )}
      {q.data && (
        <>
          <UsageTable
            title="Executions by Agent"
            rows={q.data.agent_jobs.by_agent}
            first={(r) => (
              <button className="underline" onClick={() => { setJob(null); setDrill(r.agent_id ?? null); }}>
                {r.agent_name}
              </button>
            )}
          />
          <UsageTable title="Reported Workflow Model Usage" rows={q.data.agent_jobs.by_model} first={(r) => r.model} models />
          <details className="space-y-3 rounded-lg border p-3">
            <summary className="cursor-pointer font-medium">Version breakdown and CMS AI usage</summary>
          <UsageTable
            title="Executions by version"
            rows={q.data.agent_jobs.by_version}
            first={(r) => `${r.agent_name} v${r.agent_version}`}
          />
          <UsageTable
            title="AI Designer requests (workflow drafts)"
            rows={q.data.sync_ai.filter((r) => r.surface === "agent_designer")}
            first={(r) => r.model ?? "—"}
            sync
          />
          <UsageTable
            title="Other synchronous CMS AI features (AI audit trail, counted separately)"
            rows={q.data.sync_ai.filter((r) => r.surface !== "agent_designer")}
            first={(r) => `${r.surface} · ${r.model}`}
            sync
          />
          <ul className="list-disc pl-5 text-xs text-muted-foreground">
            {q.data.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
          </details>
        </>
      )}
      {q.data && (
        <section className="grid gap-2">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold">{drill ? `Recent Executions · ${q.data.agent_jobs.by_agent.find((row) => row.agent_id === drill)?.agent_name ?? "Selected agent"}` : "Recent Executions"}</h3>
            {drill && <Button size="sm" variant="ghost" onClick={() => { setDrill(null); setJob(null); }}>
              Show all agents
            </Button>}
          </div>
          <JobsPanel
            key={JSON.stringify([drill, range, trigger])}
            scope={scope}
            capabilities={capabilities}
            agentId={drill ?? undefined}
            usageScope={{ ...range, trigger }}
            allowImport={false}
            allowCancellation={false}
            selectedJobId={job ?? undefined}
            onSelectJob={(id) => setJob(id ?? null)}
            recent={{
              agentNames: new Map(q.data.agent_jobs.by_agent.flatMap((row) =>
                row.agent_id && row.agent_name ? [[row.agent_id, row.agent_name] as const] : [])),
              action: "View execution",
              empty: "No executions match these filters.",
            }}
          />
        </section>
      )}
    </div>
  );
}

function UsageTable({
  title,
  rows,
  first,
  models,
  sync,
}: {
  title: string;
  rows: UsageRow[];
  first: (r: UsageRow) => React.ReactNode;
  models?: boolean;
  sync?: boolean;
}) {
  return (
    <section className="grid gap-2">
      <h3 className="font-semibold">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No usage in this range.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="px-3 py-2">{sync ? "Feature · model" : models ? "Model" : "Agent"}</th>
                {sync ? (
                  <>
                    <th className="px-3 py-2 text-right">Calls</th>
                    <th className="px-3 py-2 text-right">Failed</th>
                  </>
                ) : models ? (
                  <>
                    <th className="px-3 py-2 text-right">Jobs</th>
                    <th className="px-3 py-2 text-right">Steps</th>
                  </>
                ) : (
                  <>
                    <th className="px-3 py-2 text-right">Jobs</th>
                    <th className="px-3 py-2 text-right">Succeeded</th>
                    <th className="px-3 py-2 text-right">Failed</th>
                    <th className="px-3 py-2 text-right">Cancelled</th>
                  </>
                )}
                <th className="px-3 py-2 text-right">Avg duration</th>
                <th className="px-3 py-2 text-right">Input tokens</th>
                <th className="px-3 py-2 text-right">Output tokens</th>
                <th className="px-3 py-2 text-right">Total tokens</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r, i) => (
                <tr key={i}>
                  <td className="px-3 py-2">{first(r)}</td>
                  {sync ? (
                    <>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {fmt(r.calls)}
                        {!!r.estimated_calls && (
                          <div className="text-[11px] text-amber-700" title="Earlier versions stored an estimate in the output token field. Those values are not counted as tokens.">
                            {fmt(r.estimated_calls)} historical estimate{r.estimated_calls === 1 ? "" : "s"} excluded
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.failed)}</td>
                    </>
                  ) : models ? (
                    <>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.jobs)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.steps)}</td>
                    </>
                  ) : (
                    <>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.jobs)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.succeeded)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.failed)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(r.cancelled)}</td>
                    </>
                  )}
                  <td className="px-3 py-2 text-right tabular-nums">{models ? "—" : dur(r.duration_ms_avg)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.input_tokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.output_tokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.total_tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
