import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Download, Loader2, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { useDebounced } from "@/hooks/use-debounced";
import {
  HUB_API, HUB_KEY, gridQueryString, sheetDate,
  type GridKey, type GridParams, type MasterDataTypeKey,
} from "@/lib/master-data-hub";
import type { Product } from "./product-dialog";

// The Products grid, in the layout of the Products sheet of the master data upload: the same columns, the same headers.
// Search, the column filters, the sort and the paging are done by the server (the export uses the same parameters), so
// what is exported is exactly what the filters show, and the file can be uploaded again through the existing upload.
// A row opens the existing Product edit dialog.

interface GridResponse {
  columns: Array<{ key: GridKey; header: string }>;
  rows: Product[];
  total: number;
  page: number;
  page_size: number;
}

const PAGE_SIZES = [25, 50, 100, 200];

/** What a cell shows. The header texts come from the server (the sheet's own headers). */
function cellOf(key: GridKey, p: Product): string {
  switch (key) {
    case "name": return p.name;
    case "code": return p.code;
    case "product_type": return p.product_type ?? "";
    case "sku_variant": return p.sku_variant ?? "";
    case "active": return p.status === "active" ? "Yes" : "No";
    case "brand": return p.brand_name ?? "";
    case "molecule": return p.molecule_name ?? "";
    case "therapy": return p.therapy_area_name ?? "";
    case "start_date": return sheetDate(p.start_date);
    case "end_date": return sheetDate(p.end_date);
    case "launch_date": return sheetDate(p.launch_date);
    case "max_sample_qty": return p.max_sample_qty == null ? "" : String(p.max_sample_qty);
    case "min_sample_qty": return p.min_sample_qty == null ? "" : String(p.min_sample_qty);
    case "description": return p.description ?? "";
  }
}

const NARROW: ReadonlySet<GridKey> = new Set(["active", "sku_variant", "max_sample_qty", "min_sample_qty", "start_date", "end_date", "launch_date"]);

