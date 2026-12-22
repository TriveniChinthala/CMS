import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Filter, Plus, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Operator-based filter bar for the Insights & Analytics dashboard.
// Applied filters render as chips (per-chip remove + Clear all) and are sent
// to the backend as a JSON `filters` query param.
//
// OUT OF SCOPE (future report-builder framework): free-form field/formula
// builder and Relationship Constraint filters.
// ---------------------------------------------------------------------------

export interface InsightsFilter {
  field: string;
  op: string;
  values: Array<string | number>;
}

interface FilterOptions {
  fields: Array<{ key: string; label: string; kind: string; ops: string[] }>;
  brands: Array<{ id: number; name: string }>;
  therapy_areas: Array<{ id: number; name: string }>;
  molecules: Array<{ id: number; name: string }>;
  divisions: Array<{ id: number; name: string }>;
  stages: Array<{ id: number; name: string; lifecycle_name: string }>;
  lifecycles: Array<{ id: number; name: string }>;
  users: Array<{ id: number; name: string | null; email: string }>;
  countries: Array<{ code: string }>;
}

const OP_LABELS: Record<string, string> = {
  is: "is",
  is_any_of: "is any of",
  is_not: "is not",
  contains: "contains",
  is_blank: "is blank",
  is_not_blank: "is not blank",
  eq: "equals",
  gt: "greater than",
  lt: "less than",
  between: "between",
  last_n_days: "is in the last N days",
  next_n_days: "is in the next N days",
  not_last_n_days: "is not in the last N days",
  before: "before",
  after: "after",
  today: "Today",
  this_week: "This Week",
  this_month: "This Month",
};

const CURRENT_USER_TOKEN = "@current_user";
const SEARCH_THRESHOLD = 6;

const PICKLIST_OPS = ["is", "is_any_of", "is_not", "is_blank", "is_not_blank"];
const TEXT_OPS = [...PICKLIST_OPS, "contains"];
const NUMBER_OPS = ["eq", "gt", "lt", "between"];
const DATE_OPS = [
  "last_n_days", "next_n_days", "not_last_n_days",
  "before", "after", "between", "today", "this_week", "this_month",
];

/** Canonical field list — Molecule/Division always appear even if the API cache is stale. */
const FILTER_FIELD_CATALOG: Array<{ key: string; label: string; kind: string; ops: string[] }> = [
  { key: "brand", label: "Brand", kind: "picklist", ops: PICKLIST_OPS },
  { key: "therapy_area", label: "Therapy Area", kind: "picklist", ops: PICKLIST_OPS },
  { key: "molecule", label: "Molecule", kind: "picklist", ops: PICKLIST_OPS },
  { key: "division", label: "Division", kind: "picklist", ops: PICKLIST_OPS },
  { key: "stage", label: "Stage", kind: "picklist", ops: PICKLIST_OPS },
  { key: "lifecycle", label: "Workflow", kind: "picklist", ops: PICKLIST_OPS },
  { key: "country", label: "Country", kind: "text", ops: TEXT_OPS },
  { key: "title", label: "Title", kind: "text", ops: TEXT_OPS },
  { key: "created_by", label: "Created By", kind: "user", ops: PICKLIST_OPS },
  { key: "assigned_user", label: "Assignee", kind: "user", ops: PICKLIST_OPS },
  { key: "created_date", label: "Created Date", kind: "date", ops: DATE_OPS },
  { key: "approved_date", label: "Approved Date", kind: "date", ops: DATE_OPS },
  { key: "version_number", label: "Version Number", kind: "number", ops: NUMBER_OPS },
];

type Option = { value: string; label: string };
type Picker = "field" | "op" | "value" | null;

