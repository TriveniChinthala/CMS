import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Send, ArrowRight } from "lucide-react";

export interface PublishingPipeline {
  ready_to_publish: number;
  active_publications: number;
  live_channels: number;
  scheduled: number;
  expiring_30d: number;
  recalled_30d: number;
  by_channel: Array<{ channel_name: string; active: number }>;
}

/**
 * The Insights "Publishing Pipeline" widget.
 *
 * TAKES ITS DATA AS A PROP rather than fetching its own. The Insights page
 * already loads /api/insights/summary, which carries `publishing_pipeline`, and
 * a widget that made a second request would double the page's round trips to
 * render five numbers that are already on the wire.
 *
 * Renders NOTHING when the tenant has never published and has nothing waiting.
 * An always-present card reading "0 / 0 / 0" is noise on a dashboard that a
 * reviewer opens to find out what needs attention; a tenant that does not use
 * the publishing module should not have a permanent empty box about it.
 *
 * ---------------------------------------------------------------------------
 * NOTE FOR WHOEVER WIRES THIS IN
 * ---------------------------------------------------------------------------
 * This component is complete and typed against the API field that already
 * exists. It is NOT yet rendered: pages/insights.tsx carries unrelated
 * uncommitted work that this change was not permitted to touch, so the one-line
 * render could not be added. To mount it, add to the Insights workflow tab:
 *
 *   <PublishingPipelineWidget data={data?.publishing_pipeline} />
 *
 * and add `publishing_pipeline?: PublishingPipeline` to that file's
 * InsightsSummary interface. Nothing else is needed.
 */
export function PublishingPipelineWidget({
  data,
}: {
  data: PublishingPipeline | undefined;
}) {
  if (!data) return null;

  const nothingHappening =
    data.ready_to_publish === 0
    && data.active_publications === 0
    && data.scheduled === 0
    && data.recalled_30d === 0;
  if (nothingHappening) return null;

  const maxChannel = Math.max(1, ...data.by_channel.map((c) => c.active));
  const busyChannels = data.by_channel.filter((c) => c.active > 0);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-semibold flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Send className="h-4 w-4" /> Publishing Pipeline
          </span>
          <Link
            to="/app/publishing"
            className="text-xs font-normal text-muted-foreground hover:text-foreground flex items-center gap-1"
          >
            Open <ArrowRight className="h-3 w-3" />
          </Link>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <Metric
            label="Ready to publish"
            value={data.ready_to_publish}
            href="/app/publishing/queue"
            tone={data.ready_to_publish > 0 ? "attention" : "plain"}
          />
          <Metric
            label="In market"
            value={data.active_publications}
            sub={`${data.live_channels} channel${data.live_channels === 1 ? "" : "s"}`}
            href="/app/publishing"
            tone="good"
          />
          <Metric
            label="Scheduled"
            value={data.scheduled}
            href="/app/publishing/calendar"
            tone="plain"
          />
          <Metric
            label="Expiring 30d"
            value={data.expiring_30d}
            href="/app/publishing"
            tone={data.expiring_30d > 0 ? "warn" : "plain"}
          />
          <Metric
            label="Recalled 30d"
            value={data.recalled_30d}
            href="/app/publishing"
            tone={data.recalled_30d > 0 ? "bad" : "plain"}
          />
        </div>

        {busyChannels.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">Channel distribution</div>
            {busyChannels.map((c) => (
              <div key={c.channel_name} className="space-y-0.5">
                <div className="flex items-center justify-between text-xs">
                  <span>{c.channel_name}</span>
                  <span className="tabular-nums text-muted-foreground">{c.active}</span>
                </div>
                <div className="h-1.5 rounded bg-muted overflow-hidden">
                  <div
                    className="h-full bg-primary"
                    style={{ width: `${(c.active / maxChannel) * 100}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const TONE: Record<string, string> = {
  plain: "text-foreground",
  good: "text-emerald-600 dark:text-emerald-400",
  attention: "text-sky-600 dark:text-sky-400",
  warn: "text-amber-600 dark:text-amber-400",
  bad: "text-destructive",
};

function Metric({
  label, value, sub, href, tone,
}: {
  label: string; value: number; sub?: string; href: string;
  tone: keyof typeof TONE | string;
}) {
  return (
    <Link to={href} className="block rounded-md border p-2.5 hover:bg-muted/50 transition-colors">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-xl font-semibold tabular-nums ${TONE[tone] ?? TONE.plain}`}>
        {value}
      </div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </Link>
  );
}

export default PublishingPipelineWidget;