export function ProductsGrid({ openEdit }: { openEdit: (type: MasterDataTypeKey, id: number) => void }) {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Partial<Record<GridKey, string>>>({});
  const [sort, setSort] = useState<GridKey | null>("name");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  // Typing waits for a pause before the server is asked; every change of what is shown goes back to the first page.
  const dSearch = useDebounced(search, 300);
  const dFilters = useDebounced(filters, 300);
  const params: GridParams = useMemo(
    () => ({ search: dSearch, filters: dFilters, sort, dir, page, pageSize }),
    [dSearch, dFilters, sort, dir, page, pageSize],
  );
  const q = useQuery({
    queryKey: [HUB_KEY, "grid", params],
    queryFn: () => apiFetch<GridResponse>(`${HUB_API}/products-grid?${gridQueryString(params)}`),
    placeholderData: keepPreviousData,
  });

  const columns = q.data?.columns ?? [];
  const total = q.data?.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const filtering = Boolean(search.trim() || Object.values(filters).some((v) => v && v.trim()));

  const setFilter = (key: GridKey, value: string) => { setFilters((f) => ({ ...f, [key]: value })); setPage(1); };
  const toggleSort = (key: GridKey) => {
    if (sort === key) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else { setSort(key); setDir("asc"); }
    setPage(1);
  };
  const clear = () => { setSearch(""); setFilters({}); setPage(1); };
  // The export has the filters of the grid and no paging.
  const exportHref = (format: "csv" | "xlsx") => `${HUB_API}/products-grid/export?${gridQueryString({ ...params, page: 1 }, { format })}`;

  return (
    <div className="space-y-3" data-testid="products-grid">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-72 max-w-full">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="Search every column…"
            className="h-9 pl-8"
            aria-label="Search products"
          />
        </div>
        {filtering && (
          <Button variant="ghost" size="sm" className="gap-1" onClick={clear}><X className="h-3.5 w-3.5" /> Clear filters</Button>
        )}
        <span className="text-xs text-muted-foreground">
          {q.isLoading ? "Loading…" : `${total} product${total === 1 ? "" : "s"}${filtering ? " match" : ""}`}
          {q.isFetching && !q.isLoading && <Loader2 className="ml-1.5 inline h-3 w-3 animate-spin" />}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" className="gap-1.5" asChild>
            <a href={exportHref("csv")} download data-testid="export-csv"><Download className="h-3.5 w-3.5" /> CSV</a>
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" asChild>
            <a href={exportHref("xlsx")} download data-testid="export-xlsx"><Download className="h-3.5 w-3.5" /> Excel</a>
          </Button>
        </span>
      </div>

      {q.error && <p className="text-sm text-destructive">Could not load products: {(q.error as Error).message}</p>}

      <div className="overflow-x-auto rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map((c) => (
                <TableHead key={c.key} className="whitespace-nowrap">
                  <button type="button" onClick={() => toggleSort(c.key)} className="inline-flex items-center gap-1 font-medium hover:text-foreground">
                    {c.header}
                    {sort === c.key
                      ? (dir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)
                      : <ArrowUpDown className="h-3 w-3 opacity-40" />}
                  </button>
                </TableHead>
              ))}
            </TableRow>
            <TableRow className="hover:bg-transparent">
              {columns.map((c) => (
                <TableHead key={c.key} className="py-1">
                  {c.key === "active" ? (
                    <Select value={filters.active || "all"} onValueChange={(v) => setFilter("active", v === "all" ? "" : v)}>
                      <SelectTrigger className="h-7 w-20 text-xs" aria-label="Filter Active"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All</SelectItem>
                        <SelectItem value="yes">Yes</SelectItem>
                        <SelectItem value="no">No</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      value={filters[c.key] ?? ""}
                      onChange={(e) => setFilter(c.key, e.target.value)}
                      placeholder="Filter"
                      aria-label={`Filter ${c.header}`}
                      className={`h-7 text-xs ${NARROW.has(c.key) ? "w-24" : "w-36"}`}
                    />
                  )}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.isLoading ? (
              <TableRow><TableCell colSpan={Math.max(1, columns.length)} className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading products…</TableCell></TableRow>
            ) : (q.data?.rows.length ?? 0) === 0 ? (
              <TableRow><TableCell colSpan={Math.max(1, columns.length)} className="py-8 text-center text-sm text-muted-foreground">
                {filtering ? "No products match these filters." : "No products yet. Create one with + New."}
              </TableCell></TableRow>
            ) : q.data!.rows.map((p) => (
              <TableRow
                key={p.id}
                className={`cursor-pointer ${p.status === "active" ? "" : "opacity-60"}`}
                onClick={() => openEdit("products", p.id)}
                data-testid={`product-row-${p.code}`}
              >
                {columns.map((c) => {
                  const v = cellOf(c.key, p);
                  return (
                    <TableCell key={c.key} className={c.key === "code" ? "font-mono text-xs" : c.key === "description" ? "max-w-[18rem] truncate text-xs" : "text-sm"} title={c.key === "description" ? v : undefined}>
                      {c.key === "active"
                        ? <Badge variant={p.status === "active" ? "default" : "secondary"}>{v}</Badge>
                        : v || <span className="text-muted-foreground">-</span>}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>Click a row to edit the product. Export uses the sheet headers, so the file can be uploaded again.</span>
        <span className="flex items-center gap-2">
          <Select value={String(pageSize)} onValueChange={(v) => { setPageSize(Number(v)); setPage(1); }}>
            <SelectTrigger className="h-7 w-24 text-xs" aria-label="Rows per page"><SelectValue /></SelectTrigger>
            <SelectContent>{PAGE_SIZES.map((n) => <SelectItem key={n} value={String(n)}>{n} rows</SelectItem>)}</SelectContent>
          </Select>
          <Button variant="outline" size="icon" className="h-7 w-7" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} aria-label="Previous page"><ChevronLeft className="h-4 w-4" /></Button>
          <span>Page {Math.min(page, lastPage)} of {lastPage}</span>
          <Button variant="outline" size="icon" className="h-7 w-7" disabled={page >= lastPage} onClick={() => setPage((p) => p + 1)} aria-label="Next page"><ChevronRight className="h-4 w-4" /></Button>
        </span>
      </div>
    </div>
  );
}
