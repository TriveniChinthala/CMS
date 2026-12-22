import { Send, AlertTriangle, CalendarClock, Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface PublishingState {
  kind: "recalled" | "expiring" | "published" | "scheduled" | "not_published" | "not_approved";
  channels: number;
  scheduled_count: number;
  recalled_count: number;
  next_scheduled_at: string | null;
  expires_at: string | null;
  days_until_expiry: number | null;
}

/**
 * The documents-list publishing indicator.
 *
 * ONE BADGE, and the precedence behind it lives on the SERVER
 * (publishingIndicator in services/publishing/publication-records.ts) rather
 * than here. A document can be several of these at once — recalled on one
 * channel and live on another — and deciding which one wins is a rule the
 * document page's own tab has to agree with. Computing it twice in two
 * languages is how the list and the document start contradicting each other.
 *
 * `not_approved` gets a genuinely muted treatment rather than a badge: most of
 * a library is unapproved at any moment, and a coloured chip on every draft row
 * turns the column into visual noise that hides the five rows that matter.
 */
export function PublishingCell({
  doc,
  onQuickPublish,
}: {
  doc: { id: number; document_number: string; publishing?: PublishingState };
  onQuickPublish: () => void;
}) {
  const p = doc.publishing;
  if (!p || p.kind === "not_approved") {
    return <span className="text-muted-foreground text-xs">—</span>;
  }

  if (p.kind === "not_published") {
    // The one state with an ACTION attached: approved, nothing in market, and
    // one click from being published. This is the row the publishing dashboard
    // counts as wasted work.
    return (
      <Button
        variant="outline"
        size="sm"
        className="h-6 px-2 text-[10px] gap-1"
        onClick={(e) => { e.stopPropagation(); e.preventDefault(); onQuickPublish(); }}
        data-testid={`quick-publish-${doc.id}`}
        title="Approved and not in market — publish it"
      >
        <Send className="h-3 w-3" /> Publish
      </Button>
    );
  }

  const badge = BADGES[p.kind];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap",
        badge.className,
      )}
      title={titleFor(p)}
      data-testid={`publishing-${p.kind}`}
    >
      {badge.icon}
      {labelFor(p)}
    </span>
  );
}

const BADGES: Record<
  Exclude<PublishingState["kind"], "not_published" | "not_approved">,
  { icon: React.ReactNode; className: string }
> = {
  published: {
    icon: <Send className="h-2.5 w-2.5" />,
    className: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  scheduled: {
    icon: <CalendarClock className="h-2.5 w-2.5" />,
    className: "bg-sky-50 text-sky-700 border-sky-200",
  },
  expiring: {
    icon: <Clock className="h-2.5 w-2.5" />,
    className: "bg-amber-50 text-amber-800 border-amber-300",
  },
  recalled: {
    icon: <AlertTriangle className="h-2.5 w-2.5" />,
    className: "bg-red-100 text-red-900 border-red-400",
  },
};

function labelFor(p: PublishingState): string {
  switch (p.kind) {
    case "published":
      return `Published (${p.channels} channel${p.channels === 1 ? "" : "s"})`;
    case "expiring":
      return p.days_until_expiry != null
        ? `Expiring in ${p.days_until_expiry}d`
        : "Expiring";
    case "scheduled":
      return p.next_scheduled_at
        ? `Scheduled ${new Date(p.next_scheduled_at).toLocaleDateString()}`
        : "Scheduled";
    case "recalled":
      return "Recalled";
    default:
      return "";
  }
}

/**
 * The tooltip carries what the badge had no room for — and specifically says
 * when a recalled document is ALSO still live somewhere, which is the one
 * combination the single badge cannot express and the one somebody most needs
 * to notice.
 */
function titleFor(p: PublishingState): string {
  const parts: string[] = [];
  if (p.channels > 0) parts.push(`Live on ${p.channels} channel${p.channels === 1 ? "" : "s"}`);
  if (p.scheduled_count > 0) {
    parts.push(
      `${p.scheduled_count} scheduled`
      + (p.next_scheduled_at ? ` (next ${new Date(p.next_scheduled_at).toLocaleString()})` : ""),
    );
  }
  if (p.recalled_count > 0) {
    parts.push(
      `${p.recalled_count} recalled`
      + (p.channels > 0 ? " — still live on other channels" : ""),
    );
  }
  if (p.expires_at) parts.push(`Earliest expiry ${new Date(p.expires_at).toLocaleDateString()}`);
  return parts.join(" · ") || "Not in market";
}

export default PublishingCell;
