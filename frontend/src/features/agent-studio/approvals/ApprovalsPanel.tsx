import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { PanelState } from "../PanelState";
import { formatTime, type AgentCapabilities } from "../types";
import { ApprovalReviewPanel } from "./ApprovalReviewPanel";
export interface ApprovalsPanelProps {
  readOnly?: boolean;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
  selectedTaskId?: string | null;
  onSelectTask: (id: string | null) => void;
  onOpenJob?: (id: string) => void;
}
export function ApprovalsPanel({
  readOnly,
  capabilities,
  scope,
  selectedTaskId,
  onSelectTask,
  onOpenJob,
}: ApprovalsPanelProps) {
  const q = useQuery({
    queryKey: agentKeys.approvals(scope),
    queryFn: ({ signal }) => agentApi.approvals(signal),
    enabled: capabilities.approve,
    refetchInterval: 30000,
    retry: false,
  });
  if (!capabilities.approve)
    return <p role="alert">You need approval access to review these requests.</p>;
  return (
    <section aria-label="Approvals" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Pending Approvals</h2>
        <Button
          variant="outline"
          disabled={q.isFetching}
          onClick={() => void q.refetch()}
        >
          Refresh
        </Button>
      </div>
      <PanelState
        loading={q.isLoading}
        error={q.error}
        retry={() => void q.refetch()}
      />
      {!q.error && q.data && (q.data.tasks.length ? (
        <div className="rounded-lg border">
          <Table>
            <TableHeader><TableRow>
              <TableHead>Agent</TableHead><TableHead>Document</TableHead><TableHead>Requested by</TableHead>
              <TableHead>Date</TableHead><TableHead>Actions</TableHead>
            </TableRow></TableHeader>
            <TableBody>{q.data.tasks.map((task) => (
              <TableRow key={task.id}>
                <TableCell className="font-medium">{task.agent_name ?? "Agent workflow"}</TableCell>
                <TableCell>{task.document_title ?? "No linked document"}</TableCell>
                <TableCell>{task.requester_name ?? "Unavailable"}</TableCell>
                <TableCell>{formatTime(task.created_at)}</TableCell>
                <TableCell><Button size="sm" variant="outline" onClick={() => onSelectTask(task.id)}>Review</Button></TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        </div>
      ) : <p className="rounded-lg border p-4 text-sm text-muted-foreground">No requests are waiting for your review.</p>)}
      {selectedTaskId && (
        <ApprovalReviewPanel
          readOnly={readOnly}
          scope={scope}
          key={`${scope.tenantId}:${scope.userId}:${selectedTaskId}`}
          taskId={selectedTaskId}
          onClose={() => onSelectTask(null)}
          onOpenJob={onOpenJob}
          capabilities={capabilities}
        />
      )}
    </section>
  );
}
