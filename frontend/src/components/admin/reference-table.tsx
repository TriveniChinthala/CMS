import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { TableHead } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export type SortDir = "asc" | "desc";
export type SearchKey<T> = keyof T | ((row: T) => unknown);

function cellText(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map((v) => String(v ?? "")).join(" ");
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

function compareValues(av: unknown, bv: unknown, dir: SortDir): number {
  const sign = dir === "asc" ? 1 : -1;
  const aEmpty = av == null || av === "";
  const bEmpty = bv == null || bv === "";
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  if (typeof av === "number" && typeof bv === "number") return (av - bv) * sign;
  if (typeof av === "boolean" && typeof bv === "boolean") {
    return (Number(av) - Number(bv)) * sign;
  }
  return cellText(av).localeCompare(cellText(bv), undefined, {
    numeric: true,
    sensitivity: "base",
  }) * sign;
}

function readValue<T>(row: T, key: SearchKey<T>): unknown {
  return typeof key === "function" ? key(row) : row[key];
}

/**
 * Client-side search + column sort for admin Reference Data tables.
 * Master-data lists are small full-fetch screens, so this mirrors the
 * Documents list UX without needing server query params.
 */
export function useReferenceTable<T>(opts: {
  rows: T[];
  /** Fields (or getters) included in the global search box. */
  searchKeys: Array<SearchKey<T>>;
  defaultSortKey: string;
  defaultSortDir?: SortDir;
  /** Optional getters when the sort key is not a direct property. */
  sortAccessors?: Record<string, (row: T) => unknown>;
}) {
  const {
    rows,
    searchKeys,
    defaultSortKey,
    defaultSortDir = "asc",
    sortAccessors,
  } = opts;
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState(defaultSortKey);
  const [sortDir, setSortDir] = useState<SortDir>(defaultSortDir);

  function toggleSort(key: string) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    let next = rows;
    if (q) {
      next = rows.filter((row) =>
        searchKeys.some((key) => cellText(readValue(row, key)).toLowerCase().includes(q)),
      );
    }
    const accessor =
      sortAccessors?.[sortKey] ??
      ((row: T) => (row as Record<string, unknown>)[sortKey]);
    return [...next].sort((a, b) => compareValues(accessor(a), accessor(b), sortDir));
    // searchKeys / sortAccessors are declared inline by callers; rows/search/sort drive updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, search, sortKey, sortDir]);

  return {
    search,
    setSearch,
    sortKey,
    sortDir,
    toggleSort,
    rows: filtered,
    total: rows.length,
    matched: filtered.length,
  };
}

export function ReferenceSearch({
  value,
  onChange,
  placeholder = "Search all fields…",
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
}) {
  return (
    <div className={cn("relative w-full max-w-md", className)}>
      <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="pl-8"
        data-testid="reference-search"
      />
    </div>
  );
}

export function SortableHead({
  label,
  columnKey,
  sortKey,
  sortDir,
  onSort,
  className,
}: {
  label: string;
  columnKey: string;
  sortKey: string;
  sortDir: SortDir;
  onSort: (key: string) => void;
  className?: string;
}) {
  const active = sortKey === columnKey;
  let Icon = ArrowUpDown;
  let ariaSort: "ascending" | "descending" | "none" = "none";
  if (active) {
    Icon = sortDir === "asc" ? ArrowUp : ArrowDown;
    ariaSort = sortDir === "asc" ? "ascending" : "descending";
  }
  return (
    <TableHead className={className} data-testid={`header-${columnKey}`} aria-sort={ariaSort}>
      <button
        type="button"
        onClick={() => onSort(columnKey)}
        className={cn(
          "inline-flex items-center gap-1 -ml-1 px-1 py-0.5 rounded hover:bg-muted/60 transition-colors select-none max-w-full",
          active && "text-foreground font-medium",
        )}
      >
        <span className="truncate">{label}</span>
        <Icon className={cn("h-3 w-3 shrink-0", active ? "opacity-100" : "opacity-40")} />
      </button>
    </TableHead>
  );
}

export function referenceEmptyLabel(
  isLoading: boolean,
  total: number,
  matched: number,
  emptyLabel: string,
  noun = "results",
): string {
  if (isLoading) return "Loading…";
  if (total === 0) return emptyLabel;
  if (matched === 0) return `No matching ${noun}.`;
  return "";
}
