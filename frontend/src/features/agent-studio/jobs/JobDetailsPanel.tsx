import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { PanelState } from "../PanelState";
import {
  canReadJobs,
  formatTime,
  pollInterval,
  readableJobStatus,
  terminalStatuses,
  type AgentCapabilities,
  type DetailPanel,
} from "../types";
import { JobSteps } from "./JobSteps";
import { JobLogs } from "./JobLogs";
import { JobResults } from "./JobResults";
export function JobDetailsPanel({
  allowCancellation = true,
  allowImport,
  jobId,
  capabilities,
  scope,
  onClose,
  panel,
  onPanelChange,
  resultFirst = false,
}: {
  allowCancellation?: boolean;
  allowImport?: boolean;
  jobId: string;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  onClose: () => void;
  panel?: DetailPanel;
  onPanelChange?: (p: DetailPanel) => void;
  resultFirst?: boolean;
}) {
  const client = useQueryClient();
  const [local, setLocal] = useState<DetailPanel>(resultFirst ? "results" : "steps");
  const [confirm, setConfirm] = useState(false);
  const allowed = canReadJobs(capabilities);
  const q = useQuery({
    queryKey: agentKeys.job(scope, jobId),
    queryFn: ({ signal }) => agentApi.job(jobId, signal),
    enabled: allowed,
    refetchInterval: (q) => pollInterval(q.state.data?.job.status),
    retry: false,
  });
  const job = q.error ? undefined : q.data?.job;
  const canImport = job?.feature_key === "pi_extraction" && capabilities.validated_pi_import_runtime ? true : allowImport;
  const isTerminal = !!job && terminalStatuses.has(job.status);
  const { tenantId, userId } = scope;
  useEffect(() => {
    if (!isTerminal) return;
    const jobKey = agentKeys.job({ tenantId, userId }, jobId);
    // The job status can become terminal before the next result or steps poll.
    void client.invalidateQueries({
      queryKey: jobKey,
      predicate: (query) => query.queryKey.length > jobKey.length,
    });
  }, [client, isTerminal, jobId, tenantId, userId]);
  const active = panel ?? local;
  const steps = useQuery({
    queryKey: agentKeys.resource(scope, jobId, "steps"),
    queryFn: ({ signal }) => agentApi.steps(jobId, signal),
    enabled: allowed && !!job && active === "steps",
    refetchInterval: pollInterval(job?.status),
    retry: false,
  });
  const usage = useQuery({
    queryKey: agentKeys.resource(scope, jobId, "usage"),
    queryFn: ({ signal }) => agentApi.usage(jobId, signal),
    enabled: allowed && !!job,
    refetchInterval: pollInterval(job?.status),
    retry: false,
  });
  const cancel = useMutation({
    mutationFn: () => agentApi.cancel(jobId),
    onSuccess: () => {
      setConfirm(false);
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
    },
  });
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !cancel.isPending) onClose();
      }}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-3xl">
        <SheetHeader>
          <SheetTitle>{resultFirst ? "Execution result" : "Job details"}</SheetTitle>
          <SheetDescription className="break-all">{resultFirst ? "Review the output and execution progress." : jobId}</SheetDescription>
        </SheetHeader>
        {!allowed ? (
          <p role="alert">Job access denied.</p>
        ) : (
          <div className="mt-4 space-y-4">
            <PanelState
              loading={q.isLoading}
              error={q.error}
              retry={() => void q.refetch()}
            />
            {job && (
              <>
                <div className="flex flex-wrap gap-2">
                  <Badge variant="secondary">{resultFirst ? readableJobStatus(job.status) : job.status}</Badge>
                  {job.trigger_type === "test" && (
                    <Badge variant="outline" data-testid="test-run-badge">
                      Test run · results cannot be imported
                    </Badge>
                  )}
                  {!resultFirst && job.error_code && (
                    <Badge variant="outline">{job.error_code}</Badge>
                  )}
                </div>
                {resultFirst && !isTerminal && (
                  <p role="status" className="text-sm text-muted-foreground">
                    {job.status === "WAITING_APPROVAL" ? "A reviewer must decide before execution can continue." : "This view updates as the run progresses."}
                  </p>
                )}
                <details open={!resultFirst} className={resultFirst ? "rounded-md border p-3 text-sm" : ""}>
                  <summary className={resultFirst ? "cursor-pointer font-medium" : "hidden"}>Execution diagnostics</summary>
                <dl className="mt-2 grid grid-cols-1 gap-2 break-words text-sm sm:grid-cols-2">
                  {resultFirst && <div className="break-all">Job {job.id}</div>}
                  {resultFirst && job.error_code && <div>Error {job.error_code}</div>}
                  <div>
                    <dt className="text-muted-foreground">
                      Agent / published revision
                    </dt>
                    <dd className="break-all">
                      {job.agent_id} / {job.agent_version_id}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Source</dt>
                    <dd>
                      {job.document_id ? (
                        <a
                          className="underline"
                          href={`/app/documents/${job.document_id}`}
                        >
                          Document {job.document_id}
                        </a>
                      ) : (
                        "Standalone"
                      )}{" "}
                      | Revision {job.document_version_id ?? "not reported"}
                    </dd>
                  </div>
                  <div>Created: {formatTime(job.created_at)}</div>
                  <div>Started: {formatTime(job.started_at)}</div>
                  <div>Completed: {formatTime(job.completed_at)}</div>
                  <div>Feature: {job.feature_key || "Standalone"}</div>
                </dl>
                <PanelState error={usage.error} />
                {usage.data && (
                  <p className="text-sm">
                    Duration:{" "}
                    {usage.data.duration_ms === null
                      ? "Not reported"
                      : `${usage.data.duration_ms} ms`}{" "}
                    | Reported input tokens:{" "}
                    {usage.data.input_tokens ?? "Not reported"} | Reported
                    output tokens: {usage.data.output_tokens ?? "Not reported"}
                  </p>
                )}
                {usage.data?.steps.map((s) => (
                  <p key={s.step_id} className="text-xs text-muted-foreground">
                    {s.step_id}: {s.duration_ms ?? "unreported"} ms | input{" "}
                    {s.input_tokens ?? "unreported"} / output{" "}
                    {s.output_tokens ?? "unreported"} tokens
                  </p>
                ))}
                </details>
                {job.error_message && <p role="alert" className="text-destructive">{job.error_message}</p>}
                {allowCancellation && capabilities.run && !terminalStatuses.has(job.status) && (
                  <div className="space-y-2">
                    <Button
                      variant="outline"
                      onClick={() => setConfirm(true)}
                      disabled={
                        cancel.isPending ||
                        cancel.data?.cancellation_state ===
                          "requested_pending_worker_confirmation"
                      }
                    >
                      Request cancellation
                    </Button>
                    {confirm && (
                      <div className="rounded border p-3">
                        <p>
                          Cancel this job? Active execution requires worker
                          confirmation.
                        </p>
                        <Button
                          disabled={cancel.isPending}
                          onClick={() => cancel.mutate()}
                        >
                          Confirm cancellation request
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={cancel.isPending}
                          onClick={() => setConfirm(false)}
                        >
                          Keep job
                        </Button>
                      </div>
                    )}
                    {cancel.data?.cancellation_state ===
                      "requested_pending_worker_confirmation" && (
                      <p role="status">
                        Cancellation requested - awaiting worker confirmation.
                      </p>
                    )}
                    <PanelState error={cancel.error} />
                  </div>
                )}
                <Tabs
                  value={active}
                  onValueChange={(v) => {
                    setLocal(v as DetailPanel);
                    onPanelChange?.(v as DetailPanel);
                  }}
                >
                  <TabsList>
                    {resultFirst && <TabsTrigger value="results">Results</TabsTrigger>}
                    <TabsTrigger value="steps">Steps</TabsTrigger>
                    <TabsTrigger value="logs">Logs</TabsTrigger>
                    {!resultFirst && <TabsTrigger value="results">Results</TabsTrigger>}
                  </TabsList>
                  <TabsContent value="steps">
                    <PanelState
                      loading={steps.isLoading}
                      error={steps.error}
                      retry={() => void steps.refetch()}
                    />
                    {steps.data && <JobSteps steps={steps.data.steps} />}
                  </TabsContent>
                  <TabsContent value="logs">
                    <JobLogs scope={scope} jobId={jobId} status={job.status} />
                  </TabsContent>
                  <TabsContent value="results">
                    <JobResults
                      allowImport={canImport}
                      readable={resultFirst && !canImport}
                      scope={scope}
                      job={job}
                      capabilities={capabilities}
                    />
                  </TabsContent>
                </Tabs>
              </>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