function picklistOptions(field: string, opts: FilterOptions): Option[] {
  switch (field) {
    case "brand":
      return opts.brands.map((b) => ({ value: String(b.id), label: b.name }));
    case "therapy_area":
      return opts.therapy_areas.map((t) => ({ value: String(t.id), label: t.name }));
    case "molecule":
      return (opts.molecules ?? []).map((m) => ({ value: String(m.id), label: m.name }));
    case "division":
      return (opts.divisions ?? []).map((d) => ({ value: String(d.id), label: d.name }));
    case "stage":
      return opts.stages.map((s) => ({ value: String(s.id), label: `${s.name} (${s.lifecycle_name})` }));
    case "lifecycle":
      return opts.lifecycles.map((l) => ({ value: String(l.id), label: l.name }));
    case "country":
      return opts.countries.map((c) => ({ value: c.code, label: c.code }));
    case "created_by":
    case "assigned_user":
      return [
        { value: CURRENT_USER_TOKEN, label: "Current User (runs as viewer)" },
        ...opts.users.map((u) => ({ value: String(u.id), label: u.name || u.email })),
      ];
    default:
      return [];
  }
}

function valueLabel(f: InsightsFilter, opts: FilterOptions): string {
  if (["is_blank", "is_not_blank", "today", "this_week", "this_month"].includes(f.op)) return "";
  if (["last_n_days", "next_n_days", "not_last_n_days"].includes(f.op)) return `${f.values[0]} days`;
  const options = picklistOptions(f.field, opts);
  if (options.length > 0) {
    const map = new Map(options.map((o) => [o.value, o.label]));
    return f.values.map((v) => map.get(String(v)) ?? String(v)).join(", ");
  }
  return f.values.join(f.op === "between" ? " and " : ", ");
}

function matchesQuery(option: Option, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q);
}

