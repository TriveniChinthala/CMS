import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { JsonPreview, PanelState } from "../PanelState";
import { formatTime, pollInterval } from "../types";
export function JobLogs({
  jobId,
  status,
  scope,
}: {
  jobId: string;
  status: string;
  scope: AgentSessionScope;
}) {
  const [level, setLevel] = useState("");
  const [offset, setOffset] = useState(0);
  const q = useQuery({
    queryKey: [...agentKeys.resource(scope, jobId, "logs"), level, offset],
    queryFn: ({ signal }) => agentApi.logs(jobId, level, offset, signal),
    refetchInterval: pollInterval(status),
    retry: false,
  });
  return (
    <div className="space-y-3">
      <label className="text-sm">
        Log level{" "}
        <select
          className="rounded border bg-background p-2"
          value={level}
          onChange={(e) => {
            setLevel(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">All</option>
          {["DEBUG", "INFO", "WARN", "ERROR"].map((l) => (
            <option key={l}>{l}</option>
          ))}
        </select>
      </label>
      <PanelState
        loading={q.isLoading}
        error={q.error}
        retry={() => void q.refetch()}
      />
      {q.data?.logs.length === 0 && <p>No logs reported.</p>}
      {!q.error &&
        q.data?.logs.map((l) => (
          <article key={l.id} className="rounded border p-3">
            <p className="text-xs">
              {formatTime(l.created_at)} | {l.level} | {l.event_code} |{" "}
              {l.step_id}
            </p>
            <p className="break-words text-sm">{l.message}</p>
            <JsonPreview value={l.metadata} />
          </article>
        ))}
      <div className="flex gap-2">
        <Button
          variant="outline"
          disabled={offset === 0 || q.isFetching}
          onClick={() => setOffset((v) => v - 50)}
        >
          Previous logs
        </Button>
        <Button
          variant="outline"
          disabled={!q.data || q.data.logs.length < 50 || q.isFetching}
          onClick={() => setOffset((v) => v + 50)}
        >
          Next logs
        </Button>
      </div>
    </div>
  );
}
