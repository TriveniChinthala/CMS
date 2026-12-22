import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, Loader2, Package } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiDelete } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable } from "@/components/admin/reference-table";
import { SkuCodeTypeBadge } from "@/components/sku-code-type-badge";
import { SkuDialog, usageText, type Sku } from "@/components/master-data/sku-dialog";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

// Reference Data > SKUs. A System SKU's code is built from brand + strength + pack size + dosage form (as always); a
// Custom SKU's code is generated once by the server from a SKU code template and the brand. While the tenant's product
// master is on, either kind may be linked to a product of its brand (the product columns and filter show only then). A SKU
// that documents or Approved Email templates use keeps its code and identity: only its label and active flag change.

interface Brand { id: number; name: string }

export default function SkusPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const productsOn = useProductsEnabled();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Sku | null>(null);
  const [brandFilter, setBrandFilter] = useState("all");
  const [productFilter, setProductFilter] = useState("all");
  const [modeFilter, setModeFilter] = useState("all");

  const { data: skus = [], isLoading, error: loadError } = useQuery({
    queryKey: ["admin-skus"],
    queryFn: () => apiFetch<Sku[]>("/api/admin/reference/skus"),
  });
  const { data: brands = [] } = useQuery({
    queryKey: ["admin-brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin-skus"] });
  const del = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/skus/${id}`),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const productOptions = useMemo(() => {
    const names = new Map<string, string>();
    for (const s of skus) if (s.product_name) names.set(s.product_name.toLowerCase(), s.product_name);
    return [...names.values()].sort((a, b) => a.localeCompare(b));
  }, [skus]);
  const filtered = useMemo(() => skus.filter((s) =>
    (brandFilter === "all" || String(s.brand_id) === brandFilter)
    && (!productsOn || productFilter === "all"
      || (productFilter === "none" ? s.product_id == null : (s.product_name ?? "").toLowerCase() === productFilter.toLowerCase()))
    && (modeFilter === "all" || s.code_mode === modeFilter)), [skus, brandFilter, productFilter, modeFilter, productsOn]);

  const table = useReferenceTable({
    rows: filtered,
    searchKeys: [
      "code", "brand_name", "label", "strength", "dosage_form", "pack_size", "product_name", "product_code", "sku_variant",
      (s) => (s.is_active === 1 ? "active" : "inactive"),
      "code_mode",
      "usage_count",
    ],
    defaultSortKey: "code",
    sortAccessors: { is_active: (s) => s.is_active },
  });
  const emptyMsg = referenceEmptyLabel(isLoading, table.total, table.matched, "No SKUs yet.", "SKUs");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">SKUs</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Stock-keeping units per brand. Picker on Promotional Material shows active SKUs only.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New SKU
        </Button>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder={productsOn ? "Search code, brand, product, label…" : "Search code, brand, label…"} />
        <Select value={brandFilter} onValueChange={setBrandFilter}>
          <SelectTrigger className="h-9 w-40" aria-label="Brand filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All brands</SelectItem>
            {brands.map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
          </SelectContent>
        </Select>
        {productsOn && (
          <Select value={productFilter} onValueChange={setProductFilter}>
            <SelectTrigger className="h-9 w-44" aria-label="Product filter"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All products</SelectItem>
              <SelectItem value="none">No product</SelectItem>
              {productOptions.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <Select value={modeFilter} onValueChange={setModeFilter}>
          <SelectTrigger className="h-9 w-auto min-w-[11rem]" aria-label="Code type filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">System and Custom</SelectItem>
            <SelectItem value="system">System</SelectItem>
            <SelectItem value="custom">Custom</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {loadError && <p className="mb-3 text-sm text-destructive">Could not load SKUs: {(loadError as Error).message}</p>}

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Brand" columnKey="brand_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              {productsOn && (
                <>
                  <SortableHead label="Product" columnKey="product_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
                  <SortableHead label="Product code" columnKey="product_code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
                </>
              )}
              <SortableHead label="Variant" columnKey="sku_variant" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Code" columnKey="code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Code type" columnKey="code_mode" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Label" columnKey="label" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="is_active" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-20" />
              <SortableHead label="In use" columnKey="usage_count" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-20" />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={productsOn ? 10 : 8} className="text-center py-8 text-muted-foreground text-sm"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading SKUs…</TableCell></TableRow>
            ) : emptyMsg ? (
              <TableRow><TableCell colSpan={productsOn ? 10 : 8} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((s) => (
              <TableRow key={s.id} data-testid={`sku-row-${s.code}`} className={s.is_active === 0 ? "opacity-60" : ""}>
                <TableCell className="text-sm">{s.brand_name ?? "-"}</TableCell>
                {productsOn && (
                  <>
                    <TableCell className="text-sm">{s.product_name ?? <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell className="font-mono text-xs">{s.product_code ?? "-"}</TableCell>
                  </>
                )}
                <TableCell className="text-sm">{s.sku_variant ?? "-"}</TableCell>
                <TableCell>
                  <span className="inline-flex items-center gap-2 font-mono text-xs">
                    <Package className="h-3.5 w-3.5 text-muted-foreground" /> {s.code}
                  </span>
                </TableCell>
                <TableCell><SkuCodeTypeBadge mode={s.code_mode} /></TableCell>
                <TableCell className="text-sm font-medium">{s.label}</TableCell>
                <TableCell>
                  {s.is_active === 1
                    ? <Badge variant="secondary" className="bg-emerald-50 text-emerald-700 border-emerald-200">active</Badge>
                    : <Badge variant="outline" className="text-muted-foreground">inactive</Badge>}
                </TableCell>
                <TableCell className="text-right text-sm tabular-nums text-muted-foreground">{s.usage_count}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${s.code}`}
                      onClick={() => { setEditing(s); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {s.usage_count > 0 ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span
                            tabIndex={0}
                            aria-disabled="true"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive opacity-30 cursor-not-allowed"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>In use by {usageText(s.usage, s.usage_count)} - deactivate instead</TooltipContent>
                      </Tooltip>
                    ) : (
                      <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" aria-label={`Delete ${s.code}`}
                        onClick={async () => {
                          if (await confirm({ title: `Delete SKU "${s.code}"?`, confirmLabel: "Delete" })) {
                            del.mutate(s.id);
                          }
                        }}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <SkuDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
