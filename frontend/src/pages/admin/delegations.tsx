import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { Users, ArrowRight, CalendarDays } from "lucide-react";

interface AdminDelegation {
  id: number;
  delegator_user_id: number;
  delegate_user_id: number;
  start_date: string;
  end_date: string;
  reason: string | null;
  status: "active" | "cancelled";
  cancelled_at: string | null;
  created_at: string;
  delegator_name: string;
  delegator_email: string;
  delegate_name: string;
  delegate_email: string;
  display_status: "active" | "upcoming" | "expired" | "cancelled";
}

const STATUS_STYLES: Record<AdminDelegation["display_status"], string> = {
  active:    "bg-emerald-50 text-emerald-700 border-emerald-200",
  upcoming:  "bg-sky-50 text-sky-700 border-sky-200",
  expired:   "bg-slate-100 text-slate-600 border-slate-200",
  cancelled: "bg-rose-50 text-rose-700 border-rose-200",
};

function fmtDate(s: string) {
  const d = new Date(s + "T00:00:00");
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
function fmtDateTime(s: string | null) {
  if (!s) return "-";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function AdminDelegationsPage() {
  const q = useQuery({
    queryKey: ["admin-delegations"],
    queryFn: () => apiFetch<AdminDelegation[]>("/api/admin/delegations"),
  });
  const [filter, setFilter] = useState<"all" | AdminDelegation["display_status"]>("all");

  const filtered = useMemo(() => {
    if (!q.data) return [];
    if (filter === "all") return q.data;
    return q.data.filter((d) => d.display_status === filter);
  }, [q.data, filter]);

  if (q.isLoading) return <div className="p-8 text-muted-foreground">Loading…</div>;
  if (q.error) {
    return (
      <div className="p-8 max-w-lg space-y-3">
        <p className="text-sm font-medium text-rose-800">
          Unable to load delegations right now.
        </p>
        <p className="text-sm text-muted-foreground">
          Please check your connection and try again. If the problem continues, contact your administrator.
        </p>
        <button
          type="button"
          onClick={() => void q.refetch()}
          className="text-sm font-medium text-primary hover:underline"
        >
          Try again
        </button>
      </div>
    );
  }
  const data = q.data ?? [];
  const counts = {
    all: data.length,
    active: data.filter((d) => d.display_status === "active").length,
    upcoming: data.filter((d) => d.display_status === "upcoming").length,
    expired: data.filter((d) => d.display_status === "expired").length,
    cancelled: data.filter((d) => d.display_status === "cancelled").length,
  };

  return (
    <div className="max-w-6xl mx-auto p-6 space-y-4">
      <header className="border-b border-border pb-3">
        <div className="flex items-center gap-2">
          <Users className="h-5 w-5 text-indigo-600" />
          <h1 className="text-2xl font-bold tracking-tight">Delegations</h1>
        </div>
        <p className="text-sm text-muted-foreground mt-1">
          Tenant-wide audit of every workflow delegation. Admins can view but not create or cancel delegations
          on behalf of users - that is the delegator's own action.
        </p>
      </header>

      <div className="flex items-center gap-1.5 flex-wrap text-xs">
        {(["all", "active", "upcoming", "expired", "cancelled"] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setFilter(k)}
            className={cn(
              "px-2.5 py-1 rounded-md border transition-colors capitalize",
              filter === k
                ? "bg-indigo-600 text-white border-indigo-600"
                : "bg-white text-muted-foreground border-border hover:text-foreground",
            )}
          >
            {k} <span className="opacity-75">({counts[k]})</span>
          </button>
        ))}
      </div>

      <Card className="overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-muted-foreground">
            No delegations to show.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5 text-left font-semibold">Status</th>
                <th className="px-4 py-2.5 text-left font-semibold">Delegator</th>
                <th className="px-4 py-2.5 text-left font-semibold">Delegate</th>
                <th className="px-4 py-2.5 text-left font-semibold">Window</th>
                <th className="px-4 py-2.5 text-left font-semibold">Reason</th>
                <th className="px-4 py-2.5 text-left font-semibold">Created</th>
                <th className="px-4 py-2.5 text-left font-semibold">Cancelled</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filtered.map((d) => (
                <tr key={d.id} className="hover:bg-muted/30">
                  <td className="px-4 py-2.5">
                    <span className={cn(
                      "inline-block px-2 py-0.5 rounded text-[11px] font-semibold border capitalize",
                      STATUS_STYLES[d.display_status],
                    )}>{d.display_status}</span>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-foreground">{d.delegator_name}</div>
                    <div className="text-xs text-muted-foreground">{d.delegator_email}</div>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-foreground inline-flex items-center gap-1.5">
                      <ArrowRight className="h-3 w-3 text-muted-foreground" />
                      {d.delegate_name}
                    </div>
                    <div className="text-xs text-muted-foreground">{d.delegate_email}</div>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="inline-flex items-center gap-1.5 text-xs">
                      <CalendarDays className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>{fmtDate(d.start_date)} → {fmtDate(d.end_date)}</span>
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground italic max-w-[220px] truncate">
                    {d.reason || "-"}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">{fmtDateTime(d.created_at)}</td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">{fmtDateTime(d.cancelled_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
