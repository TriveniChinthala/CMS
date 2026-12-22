import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UserCheck, CalendarDays, XCircle, ArrowRight, Inbox } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";

interface DelegationRow {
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
}
interface Candidate {
  id: number;
  name: string;
  email: string;
  shared_roles: string;
}
interface MyDelegation {
  outbound: DelegationRow | null;
  inbound: DelegationRow[];
  candidates: Candidate[];
}

function todayISO() { return new Date().toISOString().slice(0, 10); }
function plusDaysISO(n: number) {
  const d = new Date(); d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}
function fmtDate(s: string) {
  const d = new Date(s + "T00:00:00");
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function DelegationSettings() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [flash, setFlash] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);
  function showOk(msg: string) { setFlash({ kind: "ok", msg }); setTimeout(() => setFlash(null), 5000); }
  function showErr(msg: string) { setFlash({ kind: "err", msg }); setTimeout(() => setFlash(null), 7000); }
  const q = useQuery({
    queryKey: ["my-delegation"],
    queryFn: () => apiFetch<MyDelegation>("/api/my-delegation"),
  });

  const [delegateUserId, setDelegateUserId] = useState<string>("");
  const [startDate, setStartDate] = useState(todayISO());
  const [endDate, setEndDate] = useState(plusDaysISO(7));
  const [reason, setReason] = useState("");

  const createMut = useMutation({
    mutationFn: (body: { delegateUserId: number; startDate: string; endDate: string; reason: string | null }) =>
      apiFetch<DelegationRow>("/api/my-delegation", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      showOk("Delegation created - your delegate has been notified by email.");
      qc.invalidateQueries({ queryKey: ["my-delegation"] });
      qc.invalidateQueries({ queryKey: ["my-tasks"] });
      setDelegateUserId(""); setReason("");
    },
    onError: (e: Error) => { showErr(`Could not create delegation: ${e.message}`); },
  });

  const cancelMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch<DelegationRow>(`/api/my-delegation/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      showOk("Delegation cancelled - your delegate has been notified.");
      qc.invalidateQueries({ queryKey: ["my-delegation"] });
      qc.invalidateQueries({ queryKey: ["my-tasks"] });
    },
    onError: (e: Error) => { showErr(`Could not cancel: ${e.message}`); },
  });

  if (q.isLoading) return <div className="p-8 text-muted-foreground">Loading…</div>;
  if (q.error) {
    return (
      <div className="p-8 max-w-lg space-y-3">
        <p className="text-sm font-medium text-rose-800">
          Unable to load your delegations right now.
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
  const data = q.data!;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!delegateUserId) {
      showErr("Pick a delegate first.");
      return;
    }
    createMut.mutate({
      delegateUserId: Number(delegateUserId),
      startDate, endDate,
      reason: reason.trim() || null,
    });
  }

  return (
    <div className="max-w-3xl mx-auto p-6 space-y-6">
      {flash && (
        <div className={`rounded-md border px-3 py-2 text-sm ${flash.kind === "ok"
          ? "bg-emerald-50 border-emerald-200 text-emerald-800"
          : "bg-rose-50 border-rose-200 text-rose-800"}`}>
          {flash.msg}
        </div>
      )}
      <header className="border-b border-border pb-3">
        <h1 className="text-2xl font-bold tracking-tight">Workflow Delegation</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Out-of-office mode. While active, tasks awaiting your role will also appear in your delegate's
          My Tasks queue. The audit trail records every action they take on your behalf as
          "<i>Delegate Name (acting for You)</i>".
        </p>
      </header>

      {/* Current outbound delegation */}
      <Card className="p-5 space-y-3">
        <div className="flex items-center gap-2">
          <UserCheck className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            My current delegation
          </h2>
        </div>
        {data.outbound ? (
          <div className="rounded-md border border-violet-200 bg-violet-50/50 p-4 space-y-2">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="text-sm">
                <span className="text-muted-foreground">Delegated to</span>{" "}
                <span className="font-semibold text-foreground">{data.outbound.delegate_name}</span>
                <span className="text-muted-foreground">  |  {data.outbound.delegate_email}</span>
              </div>
              <Button
                variant="outline" size="sm"
                onClick={async () => {
                  if (await confirm({
                    title: `Cancel delegation to ${data.outbound!.delegate_name}?`,
                    confirmLabel: "Cancel delegation",
                    variant: "destructive",
                  })) {
                    cancelMut.mutate(data.outbound!.id);
                  }
                }}
                disabled={cancelMut.isPending}
              >
                <XCircle className="h-3.5 w-3.5 mr-1.5" />
                Cancel delegation
              </Button>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <CalendarDays className="h-3.5 w-3.5" />
              {fmtDate(data.outbound.start_date)} <ArrowRight className="h-3 w-3" /> {fmtDate(data.outbound.end_date)}
            </div>
            {data.outbound.reason && (
              <div className="text-xs italic text-muted-foreground">
                "{data.outbound.reason}"
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            You don't have an active delegation. Create one below to route your tasks while you're away.
          </p>
        )}
      </Card>

      {/* Create form - hidden if active outbound exists (one at a time) */}
      {!data.outbound && (
        <Card className="p-5">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-3">
            Create a delegation
          </h2>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="delegate">Delegate</Label>
              <select
                id="delegate"
                value={delegateUserId}
                onChange={(e) => setDelegateUserId(e.target.value)}
                className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                required
              >
                <option value="">Select a colleague…</option>
                {data.candidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} - {c.shared_roles}
                  </option>
                ))}
              </select>
              {data.candidates.length === 0 && (
                <p className="text-xs text-amber-700">
                  No eligible delegates found. A delegate must share at least one role with you.
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="start">Start date</Label>
                <Input id="start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="end">End date</Label>
                <Input id="end" type="date" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} required />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="reason">Reason (optional)</Label>
              <Input id="reason" placeholder="e.g. Annual leave" value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>

            <div className="pt-2">
              <Button type="submit" disabled={createMut.isPending}>
                {createMut.isPending ? "Creating…" : "Create delegation"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {/* Inbound - others who delegated to you */}
      <Card className="p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Inbox className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            Acting on behalf of ({data.inbound.length})
          </h2>
        </div>
        {data.inbound.length === 0 ? (
          <p className="text-sm text-muted-foreground">No one has delegated their workflow to you right now.</p>
        ) : (
          <ul className="space-y-2">
            {data.inbound.map((d) => (
              <li key={d.id} className="rounded-md border border-indigo-200 bg-indigo-50/40 p-3 text-sm">
                <div className="font-semibold text-foreground">{d.delegator_name}</div>
                <div className="text-xs text-muted-foreground flex items-center gap-1.5 mt-0.5">
                  <CalendarDays className="h-3.5 w-3.5" />
                  {fmtDate(d.start_date)} → {fmtDate(d.end_date)}
                  {d.reason && <span className="italic"> |  "{d.reason}"</span>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {dialog}
    </div>
  );
}
