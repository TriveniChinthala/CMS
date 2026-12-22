import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SearchableMultiSelect } from "@/components/ui/searchable-select";
import { cn } from "@/lib/utils";
import { apiFetch } from "@/lib/api";

// CMS-267 — users with approval access and how many approvals each has made
// (all-time). Backend: GET /api/insights/approvers (tenant admins only).

interface ApproverRow {
  user_id: number;
  name: string;
  email: string;
  active: boolean;
  has_approval_access: boolean;
  roles: string[];
  divisions: string[];
  approvals: number;
  approvals_via_delegation: number;
  last_approved_at: string | null;
}

interface ApproverStats {
  approvers: ApproverRow[];
  options: { divisions: Array<{ id: number; name: string }>; users: Array<{ id: number; name: string }> };
}

const ALL = "all";

function formatDate(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function ApproversTab() {
  const [divisionId, setDivisionId] = useState(ALL);
  const [userIds, setUserIds] = useState<string[]>([]);
  const userKey = [...userIds].sort((a, b) => Number(a) - Number(b)).join(",");

  const params = new URLSearchParams();
  if (divisionId !== ALL) params.set("division_id", divisionId);
  if (userKey) params.set("user_ids", userKey);
  const qs = params.toString();

  const query = useQuery({
    queryKey: ["insights-approvers", divisionId, userKey],
    queryFn: () => apiFetch<ApproverStats>(`/api/insights/approvers${qs ? `?${qs}` : ""}`),
    placeholderData: (prev) => prev,
  });

  const data = query.data;
  const total = data?.approvers.reduce((n, a) => n + a.approvals, 0) ?? 0;
  const userOptions = (data?.options.users ?? []).map((u) => ({ value: String(u.id), label: u.name }));
  const selectedNames = userOptions.filter((o) => userIds.includes(o.value)).map((o) => o.label);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <label htmlFor="approvers-division" className="text-xs font-medium text-muted-foreground">Division</label>
          <Select value={divisionId} onValueChange={setDivisionId}>
            <SelectTrigger id="approvers-division" className="w-56" data-testid="select-approvers-division">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All divisions</SelectItem>
              {data?.options.divisions.map((d) => (
                <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1 w-64">
          <label htmlFor="approvers-user" className="text-xs font-medium text-muted-foreground">User</label>
          <SearchableMultiSelect
            id="approvers-user"
            values={userIds}
            onChange={setUserIds}
            options={userOptions}
            placeholder="All users"
            searchPlaceholder="Search users…"
            emptyLabel="No matching users."
            selectedSummary={(n) => (selectedNames.length === n && n <= 2 ? selectedNames.join(", ") : `${n} users`)}
            testId="select-approvers-user"
          />
        </div>
        {userIds.length > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setUserIds([])} data-testid="button-approvers-clear-users">
            Clear users
          </Button>
        )}
        {data && (
          <p className="text-sm text-muted-foreground ml-auto" data-testid="text-approvers-summary">
            {data.approvers.length} {data.approvers.length === 1 ? "user" : "users"} · {total} {total === 1 ? "approval" : "approvals"}
          </p>
        )}
      </div>

      {query.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : query.isError || !data ? (
        <Card className="p-6 text-center">
          <p className="text-muted-foreground">Failed to load approvers.</p>
        </Card>
      ) : data.approvers.length === 0 ? (
        <Card className="p-6 text-center">
          <p className="text-muted-foreground">No users with approval access match these filters.</p>
        </Card>
      ) : (
        <Card className={cn("overflow-x-auto transition-opacity", query.isFetching && "opacity-60")} aria-busy={query.isFetching}>
          <Table data-testid="table-approvers">
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Roles</TableHead>
                <TableHead>Divisions</TableHead>
                <TableHead className="text-right">Approvals</TableHead>
                <TableHead>Last approval</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.approvers.map((a) => (
                <TableRow key={a.user_id} data-testid={`row-approver-${a.user_id}`}>
                  <TableCell>
                    <div className="font-medium">{a.name}</div>
                    <div className="text-xs text-muted-foreground">{a.email}</div>
                    {!a.has_approval_access && (
                      <Badge variant="outline" className="mt-1 text-[10px]">No approver role now</Badge>
                    )}
                    {!a.active && <Badge variant="outline" className="mt-1 ml-1 text-[10px]">Inactive</Badge>}
                  </TableCell>
                  <TableCell className="text-sm">{a.roles.join(", ") || "—"}</TableCell>
                  <TableCell className="text-sm">{a.divisions.join(", ") || "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    <div className="font-semibold">{a.approvals}</div>
                    {a.approvals_via_delegation > 0 && (
                      <div className="text-xs text-muted-foreground">{a.approvals_via_delegation} as delegate</div>
                    )}
                  </TableCell>
                  <TableCell className="text-sm whitespace-nowrap">{formatDate(a.last_approved_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <p className="text-xs text-muted-foreground">
        Counts every time a user approved a document at a review stage (Medical, Legal or Regulatory review, or an e-signature
        stage) or approved it into the stage that issues the approval code; in a parallel review each reviewer&apos;s approval counts
        once. Send-backs, rejections and emergency bypasses are not counted. All-time totals. &quot;No approver role now&quot; marks
        someone with past approvals who no longer holds a role that can approve.
      </p>
    </div>
  );
}
