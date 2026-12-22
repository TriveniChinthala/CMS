import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell, CheckCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { apiFetch } from "@/lib/api";
import {
  TYPE_LABELS,
  notificationHref,
  relativeTime,
  type InAppNotification,
} from "@/components/NotificationBell";

interface NotificationsPageResponse {
  notifications: InAppNotification[];
  unread_count: number;
  total: number;
}

const PAGE_SIZE = 25;

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export default function NotificationsPage() {
  const crm = useCrmFunctions();
  const crmOn = crm.distribution || crm.email_template;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  // Load-more grows the window (limit) while filters reset it.
  const [limit, setLimit] = useState(PAGE_SIZE);

  const params = new URLSearchParams();
  if (typeFilter !== "all") params.set("type", typeFilter);
  if (unreadOnly) params.set("unread", "1");
  params.set("limit", String(limit));

  const listQ = useQuery({
    queryKey: ["in-app-notifications", "page", typeFilter, unreadOnly, limit],
    queryFn: () => apiFetch<NotificationsPageResponse>(`/api/notifications?${params.toString()}`),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["in-app-notifications"] });

  const readAllMu = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>("/api/notifications/read-all", { method: "PATCH" }),
    onSuccess: invalidate,
  });
  const readOneMu = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: "PATCH" }),
    onSuccess: invalidate,
  });

  const rows = listQ.data?.notifications ?? [];
  const total = listQ.data?.total ?? 0;
  const unreadCount = listQ.data?.unread_count ?? 0;
  const hasMore = rows.length < total;

  const onFilterChange = (apply: () => void) => {
    setLimit(PAGE_SIZE);
    apply();
  };

  const onRowClick = (n: InAppNotification) => {
    if (!n.read_at) readOneMu.mutate(n.id);
    const href = notificationHref(n);
    if (href) navigate(href);
  };

  return (
    <div className="p-6 max-w-3xl mx-auto">
      <div className="flex items-center justify-between gap-3 mb-1">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <Bell className="h-5 w-5" /> Notifications
        </h1>
        <Button
          size="sm"
          variant="outline"
          onClick={() => readAllMu.mutate()}
          disabled={readAllMu.isPending || unreadCount === 0}
          data-testid="button-mark-all-read"
        >
          <CheckCheck className="h-4 w-4 mr-1.5" />
          Mark all as read
        </Button>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
      </p>

      <div className="flex flex-wrap items-center gap-4 mb-4">
        <Select
          value={typeFilter}
          onValueChange={(v) => onFilterChange(() => setTypeFilter(v))}
        >
          <SelectTrigger className="w-[180px]" data-testid="select-notification-type">
            <SelectValue placeholder="All types" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {Object.entries(TYPE_LABELS).filter(([value]) => crmOn || value !== "crm_email_review").map(([value, label]) => (
              <SelectItem key={value} value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <label className="flex items-center gap-2 text-sm text-muted-foreground cursor-pointer">
          <Switch
            checked={unreadOnly}
            onCheckedChange={(v) => onFilterChange(() => setUnreadOnly(v))}
            data-testid="switch-unread-only"
          />
          Unread only
        </label>
      </div>

      {listQ.isLoading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : rows.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          No notifications{unreadOnly || typeFilter !== "all" ? " match the current filters" : " yet"}.
        </Card>
      ) : (
        <Card className="divide-y divide-border overflow-hidden">
          {rows.map((n) => {
            const isUnread = !n.read_at;
            const typeLabel = TYPE_LABELS[n.type] ?? n.type;
            return (
              <div
                key={n.id}
                onClick={() => onRowClick(n)}
                className={cn(
                  "relative px-5 py-3.5 transition-colors",
                  notificationHref(n) ? "cursor-pointer hover:bg-muted/40" : "cursor-default",
                  isUnread && "bg-blue-50/60 dark:bg-blue-950/20",
                )}
                data-testid={`notification-row-${n.id}`}
              >
                {isUnread && (
                  <span className="absolute left-2 top-5 h-1.5 w-1.5 rounded-full bg-blue-500" />
                )}
                <div className="flex items-center gap-2 mb-1">
                  <span className="inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-muted text-muted-foreground">
                    {typeLabel}
                  </span>
                  <span className="text-xs text-muted-foreground ml-auto shrink-0" title={n.created_at}>
                    {relativeTime(n.created_at)}  |  {fmtDate(n.created_at)}
                  </span>
                </div>
                <p className={cn("text-sm", isUnread ? "text-foreground font-medium" : "text-muted-foreground")}>
                  {n.message}
                </p>
              </div>
            );
          })}
        </Card>
      )}

      {hasMore && !listQ.isLoading && (
        <div className="flex justify-center mt-4">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLimit((l) => l + PAGE_SIZE)}
            disabled={listQ.isFetching}
            data-testid="button-load-more"
          >
            {listQ.isFetching && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            Load more ({rows.length} of {total})
          </Button>
        </div>
      )}
    </div>
  );
}
