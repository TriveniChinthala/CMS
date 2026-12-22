import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { BulkJobProgress } from "./bulk/BulkJobProgress";

// Fallbacks for when the server sends only an error code (no `message`).
const FALLBACK: Record<string, string> = {
  web_capture_unavailable: "Web page capture is not available on this server.",
  invalid_url: "Enter a valid web address.",
  unsupported_scheme: "Only http and https addresses can be captured.",
  credentials_not_allowed: "Addresses with a username or password are not allowed.",
  port_not_allowed: "Only the default web ports (80 and 443) are allowed.",
  url_too_long: "That address is too long.",
  blocked_address: "That address, or a page it redirected to, cannot be captured.",
  site_unreachable: "The site could not be reached from the server. Check the address and try again.",
  capture_timeout: "The page took too long to save. Try again later.",
  blocked_by_site: "The site showed a bot check instead of the page. Save it from your browser and upload the file instead.",
  page_error: "The site returned an error page for this address. Check the link.",
  not_a_web_page: "This address is a PDF file, not a web page. Download the PDF and upload it instead.",
  capture_aborted: "The capture was stopped because the server restarted. Try again.",
  web_capture_in_progress: "A capture is already running for this document. Wait for it to finish.",
  unresolvable_host: "That address could not be found.",
  forbidden: "You do not have permission to add an asset to this document.",
  legal_hold: "This document is on legal hold.",
  document_locked: "This document is locked.",
  no_write_permission_on_current_stage: "You cannot add assets at the document's current stage.",
  one_asset_limit: "This document already has an asset.",
};

/** The server's message when it sent one, else readable copy for the code. Shared with AssetsTab's failure toast. */
export function webCaptureErrorText(code?: string, message?: string | null): string {
  return message && message !== code ? message : (code && FALLBACK[code]) || "The page could not be captured.";
}

export function WebCaptureDialog({
  documentId,
  open,
  onOpenChange,
  onQueued,
}: {
  documentId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** AssetsTab owns following the job (refresh + failure toast) so it survives closing this dialog. */
  onQueued: (jobId: number) => void;
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<number | null>(null);

  // Every open starts from a fresh form.
  useEffect(() => {
    if (open) { setUrl(""); setError(null); setJobId(null); }
  }, [open]);

  // A late POST response must not land on a closed dialog.
  const handleOpenChange = (next: boolean) => {
    if (!next && submitting) return;
    onOpenChange(next);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiPost<{ job_id: number }>(`/api/documents/${documentId}/web-capture`, { url: url.trim() });
      toast({ title: "Capturing the page — you'll get a notification when it's attached." });
      setJobId(res.job_id);
      onQueued(res.job_id);
    } catch (err) {
      const { message, code } = err as Error & { code?: string };
      setError(webCaptureErrorText(code, message));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="dialog-web-capture">
        <DialogHeader>
          <DialogTitle>Capture web page</DialogTitle>
          <DialogDescription>
            Saves the page as a single HTML file and attaches it to this document.
          </DialogDescription>
        </DialogHeader>
        {jobId === null ? (
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="web-capture-url">Page address (URL)</Label>
              <Input
                id="web-capture-url"
                type="url"
                required
                autoFocus
                placeholder="https://example.com/"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "web-capture-url-error" : undefined}
              />
              {error && (
                <p id="web-capture-url-error" role="alert" className="text-sm text-red-700">{error}</p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={submitting} onClick={() => handleOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={submitting || !url.trim()} data-testid="button-web-capture-submit">
                {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                Capture
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <BulkJobProgress jobId={jobId} compact />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>Close</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
