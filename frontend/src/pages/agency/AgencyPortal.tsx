import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  Briefcase, Upload, Send, MessageSquare, FileText, Clock, CheckCircle2,
  AlertTriangle, History, ArrowLeft, Paperclip,
} from "lucide-react";

/**
 * Innovation Feature 7 — the external agency's entire view of the product.
 *
 * Talks ONLY to /api/portal/agency/*. It never calls an internal endpoint,
 * and it never sends an agency id — the server derives that from the session
 * on every request. Everything rendered here comes back already scoped to the
 * caller's own agency.
 */

const STATUS_META: Record<string, { label: string; cls: string }> = {
  assigned: { label: "Assigned", cls: "bg-sky-500/10 text-sky-700 border-sky-500/30" },
  in_progress: { label: "In progress", cls: "bg-amber-500/10 text-amber-700 border-amber-500/30" },
  submitted: { label: "Submitted", cls: "bg-violet-500/10 text-violet-700 border-violet-500/30" },
  revision_requested: { label: "Revisions requested", cls: "bg-orange-500/10 text-orange-700 border-orange-500/30" },
  approved: { label: "Approved", cls: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30" },
  cancelled: { label: "Cancelled", cls: "bg-muted text-muted-foreground border-border" },
};

interface AgencyMe {
  agency_id: number; agency_name: string; agency_code: string; agency_role: string;
}
interface Assignment {
  assignment_id: number; document_id: number; document_number: string; title: string;
  brand_name: string | null; content_type_label: string | null;
  brief_summary: string | null; due_date: string | null; status: string;
  submission_count: number; last_submitted_at: string | null; feedback_summary: string | null;
  assigned_at: string; current_stage_name: string | null; asset_count: number;
}
interface PortalAsset {
  id: number; file_name: string; mime_type: string; file_size: number;
  version: string; uploaded_at: string | null;
}
interface PortalDocument {
  document_id: number; document_number: string; title: string;
  brand_name: string | null; content_type_label: string | null;
  target_country: string | null; current_stage_name: string | null;
  assignment: {
    id: number; status: string; brief_summary: string | null; due_date: string | null;
    submission_count: number; last_submitted_at: string | null; feedback_summary: string | null;
    assigned_at: string;
  };
  assets: PortalAsset[];
}
interface PortalAnnotation {
  id: number; asset_id: number; page: number; comment: string;
  status: string; author_name: string | null; created_at: string | null; resolved_at: string | null;
}
interface PortalComment {
  id: number; body: string; author_name: string | null; is_mine: boolean; created_at: string;
}
interface PerformancePeriod {
  period_start: string; period_end: string;
  assignments_total: number; assignments_completed: number;
  on_time_rate: number | null; avg_revision_rounds: number | null;
  first_pass_approval_rate: number | null; avg_turnaround_days: number | null;
}

export default function AgencyPortalPage() {
  const [openDocId, setOpenDocId] = useState<number | null>(null);

  const meQ = useQuery({
    queryKey: ["agency-portal", "me"],
    queryFn: () => apiFetch<AgencyMe>("/api/portal/agency/me"),
    retry: false,
  });
  const assignmentsQ = useQuery({
    queryKey: ["agency-portal", "assignments"],
    queryFn: () => apiFetch<{ assignments: Assignment[] }>("/api/portal/agency/my-assignments"),
    enabled: !meQ.isError,
  });
  const perfQ = useQuery({
    queryKey: ["agency-portal", "performance"],
    queryFn: () => apiFetch<{ periods: PerformancePeriod[] }>("/api/portal/agency/my-performance"),
    enabled: !meQ.isError,
  });

  if (meQ.isError) {
    return (
      <div className="p-8">
        <Card className="p-6 text-sm">
          <div className="flex items-center gap-2 font-medium text-foreground mb-1">
            <AlertTriangle className="h-4 w-4 text-amber-600" /> Not an agency account
          </div>
          <p className="text-muted-foreground">
            This page is only for external agency collaborators. If you are an internal user, use
            the main navigation instead.
          </p>
        </Card>
      </div>
    );
  }

  if (openDocId != null) {
    return <AgencyDocumentDetail documentId={openDocId} onBack={() => setOpenDocId(null)} />;
  }

  const assignments = assignmentsQ.data?.assignments ?? [];
  const open = assignments.filter((a) => a.status !== "approved" && a.status !== "cancelled");
  const awaitingUs = assignments.filter((a) => a.status === "assigned" || a.status === "revision_requested");
  const withClient = assignments.filter((a) => a.status === "submitted");
  const done = assignments.filter((a) => a.status === "approved");
  const latestPerf = perfQ.data?.periods?.[0] ?? null;

  return (
    <div className="p-8 space-y-5">
      <div>
        <h1 className="text-2xl font-semibold flex items-center gap-2">
          <Briefcase className="h-6 w-6" />
          {meQ.data?.agency_name ?? "Agency Portal"}
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          {meQ.data && <>Agency code {meQ.data.agency_code} · signed in as {meQ.data.agency_role}. </>}
          You can see only the work assigned to your agency.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat icon={<FileText className="h-4 w-4" />} label="Open assignments" value={open.length} />
        <Stat icon={<Clock className="h-4 w-4 text-amber-600" />} label="Awaiting you" value={awaitingUs.length} />
        <Stat icon={<Send className="h-4 w-4 text-violet-600" />} label="With the client" value={withClient.length} />
        <Stat icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />} label="Approved" value={done.length} />
      </div>

      {assignmentsQ.isLoading && <Skeleton className="h-40 w-full" />}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Document</TableHead>
              <TableHead>Brand / Format</TableHead>
              <TableHead>Brief</TableHead>
              <TableHead>Due</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Rounds</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {assignments.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-10">
                  Nothing has been assigned to your agency yet.
                </TableCell>
              </TableRow>
            ) : assignments.map((a) => {
              const meta = STATUS_META[a.status] ?? STATUS_META.assigned;
              const overdue = a.due_date != null && a.status !== "approved"
                && a.due_date < new Date().toISOString().slice(0, 10);
              return (
                <TableRow key={a.assignment_id} className={overdue ? "bg-red-50/60" : undefined}>
                  <TableCell>
                    <div className="font-mono text-xs">{a.document_number}</div>
                    <div className="text-sm font-medium truncate max-w-[240px]" title={a.title}>{a.title}</div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {[a.brand_name, a.content_type_label].filter(Boolean).join(" · ") || "—"}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[220px] truncate" title={a.brief_summary ?? ""}>
                    {a.brief_summary ?? "—"}
                  </TableCell>
                  <TableCell className={cn("text-xs", overdue && "text-red-700 font-semibold")}>
                    {a.due_date ?? "—"}
                  </TableCell>
                  <TableCell>
                    <span className={cn("px-1.5 py-0.5 rounded border text-[10px] font-medium", meta.cls)}>
                      {meta.label}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-xs">{a.submission_count}</TableCell>
                  <TableCell>
                    <Button size="sm" variant="ghost" className="h-7 text-xs"
                      onClick={() => setOpenDocId(a.document_id)}>
                      Open
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>

      {latestPerf && (
        <Card className="p-4">
          <h2 className="font-medium text-sm mb-1">Your performance</h2>
          <p className="text-[11px] text-muted-foreground mb-3">
            {latestPerf.period_start} to {latestPerf.period_end}. Your agency's figures only.
          </p>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            <Metric label="Assignments" value={latestPerf.assignments_total} />
            <Metric label="Completed" value={latestPerf.assignments_completed} />
            <Metric label="On time" value={pct(latestPerf.on_time_rate)} />
            <Metric label="First-pass approval" value={pct(latestPerf.first_pass_approval_rate)} />
            <Metric
              label="Avg turnaround"
              value={latestPerf.avg_turnaround_days == null ? "—" : `${latestPerf.avg_turnaround_days}d`}
            />
          </div>
        </Card>
      )}
    </div>
  );
}

function AgencyDocumentDetail({ documentId, onBack }: { documentId: number; onBack: () => void }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [comment, setComment] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);

  const docQ = useQuery({
    queryKey: ["agency-portal", "document", documentId],
    queryFn: () => apiFetch<PortalDocument>(`/api/portal/agency/documents/${documentId}`),
  });
  const annotationsQ = useQuery({
    queryKey: ["agency-portal", "annotations", documentId],
    queryFn: () => apiFetch<{ annotations: PortalAnnotation[] }>(
      `/api/portal/agency/documents/${documentId}/annotations`,
    ),
  });
  const commentsQ = useQuery({
    queryKey: ["agency-portal", "comments", documentId],
    queryFn: () => apiFetch<{ comments: PortalComment[] }>(
      `/api/portal/agency/documents/${documentId}/comments`,
    ),
  });

  const postComment = useMutation({
    mutationFn: () => apiPost(`/api/portal/agency/documents/${documentId}/comments`, { body: comment }),
    onSuccess: () => {
      setComment("");
      void qc.invalidateQueries({ queryKey: ["agency-portal", "comments", documentId] });
    },
  });
  const submit = useMutation({
    mutationFn: () => apiPost(`/api/portal/agency/documents/${documentId}/submit`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["agency-portal", "document", documentId] });
      void qc.invalidateQueries({ queryKey: ["agency-portal", "assignments"] });
    },
  });

  /**
   * Multipart upload, so it bypasses apiFetch's JSON Content-Type. Credentials
   * are still included so the session cookie (and therefore the server-side
   * agency check) applies exactly as on every other call.
   */
  async function upload(file: File): Promise<void> {
    setUploadError(null);
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`/api/portal/agency/documents/${documentId}/assets`, {
      method: "POST", credentials: "include", body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "upload_failed" }));
      setUploadError(String(err.error ?? "upload_failed"));
      return;
    }
    void qc.invalidateQueries({ queryKey: ["agency-portal", "document", documentId] });
    void qc.invalidateQueries({ queryKey: ["agency-portal", "assignments"] });
  }

  if (docQ.isLoading) return <div className="p-8"><Skeleton className="h-64 w-full" /></div>;
  if (docQ.isError) {
    return (
      <div className="p-8 space-y-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-4 w-4 mr-1" /> Back
        </Button>
        <Card className="p-6 text-sm text-muted-foreground">
          This document is not assigned to your agency.
        </Card>
      </div>
    );
  }

  const doc = docQ.data!;
  const a = doc.assignment;
  const meta = STATUS_META[a.status] ?? STATUS_META.assigned;
  const canWork = a.status !== "approved" && a.status !== "cancelled";

  return (
    <div className="p-8 space-y-4">
      <Button variant="ghost" size="sm" onClick={onBack}>
        <ArrowLeft className="h-4 w-4 mr-1" /> All assignments
      </Button>

      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-sm">{doc.document_number}</span>
            <span className={cn("px-1.5 py-0.5 rounded border text-[10px] font-medium", meta.cls)}>
              {meta.label}
            </span>
          </div>
          <h1 className="text-xl font-semibold mt-1">{doc.title}</h1>
          <p className="text-xs text-muted-foreground mt-1">
            {[doc.brand_name, doc.content_type_label, doc.target_country, doc.current_stage_name]
              .filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={fileRef} type="file" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ""; }}
          />
          <Button variant="outline" size="sm" disabled={!canWork} onClick={() => fileRef.current?.click()}>
            <Upload className="h-4 w-4 mr-1" /> Upload
          </Button>
          <Button
            size="sm"
            disabled={!canWork || a.status === "submitted" || submit.isPending}
            onClick={() => submit.mutate()}
          >
            <Send className="h-4 w-4 mr-1" />
            {a.status === "submitted" ? "Submitted" : "Submit for review"}
          </Button>
        </div>
      </div>

      {uploadError && <p className="text-xs text-destructive">{uploadError}</p>}
      {submit.isError && <p className="text-xs text-destructive">{(submit.error as Error).message}</p>}

      {a.status === "revision_requested" && (
        <Card className="p-3 border-orange-300 bg-orange-50/60">
          <div className="flex items-start gap-2 text-sm">
            <AlertTriangle className="h-4 w-4 text-orange-700 mt-0.5 flex-shrink-0" />
            <div>
              <div className="font-medium text-orange-900">Revisions requested</div>
              <p className="text-orange-900/80 text-xs mt-0.5">
                {a.feedback_summary ?? "The review team has asked for changes. See the annotations and comments."}
              </p>
            </div>
          </div>
        </Card>
      )}

      <Tabs defaultValue="brief">
        <TabsList>
          <TabsTrigger value="brief">Brief</TabsTrigger>
          <TabsTrigger value="assets">
            <Paperclip className="h-3.5 w-3.5 mr-1" /> Files
            {doc.assets.length > 0 && (
              <span className="ml-1.5 text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted border">
                {doc.assets.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="annotations">Annotations</TabsTrigger>
          <TabsTrigger value="comments">
            <MessageSquare className="h-3.5 w-3.5 mr-1" /> Comments
          </TabsTrigger>
          <TabsTrigger value="history">
            <History className="h-3.5 w-3.5 mr-1" /> History
          </TabsTrigger>
        </TabsList>

        <TabsContent value="brief">
          <Card className="p-4 text-sm">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-3">
              <Metric label="Due" value={a.due_date ?? "—"} />
              <Metric label="Assigned" value={new Date(a.assigned_at).toLocaleDateString()} />
              <Metric label="Rounds submitted" value={a.submission_count} />
              <Metric
                label="Last submitted"
                value={a.last_submitted_at ? new Date(a.last_submitted_at).toLocaleDateString() : "—"}
              />
            </div>
            <div className="border-t pt-3">
              <div className="text-xs text-muted-foreground mb-1">Brief</div>
              <p className="whitespace-pre-wrap">{a.brief_summary ?? "No brief was supplied."}</p>
            </div>
          </Card>
        </TabsContent>

        <TabsContent value="assets">
          <Card className="p-0 overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>File</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Uploaded</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {doc.assets.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-sm text-muted-foreground py-8">
                      No files yet. Use Upload to attach your deliverable.
                    </TableCell>
                  </TableRow>
                ) : doc.assets.map((f) => (
                  <TableRow key={f.id}>
                    <TableCell className="text-sm">{f.file_name}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{f.mime_type}</TableCell>
                    <TableCell className="text-right text-xs tabular-nums">{fmtBytes(f.file_size)}</TableCell>
                    <TableCell className="text-xs font-mono">{f.version}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {f.uploaded_at ? new Date(f.uploaded_at).toLocaleString() : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </TabsContent>

        <TabsContent value="annotations">
          <Card className="p-4">
            <p className="text-[11px] text-muted-foreground mb-2">
              Read-only. Annotations are left by the review team on your files.
            </p>
            {(annotationsQ.data?.annotations ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">No annotations yet.</p>
            ) : (
              <div className="space-y-2">
                {annotationsQ.data!.annotations.map((an) => (
                  <div key={an.id} className="border rounded p-2 text-xs">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge variant="outline" className="text-[10px]">Page {an.page}</Badge>
                      <span className="text-muted-foreground">{an.author_name ?? "Reviewer"}</span>
                      {an.status === "resolved" && (
                        <Badge variant="secondary" className="text-[10px]">Resolved</Badge>
                      )}
                    </div>
                    <p className="mt-1">{an.comment}</p>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="comments">
          <Card className="p-4 space-y-3">
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {(commentsQ.data?.comments ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground">No comments yet.</p>
              ) : commentsQ.data!.comments.map((c) => (
                <div
                  key={c.id}
                  className={cn("rounded p-2 text-xs border", c.is_mine ? "bg-muted/60" : "bg-background")}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{c.is_mine ? "You" : (c.author_name ?? "Reviewer")}</span>
                    <span className="text-muted-foreground">{new Date(c.created_at).toLocaleString()}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap">{c.body}</p>
                </div>
              ))}
            </div>
            <div className="border-t pt-3">
              <Textarea
                rows={3} placeholder="Add a comment for the review team"
                value={comment} onChange={(e) => setComment(e.target.value)}
              />
              <div className="flex justify-end mt-2">
                <Button
                  size="sm" disabled={!comment.trim() || postComment.isPending}
                  onClick={() => postComment.mutate()}
                >
                  Post comment
                </Button>
              </div>
              {postComment.isError && (
                <p className="text-xs text-destructive">{(postComment.error as Error).message}</p>
              )}
            </div>
          </Card>
        </TabsContent>

        <TabsContent value="history">
          <Card className="p-4 text-sm space-y-2">
            <Row label="Assigned" value={new Date(a.assigned_at).toLocaleString()} />
            <Row label="Current status" value={STATUS_META[a.status]?.label ?? a.status} />
            <Row label="Submissions" value={String(a.submission_count)} />
            <Row
              label="Last submitted"
              value={a.last_submitted_at ? new Date(a.last_submitted_at).toLocaleString() : "—"}
            />
            <Row label="Latest feedback" value={a.feedback_summary ?? "—"} />
            <p className="text-[11px] text-muted-foreground pt-2 border-t">
              The internal review team's own workflow history is not shown here.
            </p>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: React.ReactNode }) {
  return (
    <Card className="p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{icon} {label}</div>
      <div className="text-2xl font-semibold mt-1">{value}</div>
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-base font-semibold">{value}</div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="text-right">{value}</span>
    </div>
  );
}

function pct(v: number | null): string {
  return v == null ? "—" : `${Math.round(v * 100)}%`;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
