import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { AlertTriangle, Clock, CheckCircle2, ArrowRight, RotateCcw, Inbox, UserCheck, PlaneTakeoff, X, Download, XCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { UserAvatar } from "@/components/UserAvatar";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PriorityBadge } from "@/components/documents/PriorityBadge";
import ComplexityBadge from "@/components/ai/ComplexityBadge";

interface MyTask {
  document_id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  molecule_name: string | null;
  object_type_name: string | null;
  document_type_label: string | null;
  target_country: string | null;
  // Migration 051 — task priority; drives the badge and the default ordering.
  priority?: string;
  // AI Feature 5 — deterministic review-complexity triage. NULL until a
  // reviewer summary has been generated for the document.
  complexity_rating?: string | null;
  complexity_score?: number | null;
  estimated_review_minutes?: number | null;
  assigned_at: string | null;
  due_at: string | null;
  current_stage: {
    id: number; name: string; slug: string;
    sla_days: number | null;
    /** sla_days compressed by the document's priority (migration 051). */
    effective_sla_days?: number | null;
  };
  age_in_stage_hours: number;
  sla_remaining_hours: number | null;
  is_overdue: boolean;
  sla_breached: boolean;
  last_transition: {
    actor_name: string;
    action_label: string;
    action_type: "forward" | "send_back";
    performed_at: string;
    comment: string | null;
  } | null;
  available_actions: Array<{ transition_id: number; action_label: string; action_type: string }>;
  delegated_from_user_id: number | null;
  delegated_from_name: string | null;
  delegation_id: number | null;
}

interface MyTasksResponse {
  as_of: string;
  count: number;
  tasks: MyTask[];
  download_approvals: DownloadApprovalRequest[];
  /** Approved Email templates whose pending MLR review step is this user's. */
  email_reviews?: EmailReviewTask[];
  acting_as_delegate_for: Array<{ delegation_id: number; delegator_name: string }>;
  has_active_outbound: boolean;
}

function fmtHours(h: number): string {
  if (h < 1) return "<1h";
  if (h < 24) return `${Math.round(h)}h`;
  const d = Math.floor(h / 24);
  const rem = Math.round(h - d * 24);
  return rem === 0 ? `${d}d` : `${d}d ${rem}h`;
}

