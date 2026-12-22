import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Loader2 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ClaimHarvestDialog } from "@/components/documents/ClaimHarvestDialog";
import { HarvestAgentInlinePanel } from "@/components/documents/HarvestAgentInlinePanel";
import {
  HarvestSourceForm,
  type HarvestSelection,
} from "@/features/ai-playground/CmsSources";
import { studioApi, type FeatureIntegration } from "../host/studioApi";
import { agentApi } from "../api";
import { findProposals, type Proposal } from "../review/importModel";
import { JobDetailsPanel } from "../jobs/JobDetailsPanel";
import { PanelState } from "../PanelState";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import {
  completed as isJobCompleted,
  readableJobStatus,
  terminalStatuses,
  type AgentCapabilities,
} from "../types";

type BusinessFeature = "pi_extraction" | "harvest_claims";

/**
 * Whether a business page should run its mapped agent. The mapping is active
 * only when the backend reports it so (activated runtime, compatible published
 * version); the backend refuses the submission otherwise.
 */
export function useFeatureAgent(featureKey: BusinessFeature, refreshOnMount = false) {
  const { user, tenant } = useAuth();
  const capabilities = user?.agent_capabilities;
  const scope: AgentSessionScope | undefined =
    user && tenant ? { tenantId: tenant.id, userId: user.id } : undefined;
  const enabled = !!scope && capabilities?.run === true;
  const query = useQuery({
    queryKey: [...agentKeys.scope(scope ?? { tenantId: 0, userId: 0 }), "features"],
    queryFn: ({ signal }) => studioApi.features(signal),
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnMount: refreshOnMount ? "always" : true,
  });
  const feature = query.data?.features.find((f) => f.feature_key === featureKey);
  return {
    scope,
    capabilities,
    feature,
    /** The user may run agents, so the page must not decide until the status is known. */
    deciding: enabled && (query.isPending || (refreshOnMount && query.isFetching) || !!query.error),
    error: enabled ? query.error : null,
    retry: () => void query.refetch(),
    refresh: async () => {
      if (!enabled) return undefined;
      const latest = await query.refetch({ throwOnError: true });
      return latest.data?.features.find((item) => item.feature_key === featureKey);
    },
    active: enabled && feature?.active === true,
  };
}

function JobSheet({
  jobId,
  scope,
  capabilities,
  onClose,
}: {
  jobId: string;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  onClose: () => void;
}) {
  // Import and cancellation stay disabled until the runtime actions are enabled.
  const runtime = capabilities.runtime_actions === true;
  return (
    <JobDetailsPanel
      jobId={jobId}
      scope={scope}
      capabilities={capabilities}
      allowImport={runtime}
      allowCancellation={runtime}
      resultFirst
      onClose={onClose}
    />
  );
}

function MappedAgentNote({ feature }: { feature: FeatureIntegration }) {
  return (<>
    {feature.compatibility.result_mode === "review_only" && (
      <p className="text-sm text-muted-foreground" data-testid="mapped-agent-note">Results will be available for review only.</p>
    )}
    {feature.readiness_issues?.map((issue) => <p key={issue} role="alert" className="text-sm text-destructive">{issue}</p>)}
  </>);
}

