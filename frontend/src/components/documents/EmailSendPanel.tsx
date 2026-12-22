import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ChevronDown, ChevronRight, Code2, Loader2, Send,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { apiFetch, apiPost } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

// ---------------------------------------------------------------------------
// Send-to-list panel for an Approved Email document — Roadmap #102.
//
// The backend (services/emailDistribution.ts, routes/email-distribution.ts)
// has existed since the CRM Email Builder shipped, fully tested (19 tests),
// but had no screen. This is that screen: pick one of the tenant's email
// distribution lists, send, and see what happened — the exact per-recipient
// outcome, not just a toast.
//
// SENDING IS GATED ON `isApproved`, computed by the caller from the SAME
// "approved and still current" expression the SCORM export and Publications
// tab already use (documents/detail.tsx's `isScormExportable`) — not a new
// rule invented here. The server enforces the real gate independently
// (isDocumentEligible); this only avoids offering a button that would 409.
// ---------------------------------------------------------------------------

interface DistributionListOption {
  id: number;
  name: string;
  description: string | null;
  recipient_count?: number;
}

interface SendLogRow {
  id: number;
  document_id: number;
  list_id: number | null;
  list_name: string | null;
  subject: string;
  approval_code: string | null;
  recipient_count: number;
  sent_count: number;
  failed_count: number;
  initiated_by: number;
  initiated_at: string;
  initiated_by_name: string | null;
}

interface SendRecipientLogRow {
  id: number;
  email: string;
  status: "sent" | "failed";
  error: string | null;
  sent_at: string;
}

