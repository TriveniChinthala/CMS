import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Mail, Eye, AlertCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiFetch } from "@/lib/api";

interface EmailRow {
  id: number;
  event_type: string;
  document_id: number | null;
  recipient_name_snapshot: string;
  recipient_email_snapshot: string;
  subject: string;
  status: string;
  sent_at: string;
  document_number: string | null;
  document_title: string | null;
}

interface EmailDetail extends EmailRow {
  body_html: string;
  outbox_file_path: string | null;
  context: Record<string, unknown>;
  error: string | null;
}

const EVENT_LABELS: Record<string, { label: string; color: string }> = {
  stage_transition_forward: { label: "Stage → Forward", color: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  stage_transition_sendback: { label: "Stage → Send-back", color: "bg-amber-50 text-amber-700 border-amber-200" },
  approval_issued: { label: "Approval Issued", color: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rereview_due: { label: "Re-review Due", color: "bg-amber-50 text-amber-700 border-amber-200" },
  claim_withdrawn_cascade: { label: "Claim Withdrawn", color: "bg-rose-50 text-rose-700 border-rose-200" },
};

function eventBadge(event: string) {
  const meta = EVENT_LABELS[event] ?? { label: event, color: "bg-gray-50 text-gray-700 border-gray-200" };
  return (
    <Badge variant="outline" className={`${meta.color} font-medium`}>
      {meta.label}
    </Badge>
  );
}

function fmtDateTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString();
}

export default function EmailLogPage() {
  const [eventFilter, setEventFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const listQ = useQuery({
    queryKey: ["admin", "email-log", { event: eventFilter }],
    queryFn: () => {
      const qs = eventFilter && eventFilter !== "all" ? `?event_type=${encodeURIComponent(eventFilter)}` : "";
      return apiFetch<{ count: number; emails: EmailRow[] }>(`/api/admin/email-log${qs}`);
    },
  });

  const detailQ = useQuery({
    enabled: selectedId !== null,
    queryKey: ["admin", "email-log", selectedId],
    queryFn: () => apiFetch<EmailDetail>(`/api/admin/email-log/${selectedId}`),
  });

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-4">
      <header className="flex items-end justify-between gap-4 border-b border-border pb-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Mail className="h-6 w-6 text-indigo-600" />
            Email Log
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Notification emails captured by the stub mailer (Scope A - no SMTP).
            HTML copies live in <code className="text-xs bg-muted px-1.5 py-0.5 rounded">backend/email-outbox/</code>.
          </p>
        </div>
        <div className="w-56">
          <Select value={eventFilter} onValueChange={setEventFilter}>
            <SelectTrigger>
              <SelectValue placeholder="All events" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All events</SelectItem>
              {Object.entries(EVENT_LABELS).map(([k, v]) => (
                <SelectItem key={k} value={k}>{v.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </header>

      {listQ.isLoading && (
        <div className="text-sm text-muted-foreground">Loading emails…</div>
      )}
      {listQ.isError && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700 flex items-start gap-2">
          <AlertCircle className="h-4 w-4 mt-0.5" />
          Failed to load email log. {(listQ.error as Error).message}
        </div>
      )}

      {listQ.data && listQ.data.emails.length === 0 && (
        <div className="rounded-md border border-dashed border-border bg-muted/30 p-10 text-center">
          <Mail className="h-10 w-10 text-muted-foreground mx-auto mb-2" />
          <div className="text-sm font-medium">No emails yet</div>
          <p className="text-xs text-muted-foreground mt-1 max-w-md mx-auto">
            Notifications are fired when documents move between stages, approval codes are issued,
            or approved claims are withdrawn. Walk a document through a transition to populate this log.
          </p>
        </div>
      )}

      {listQ.data && listQ.data.emails.length > 0 && (
        <div className="rounded-md border border-border bg-white overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-44">Event</TableHead>
                <TableHead className="w-36">Document</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead className="w-56">Recipient</TableHead>
                <TableHead className="w-44">Sent</TableHead>
                <TableHead className="w-24">Status</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {listQ.data.emails.map((e) => (
                <TableRow key={e.id} className="hover:bg-muted/40">
                  <TableCell>{eventBadge(e.event_type)}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {e.document_number ?? "-"}
                  </TableCell>
                  <TableCell className="text-sm">
                    <div className="truncate max-w-md">{e.subject}</div>
                    {e.document_title && (
                      <div className="text-xs text-muted-foreground truncate max-w-md">{e.document_title}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    <div className="font-medium">{e.recipient_name_snapshot}</div>
                    <div className="text-muted-foreground">{e.recipient_email_snapshot}</div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{fmtDateTime(e.sent_at)}</TableCell>
                  <TableCell>
                    <Badge variant="outline" className={e.status === "sent" ? "bg-emerald-50 text-emerald-700 border-emerald-200" : "bg-rose-50 text-rose-700 border-rose-200"}>
                      {e.status}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Button size="sm" variant="ghost" onClick={() => setSelectedId(e.id)}>
                      <Eye className="h-3.5 w-3.5 mr-1" /> View
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <Dialog open={selectedId !== null} onOpenChange={(open) => !open && setSelectedId(null)}>
        <DialogContent className="max-w-3xl flex flex-col p-0 gap-0 overflow-hidden">
          <DialogHeader className="px-6 py-4 border-b border-border">
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1 min-w-0">
                <DialogTitle className="text-base font-semibold truncate">
                  {detailQ.data?.subject ?? "Loading…"}
                </DialogTitle>
                <DialogDescription className="text-xs mt-1">
                  {detailQ.data && (
                    <span className="flex items-center gap-2 flex-wrap">
                      {eventBadge(detailQ.data.event_type)}
                      <span>→ {detailQ.data.recipient_name_snapshot} &lt;{detailQ.data.recipient_email_snapshot}&gt;</span>
                      <span> |  {fmtDateTime(detailQ.data.sent_at)}</span>
                    </span>
                  )}
                </DialogDescription>
              </div>
              <Button size="icon" variant="ghost" onClick={() => setSelectedId(null)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
          </DialogHeader>
          <div className="flex-1 overflow-auto bg-muted/40 p-4">
            {detailQ.isLoading && <div className="text-sm text-muted-foreground">Loading…</div>}
            {detailQ.data && (
              <iframe
                title="Email preview"
                srcDoc={detailQ.data.body_html}
                sandbox=""
                className="w-full bg-white rounded shadow-sm border border-border"
                style={{ minHeight: "70vh" }}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
