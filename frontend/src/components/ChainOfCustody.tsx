import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Download, ShieldAlert } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export type CustodyEventType =
  | "audit" | "signature" | "transition" | "asset_upload" | "asset_version"
  | "download" | "share" | "rights_change" | "legal_hold" | "translation" | "claim";

export interface CustodyEvent {
  timestamp: string;
  event_type: CustodyEventType;
  actor: { id: number | null; name: string | null; role: string | null };
  description: string;
  details: Record<string, unknown>;
  hash: string | null;
}

interface CustodyResponse {
  item_type: string;
  item_id: number;
  events: CustodyEvent[];
  legal_holds: Array<{ id: number; name: string; reason: string }>;
}

const NODE_COLOR: Record<CustodyEventType, string> = {
  signature: "bg-purple-500",
  transition: "bg-blue-500",
  asset_upload: "bg-slate-400",
  asset_version: "bg-slate-400",
  download: "bg-slate-400",
  share: "bg-amber-500",
  rights_change: "bg-amber-500",
  legal_hold: "bg-red-500",
  translation: "bg-blue-400",
  claim: "bg-emerald-500",
  audit: "bg-slate-400",
};

const TYPE_LABEL: Record<CustodyEventType, string> = {
  audit: "Audit",
  signature: "Signature",
  transition: "Transition",
  asset_upload: "Asset upload",
  asset_version: "New version",
  download: "Download",
  share: "Share link",
  rights_change: "Rights",
  legal_hold: "Legal hold",
  translation: "Translation",
  claim: "Claim",
};

function EventNode({ event }: { event: CustodyEvent }) {
  const [open, setOpen] = useState(false);
  const hasDetails = Object.keys(event.details ?? {}).length > 0 || event.hash;
  return (
    <li className="relative pl-7 pb-4 last:pb-0">
      <span className="absolute left-0 top-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-background">
        <span className={cn("block h-full w-full rounded-full", NODE_COLOR[event.event_type] ?? "bg-slate-400")} />
      </span>
      <div className="flex items-start gap-2 flex-wrap">
        <span className="text-xs text-muted-foreground tabular-nums">
          {event.timestamp.replace("T", " ").slice(0, 19)}
        </span>
        <Badge variant="outline" className="text-[10px]">{TYPE_LABEL[event.event_type] ?? event.event_type}</Badge>
        <span className="text-sm flex-1 min-w-[140px]">{event.description}</span>
        <span className="text-xs text-muted-foreground">
          {event.actor.name ?? (event.actor.id != null ? `#${event.actor.id}` : "system")}
        </span>
        {hasDetails && (
          <button className="text-muted-foreground" onClick={() => setOpen((o) => !o)} aria-label="Toggle details">
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>
      {open && hasDetails && (
        <div className="mt-1.5 rounded border bg-muted/40 px-2.5 py-2 text-xs space-y-1">
          {Object.entries(event.details ?? {})
            .filter(([, v]) => v != null && v !== "")
            .map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <span className="text-muted-foreground">{k}</span>
                <span className="break-all">{typeof v === "object" ? JSON.stringify(v) : String(v)}</span>
              </div>
            ))}
          {event.hash && (
            <div className="flex gap-2">
              <span className="text-muted-foreground">hash</span>
              <span className="break-all font-mono">{event.hash}</span>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function ChainOfCustody({
  itemType,
  itemId,
}: {
  itemType: "document" | "asset";
  itemId: number;
}) {
  const [filter, setFilter] = useState<CustodyEventType | "all">("all");
  const url =
    itemType === "document"
      ? `/api/documents/${itemId}/chain-of-custody`
      : `/api/dam/assets/${itemId}/chain-of-custody`;

  const q = useQuery({
    queryKey: ["chain-of-custody", itemType, itemId],
    queryFn: () => apiFetch<CustodyResponse>(url),
  });

  const types = useMemo(() => {
    const set = new Set<CustodyEventType>();
    for (const e of q.data?.events ?? []) set.add(e.event_type);
    return [...set];
  }, [q.data]);

  const events = (q.data?.events ?? []).filter((e) => filter === "all" || e.event_type === filter);

  return (
    <div className="space-y-3">
      {(q.data?.legal_holds.length ?? 0) > 0 && (
        <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-start gap-2">
          <ShieldAlert className="h-4 w-4 mt-0.5 shrink-0" />
          <div>
            <strong>Under legal hold.</strong> This {itemType} cannot be deleted or archived.
            <div className="text-xs mt-0.5">
              {q.data!.legal_holds.map((h) => `${h.name} — ${h.reason}`).join(" · ")}
            </div>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <select
          className="h-8 rounded-md border bg-background px-2 text-sm"
          value={filter}
          onChange={(e) => setFilter(e.target.value as CustodyEventType | "all")}
        >
          <option value="all">All events</option>
          {types.map((t) => (
            <option key={t} value={t}>{TYPE_LABEL[t] ?? t}</option>
          ))}
        </select>
        <span className="text-xs text-muted-foreground">{events.length} events</span>
        {itemType === "document" && (
          <Button asChild size="sm" variant="outline" className="ml-auto">
            <a href={`/api/documents/${itemId}/chain-of-custody/export`}>
              <Download className="h-3.5 w-3.5 mr-1" /> Export PDF
            </a>
          </Button>
        )}
      </div>

      {q.isLoading && <p className="text-sm text-muted-foreground">Loading timeline…</p>}
      {!q.isLoading && events.length === 0 && (
        <Card className="p-6 text-center text-sm text-muted-foreground">No recorded events.</Card>
      )}
      {events.length > 0 && (
        <ol className="relative border-l ml-1 pl-0">
          {events.map((e, i) => (
            <EventNode key={`${e.timestamp}-${e.event_type}-${i}`} event={e} />
          ))}
        </ol>
      )}
    </div>
  );
}