interface SendResult {
  sendId: number;
  recipientCount: number;
  sent: number;
  failed: number;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function SendRow({ send, documentId }: { send: SendLogRow; documentId: number }) {
  const [expanded, setExpanded] = useState(false);
  const [showHtml, setShowHtml] = useState(false);

  const recipientsQ = useQuery({
    queryKey: ["email-send-recipients", send.id],
    queryFn: () => apiFetch<{ recipients: SendRecipientLogRow[] }>(
      `/api/email-distribution/sends/${send.id}/recipients`,
    ),
    enabled: expanded,
  });

  const contentQ = useQuery({
    queryKey: ["email-send-content", send.id],
    queryFn: () => apiFetch<{ subject: string; html: string }>(
      `/api/email-distribution/sends/${send.id}/content`,
    ),
    enabled: expanded && showHtml,
  });

  const recipients = recipientsQ.data?.recipients ?? [];

  return (
    <div className="border rounded-md">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-3 p-3 text-left hover:bg-muted/50 transition-colors"
      >
        <div className="min-w-0 flex items-center gap-2">
          {expanded ? <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" />}
          <div className="min-w-0">
            <div className="text-sm font-medium truncate">
              {send.list_name ?? "Deleted list"} · {send.subject}
            </div>
            <div className="text-xs text-muted-foreground">
              {formatDateTime(send.initiated_at)}
              {send.initiated_by_name && <> · {send.initiated_by_name}</>}
              {send.approval_code && <> · <span className="font-mono">{send.approval_code}</span></>}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          <Badge variant="secondary" className="text-[10px]">{send.sent_count} sent</Badge>
          {send.failed_count > 0 && (
            <Badge variant="destructive" className="text-[10px]">{send.failed_count} failed</Badge>
          )}
        </div>
      </button>

      {expanded && (
        <div className="border-t p-3 space-y-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowHtml((v) => !v)}
          >
            <Code2 className="h-3.5 w-3.5 mr-1.5" />
            {showHtml ? "Hide delivered content" : "View delivered content"}
          </Button>

          {showHtml && (
            contentQ.isLoading ? (
              <p className="text-xs text-muted-foreground">Loading…</p>
            ) : contentQ.data ? (
              <div className="rounded-md border bg-muted/30 p-2">
                <p className="text-xs font-medium mb-1">Subject: {contentQ.data.subject}</p>
                <pre className="text-xs whitespace-pre-wrap break-all max-h-64 overflow-auto">
                  {contentQ.data.html}
                </pre>
              </div>
            ) : null
          )}

          <div className="rounded-md border divide-y">
            {recipientsQ.isLoading && (
              <div className="p-2 text-xs text-muted-foreground">Loading recipients…</div>
            )}
            {!recipientsQ.isLoading && recipients.length === 0 && (
              <div className="p-2 text-xs text-muted-foreground">No recipient log for this send.</div>
            )}
            {recipients.map((r) => (
              <div key={r.id} className="p-2 flex items-center justify-between gap-2 text-xs">
                <span className="truncate">{r.email}</span>
                <div className="flex items-center gap-2 flex-shrink-0">
                  {r.error && <span className="text-destructive truncate max-w-[16rem]">{r.error}</span>}
                  <Badge
                    variant={r.status === "sent" ? "secondary" : "destructive"}
                    className="text-[10px]"
                  >
                    {r.status}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function EmailSendPanel({
  documentId,
  isApproved,
}: {
  documentId: number;
  isApproved: boolean;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [listId, setListId] = useState<string>("");
  const [subject, setSubject] = useState("");

  const listsQ = useQuery({
    queryKey: ["email-distribution-lists"],
    queryFn: () => apiFetch<{ lists: DistributionListOption[] }>("/api/email-distribution/lists"),
    enabled: isApproved,
  });

  const sendsQ = useQuery({
    queryKey: ["email-distribution-sends", documentId],
    queryFn: () => apiFetch<{ sends: SendLogRow[] }>(
      `/api/email-distribution/documents/${documentId}/sends`,
    ),
  });

  const lists = listsQ.data?.lists ?? [];
  const sends = sendsQ.data?.sends ?? [];
  const selectedList = lists.find((l) => String(l.id) === listId) ?? null;

  const send = useMutation({
    mutationFn: () => apiPost<SendResult>("/api/email-distribution/send", {
      document_id: documentId,
      list_id: Number(listId),
      subject: subject.trim() || undefined,
    }),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["email-distribution-sends", documentId] });
      toast({
        title: result.failed === 0 ? "Sent" : "Sent with some failures",
        description: `${result.sent} of ${result.recipientCount} delivered${
          result.failed > 0 ? `, ${result.failed} failed` : ""
        }.`,
        variant: result.failed > 0 ? "destructive" : "default",
      });
    },
    onError: (e: Error) => toast({ title: "Could not send", description: e.message, variant: "destructive" }),
  });

  if (!isApproved) {
    return (
      <Card className="p-4">
        <div className="flex items-start gap-2 text-sm text-muted-foreground">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <p>
            Only an approved, current document can be distributed to a recipient list. Approve
            this document to send it.
          </p>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm flex items-center gap-2">
            <Send className="h-4 w-4" /> Send to a distribution list
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <Select value={listId} onValueChange={setListId}>
              <SelectTrigger>
                <SelectValue placeholder={
                  listsQ.isLoading ? "Loading lists…" : "Select a distribution list"
                } />
              </SelectTrigger>
              <SelectContent>
                {lists.length === 0 && !listsQ.isLoading && (
                  <div className="p-2 text-xs text-muted-foreground">
                    No lists yet — create one under Admin &gt; Email Recipient Lists.
                  </div>
                )}
                {lists.map((l) => (
                  <SelectItem key={l.id} value={String(l.id)}>
                    {l.name} ({l.recipient_count ?? 0})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              placeholder="Subject override (optional)"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
            <Button
              disabled={!listId || send.isPending || (selectedList?.recipient_count ?? 0) === 0}
              onClick={() => send.mutate()}
            >
              {send.isPending ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <Send className="h-4 w-4 mr-1.5" />}
              Send
            </Button>
          </div>
          {selectedList && (selectedList.recipient_count ?? 0) === 0 && (
            <p className="text-xs text-amber-600">
              "{selectedList.name}" has no recipients yet.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Sends the current assembled content, under this document's approval code, to every
            address on the selected list. Each address's outcome is logged below.
          </p>
        </CardContent>
      </Card>

      <div className="space-y-2">
        <h3 className="text-sm font-medium text-muted-foreground">Send history</h3>
        {sendsQ.isLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
        {!sendsQ.isLoading && sends.length === 0 && (
          <p className="text-xs text-muted-foreground">Not yet sent to any list.</p>
        )}
        <div className="space-y-2">
          {sends.map((s) => <SendRow key={s.id} send={s} documentId={documentId} />)}
        </div>
      </div>
    </div>
  );
}