function fmtRelative(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diffMs)) return iso;
  const h = diffMs / (1000 * 60 * 60);
  if (h < 1) return "just now";
  if (h < 24) return `${Math.round(h)}h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "1 day ago" : `${d} days ago`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function fmtDate(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

// ---------------------------------------------------------------------------
// Download Approvals section (shown to document creators who have pending requests)
// ---------------------------------------------------------------------------
interface DownloadApprovalRequest {
  id: number;
  document_id: number;
  document_number: string;
  document_title: string;
  requester_id: number;
  requester_name: string;
  requester_email: string;
  requester_role: string | null;
  reason: string;
  created_at: string;
  /** CMS-74: which file is being requested. NULL = legacy document-wide
   *  request that pre-dates per-asset scoping. */
  asset_id: number | null;
  asset_file_name: string | null;
}

function fmtRelTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

interface EmailReviewTask {
  lifecycleId: number;
  templateName: string;
  brand: string | null;
  version: number;
  reviewType?: "medical" | "legal" | "regulatory";
  reviewLabel: string;
  round: number;
  submittedByName: string | null;
  since: string;
  /** Migration 172: a stage of a CRM Email workflow; reviewLabel is already the full stage name. */
  workflow?: boolean;
}

/** Approved Email templates awaiting this user's MLR review (only the step that is pending for them). */
function EmailReviewsSection({ rows }: { rows: EmailReviewTask[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="rounded-md border border-violet-300 bg-violet-50" data-testid="email-reviews-section">
      <div className="flex items-center gap-2 px-4 py-3 text-sm font-semibold text-violet-900">
        <UserCheck className="h-4 w-4 text-violet-700" />
        Email templates awaiting your review
        <span className="ml-1 inline-flex items-center justify-center w-5 h-5 rounded-full bg-violet-600 text-white text-[10px] font-bold">{rows.length}</span>
      </div>
      <div className="divide-y divide-violet-200 border-t border-violet-200">
        {rows.map((r) => (
          <div key={r.lifecycleId} className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-2" data-testid={`email-review-${r.lifecycleId}`}>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-foreground truncate">{r.templateName}</div>
              <div className="text-xs text-violet-900">
                {r.workflow ? r.reviewLabel : `${r.reviewLabel} review`} · version {r.version}{r.brand ? ` · ${r.brand}` : ""}
                {r.submittedByName ? ` · submitted by ${r.submittedByName}` : ""} · {fmtRelTime(r.since.replace(" ", "T") + "Z")}
              </div>
            </div>
            <Button asChild size="sm" variant="outline" className="border-violet-300 text-violet-800 hover:bg-violet-100">
              <Link to={`/app/admin/crm-email-templates/review/${r.lifecycleId}`}>Review</Link>
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}

function DownloadApprovalsSection({ rows }: { rows: DownloadApprovalRequest[] }) {
  const qc = useQueryClient();
  const [denyForm, setDenyForm] = useState<{ id: number; reason: string } | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const approveMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/download-requests/${id}/approve`, { method: "PATCH" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["my-tasks"] });
    },
  });

  const denyMut = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      apiFetch(`/api/download-requests/${id}/deny`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ denial_reason: reason }),
      }),
    onSuccess: () => {
      setDenyForm(null);
      void qc.invalidateQueries({ queryKey: ["my-tasks"] });
    },
  });

  if (rows.length === 0) return null;

  return (
    <div className="rounded-md border border-sky-300 bg-sky-50">
      <button
        type="button"
        className="w-full flex items-center justify-between px-4 py-3 text-sm font-semibold text-sky-900 hover:bg-sky-100 transition-colors"
        onClick={() => setCollapsed((c) => !c)}
      >
        <span className="flex items-center gap-2">
          <Download className="h-4 w-4 text-sky-700" />
          Download Access Requests
          <span className="ml-1 inline-flex items-center justify-center w-5 h-5 rounded-full bg-sky-600 text-white text-[10px] font-bold">
            {rows.length}
          </span>
        </span>
        <span className="text-xs text-sky-600">{collapsed ? "Show" : "Hide"}</span>
      </button>
      {!collapsed && (
        <div className="divide-y divide-sky-200 border-t border-sky-200">
          {rows.map((row) => (
            <div key={row.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-start gap-3">
              <div className="flex-1 min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs font-semibold text-indigo-700">{row.document_number}</span>
                  <span className="text-sm font-medium text-foreground truncate">{row.document_title}</span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap text-xs text-sky-800">
                  <span className="font-medium">{row.requester_name}</span>
                  {row.requester_role && (
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-sky-100 text-sky-700 border border-sky-200">
                      {row.requester_role}
                    </span>
                  )}
                  <span className="text-muted-foreground">({row.requester_email})</span>
                  <span className="text-muted-foreground"> |  {fmtRelTime(row.created_at)}</span>
                </div>
                <p className="text-xs font-medium text-sky-900">
                  Requesting: {row.asset_file_name ?? "all source files (legacy request)"}
                </p>
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Reason:</span> {row.reason}
                </p>
              </div>

              <div className="flex gap-2 flex-shrink-0 items-start">
                {denyForm?.id === row.id ? (
                  <div className="space-y-1 min-w-[220px]">
                    <textarea
                      className="w-full rounded border border-border bg-white px-2 py-1 text-xs resize-none focus:outline-none focus:ring-1 focus:ring-ring"
                      rows={2}
                      placeholder="Denial reason (required)…"
                      value={denyForm.reason}
                      onChange={(e) => setDenyForm({ ...denyForm, reason: e.target.value })}
                    />
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          if (denyForm.reason.trim()) denyMut.mutate({ id: row.id, reason: denyForm.reason.trim() });
                        }}
                        disabled={denyMut.isPending || !denyForm.reason.trim()}
                        className="px-2 py-1 rounded text-[11px] bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        onClick={() => setDenyForm(null)}
                        className="px-2 py-1 rounded text-[11px] border hover:bg-muted"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <Button
                      size="sm"
                      className="bg-emerald-600 hover:bg-emerald-700 text-white gap-1"
                      onClick={() => approveMut.mutate(row.id)}
                      disabled={approveMut.isPending}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-rose-700 border-rose-300 hover:bg-rose-50 gap-1"
                      onClick={() => setDenyForm({ id: row.id, reason: "" })}
                    >
                      <XCircle className="h-3.5 w-3.5" /> Deny
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const ALL = "__all__";
type SortKey = "assigned_desc" | "assigned_asc" | "due_asc" | "due_desc" | "urgency" | "doc_number";

/** Portal-wide default: newest assignment first. */
const DEFAULT_SORT: SortKey = "assigned_desc";

const SORT_LABELS: Record<SortKey, string> = {
  assigned_desc: "Assigned  |  newest first (default)",
  assigned_asc: "Assigned  |  oldest first",
  due_asc: "Due date  |  soonest first",
  due_desc: "Due date  |  latest first",
  urgency: "Urgency",
  doc_number: "Document #",
};

function SlaBadge({ task }: { task: MyTask }) {
  if (task.sla_remaining_hours == null) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
        <Clock className="h-3 w-3" />
        No SLA  |  {fmtHours(task.age_in_stage_hours)} in stage
      </span>
    );
  }
  if (task.is_overdue) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
        <AlertTriangle className="h-3 w-3" />
        Overdue by {fmtHours(Math.abs(task.sla_remaining_hours))}
      </span>
    );
  }
  if (task.sla_remaining_hours < 24) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
        <Clock className="h-3 w-3" />
        {fmtHours(task.sla_remaining_hours)} left
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
      <CheckCircle2 className="h-3 w-3" />
      {fmtHours(task.sla_remaining_hours)} left
    </span>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-block px-1.5 py-0.5 rounded text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
      {children}
    </span>
  );
}

export default function MyTasks() {
  const navigate = useNavigate();
  const [productFilter, setProductFilter] = useState<string>(ALL);
  const [documentTypeFilter, setDocumentTypeFilter] = useState<string>(ALL);
  const [ownerFilter, setOwnerFilter] = useState<string>(ALL);
  const [sortKey, setSortKey] = useState<SortKey>(DEFAULT_SORT);
  const [overdueOnly, setOverdueOnly] = useState<boolean>(false);

  const tasksQ = useQuery({
    queryKey: ["my-tasks"],
    queryFn: () => apiFetch<MyTasksResponse>("/api/my-tasks"),
    refetchInterval: 60_000,
  });

  const allTasks = tasksQ.data?.tasks ?? [];

  // Build filter option lists from the full result set.
  const productOptions = useMemo(
    () => Array.from(new Set(allTasks.map((t) => t.brand_name).filter((v): v is string => !!v))).sort(),
    [allTasks],
  );
  const documentTypeOptions = useMemo(
    () => Array.from(new Set(allTasks.map((t) => t.document_type_label).filter((v): v is string => !!v))).sort(),
    [allTasks],
  );
  const ownerOptions = useMemo(
    () => Array.from(new Set(allTasks.map((t) => t.last_transition?.actor_name).filter((v): v is string => !!v))).sort(),
    [allTasks],
  );

  const filteredTasks = useMemo(() => {
    let list = allTasks;
    if (productFilter !== ALL) list = list.filter((t) => t.brand_name === productFilter);
    if (documentTypeFilter !== ALL) list = list.filter((t) => t.document_type_label === documentTypeFilter);
    if (ownerFilter !== ALL) list = list.filter((t) => t.last_transition?.actor_name === ownerFilter);
    if (overdueOnly) list = list.filter((t) => t.sla_breached);

    const sorted = [...list];
    const ts = (s: string | null) => (s ? new Date(s).getTime() : Number.NaN);
    switch (sortKey) {
      case "due_asc":
        sorted.sort((a, b) => {
          const av = ts(a.due_at); const bv = ts(b.due_at);
          if (Number.isNaN(av) && Number.isNaN(bv)) return 0;
          if (Number.isNaN(av)) return 1;
          if (Number.isNaN(bv)) return -1;
          return av - bv;
        });
        break;
      case "due_desc":
        sorted.sort((a, b) => {
          const av = ts(a.due_at); const bv = ts(b.due_at);
          if (Number.isNaN(av) && Number.isNaN(bv)) return 0;
          if (Number.isNaN(av)) return 1;
          if (Number.isNaN(bv)) return -1;
          return bv - av;
        });
        break;
      case "assigned_desc":
        sorted.sort((a, b) => (ts(b.assigned_at) || 0) - (ts(a.assigned_at) || 0));
        break;
      case "assigned_asc":
        sorted.sort((a, b) => (ts(a.assigned_at) || 0) - (ts(b.assigned_at) || 0));
        break;
      case "doc_number":
        sorted.sort((a, b) => a.document_number.localeCompare(b.document_number));
        break;
      case "urgency":
      default:
        // Already sorted by the API: priority (urgent → low), then overdue →
        // within-SLA → no-SLA within each priority band (migration 051).
        break;
    }
    return sorted;
  }, [allTasks, productFilter, documentTypeFilter, ownerFilter, overdueOnly, sortKey]);

  const anyFilterActive =
    productFilter !== ALL || documentTypeFilter !== ALL || ownerFilter !== ALL || sortKey !== DEFAULT_SORT || overdueOnly;

  const resetFilters = () => {
    setProductFilter(ALL); setDocumentTypeFilter(ALL); setOwnerFilter(ALL); setSortKey(DEFAULT_SORT); setOverdueOnly(false);
  };

  if (tasksQ.isError) {
    return (
      <div className="p-6 max-w-lg">
        <div className="rounded-xl border border-amber-200 bg-gradient-to-br from-amber-50 to-orange-50 p-5 shadow-sm">
          <p className="text-base font-semibold text-amber-950">
            📋 Your task list took a coffee break
          </p>
          <p className="mt-1.5 text-sm text-amber-900/80 leading-relaxed">
            We couldn&apos;t reach your queue just now. Refresh in a moment — your documents are still safe. ☕✨
          </p>
          <button
            type="button"
            onClick={() => void tasksQ.refetch()}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-amber-900 px-3 py-1.5 text-xs font-semibold text-amber-50 hover:bg-amber-800 transition-colors"
          >
            🔄 Try again
          </button>
        </div>
      </div>
    );
  }
  // `isLoading` is false during background refetches even though data may
  // briefly be undefined right after a query-key change. Guard explicitly.
  if (!tasksQ.data) {
    return <div className="p-6 text-sm text-muted-foreground">Loading tasks…</div>;
  }

  const data = tasksQ.data;
  const overdue = filteredTasks.filter((t) => t.sla_breached).length;
  const totalCount = data.tasks.length;
  const visibleCount = filteredTasks.length;

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-4">
      <header className="flex items-end justify-between gap-4 border-b border-border pb-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">My Tasks</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Documents waiting on your action, newest assignments first.
          </p>
        </div>
        <div className="text-right text-xs text-muted-foreground">
          <div>
            <span className="font-semibold text-foreground">{visibleCount}</span>
            {visibleCount !== totalCount && (
              <span className="text-muted-foreground"> of {totalCount}</span>
            )}{" "}
            {visibleCount === 1 ? "task" : "tasks"}
            {overdue > 0 && (
              <span className="ml-2 text-rose-700 font-semibold"> |  {overdue} overdue</span>
            )}
          </div>
          <div className="mt-0.5">as of {fmtTime(data.as_of)}</div>
        </div>
      </header>

      {totalCount > 0 && (
        <div className="rounded-md border border-border bg-card px-2 py-2 flex flex-nowrap items-center gap-1">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground pr-1 shrink-0">
            Filters
          </span>

          <Select value={productFilter} onValueChange={setProductFilter}>
            <SelectTrigger className="h-8 text-xs w-[140px] shrink-0">
              <SelectValue placeholder="Product" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All products</SelectItem>
              {productOptions.map((p) => <SelectItem key={p} value={p}>{p}</SelectItem>)}
            </SelectContent>
          </Select>

          <Select value={documentTypeFilter} onValueChange={setDocumentTypeFilter}>
            <SelectTrigger className="h-8 text-xs w-[165px] shrink-0">
              <SelectValue placeholder="Document type" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All document types</SelectItem>
              {documentTypeOptions.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
            </SelectContent>
          </Select>

          <Select value={ownerFilter} onValueChange={setOwnerFilter}>
            <SelectTrigger className="h-8 text-xs w-[165px] shrink-0">
              <SelectValue placeholder="Previous owner" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Any previous owner</SelectItem>
              {ownerOptions.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
            </SelectContent>
          </Select>

          <button
            type="button"
            onClick={() => setOverdueOnly((v) => !v)}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded text-xs font-medium border transition-colors shrink-0 ${
              overdueOnly
                ? "bg-rose-50 text-rose-700 border-rose-300 hover:bg-rose-100"
                : "bg-background text-muted-foreground border-border hover:bg-muted"
            }`}
          >
            <AlertTriangle className="h-3 w-3" />
            SLA Breached
          </button>

          <div className="ml-auto flex items-center gap-1 shrink-0">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              Sort
            </span>
            <Select value={sortKey} onValueChange={(v) => setSortKey(v as SortKey)}>
              <SelectTrigger className="h-8 text-xs w-[190px] shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                  <SelectItem key={k} value={k}>{SORT_LABELS[k]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {anyFilterActive && (
              <Button variant="ghost" size="sm" className="h-8 px-2 text-xs gap-1" onClick={resetFilters}>
                <X className="h-3 w-3" /> Reset
              </Button>
            )}
          </div>
        </div>
      )}

      {data.has_active_outbound && (
        <div className="rounded-md border border-violet-300 bg-violet-50 px-4 py-3 text-sm flex items-start gap-3">
          <PlaneTakeoff className="h-4 w-4 text-violet-700 mt-0.5 flex-shrink-0" />
          <div className="flex-1">
            <div className="font-semibold text-violet-900">You're out of office</div>
            <div className="text-violet-800 text-[13px] mt-0.5">
              Your tasks are being routed to your delegate while your delegation is active.
              They won't appear in your queue.{" "}
              <Link to="/app/settings/delegation" className="underline font-medium hover:text-violet-900">
                Manage delegation
              </Link>
            </div>
          </div>
        </div>
      )}

      {data.acting_as_delegate_for.length > 0 && (
        <div className="rounded-md border border-indigo-300 bg-indigo-50 px-4 py-3 text-sm flex items-start gap-3">
          <UserCheck className="h-4 w-4 text-indigo-700 mt-0.5 flex-shrink-0" />
          <div className="flex-1">
            <div className="font-semibold text-indigo-900">
              Acting on behalf of {data.acting_as_delegate_for.map((d) => d.delegator_name).join(", ")}
            </div>
            <div className="text-indigo-800 text-[13px] mt-0.5">
              Delegated tasks are marked with a violet chip. Any action you take is audited as
              "<i>You (acting for {data.acting_as_delegate_for[0].delegator_name})</i>".
            </div>
          </div>
        </div>
      )}

      <DownloadApprovalsSection rows={data.download_approvals ?? []} />
      <EmailReviewsSection rows={data.email_reviews ?? []} />

      {filteredTasks.length === 0 ? totalCount === 0 && (data.email_reviews ?? []).length > 0 ? null : totalCount === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card p-10 text-center">
          <Inbox className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
          <div className="text-base font-semibold text-foreground">No pending tasks 🎉</div>
          <p className="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
            You have no documents waiting on your role. Browse the{" "}
            <button
              type="button"
              onClick={() => navigate("/app/documents")}
              className="text-indigo-600 hover:text-indigo-800 underline underline-offset-2"
            >
              Documents
            </button>{" "}
            list for the full view.
          </p>
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-border bg-card p-10 text-center">
          <Inbox className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
          <div className="text-base font-semibold text-foreground">No tasks match your filters</div>
          <p className="text-sm text-muted-foreground mt-1">
            Try a different combination or{" "}
            <button type="button" onClick={resetFilters} className="text-indigo-600 hover:text-indigo-800 underline underline-offset-2">
              reset all filters
            </button>.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredTasks.map((t) => (
            <button
              key={t.document_id}
              type="button"
              onClick={() => navigate(`/app/documents/${t.document_id}`)}
              className={cn(
                "w-full text-left rounded-lg border bg-card px-4 py-3 transition-colors",
                "hover:border-indigo-300 hover:bg-indigo-50/40",
                t.sla_breached ? "border-rose-200" : "border-border",
              )}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <PriorityBadge priority={t.priority} />
                    <span className="font-mono text-xs font-semibold text-indigo-700">
                      {t.document_number}
                    </span>
                    <span className="font-semibold text-sm text-foreground truncate">
                      {t.title}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {t.delegated_from_name && (
                      <span className="inline-flex items-center gap-1.5 pl-0.5 pr-1.5 py-0.5 rounded text-[11px] font-semibold bg-violet-50 text-violet-700 border border-violet-200">
                        <UserAvatar
                          userId={t.delegated_from_user_id}
                          name={t.delegated_from_name}
                          size={16}
                        />
                        Delegated from {t.delegated_from_name}
                      </span>
                    )}
                    {t.brand_name && <Chip>{t.brand_name}</Chip>}
                    {t.document_type_label && <Chip>{t.document_type_label}</Chip>}
                    {t.molecule_name && <Chip>{t.molecule_name}</Chip>}
                    {t.target_country && <Chip>{t.target_country}</Chip>}
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
                      {t.current_stage.name}
                    </span>
                    <SlaBadge task={t} />
                    <ComplexityBadge
                      rating={t.complexity_rating}
                      minutes={t.estimated_review_minutes}
                      score={t.complexity_score}
                    />
                  </div>

                  <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                    <span>
                      <span className="font-medium text-foreground">Assigned:</span> {fmtDate(t.assigned_at)}
                    </span>
                    <span>
                      <span className="font-medium text-foreground">Due:</span> {fmtDate(t.due_at)}
                    </span>
                  </div>

                  {t.last_transition && (
                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      {t.last_transition.action_type === "send_back" ? (
                        <RotateCcw className="h-3 w-3 text-amber-600" />
                      ) : (
                        <ArrowRight className="h-3 w-3 text-slate-500" />
                      )}
                      <span>
                        <span className="font-medium text-foreground">
                          {t.last_transition.actor_name}
                        </span>{" "}
                         |  {t.last_transition.action_label}  | {" "}
                        {fmtRelative(t.last_transition.performed_at)}
                      </span>
                      {t.last_transition.comment && (
                        <span className="italic truncate">
                          - "{t.last_transition.comment}"
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {t.available_actions.length > 0 && (
                  <div className="flex-shrink-0 text-right">
                    <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">
                      Suggested action
                    </div>
                    <div className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-semibold bg-indigo-600 text-white">
                      {t.available_actions[0].action_label}
                      <ArrowRight className="h-3 w-3" />
                    </div>
                  </div>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