function FilterSearchSelect({
  value,
  options,
  onChange,
  placeholder,
  searchPlaceholder = "Search…",
  testId,
  open,
  onOpenChange,
}: {
  value: string;
  options: Option[];
  onChange: (value: string) => void;
  placeholder: string;
  searchPlaceholder?: string;
  testId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const showSearch = options.length > SEARCH_THRESHOLD;
  const selected = options.find((o) => o.value === value);
  const filtered = options.filter((o) => matchesQuery(o, query));

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  return (
    <div className="relative">
      <Button
        type="button"
        variant="outline"
        role="combobox"
        aria-expanded={open}
        className="h-9 w-full justify-between font-normal"
        data-testid={testId}
        onClick={() => onOpenChange(!open)}
      >
        <span className={cn("truncate", !selected && "text-muted-foreground")}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
      </Button>
      {open && (
        <div className="mt-1 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md">
          {showSearch && (
            <div className="flex items-center gap-2 border-b px-2.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                className="h-8 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                aria-label={searchPlaceholder}
              />
            </div>
          )}
          <div className="cms-scrollbar max-h-[min(12rem,40vh)] overflow-y-auto p-1">
            {filtered.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">No results found.</div>
            ) : (
              filtered.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  className={cn(
                    "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground",
                    value === o.value && "bg-accent",
                  )}
                  onClick={() => onChange(o.value)}
                >
                  <Check className={cn("h-3.5 w-3.5 shrink-0", value === o.value ? "opacity-100" : "opacity-0")} />
                  <span className="min-w-0 flex-1 truncate">{o.label}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function FilterSearchMulti({
  options,
  selected,
  onChange,
}: {
  options: Option[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const showSearch = options.length > SEARCH_THRESHOLD;
  const filtered = options.filter((o) => matchesQuery(o, query));

  return (
    <div className="overflow-hidden rounded-md border border-border" data-testid="filter-multi-values">
      {showSearch && (
        <div className="flex items-center gap-2 border-b px-2.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search values…"
            className="h-8 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            aria-label="Search values"
          />
        </div>
      )}
      <div className="cms-scrollbar max-h-[min(11rem,35vh)] space-y-1 overflow-y-auto p-2">
        {filtered.length === 0 ? (
          <div className="py-4 text-center text-sm text-muted-foreground">No results found.</div>
        ) : (
          filtered.map((o) => (
            <label key={o.value} className="flex cursor-pointer items-center gap-2 rounded-sm px-1 py-0.5 text-sm hover:bg-muted/50">
              <Checkbox
                checked={selected.includes(o.value)}
                onCheckedChange={(c) =>
                  onChange(c ? [...selected, o.value] : selected.filter((v) => v !== o.value))
                }
              />
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
            </label>
          ))
        )}
      </div>
      {selected.length > 0 && (
        <div className="border-t px-2.5 py-1.5 text-xs text-muted-foreground">
          {selected.length} selected
        </div>
      )}
    </div>
  );
}

export function filtersToParam(filters: InsightsFilter[]): string {
  return filters.length ? JSON.stringify(filters) : "";
}

export function InsightsFilterBar({
  filters,
  onChange,
}: {
  filters: InsightsFilter[];
  onChange: (next: InsightsFilter[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [field, setField] = useState("");
  const [op, setOp] = useState("");
  const [multi, setMulti] = useState<string[]>([]);
  const [text1, setText1] = useState("");
  const [text2, setText2] = useState("");
  const [picker, setPicker] = useState<Picker>(null);

  const { data: opts } = useQuery({
    queryKey: ["insights-filter-options", "v2"],
    queryFn: () => apiFetch<FilterOptions>("/api/insights/filter-options"),
    staleTime: 0,
  });

  const fieldDef = useMemo(
    () => FILTER_FIELD_CATALOG.find((f) => f.key === field) ?? opts?.fields.find((f) => f.key === field),
    [opts, field],
  );
  const options = useMemo(() => (opts && field ? picklistOptions(field, opts) : []), [opts, field]);
  const fieldOptions = FILTER_FIELD_CATALOG.map((f) => ({ value: f.key, label: f.label }));
  const opOptions = useMemo(
    () => (fieldDef?.ops ?? []).map((o) => ({ value: o, label: OP_LABELS[o] ?? o })),
    [fieldDef],
  );
  const isMultiOp = op === "is_any_of";
  const needsNoValue = ["is_blank", "is_not_blank", "today", "this_week", "this_month"].includes(op);
  const needsN = ["last_n_days", "next_n_days", "not_last_n_days"].includes(op);
  const needsDate = ["before", "after"].includes(op);
  const needsDateRange = fieldDef?.kind === "date" && op === "between";
  const needsNumber = fieldDef?.kind === "number" && ["eq", "gt", "lt"].includes(op);
  const needsNumberRange = fieldDef?.kind === "number" && op === "between";
  const needsText =
    fieldDef?.kind === "text" &&
    (op === "contains" || (["is", "is_not"].includes(op) && options.length === 0));
  const needsSingleSelect =
    !needsNoValue && !isMultiOp && !needsText && options.length > 0 && ["is", "is_not"].includes(op);

  function reset() {
    setField("");
    setOp("");
    setMulti([]);
    setText1("");
    setText2("");
    setPicker(null);
  }

  const canAdd = (() => {
    if (!field || !op) return false;
    if (needsNoValue) return true;
    if (isMultiOp) return multi.length > 0 && multi.length <= 100;
    if (needsSingleSelect) return multi.length === 1;
    if (needsDateRange || needsNumberRange) return text1 !== "" && text2 !== "";
    return text1 !== "";
  })();

  function addFilter() {
    if (!canAdd) return;
    let values: Array<string | number> = [];
    if (needsNoValue) values = [];
    else if (isMultiOp || needsSingleSelect) values = multi;
    else if (needsDateRange || needsNumberRange) values = [text1, text2];
    else values = [text1];
    onChange([...filters, { field, op, values }]);
    reset();
    setOpen(false);
  }

  function togglePicker(next: Picker) {
    setPicker((current) => (current === next ? null : next));
  }

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="insights-filter-bar">
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) reset();
        }}
      >
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" data-testid="button-add-filter">
            <Filter className="h-3.5 w-3.5 mr-1.5" />
            Add filter
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-[min(22rem,calc(100vw-2rem))] max-h-[min(36rem,calc(100dvh-2rem))] space-y-3 overflow-y-auto"
          align="start"
          collisionPadding={12}
        >
          <div className="text-sm font-medium">New filter</div>
          <FilterSearchSelect
            value={field}
            options={fieldOptions}
            placeholder="Select field"
            searchPlaceholder="Search fields…"
            testId="select-filter-field"
            open={picker === "field"}
            onOpenChange={(next) => togglePicker(next ? "field" : null)}
            onChange={(v) => {
              setField(v);
              setOp("");
              setMulti([]);
              setText1("");
              setText2("");
              setPicker("op");
            }}
          />
          {fieldDef && (
            <FilterSearchSelect
              value={op}
              options={opOptions}
              placeholder="Select operator"
              searchPlaceholder="Search operators…"
              testId="select-filter-op"
              open={picker === "op"}
              onOpenChange={(next) => togglePicker(next ? "op" : null)}
              onChange={(v) => {
                setOp(v);
                setMulti([]);
                setText1("");
                setText2("");
                const noValue = ["is_blank", "is_not_blank", "today", "this_week", "this_month"].includes(v);
                setPicker(noValue ? null : "value");
              }}
            />
          )}
          {isMultiOp && options.length > 0 && (
            <FilterSearchMulti options={options} selected={multi} onChange={setMulti} />
          )}
          {needsSingleSelect && (
            <FilterSearchSelect
              value={multi[0] ?? ""}
              options={options}
              placeholder="Select value"
              searchPlaceholder="Search values…"
              testId="select-filter-value"
              open={picker === "value"}
              onOpenChange={(next) => togglePicker(next ? "value" : null)}
              onChange={(v) => {
                setMulti([v]);
                setPicker(null);
              }}
            />
          )}
          {isMultiOp && options.length === 0 && (
            <Input placeholder="Comma-separated values" value={text1}
              onChange={(e) => { setText1(e.target.value); setMulti(e.target.value.split(",").map((s) => s.trim()).filter(Boolean)); }} />
          )}
          {needsText && (
            <Input placeholder="Value" value={text1} onChange={(e) => setText1(e.target.value)} data-testid="input-filter-text" />
          )}
          {needsN && (
            <Input type="number" min={1} placeholder="N days" value={text1} onChange={(e) => setText1(e.target.value)} data-testid="input-filter-days" />
          )}
          {needsDate && (
            <Input type="date" value={text1} onChange={(e) => setText1(e.target.value)} data-testid="input-filter-date" />
          )}
          {needsDateRange && (
            <div className="flex min-w-0 items-center gap-2">
              <Input type="date" value={text1} onChange={(e) => setText1(e.target.value)} />
              <span className="shrink-0 text-xs text-muted-foreground">to</span>
              <Input type="date" value={text2} onChange={(e) => setText2(e.target.value)} />
            </div>
          )}
          {needsNumber && (
            <Input type="number" placeholder="Value" value={text1} onChange={(e) => setText1(e.target.value)} />
          )}
          {needsNumberRange && (
            <div className="flex min-w-0 items-center gap-2">
              <Input type="number" placeholder="From" value={text1} onChange={(e) => setText1(e.target.value)} />
              <span className="shrink-0 text-xs text-muted-foreground">to</span>
              <Input type="number" placeholder="To" value={text2} onChange={(e) => setText2(e.target.value)} />
            </div>
          )}
          <Button size="sm" className="w-full" disabled={!canAdd} onClick={addFilter} data-testid="button-apply-filter">
            <Plus className="h-3.5 w-3.5 mr-1" /> Apply filter
          </Button>
        </PopoverContent>
      </Popover>

      {/* Applied-filters chips */}
      {filters.map((f, i) => {
        const fieldLabel =
          FILTER_FIELD_CATALOG.find((x) => x.key === f.field)?.label
          ?? opts?.fields.find((x) => x.key === f.field)?.label
          ?? f.field;
        const vals = opts ? valueLabel(f, opts) : f.values.join(", ");
        return (
          <Badge
            key={`${f.field}-${f.op}-${i}`}
            variant="outline"
            className="max-w-full gap-1.5 bg-indigo-50 py-1 pl-2 pr-1 font-normal text-indigo-900 border-indigo-200"
            data-testid={`chip-filter-${i}`}
          >
            <span className="min-w-0 truncate">
              <strong className="font-medium">{fieldLabel}</strong> {OP_LABELS[f.op] ?? f.op}
              {vals && <> {vals}</>}
            </span>
            <button
              className="shrink-0 rounded-full p-0.5 hover:bg-indigo-100"
              onClick={() => onChange(filters.filter((_, j) => j !== i))}
              aria-label="Remove filter"
              data-testid={`button-remove-filter-${i}`}
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        );
      })}
      {filters.length > 0 && (
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground" onClick={() => onChange([])} data-testid="button-clear-filters">
          Clear all
        </Button>
      )}
    </div>
  );
}
