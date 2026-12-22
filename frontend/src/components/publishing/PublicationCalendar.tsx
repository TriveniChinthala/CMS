import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";

export interface CalendarRow {
  date: string;
  document_id: number;
  document_number: string;
  channel_name: string;
  kind: "published" | "scheduled" | "expiring";
}

export const KIND_DOT: Record<CalendarRow["kind"], string> = {
  published: "bg-emerald-500",
  scheduled: "bg-sky-500",
  expiring: "bg-amber-500",
};

export function monthBounds(year: number, month: number): { start: string; end: string } {
  return {
    start: new Date(Date.UTC(year, month, 1)).toISOString(),
    end: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
}

/**
 * A month grid of publication events.
 *
 * Three kinds of dot, and they are three different DAYS with three different
 * meanings — a publication that went out on the 3rd and expires on the 28th
 * appears twice, which is correct. Collapsing them to one "activity" dot would
 * lose the only thing a planner uses this for.
 *
 * Monday-first, matching the rest of this product's calendars.
 */
export function CalendarGrid({
  year, month, events,
}: { year: number; month: number; events: CalendarRow[] }) {
  const byDay = useMemo(() => {
    const map = new Map<string, CalendarRow[]>();
    for (const c of events) {
      const list = map.get(c.date) ?? [];
      list.push(c);
      map.set(c.date, list);
    }
    return map;
  }, [events]);

  const firstDay = new Date(Date.UTC(year, month, 1));
  const leading = (firstDay.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: Array<{ key: string; day: number | null; iso: string | null }> = [];
  for (let i = 0; i < leading; i++) cells.push({ key: `pad-${i}`, day: null, iso: null });
  for (let day = 1; day <= daysInMonth; day++) {
    const iso = new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
    cells.push({ key: iso, day, iso });
  }

  return (
    <div className="grid grid-cols-7 gap-1">
      {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
        <div key={d} className="text-[10px] text-muted-foreground text-center pb-1">{d}</div>
      ))}
      {cells.map((c) => {
        const dayEvents = c.iso ? byDay.get(c.iso) ?? [] : [];
        return (
          <div
            key={c.key}
            className={`min-h-16 rounded border p-1 ${c.day ? "border-border/60" : "border-transparent"}`}
            data-testid={c.iso ? `calendar-day-${c.iso}` : undefined}
          >
            {c.day && (
              <>
                <div className="text-[10px] text-muted-foreground">{c.day}</div>
                <div className="flex flex-wrap gap-0.5 mt-0.5">
                  {dayEvents.slice(0, 6).map((e, i) => (
                    <span
                      key={`${e.kind}-${e.document_id}-${i}`}
                      className={`h-2 w-2 rounded-full ${KIND_DOT[e.kind]}`}
                      title={`${e.document_number} — ${e.channel_name} (${e.kind})`}
                    />
                  ))}
                  {dayEvents.length > 6 && (
                    <span className="text-[9px] text-muted-foreground">+{dayEvents.length - 6}</span>
                  )}
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function CalendarLegend() {
  return (
    <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
      {(["published", "scheduled", "expiring"] as const).map((k) => (
        <span key={k} className="flex items-center gap-1.5">
          <span className={`h-2 w-2 rounded-full ${KIND_DOT[k]}`} /> {k}
        </span>
      ))}
    </div>
  );
}

export function MonthNav({
  year, month, onChange,
}: { year: number; month: number; onChange: (v: { year: number; month: number }) => void }) {
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="outline" size="sm"
        onClick={() => onChange(month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 })}
        aria-label="Previous month"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </Button>
      <span className="text-sm tabular-nums w-32 text-center">
        {new Date(Date.UTC(year, month, 1))
          .toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })}
      </span>
      <Button
        variant="outline" size="sm"
        onClick={() => onChange(month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 })}
        aria-label="Next month"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

/** A self-contained month calendar that fetches its own window. */
export function PublicationCalendar() {
  const today = new Date();
  const [cursor, setCursor] = useState({
    year: today.getUTCFullYear(), month: today.getUTCMonth(),
  });
  const bounds = monthBounds(cursor.year, cursor.month);

  const q = useQuery({
    queryKey: ["analytics", "publishing", bounds.start],
    queryFn: () => apiFetch<{ calendar: CalendarRow[] }>(
      `/api/analytics/publishing?month_start=${encodeURIComponent(bounds.start)}`
      + `&month_end=${encodeURIComponent(bounds.end)}`,
    ),
  });

  return (
    <div className="p-8 space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <CalendarDays className="h-5 w-5" /> Publication Calendar
        </h1>
        <MonthNav year={cursor.year} month={cursor.month} onChange={setCursor} />
      </div>
      <CalendarLegend />
      {q.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {q.data && (
        <CalendarGrid year={cursor.year} month={cursor.month} events={q.data.calendar} />
      )}
    </div>
  );
}

export default PublicationCalendar;
