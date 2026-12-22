import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Document, Page, pdfjs } from "react-pdf";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { agentApi } from "../api";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { JsonPreview, PanelState } from "../PanelState";
import { canReadJobs, formatTime, type AgentCapabilities } from "../types";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

type ReviewItem = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const pageOf = (item: ReviewItem) => {
  const raw = item.page_number ?? item.page ?? item.page_reference;
  const n = typeof raw === "number" ? raw : Number(str(raw).replace(/\D+/g, " ").trim().split(" ")[0]);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Readable review items: claim, type, status, quote, section and page. Values
 * come only from the server's typed projection; nothing is inferred or
 * highlighted beyond the page reference the Worker reported.
 */
function ReviewItems({
  title,
  items,
  onOpenPage,
  canView,
}: {
  title: string;
  items: ReviewItem[];
  onOpenPage: (page: number, sourceIndex: number) => void;
  canView: boolean;
}) {
  if (!items?.length) return null;
  return (
    <section className="grid gap-2" aria-label={title}>
      <h4 className="text-sm font-semibold">
        {title} ({items.length})
      </h4>
      <ol className="grid gap-2">
        {items.map((item, i) => {
          const text = str(item.claim_text) || str(item.text) || str((item.draft as ReviewItem | undefined)?.claimText) || str(item.title) || str(item.summary);
          const quote = str(item.source_quote) || str(item.quote) || str(item.content);
          const status = [item.verification_status, item.disposition, item.status, item.eligibility].map(str).filter(Boolean).join(" · ");
          const page = typeof item.pinned_source_page === "number" ? item.pinned_source_page : pageOf(item);
          const section = str(item.section_title) || str(item.section_id) || str(item.pi_section_id);
          return (
            <li key={i} className="grid gap-1 rounded-md border p-3 text-sm" data-testid="review-item">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-xs text-muted-foreground">{i + 1}.</span>
                <span className="font-medium">{text || "(no text provided)"}</span>
                {str(item.claim_type) && <span className="rounded bg-muted px-1.5 text-xs">{str(item.claim_type)}</span>}
                {status && <span className="text-xs text-muted-foreground">{status}</span>}
              </div>
              {quote && (
                <blockquote className="border-l-2 pl-2 text-xs italic text-muted-foreground">“{quote}”</blockquote>
              )}
              {(str(item.reason) || str(item.eligibility_reason)) && (
                <p className="text-xs">{str(item.reason) || str(item.eligibility_reason)}</p>
              )}
              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                {str(item.claim_id) && <span>ID {str(item.claim_id)}</span>}
                {section && <span>Section {section}</span>}
                {str(item.product_name) && <span>{str(item.product_name)}</span>}
                {item.source_index !== undefined && <span>Attachment {Number(item.source_index) + 1}</span>}
                {page ? (
                  canView && typeof item.pinned_source_index === "number" ? (
                    <button type="button" className="underline" onClick={() => onOpenPage(Number(item.pinned_source_page), Number(item.pinned_source_index))}>
                      Open source page {page}
                    </button>
                  ) : (
                    <span>Page {page}</span>
                  )
                ) : (
                  <span>No page reference</span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function SourceViewer({ taskId, sourceIndex, page, onClose }: {
  taskId: string;
  sourceIndex: number;
  page: number;
  onClose: () => void;
}) {
  const [file, setFile] = useState<{ data: ArrayBuffer }>();
  const [error, setError] = useState<Error>();
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/agent-approvals/${encodeURIComponent(taskId)}/source/${sourceIndex}`, {
          credentials: "include", signal: controller.signal,
        });
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw new Error(detail?.message || detail?.detail || "The pinned attachment is unavailable.");
        }
        const pdf = await response.arrayBuffer();
        if (!controller.signal.aborted) setFile({ data: pdf });
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause : new Error("The pinned attachment is unavailable."));
      }
    })();
    return () => controller.abort();
  }, [taskId, sourceIndex]);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[88vh] w-[92vw] !max-w-[1280px] flex-col gap-2 p-3">
        <DialogHeader>
          <DialogTitle>Attachment {sourceIndex + 1}, page {page}</DialogTitle>
          <DialogDescription>Showing the pinned PDF used by the Worker.</DialogDescription>
        </DialogHeader>
        <PanelState loading={!file && !error} error={error} />
        {file && !error && <div className="min-h-0 flex-1 overflow-auto bg-muted">
          <Document file={file} onLoadError={setError}>
            <Page pageNumber={page} onLoadError={setError} renderAnnotationLayer={false} renderTextLayer={false} />
          </Document>
        </div>}
      </DialogContent>
    </Dialog>
  );
}

export function ApprovalReviewPanel({
  readOnly = false,
  taskId,
  onClose,
  onOpenJob,
  capabilities,
  scope,
}: {
  readOnly?: boolean;
  taskId: string;
  onClose: () => void;
  onOpenJob?: (id: string) => void;
  scope: AgentSessionScope;
  capabilities: AgentCapabilities;
}) {
  const client = useQueryClient();
  const [comment, setComment] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState<false | "approve" | "reject">(false);
  const [viewer, setViewer] = useState<{ page: number; sourceIndex: number } | null>(null);
  const guard = useRef(false);
  const q = useQuery({
    queryKey: agentKeys.review(scope, taskId),
    queryFn: ({ signal }) => agentApi.review(taskId, signal),
    enabled: capabilities.approve,
    refetchInterval: 30000,
    retry: false,
  });
  const decision = useMutation({
    mutationFn: (kind: "approve" | "reject") =>
      kind === "reject"
        ? agentApi.reject(taskId, comment.trim(), password || undefined)
        : agentApi.approve(taskId, comment, password || undefined),
    retry: false,
    onSuccess: () => {
      setPassword("");
      setConfirm(false);
      onClose();
    },
    onError: () => {
      setPassword("");
      setConfirm(false);
    },
    onSettled: () => {
      guard.current = false;
      void client.invalidateQueries({ queryKey: agentKeys.approvals(scope) });
      void client.invalidateQueries({ queryKey: agentKeys.jobs(scope) });
    },
  });
  const data = q.data;
  const expired =
    !!data?.task.expires_at && Date.parse(data.task.expires_at) <= Date.now();
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v && !decision.isPending && !viewer && !confirm) {
          setPassword("");
          onClose();
        }
      }}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-3xl">
        <SheetHeader>
          <SheetTitle>Approval review</SheetTitle>
          <SheetDescription>
            {readOnly
              ? "Review the proposal and its evidence. Decision controls are unavailable in this workspace."
              : "Approval resumes the workflow; rejection stops the job. Business import is a separate action."}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-4">
          <PanelState
            loading={q.isLoading}
            error={q.error}
            retry={() => void q.refetch()}
          />
          <PanelState error={decision.error} />
          {capabilities.approve && data && !q.error && (
            <>
              {data.task.expires_at && <p className="text-sm">Decision expires {formatTime(data.task.expires_at)}</p>}
              {data.source ? (
                <a
                  className="underline"
                  href={`/app/documents/${data.source.id}`}
                >
                  {data.source.document_number} - {data.source.title}
                </a>
              ) : (
                <p>No CMS source document attached.</p>
              )}
              <h3 className="font-medium">Proposal and evidence</h3>
              <p className="whitespace-pre-wrap break-words">
                {data.review.summary || "No summary provided."}
              </p>
              <details className="text-sm text-muted-foreground">
                <summary className="cursor-pointer">Review details</summary>
                <p className="break-all">{data.task.id} · {data.task.step_id} · {data.task.status}</p>
              </details>
              <ReviewItems
                title="Proposed claims"
                items={data.review.review_items}
                onOpenPage={(page, sourceIndex) => setViewer({ page, sourceIndex })}
                canView={!!data.job.document_id}
              />
              <ReviewItems
                title="Source references"
                items={data.review.source_references}
                onOpenPage={(page, sourceIndex) => setViewer({ page, sourceIndex })}
                canView={!!data.job.document_id}
              />
              <ReviewItems
                title="Evidence references"
                items={data.review.evidence_references}
                onOpenPage={(page, sourceIndex) => setViewer({ page, sourceIndex })}
                canView={!!data.job.document_id}
              />
              <details className="text-xs">
                <summary className="cursor-pointer">Review data as recorded (JSON)</summary>
                <JsonPreview value={data.review} />
              </details>
              {viewer && data.job.document_id && (
                <SourceViewer
                  taskId={taskId} sourceIndex={viewer.sourceIndex} key={taskId + ":" + viewer.sourceIndex}
                  page={viewer.page}
                  onClose={() => setViewer(null)}
                />
              )}
              {canReadJobs(capabilities) && onOpenJob && (
                <Button
                  variant="outline"
                  onClick={() => onOpenJob(data.job.id)}
                >
                  Open related job
                </Button>
              )}
              {!readOnly && <>
              <label className="block text-sm">
                Reviewer comments
                <Textarea
                  aria-label="Reviewer comments"
                  maxLength={4000}
                  value={comment}
                  disabled={decision.isPending}
                  onChange={(e) => setComment(e.target.value)}
                />
              </label>
              {data.task.requires_reauthentication && (
                <label className="block text-sm">
                  Verify your password
                  <Input
                    aria-label="Verify your password"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    disabled={decision.isPending}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              )}
              <Button
                disabled={
                  decision.isPending ||
                  expired ||
                  data.task.status !== "PENDING" ||
                  (data.task.requires_reauthentication && !password)
                }
                onClick={() => setConfirm("approve")}
              >
                Approve workflow step
              </Button>{" "}
              <Button
                variant="destructive"
                disabled={
                  decision.isPending ||
                  expired ||
                  data.task.status !== "PENDING" ||
                  !comment.trim() ||
                  (data.task.requires_reauthentication && !password)
                }
                onClick={() => setConfirm("reject")}
              >
                Reject and stop job
              </Button>
              <p className="text-sm text-muted-foreground">
                A comment is required to reject. You cannot decide a job you
                submitted.
              </p>
              </>}
              {expired && (
                <p role="alert">
                  This approval expired. Expiry stops the job; no decision can be
                  recorded.
                </p>
              )}
            </>
          )}
        </div>
        <Dialog
          open={!readOnly && confirm !== false}
          onOpenChange={(v) => {
            if (!decision.isPending && !v) setConfirm(false);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {confirm === "reject"
                  ? "Confirm rejection"
                  : "Confirm workflow approval"}
              </DialogTitle>
              <DialogDescription>
                {confirm === "reject"
                  ? "Reject this task? The job stops and its results cannot be imported."
                  : "Approve this task and allow the worker to resume? This does not import or approve business records."}
              </DialogDescription>
            </DialogHeader>
            <Button
              disabled={decision.isPending || expired || !!q.error}
              onClick={() => {
                if (readOnly || guard.current || confirm === false) return;
                guard.current = true;
                decision.mutate(confirm);
              }}
            >
              {confirm === "reject" ? "Confirm rejection" : "Confirm approval"}
            </Button>
            <Button
              variant="outline"
              disabled={decision.isPending}
              onClick={() => setConfirm(false)}
            >
              Keep reviewing
            </Button>
          </DialogContent>
        </Dialog>
      </SheetContent>
    </Sheet>
  );
}
