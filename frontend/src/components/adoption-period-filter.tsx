import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";

export type AdoptionPeriodPreset = "7d" | "30d" | "90d" | "custom";

export interface AdoptionPeriod {
  start: string; // ISO date, YYYY-MM-DD
  end: string; // ISO date, YYYY-MM-DD
}

export function presetToPeriod(preset: Exclude<AdoptionPeriodPreset, "custom">): AdoptionPeriod {
  const end = new Date();
  const days = preset === "7d" ? 7 : preset === "30d" ? 30 : 90;
  // (days - 1), not days: computeAdoptionReport's login_trend loop is
  // inclusive of BOTH endpoints (correct for an explicit custom range, where
  // a user picking two calendar dates wants both shown) — so a preset must
  // hand it a span one day short of N to get exactly N calendar-day bars
  // out the other end, matching what "last 7 days" conventionally means.
  const start = new Date(end.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

export interface AdoptionPeriodFilterProps {
  period: AdoptionPeriod;
  onChange: (period: AdoptionPeriod) => void;
}

export function AdoptionPeriodFilter({ period, onChange }: AdoptionPeriodFilterProps) {
  // Tracks which preset produced the current period, purely to drive the
  // Select's displayed value and whether the custom-range inputs show —
  // the parent only ever sees {start, end}, never the preset itself.
  const [preset, setPreset] = useState<AdoptionPeriodPreset>("30d");

  function handlePresetChange(value: string) {
    const next = value as AdoptionPeriodPreset;
    setPreset(next);
    if (next !== "custom") {
      onChange(presetToPeriod(next));
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Select value={preset} onValueChange={handlePresetChange}>
        <SelectTrigger className="w-[180px]">
          <SelectValue placeholder="Select a period…" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="7d">Last 7 days</SelectItem>
          <SelectItem value="30d">Last 30 days</SelectItem>
          <SelectItem value="90d">Last 90 days</SelectItem>
          <SelectItem value="custom">Custom range</SelectItem>
        </SelectContent>
      </Select>

      {preset === "custom" && (
        <div className="flex items-center gap-2">
          <Input
            type="date"
            value={period.start}
            onChange={(e) => onChange({ ...period, start: e.target.value })}
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            value={period.end}
            onChange={(e) => onChange({ ...period, end: e.target.value })}
          />
        </div>
      )}
    </div>
  );
}
