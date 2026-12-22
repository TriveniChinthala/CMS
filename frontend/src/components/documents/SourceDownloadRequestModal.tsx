import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Lock, CheckCircle2, XCircle, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";

interface DownloadRequest {
  id: number;
  status: "pending" | "approved" | "denied";
  reason: string;
  denial_reason: string | null;
  approved_at: string | null;
  expires_at: string | null;
  created_at: string;
}

interface Props {
  documentId: number;
  documentNumber: string;
  /**
   * CMS-74: the request is scoped to this one asset — required, not optional.
   * A request no longer grants access to every file on the document, so the
   * button must know which file it is asking about, both to submit the
   * request and to check/show that asset's own status.
   */
  assetId: number;
  /** Original filename for the download attribute and the request copy. */
  fileName?: string;
}

const MIN_REASON = 20;

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt) < new Date();
}

function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

/**
 * Source Download Request inline status + modal form.
 *
 * Rendered in AssetsTab for non-Initiator users (who did not upload this
 * particular asset — see AssetsTab's own uploaded_by check) when the tenant
 * has restrict_source_download=1. Displays current request state inline;
 * opens a modal Dialog to submit or re-submit a request with reason.
 *
 * CMS-74: one instance = one asset. The request/approval is scoped to
 * `assetId` and does not affect any other file on the document, including
 * ones uploaded later. When the request is approved+non-expired, a real
 * download link is rendered via /api/download-requests/:id/download?assetId=X
 * so the user can actually download the source file during the approval window.
 */
export function SourceDownloadRequestButton({
  documentId,
  documentNumber,
  assetId,
  fileName,
}: Props) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");

  // CMS-74: keyed by assetId too — each file has its own request/approval, so
  // one row's status must never bleed into a sibling asset's button.
  const requestQ = useQuery({
    queryKey: ["download-request-mine", documentId, assetId],
    queryFn: () =>
      apiFetch<DownloadRequest | null>(
        `/api/documents/${documentId}/download-requests/mine?assetId=${assetId}`,
      ),
    staleTime: 30_000,
  });

  const submitMut = useMutation({
    mutationFn: (r: string) =>
      apiFetch(`/api/documents/${documentId}/download-requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: r, asset_id: assetId }),
      }),
    onSuccess: () => {
      setOpen(false);
      setReason("");
      void qc.invalidateQueries({ queryKey: ["download-request-mine", documentId, assetId] });
    },
  });

  if (requestQ.isLoading) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
  }

  const req = requestQ.data;
  const isValidReason = reason.trim().length >= MIN_REASON;
  const charsLeft = MIN_REASON - reason.trim().length;

  const expired = req?.status === "approved" && isExpired(req.expires_at);

  // Active approved request (not expired) - show download link + access badge
  if (req && req.status === "approved" && !expired) {
    const downloadHref = `/api/download-requests/${req.id}/download?assetId=${assetId}`;
    return (
      <div className="flex items-center gap-2 flex-wrap">
        <a
          href={downloadHref}
          download={fileName}
          data-testid={`button-download-approved-${assetId}`}
        >
          <Button size="sm" variant="default" type="button" className="gap-1.5">
            <Download className="h-3.5 w-3.5" /> Download
          </Button>
        </a>
        <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
          <CheckCircle2 className="h-3 w-3" />
          Access until {req.expires_at ? fmtDateTime(req.expires_at) : "-"}
        </span>
      </div>
    );
  }

  // Pending request - show badge only
  if (req && req.status === "pending") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200">
        <Clock className="h-3 w-3" />
        Awaiting approval…
      </span>
    );
  }

  // Can request (or re-request after denial / expiry)
  const canReRequest =
    !req || req.status === "denied" || expired;

  const isRerequest =
    req?.status === "denied" || expired;

  const errorMsg = (() => {
    const code = (
      (submitMut.error as Error & { data?: { error?: string } })?.data?.error
    );
    if (!code) return null;
    if (code === "request_exists") return "You already have a pending or active request.";
    if (code === "reason_too_short") return "Please provide at least 20 characters.";
    return "Failed to submit. Please try again.";
  })();

  return (
    <>
      <div className="flex items-center gap-2 flex-wrap">
        {req?.status === "denied" && (
          <div className="flex items-start gap-1.5 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5 max-w-xs">
            <XCircle className="h-3 w-3 mt-0.5 flex-shrink-0" />
            <span>
              <b>Denied:</b> {req.denial_reason ?? "No reason provided."}
            </span>
          </div>
        )}
        {expired && (
          <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground border">
            <Clock className="h-3 w-3" /> Access expired
          </span>
        )}
        {canReRequest && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setOpen(true)}
            className="gap-1.5"
          >
            <Lock className="h-3.5 w-3.5" />
            {isRerequest ? "Re-request access" : "Request access to this file"}
          </Button>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-sky-700" />
              Request Source File Access
            </DialogTitle>
            <DialogDescription>
              Requesting{" "}
              {fileName
                ? <span className="font-semibold text-foreground">{fileName}</span>
                : "the source file"}{" "}
              from{" "}
              <span className="font-mono font-semibold text-foreground">{documentNumber}</span>.
              This does not grant access to any other file on the document.
              The document creator will review your request and you will be notified by email.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 pt-1">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Reason for access
              </label>
              <textarea
                className={cn(
                  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring",
                )}
                rows={4}
                placeholder="Explain why you need the original source file (minimum 20 characters)…"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                autoFocus
              />
              <p className={cn(
                "text-[11px] tabular-nums text-right",
                reason.trim().length < MIN_REASON ? "text-muted-foreground" : "text-emerald-600",
              )}>
                {reason.trim().length}/{MIN_REASON} min chars
                {reason.trim().length >= MIN_REASON && " ✓"}
              </p>
            </div>

            {errorMsg && (
              <p className="text-[11px] text-destructive">{errorMsg}</p>
            )}

            <div className="flex gap-2 justify-end pt-1">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => { setOpen(false); setReason(""); }}
                disabled={submitMut.isPending}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={() => { if (isValidReason) submitMut.mutate(reason.trim()); }}
                disabled={!isValidReason || submitMut.isPending}
                className="gap-1.5"
              >
                {submitMut.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Submit request
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
