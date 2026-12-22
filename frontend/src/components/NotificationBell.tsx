import { useState, useRef, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bell } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

export interface InAppNotification {
  id: number;
  type: string;
  message: string;
  doc_id: number | null;
  /** Optional in-app deep link (e.g. a bulk job's results) — migration 106. */
  link_url?: string | null;
  read_at: string | null;
  created_at: string;
}

interface NotificationsResponse {
  notifications: InAppNotification[];
  unread_count: number;
}

export const TYPE_LABELS: Record<string, string> = {
  workflow: "Workflow",
  download_requests: "Download",
  document_expiry: "Expiry",
  sla_breach: "SLA",
  delegation: "Delegation",
  bulk_jobs: "Bulk jobs",
  binders: "Binders",
  crm_email_review: "Email review",
  system: "System",
};

/** Where clicking a notification goes: its own deep link, else its document. */
export function notificationHref(n: Pick<InAppNotification, "doc_id" | "link_url">): string | null {
  // Only same-app paths are followed — the link is server-written, but an
  // absolute URL has no business in an in-app notification.
  if (n.link_url && n.link_url.startsWith("/app/")) return n.link_url;
  return n.doc_id ? `/app/documents/${n.doc_id}` : null;
}

export function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function NotificationBell({
  children,
  triggerClassName,
  panelSide = "bottom-start",
}: {
  /** Custom trigger content (e.g. tenant monogram). Defaults to bell icon. */
  children?: ReactNode;
  triggerClassName?: string;
  /** Where the panel opens relative to the trigger. */
  panelSide?: "bottom-start" | "right-start";
} = {}) {
  const [open, setOpen] = useState(false);
  const [panelPos, setPanelPos] = useState({ top: 0, left: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();

  const { data } = useQuery({
    queryKey: ["in-app-notifications"],
    queryFn: () => apiFetch<NotificationsResponse>("/api/notifications"),
    refetchInterval: 30_000,
    staleTime: 20_000,
    refetchOnWindowFocus: true,
  });

  const readAllMu = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>("/api/notifications/read-all", { method: "PATCH" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["in-app-notifications"] }),
  });

  const readOneMu = useMutation({
    mutationFn: (id: number) =>
      apiFetch<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: "PATCH" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["in-app-notifications"] }),
  });

  const placePanel = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const panelWidth = 320;
    const gap = 8;
    if (panelSide === "right-start") {
      setPanelPos({
        top: Math.max(8, rect.top),
        left: Math.min(window.innerWidth - panelWidth - 8, rect.right + gap),
      });
    } else {
      setPanelPos({
        top: rect.bottom + gap,
        left: Math.min(window.innerWidth - panelWidth - 8, Math.max(8, rect.left)),
      });
    }
  };

  useEffect(() => {
    if (!open) return;
    placePanel();
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onReposition = () => placePanel();
    document.addEventListener("mousedown", handler);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", handler);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, panelSide]);

  const unread = data?.unread_count ?? 0;
  const notifications = data?.notifications ?? [];

  const panel = open
    ? createPortal(
        <div
          ref={panelRef}
          className="fixed z-[200] w-80 rounded-lg border border-border bg-card shadow-xl"
          style={{ top: panelPos.top, left: panelPos.left }}
          data-testid="panel-notifications"
        >
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-border">
            <span className="text-xs font-semibold text-foreground">Notifications</span>
            {unread > 0 && (
              <button
                type="button"
                onClick={() => readAllMu.mutate()}
                disabled={readAllMu.isPending}
                className="text-[10px] text-primary hover:underline"
              >
                Mark all as read
              </button>
            )}
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-border">
            {notifications.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                No notifications yet
              </p>
            ) : (
              notifications.map((n) => {
                const isUnread = !n.read_at;
                const typeLabel = TYPE_LABELS[n.type] ?? n.type;
                const content = (
                  <>
                    {isUnread && (
                      <span className="absolute left-2 top-4 h-1.5 w-1.5 rounded-full bg-blue-500 flex-shrink-0" />
                    )}
                    <div className="pl-2 flex items-center gap-1.5 mb-0.5">
                      <span className="inline-block rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide bg-muted text-muted-foreground">
                        {typeLabel}
                      </span>
                    </div>
                    <p className="text-xs text-foreground line-clamp-2 pl-2">{n.message}</p>
                    <p className="text-[10px] text-muted-foreground mt-0.5 pl-2">
                      {relativeTime(n.created_at)}
                    </p>
                  </>
                );

                const href = notificationHref(n);
                return href ? (
                  <Link
                    key={n.id}
                    to={href}
                    onClick={() => {
                      if (isUnread) readOneMu.mutate(n.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "relative block px-4 py-3 hover:bg-muted/40 transition-colors",
                      isUnread && "bg-blue-50/60 dark:bg-blue-950/20",
                    )}
                  >
                    {content}
                  </Link>
                ) : (
                  <div
                    key={n.id}
                    onClick={() => { if (isUnread) readOneMu.mutate(n.id); }}
                    className={cn(
                      "relative px-4 py-3 cursor-default",
                      isUnread && "bg-blue-50/60 dark:bg-blue-950/20",
                    )}
                  >
                    {content}
                  </div>
                );
              })
            )}
          </div>

          <div className="border-t border-border">
            <Link
              to="/app/notifications"
              onClick={() => setOpen(false)}
              className="block px-4 py-2.5 text-center text-[11px] font-medium text-primary hover:bg-muted/40 transition-colors"
              data-testid="link-view-all-notifications"
            >
              View all notifications
            </Link>
          </div>
        </div>,
        document.body,
      )
    : null;

  return (
    <div ref={rootRef} className="relative flex-shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "relative flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors flex-shrink-0",
          children ? "p-0" : "w-7 h-7",
          triggerClassName,
        )}
        aria-label={`Notifications${unread > 0 ? ` (${unread} unread)` : ""}`}
        aria-expanded={open}
        data-testid="button-notification-bell"
      >
        {children ?? <Bell className="h-4 w-4" />}
        {unread > 0 && (
          <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-bold text-white leading-none z-10">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {panel}
    </div>
  );
}
