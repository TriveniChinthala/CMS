import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { PanelState } from "../PanelState";
import {
  canReadJobs,
  formatTime,
  readableJobStatus,
  terminalStatuses,
  type AgentCapabilities,
  type DetailPanel,
  type JobFilters,
} from "../types";
import { JobDetailsPanel } from "./JobDetailsPanel";
export interface JobsPanelProps {
  allowCancellation?: boolean;
  allowImport?: boolean;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  selectedJobId?: string | null;
  onSelectJob: (id: string | null) => void;
  panel?: DetailPanel;
  onPanelChange?: (panel: DetailPanel) => void;
  documentId?: number;
  /** Initial agent filter (AI Playground Testing history and Usage drill-down). */
  agentId?: string;
  usageScope?: Pick<JobFilters, "from" | "to" | "trigger">;
  recent?: { agentNames: Map<string, string>; action: string; empty: string };
}
export function JobsPanel({
  allowCancellation,
  allowImport,
  capabilities,
  scope,
  selectedJobId,
  onSelectJob,
  panel,
  onPanelChange,
  documentId,
  agentId,
  usageScope,
  recent,
}: JobsPanelProps) {
  const [draft, setDraft] = useState({
    status: "",
    agent_id: agentId ?? "",
    feature_key: "",
    document_id: documentId ? String(documentId) : "",
  });
  const [filters, setFilters] = useState<JobFilters>({
    limit: 25,
    offset: 0,
    ...(documentId ? { document_id: documentId } : {}),
    ...(agentId ? { agent_id: agentId } : {}),
  });
  const [poll, setPoll] = useState(true);
  const [filterError, setFilterError] = useState("");
  const allowed = canReadJobs(capabilities);
  const q = useQuery({
    queryKey: agentKeys.list(scope, { ...filters, ...usageScope }),
    queryFn: ({ signal }) => agentApi.jobs({ ...filters, ...usageScope }, signal),
    enabled: allowed,
    refetchInterval: (query) =>
      poll &&
      (!query.state.data ||
        query.state.data.jobs.some((j) => !terminalStatuses.has(j.status)))
        ? 10000
        : false,
    retry: false,
  });
  if (!allowed)
    return (
      <p role="alert">Job monitoring requires agents.run or agents.manage.</p>
    );
  return (
    <section aria-label="Jobs" className="min-w-0 space-y-4">
      {!recent && <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (
            draft.agent_id &&
            !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(draft.agent_id)
          ) {
            setFilterError("Enter a valid agent UUID.");
            return;
          }
          if (
            draft.document_id &&
            (!/^\d+$/.test(draft.document_id) || Number(draft.document_id) < 1)
          ) {
            setFilterError("Enter a positive document ID.");
            return;
          }
          setFilterError("");
          setFilters({
            limit: 25,
            offset: 0,
            status: draft.status || undefined,
            agent_id: draft.agent_id || undefined,
            feature_key: draft.feature_key || undefined,
            document_id: draft.document_id
              ? Number(draft.document_id)
              : undefined,
          });
        }}
      >
        <label className="text-sm">
          Status
          <select
            aria-label="Status filter"
            className="block h-9 rounded border bg-background px-2"
            value={draft.status}
            onChange={(e) => setDraft({ ...draft, status: e.target.value })}
          >
            <option value="">All statuses</option>
            {[
              "PENDING",
              "QUEUED",
              "RUNNING",
              "WAITING_APPROVAL",
              "RESUMING",
              "COMPLETING",
              "COMPLETED",
              "DONE",
              "FAILED",
              "REJECTED",
              "EXPIRED",
              "CANCELLED",
            ].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        {(
          [
            ["agent_id", "Agent UUID"],
            ["feature_key", "Feature key"],
            ["document_id", "Document ID"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="text-sm">
            {label}
            <Input
              aria-label={label}
              value={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
            />
          </label>
        ))}
        <Button type="submit">Apply filters</Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => void q.refetch()}
          disabled={q.isFetching}
        >
          Refresh jobs
        </Button>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={poll}
            onChange={(e) => setPoll(e.target.checked)}
          />
          Poll every 10s
        </label>
      </form>}
      {filterError && <p role="alert">{filterError}</p>}
      <PanelState
        loading={q.isLoading}
        error={q.error}
        retry={() => void q.refetch()}
      />
      {q.data && !q.error && (
        <>
          <div className="overflow-x-auto rounded border">
            <Table className="min-w-[700px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{recent ? "Date" : "Created"}</TableHead>
                  <TableHead>{recent ? "Agent" : "Agent / revision"}</TableHead>
                  <TableHead>Status</TableHead>
                  {!recent && <TableHead>Source</TableHead>}
                  <TableHead>{recent ? "Actions" : "Details"}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.data.jobs.map((j) => (
                  <TableRow key={j.id}>
                    <TableCell>{formatTime(j.created_at)}</TableCell>
                    <TableCell className="max-w-56 break-all">
                      {recent ? recent.agentNames.get(j.agent_id) ?? "Agent" : j.agent_id}
                      {!recent && <p className="text-xs text-muted-foreground">
                        {j.agent_version_id}
                      </p>}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{recent ? readableJobStatus(j.status) : j.status}</Badge>
                      {(!recent || usageScope?.trigger !== "test") && j.trigger_type === "test" && (
                        <Badge variant="outline" className="ml-1">
                          Test run
                        </Badge>
                      )}
                    </TableCell>
                    {!recent && <TableCell>
                      {j.document_id
                        ? `Document ${j.document_id}`
                        : j.feature_key || "Standalone"}
                    </TableCell>}
                    <TableCell>
                      <Button
                        variant="outline"
                        onClick={() => onSelectJob(j.id)}
                      >
                        {recent?.action ?? "Open job"}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {!q.data.jobs.length && <p className="text-sm text-muted-foreground">{recent?.empty ?? "No jobs match these filters."}</p>}
          {q.data.total > filters.limit && <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              disabled={!filters.offset || q.isFetching}
              onClick={() =>
                setFilters({
                  ...filters,
                  offset: Math.max(0, filters.offset - filters.limit),
                })
              }
            >
              Previous jobs
            </Button>
            <span className="text-sm">
              {q.data.total
                ? `${filters.offset + 1}-${filters.offset + q.data.jobs.length} of ${q.data.total}`
                : "0 jobs"}
            </span>
            <Button
              variant="outline"
              disabled={
                filters.offset + filters.limit >= q.data.total || q.isFetching
              }
              onClick={() =>
                setFilters({
                  ...filters,
                  offset: filters.offset + filters.limit,
                })
              }
            >
              Next jobs
            </Button>
          </div>}
        </>
      )}
      {selectedJobId && (
        <JobDetailsPanel
          allowCancellation={allowCancellation}
          allowImport={allowImport}
          scope={scope}
          key={`${scope.tenantId}:${scope.userId}:${selectedJobId}`}
          jobId={selectedJobId}
          capabilities={capabilities}
          onClose={() => onSelectJob(null)}
          panel={panel}
          onPanelChange={onPanelChange}
          resultFirst={!!recent}
        />
      )}
    </section>
  );
}

