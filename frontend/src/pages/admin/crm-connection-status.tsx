import { Badge } from "@/components/ui/badge";

export type CrmConnectionStatus = "disabled" | "never_connected" | "degraded" | "connected" | "idle";

export interface CrmConnectionState {
  status: CrmConnectionStatus;
  enabled: boolean;
  disabledAt: string | null;
  disabledReason: string | null;
  lastSeenAt: string | null;
  lastPingAt: string | null;
  lastSuccessAt: string | null;
  lastError: { at: string; code: string | null; message: string | null } | null;
  consecutiveFailures: number;
  lastIp: string | null;
  totals: { requests: number; sent: number; failed: number };
}

const META: Record<CrmConnectionStatus, { label: string; cls: string; hint: string }> = {
  connected: {
    label: "Connected",
    cls: "bg-emerald-500/15 text-emerald-700 border-emerald-300",
    hint: "Salesforce reported an email or pinged successfully in the last 24 hours.",
  },
  idle: {
    label: "Idle",
    cls: "bg-slate-500/15 text-slate-700 border-slate-300",
    hint: "Salesforce has connected before but nothing succeeded in the last 24 hours. Normal when no emails are being sent.",
  },
  degraded: {
    label: "Degraded",
    cls: "bg-rose-500/15 text-rose-700 border-rose-300",
    hint: "Recent requests failed on the CMS side (mail transport or timeouts).",
  },
  never_connected: {
    label: "Never connected",
    cls: "bg-amber-500/15 text-amber-700 border-amber-300",
    hint: "No authenticated request from Salesforce has been received yet.",
  },
  disabled: {
    label: "Disabled",
    cls: "bg-slate-700/15 text-slate-800 border-slate-400",
    hint: "Email logging is switched off for this tenant.",
  },
};

export function CrmConnectionStatusBadge({ status }: { status: CrmConnectionStatus }) {
  const m = META[status];
  return (
    <Badge className={`${m.cls} font-medium`} title={m.hint} data-testid="crm-connection-status">
      {m.label}
    </Badge>
  );
}

export function crmConnectionHint(status: CrmConnectionStatus): string {
  return META[status].hint;
}

/** Accepts both 'YYYY-MM-DD HH:MM:SS' (UTC, no zone) and full ISO strings. */
export function formatUtc(raw: string | null | undefined): string {
  if (!raw) return "—";
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw.replace(" ", "T") + "Z";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? raw : d.toLocaleString();
}

/** Compact state summary shared by the tenant-admin card and the platform card. */
export function CrmConnectionStateSummary({ state }: { state: CrmConnectionState }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <CrmConnectionStatusBadge status={state.status} />
        <span className="text-xs text-muted-foreground">{crmConnectionHint(state.status)}</span>
      </div>
      <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-2 text-xs">
        <div>
          <dt className="text-muted-foreground">Last seen</dt>
          <dd>{formatUtc(state.lastSeenAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Last success</dt>
          <dd>{formatUtc(state.lastSuccessAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Last test ping</dt>
          <dd>{formatUtc(state.lastPingAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Requests / reported sent / failed</dt>
          <dd>
            {state.totals.requests} / {state.totals.sent} / {state.totals.failed}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">CMS-side errors in a row</dt>
          <dd>{state.consecutiveFailures}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground">Last caller IP</dt>
          <dd className="font-mono break-all">{state.lastIp ?? "—"}</dd>
        </div>
      </dl>
      {state.lastError && (
        <div className="rounded-md border border-rose-200 bg-rose-50 dark:bg-rose-950/20 p-2 text-xs text-rose-700 dark:text-rose-300 break-words">
          Last error ({formatUtc(state.lastError.at)}):{" "}
          <span className="font-mono">{state.lastError.code ?? "error"}</span>
          {state.lastError.message ? ` — ${state.lastError.message}` : ""}
        </div>
      )}
      {!state.enabled && state.disabledReason && (
        <div className="text-xs text-muted-foreground">Disabled: {state.disabledReason}</div>
      )}
    </div>
  );
}
