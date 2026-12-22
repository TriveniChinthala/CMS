import { Button } from "@/components/ui/button";

export const PAGE_SIZE_OPTIONS = [25, 50, 100, 200];

/**
 * Page numbers to render, collapsing long runs with ellipses. Always shows the
 * first and last page plus a window around the current one:
 *   1 … 4 [5] 6 … 20
 */
function pageItems(current: number, total: number): Array<number | "gap"> {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const items: Array<number | "gap"> = [1];
  const from = Math.max(2, current - 1);
  const to = Math.min(total - 1, current + 1);
  if (from > 2) items.push("gap");
  for (let p = from; p <= to; p++) items.push(p);
  if (to < total - 1) items.push("gap");
  items.push(total);
  return items;
}

export function PaginationBar({
  page, totalPages, pageSize, totalItems, onPage, onPageSize, noun = "item", testIdPrefix = "list",
  pageSizeOptions = PAGE_SIZE_OPTIONS,
}: {
  page: number;
  totalPages: number;
  pageSize: number;
  totalItems: number;
  onPage: (p: number) => void;
  onPageSize: (n: number) => void;
  /** Singular noun for the "Showing X–Y of Z {noun}(s)" summary, e.g. "document". */
  noun?: string;
  /** Prefix for data-testid attributes, e.g. "documents" -> "documents-pagination". */
  testIdPrefix?: string;
  /** Override the default per-page options (25/50/100/200). */
  pageSizeOptions?: number[];
}) {
  if (totalItems === 0) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, totalItems);
  const sizeOptions = pageSizeOptions.length > 0 ? pageSizeOptions : PAGE_SIZE_OPTIONS;

  return (
    <nav
      className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-t border-border px-3 py-2.5"
      aria-label={`${noun} list pagination`}
      data-testid={`${testIdPrefix}-pagination`}
    >
      <p className="text-xs text-muted-foreground" data-testid="pagination-summary">
        Showing <span className="font-medium text-foreground tabular-nums">{first}</span>–
        <span className="font-medium text-foreground tabular-nums">{last}</span> of{" "}
        <span className="font-medium text-foreground tabular-nums">{totalItems}</span>{" "}
        {totalItems === 1 ? noun : `${noun}s`}
      </p>

      <div className="flex items-center gap-3">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Per page
          <select
            className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
            value={pageSize}
            onChange={(e) => { onPageSize(Number(e.target.value)); onPage(1); }}
            data-testid="select-page-size"
          >
            {sizeOptions.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>

        {totalPages > 1 && (
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="sm" variant="outline" className="h-7 px-2 text-xs"
              disabled={page <= 1}
              onClick={() => onPage(page - 1)}
              data-testid="btn-prev-page"
            >
              Previous
            </Button>
            {pageItems(page, totalPages).map((it, i) =>
              it === "gap" ? (
                <span key={`gap-${i}`} className="px-1 text-xs text-muted-foreground">…</span>
              ) : (
                <Button
                  key={it}
                  type="button"
                  size="sm"
                  variant={it === page ? "default" : "outline"}
                  className="h-7 min-w-7 px-2 text-xs"
                  aria-current={it === page ? "page" : undefined}
                  onClick={() => onPage(it)}
                  data-testid={`btn-page-${it}`}
                >
                  {it}
                </Button>
              ),
            )}
            <Button
              type="button"
              size="sm" variant="outline" className="h-7 px-2 text-xs"
              disabled={page >= totalPages}
              onClick={() => onPage(page + 1)}
              data-testid="btn-next-page"
            >
              Next
            </Button>
          </div>
        )}
      </div>
    </nav>
  );
}