/** PI Documents: extract sections from the attached PDF with the mapped agent. */
export function PiAgentExtractDialog({
  piDocumentId,
  feature,
  label,
  onClose,
}: {
  piDocumentId: number;
  feature: FeatureIntegration;
  label: string;
  onClose: () => void;
}) {
  const { user, tenant } = useAuth();
  const scope = user && tenant ? { tenantId: tenant.id, userId: user.id } : undefined;
  const capabilities = user?.agent_capabilities;
  const client = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const started = useRef(false);
  const idempotencyKey = useRef(crypto.randomUUID());
  const run = useMutation({
    mutationFn: studioApi.run,
    onSuccess: ({ job }) => {
      setJobId(job.id);
      if (scope) void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
    },
  });
  useEffect(() => {
    if (
      started.current ||
      !scope ||
      !capabilities?.run ||
      feature.readiness_issues?.length
    ) {
      return;
    }
    started.current = true;
    run.mutate({
      feature_key: "pi_extraction",
      inputs: {
        file: { pi_document_id: piDocumentId },
      },
      idempotency_key: idempotencyKey.current,
    });
  }, [scope, capabilities?.run, feature.readiness_issues, piDocumentId]);
  if (jobId && scope && capabilities)
    return (
      <JobSheet jobId={jobId} scope={scope} capabilities={capabilities} onClose={() => {
        void client.invalidateQueries({ queryKey: ["pi-documents"] });
        onClose();
      }} />
    );
  if (!scope || !capabilities?.run)
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create from PDF</DialogTitle>
            <DialogDescription>You need Agent execution permission to run the mapped PI workflow.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    );
  return (
    <Dialog open onOpenChange={(open) => !open && !run.isPending && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="dialog-pi-agent-extract">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bot className="h-4 w-4" /> Create from PDF
          </DialogTitle>
          <DialogDescription>{label}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <MappedAgentNote feature={feature} />
          {run.isPending && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="pi-agent-starting">
              <Loader2 className="h-4 w-4 animate-spin" />
              Starting PI extraction…
            </div>
          )}
          <PanelState error={run.error} />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={run.isPending}>
            {run.isPending ? "Cancel" : "Close"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function readableJobFailure(status: string, errorCode?: string | null, errorMessage?: string | null): string {
  if (errorMessage?.trim()) return errorMessage.trim();
  switch (errorCode) {
    case "WorkflowSpecError":
      return "The configured Harvest workflow failed Worker validation. Ask the CMS admin to verify the active version in AI Playground → Integration or inspect the execution logs.";
    case "ToolConfigError":
      return "A Harvest workflow tool or model setting is incomplete. Check AI Playground → Models and Tool Registry or inspect the execution logs.";
    case "StorageError":
    case "source_object_missing":
    case "source_version_unavailable":
      return "A required PDF attachment could not be read from storage. Check the document's attachments and storage configuration.";
    case "TimeoutError":
      return "Harvest timed out before completing. Retry Harvest or inspect the execution logs.";
    default:
      return errorCode
        ? `Harvest failed (${errorCode}). Check the execution logs for details.`
        : `Harvest ended with status ${status}.`;
  }
}

/** Harvest Claims through the mapped agent: sources, then review and confirmed import. */
function HarvestAgentDialog({
  documentId,
  feature,
  scope,
  capabilities,
  onClose,
}: {
  documentId: number;
  feature: FeatureIntegration;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [selection, setSelection] = useState<HarvestSelection | null>(null);
  const [phase, setPhase] = useState<"checking" | "select" | "running" | "waiting_approval" | "ready" | "error">("checking");
  const [jobId, setJobId] = useState<string | null>(null);
  const [statusLabel, setStatusLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [resultSha, setResultSha] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);
  const tokenRef = useRef(0);
  const intent = useRef<{ serialized: string; key: string } | null>(null);
  const run = useMutation({
    mutationFn: studioApi.runHarvest,
  });

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  };

  const loadResult = async (id: string, token: number) => {
    const { result } = await agentApi.result(id);
    if (tokenRef.current !== token) return;
    if (!result || result.outcome !== "COMPLETED" || !result.result_sha256) {
      setErrorMsg("Harvest completed, but no verified result payload is available.");
      setPhase("error");
      return;
    }
    const found = findProposals(result.result_payload).find((p) => p.kind === "claims");
    if (!found) {
      setErrorMsg("No claims proposal was returned by the Harvest workflow.");
      setPhase("error");
      return;
    }
    setProposal(found);
    setResultSha(result.result_sha256);
    setPhase("ready");
  };

  const attachPoll = (id: string, token: number) => {
    const tick = async () => {
      if (tokenRef.current !== token) return;
      try {
        const { job } = await agentApi.job(id);
        if (tokenRef.current !== token) return;
        setStatusLabel(readableJobStatus(job.status));
        if (job.status === "WAITING_APPROVAL") {
          setPhase("waiting_approval");
          pollRef.current = window.setTimeout(() => { void tick(); }, 2500);
          return;
        }
        if (!terminalStatuses.has(job.status)) {
          setPhase("running");
          pollRef.current = window.setTimeout(() => { void tick(); }, 2000);
          return;
        }
        if (!isJobCompleted(job.status)) {
          setErrorMsg(readableJobFailure(job.status, job.error_code, job.error_message));
          setPhase("error");
          return;
        }
        await loadResult(id, token);
      } catch (err) {
        if (tokenRef.current !== token) return;
        setErrorMsg(err instanceof Error ? err.message : "Could not check Harvest progress.");
        setPhase("error");
      }
    };
    pollRef.current = window.setTimeout(() => { void tick(); }, 500);
  };

  useEffect(() => {
    const token = ++tokenRef.current;
    setPhase("checking");
    void (async () => {
      try {
        const { jobs } = await agentApi.jobs({
          feature_key: "harvest_claims",
          document_id: documentId,
          limit: 20,
          offset: 0,
        });
        if (tokenRef.current !== token) return;
        const active = jobs.find((j) => !terminalStatuses.has(j.status));
        if (active) {
          setJobId(active.id);
          setStatusLabel(readableJobStatus(active.status));
          setPhase(active.status === "WAITING_APPROVAL" ? "waiting_approval" : "running");
          attachPoll(active.id, token);
          return;
        }
        const pendingImport = jobs.find(
          (j) => isJobCompleted(j.status) && j.import_status === "pending",
        );
        if (pendingImport) {
          setJobId(pendingImport.id);
          await loadResult(pendingImport.id, token);
          return;
        }
        setPhase("select");
      } catch {
        if (tokenRef.current === token) setPhase("select");
      }
    })();
    return () => {
      tokenRef.current += 1;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId]);

  const startHarvest = async () => {
    if (!selection || run.isPending || feature.readiness_issues?.length) return;
    setErrorMsg(null);
    // Prevent duplicate active jobs for the same document.
    try {
      const { jobs } = await agentApi.jobs({
        feature_key: "harvest_claims",
        document_id: documentId,
        limit: 10,
        offset: 0,
      });
      const existingActive = jobs.find((j) => !terminalStatuses.has(j.status));
      if (existingActive) {
        const token = ++tokenRef.current;
        stopPolling();
        setJobId(existingActive.id);
        setStatusLabel(readableJobStatus(existingActive.status));
        setPhase(existingActive.status === "WAITING_APPROVAL" ? "waiting_approval" : "running");
        attachPoll(existingActive.id, token);
        return;
      }
    } catch {
      // Fall through to idempotent submission.
    }
    const serialized = JSON.stringify(selection);
    if (intent.current?.serialized !== serialized)
      intent.current = { serialized, key: crypto.randomUUID() };
    try {
      const { job } = await run.mutateAsync({ ...selection, idempotency_key: intent.current.key });
      const token = ++tokenRef.current;
      stopPolling();
      setJobId(job.id);
      setStatusLabel(readableJobStatus(job.status));
      setPhase("running");
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
      attachPoll(job.id, token);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not start Harvest Claims.");
      setPhase("error");
    }
  };

  const handleClose = () => {
    // Closing the dialog stops local polling only; the backend job keeps running.
    tokenRef.current += 1;
    stopPolling();
    void client.invalidateQueries({ queryKey: ["admin", "claims"] });
    onClose();
  };

  const canImport = Boolean(capabilities.runtime_actions === true && (capabilities.import_claims || capabilities.run || capabilities.manage));

  return (
    <Dialog open onOpenChange={(open) => !open && handleClose()}>
      <DialogContent
        className="max-h-[92vh] overflow-y-auto sm:max-w-4xl"
        data-testid="dialog-harvest-agent"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bot className="h-4 w-4" /> Harvest Claims
          </DialogTitle>
          <DialogDescription>
            {phase === "ready"
              ? "Review proposed claims, PI evidence, safety pairings, and duplicates. Only eligible selected claims will be created as drafts."
              : "Current-revision PDFs and matching approved PI evidence are included automatically. Processing continues in the background even if you close this dialog."}
          </DialogDescription>
        </DialogHeader>

        <MappedAgentNote feature={feature} />

        {phase === "checking" && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Checking for an existing Harvest job…
          </div>
        )}

        {(phase === "running" || phase === "waiting_approval") && (
          <div
            className="space-y-3 rounded-md border bg-muted/30 p-4 text-sm"
            data-testid={phase === "waiting_approval" ? "harvest-waiting-approval" : "harvest-inline-running"}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <Loader2 className="h-4 w-4 animate-spin" />
                {phase === "waiting_approval"
                  ? "Waiting for separate reviewer approval before continuing…"
                  : `Harvesting and evaluating claims… (${statusLabel ?? "Running"})`}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const id = jobId;
                  tokenRef.current += 1;
                  stopPolling();
                  setJobId(null);
                  setPhase("select");
                  if (id) void agentApi.cancel(id).catch(() => undefined);
                }}
              >
                Cancel job
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {phase === "waiting_approval"
                ? "A medical reviewer must approve this step in AI Playground → Approvals. This dialog updates automatically once approved."
                : "You can safely close this dialog and work elsewhere in CMS. Reopening Harvest Claims for this document resumes progress."}
            </p>
          </div>
        )}

        {phase === "error" && (
          <div className="space-y-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
            <p>{errorMsg || "Harvest Claims failed."}</p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-foreground"
                data-testid="btn-harvest-retry"
                onClick={() => {
                  tokenRef.current += 1;
                  stopPolling();
                  intent.current = null;
                  setJobId(null);
                  setErrorMsg(null);
                  setPhase("select");
                }}
              >
                Retry Harvest
              </Button>
            </div>
          </div>
        )}

        {phase === "ready" && jobId && proposal && resultSha && (
          <HarvestAgentInlinePanel
            jobId={jobId}
            proposal={proposal}
            resultSha256={resultSha}
            canImport={canImport}
            onImported={() => void client.invalidateQueries({ queryKey: ["admin", "claims"] })}
            onRunNew={() => {
              tokenRef.current += 1;
              stopPolling();
              intent.current = null;
              setProposal(null);
              setResultSha(null);
              setJobId(null);
              setPhase("select");
            }}
          />
        )}

        {phase === "select" && (
          <>
            <HarvestSourceForm scope={scope} documentId={documentId} onChange={setSelection} />
            <PanelState error={run.error} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={handleClose} disabled={run.isPending}>
                Cancel
              </Button>
              <Button
                disabled={!selection || run.isPending || Boolean(feature.readiness_issues?.length)}
                data-testid="btn-harvest-agent-run"
                onClick={() => void startHarvest()}
              >
                {run.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                Harvest Claims
              </Button>
            </DialogFooter>
          </>
        )}

        {(phase === "running" || phase === "waiting_approval" || phase === "ready") && (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={handleClose}>
              Close
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Harvest entry point for the document Claims tab. With an active mapping the
 * agent path is used and a failed submission is reported, never silently
 * replaced by the synchronous Harvest. Without one, the existing dialog is used.
 */
export function HarvestClaimsEntry({
  documentId,
  onClose,
}: {
  documentId: number;
  onClose: () => void;
}) {
  const agent = useFeatureAgent("harvest_claims", true);
  const [initialMapping, setInitialMapping] = useState<FeatureIntegration | null>();
  if (initialMapping === undefined && !agent.deciding) {
    setInitialMapping(agent.feature ?? null);
  }
  if (initialMapping?.active && agent.scope && agent.capabilities)
    return (
      <HarvestAgentDialog
        documentId={documentId}
        feature={initialMapping}
        scope={agent.scope}
        capabilities={agent.capabilities}
        onClose={onClose}
      />
    );
  if (agent.deciding)
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Harvest Claims</DialogTitle>
            <DialogDescription>Checking the Harvest Claims agent integration…</DialogDescription>
          </DialogHeader>
          <PanelState loading={!agent.error} error={agent.error} retry={agent.retry} />
        </DialogContent>
      </Dialog>
    );
  if (initialMapping?.binding)
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Harvest Claims</DialogTitle>
            <DialogDescription>The mapped Harvest workflow is unavailable. Check its status in AI Playground Integration.</DialogDescription>
          </DialogHeader>
          {initialMapping.readiness_issues?.map((issue) => <p key={issue} role="alert">{issue}</p>)}
        </DialogContent>
      </Dialog>
    );
  return <ClaimHarvestDialog documentId={documentId} onClose={onClose} />;
}
