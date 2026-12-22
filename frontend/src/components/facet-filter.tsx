import { useState, type ReactNode } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/**
 * The multi-select facet filter used by Distribution and CRM Email: a pill that opens a searchable checklist with a
 * count per option. Options come from the data (so a choice never disappears), the selection is a list of values.
 */
export interface FacetOption {
  value: string;
  label: string;
  count: number;
}

/** The value of "nothing set" (no brand, no product): stable, never a real name. */
export const NONE_VALUE = "__none__";

export function FacetFilter({
  label,
  icon,
  options,
  selected,
  onChange,
  testId,
  searchable = true,
  compact = false,
}: Readonly<{
  label: string;
  icon: ReactNode;
  options: FacetOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  testId: string;
  searchable?: boolean;
  /** A slimmer pill (32px instead of 36px) for dense toolbars. */
  compact?: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const active = selected.length > 0;
  const shown = term
    ? options.filter((o) => o.label.toLowerCase().includes(term.toLowerCase()))
    : options;
  const toggle = (v: string) =>
    onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);
  const firstLabel = options.find((o) => o.value === selected[0])?.label ?? selected[0];

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setTerm(""); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          className={cn(
            "group inline-flex items-center gap-2 rounded-lg border px-3 text-xs font-medium shadow-sm transition-all",
            compact ? "h-8" : "h-9",
            "hover:border-primary/50 hover:shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30",
            active
              ? "border-primary/50 bg-primary/5 text-foreground"
              : "border-border bg-card text-muted-foreground hover:text-foreground",
          )}
        >
          <span className={cn("shrink-0", active ? "text-primary" : "text-muted-foreground")}>{icon}</span>
          <span>{label}</span>
          {active && (
            <span className="inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-primary-foreground max-w-[9rem]">
              <span className="truncate">{firstLabel}</span>
              {selected.length > 1 && <span className="tabular-nums">+{selected.length - 1}</span>}
            </span>
          )}
          <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-180")} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-0 overflow-hidden">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">{label}</span>
          {active && (
            <button
              type="button"
              className="text-[11px] font-medium text-primary hover:underline"
              onClick={() => onChange([])}
            >
              Clear
            </button>
          )}
        </div>
        {searchable && options.length > 6 && (
          <div className="relative border-b p-2">
            <Search className="absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder={`Search ${label.toLowerCase()}…`}
              className="h-8 pl-7 text-xs"
            />
          </div>
        )}
        <ul className="max-h-64 overflow-y-auto p-1">
          {shown.length === 0 && (
            <li className="px-3 py-4 text-center text-xs text-muted-foreground">No options</li>
          )}
          {shown.map((o) => {
            const on = selected.includes(o.value);
            return (
              <li key={o.value}>
                <button
                  type="button"
                  onClick={() => toggle(o.value)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                    on ? "bg-primary/10 text-foreground" : "hover:bg-muted/60",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors",
                      on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background",
                    )}
                  >
                    {on && <Check className="h-3 w-3" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{o.label}</span>
                  <span className="tabular-nums rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">
                    {o.count}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** The removable chips of the active facet selections (data-testid is set by the caller). */
export function FacetChips({
  chips,
  testId,
}: Readonly<{ chips: { key: string; label: string; onRemove: () => void }[]; testId: string }>) {
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid={testId}>
      {chips.map((c) => (
        <span
          key={c.key}
          className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 py-0.5 pl-2.5 pr-1 text-[11px] font-medium text-primary"
        >
          {c.label}
          <button
            type="button"
            aria-label={`Remove ${c.label}`}
            onClick={c.onRemove}
            className="rounded-full p-0.5 hover:bg-primary/20"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
