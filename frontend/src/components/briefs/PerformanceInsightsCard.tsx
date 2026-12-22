import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, ChevronDown, ChevronRight, Info } from "lucide-react";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";

/**
 * "Similar content has performed like this" for the brief wizard's messages step
 * (F3).
 *
 * The important case is the one where it REFUSES to show a number. Engagement
 * data here is sparse, and an open rate from two sends reads exactly like an
 * open rate from two hundred while being worthless. The server withholds the
 * rates below its floor and returns an explanation instead; this component shows
 * that explanation rather than rendering a zero or an em dash that a reader would
 * take for a measurement.
 */

interface TopPerformer {
  document_id: number;
  document_title: string;
  document_number: string;
  open_rate: number;
  click_rate: number;
  recipients: number;
}

interface Insights {
  has_enough_data: boolean;
  message: string | null;
  similar_content_count: number;
  published_count: number;
  tracked_publication_count: number;
  avg_open_rate: number | null;
  avg_click_rate: number | null;
  top_performing: TopPerformer | null;
  performers: TopPerformer[];
}

const pct = (v: number | null) => (v == null ? "—" : `${Math.round(v * 100)}%`);

export default function PerformanceInsightsCard({
  brandId, contentTypeId, countryCode,
}: {
  brandId: number | null;
  contentTypeId: number | null;
  countryCode: string | null;
}) {
  const [open, setOpen] = useState(false);

  const params = new URLSearchParams();
  if (brandId) params.set("brand_id", String(brandId));
  if (contentTypeId) params.set("content_type_id", String(contentTypeId));
  if (countryCode) params.set("country_code", countryCode);
  const qs = params.toString();

  const q = useQuery({
    queryKey: ["brief-performance-insights", qs],
    queryFn: () => apiFetch<Insights>(`/api/briefs/performance-insights?${qs}`),
    // Pointless without a brand: the whole comparison is "material like this,
    // for this brand".
    enabled: brandId != null,
    staleTime: 5 * 60 * 1000,
  });

  if (brandId == null) return null;

  const d = q.data;

  return (
    <Card className="p-0">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="button-toggle-performance-insights"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <BarChart3 className="h-3.5 w-3.5" />
        <span className="text-sm font-medium">Performance Insights</span>
        {d && (
          <span className="ml-auto text-xs text-muted-foreground">
            {d.has_enough_data
              ? `${pct(d.avg_open_rate)} average open rate across ${d.tracked_publication_count}`
              : "not enough data yet"}
          </span>
        )}
      </button>

      {open && (
        <div className="border-t px-3 py-3 text-sm">
          {q.isLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
          {q.error && (
            <p className="text-xs text-destructive">
              Could not load insights: {(q.error as Error).message}
            </p>
          )}

          {d && !d.has_enough_data && (
            <div className="flex items-start gap-2">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <div>
                <p className="text-xs">{d.message}</p>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {d.similar_content_count} comparable{" "}
                  {d.similar_content_count === 1 ? "piece" : "pieces"} of content ·{" "}
                  {d.published_count} published{" "}
                  {d.published_count === 1 ? "record" : "records"}
                </p>
              </div>
            </div>
          )}

          {d?.has_enough_data && (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-3">
                <Stat label="Similar content" value={String(d.similar_content_count)} />
                <Stat label="Avg open rate" value={pct(d.avg_open_rate)} />
                <Stat label="Avg click rate" value={pct(d.avg_click_rate)} />
              </div>
              {d.top_performing && (
                <div className="rounded border bg-muted/40 p-2">
                  <p className="text-xs font-medium">Best performing so far</p>
                  <Link
                    to={`/app/documents/${d.top_performing.document_id}`}
                    className="text-xs underline"
                  >
                    {d.top_performing.document_number} — {d.top_performing.document_title}
                  </Link>
                  <p className="text-xs text-muted-foreground">
                    {pct(d.top_performing.open_rate)} opened, {pct(d.top_performing.click_rate)} clicked,
                    across {d.top_performing.recipients} recipients.
                  </p>
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">
                Rates are the mean of each publication's own rate, counting each recipient once —
                not total opens over total sends, which one large send would dominate.
              </p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}
