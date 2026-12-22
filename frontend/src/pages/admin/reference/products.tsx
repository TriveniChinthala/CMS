import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2, Pencil, Plus, Power, PowerOff, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable } from "@/components/admin/reference-table";
import { ProductDialog, usageText, type Product, type ProductUsage } from "@/components/master-data/product-dialog";

// Reference Data > Products: one row per product code (like the Salesforce product sheet). The rules (relations, one
// therapy area and molecule per brand and name, unique code per brand) are the server's: services/products.ts.

/** A row of the admin list: the product and what uses it. */
type ListedProduct = Product & { usage: ProductUsage };
interface Brand { id: number; name: string; status: string }
interface TherapyArea { id: number; name: string }
interface Molecule { id: number; inn_name: string; therapy_area_id: number | null }

export default function ProductsPage() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ListedProduct | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [brandFilter, setBrandFilter] = useState("all");
  const [taFilter, setTaFilter] = useState("all");
  const [moleculeFilter, setMoleculeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");

  const productsQ = useQuery({
    queryKey: ["admin-products"],
    queryFn: () => apiFetch<ListedProduct[]>("/api/admin/reference/products"),
  });
  const brandsQ = useQuery({ queryKey: ["brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const tasQ = useQuery({ queryKey: ["therapy-areas"], queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas") });
  const moleculesQ = useQuery({ queryKey: ["molecules"], queryFn: () => apiFetch<Molecule[]>("/api/admin/reference/molecules") });
  const brands = brandsQ.data ?? [];
  const therapyAreas = tasQ.data ?? [];
  const molecules = moleculesQ.data ?? [];
  const products = productsQ.data ?? [];

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin-products"] });

  const setStatus = useMutation({
    mutationFn: ({ id, active }: { id: number; active: boolean }) =>
      apiPost(`/api/admin/reference/products/${id}/${active ? "activate" : "deactivate"}`, {}),
    onSuccess: () => { setActionError(null); invalidate(); },
    onError: (e: Error) => setActionError(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/reference/products/${id}`),
    onSuccess: () => { setActionError(null); invalidate(); },
    onError: (e: Error) => setActionError(e.message),
  });

  const filtered = useMemo(
    () => products.filter((p) =>
      (brandFilter === "all" || String(p.brand_id) === brandFilter)
      && (taFilter === "all" || String(p.therapy_area_id) === taFilter)
      && (moleculeFilter === "all" || String(p.molecule_id) === moleculeFilter)
      && (statusFilter === "all" || p.status === statusFilter)),
    [products, brandFilter, taFilter, moleculeFilter, statusFilter],
  );
  const table = useReferenceTable({
    rows: filtered,
    searchKeys: ["name", "code", "product_type", "sku_variant", "brand_name", "therapy_area_name", "molecule_name", "status"],
    defaultSortKey: "name",
  });
  const emptyMsg = referenceEmptyLabel(productsQ.isLoading, products.length, table.matched, "No products yet.", "products");

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Products</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            One row per product code. Rows with the same brand and name are the variants of one product and share its therapy area and molecule.
          </p>
        </div>
        <Button size="sm" className="gap-1.5" onClick={() => { setEditing(null); setOpen(true); }}>
          <Plus className="h-4 w-4" /> New Product
        </Button>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ReferenceSearch value={table.search} onChange={table.setSearch} placeholder="Search name, code, type, variant…" />
        <Select value={brandFilter} onValueChange={setBrandFilter}>
          <SelectTrigger className="h-9 w-44" aria-label="Brand filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All brands</SelectItem>
            {brands.map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={taFilter} onValueChange={setTaFilter}>
          <SelectTrigger className="h-9 w-44" aria-label="Therapy area filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All therapy areas</SelectItem>
            {therapyAreas.map((t) => <SelectItem key={t.id} value={String(t.id)}>{t.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={moleculeFilter} onValueChange={setMoleculeFilter}>
          <SelectTrigger className="h-9 w-44" aria-label="Molecule filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All molecules</SelectItem>
            {molecules.map((m) => <SelectItem key={m.id} value={String(m.id)}>{m.inn_name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="h-9 w-32" aria-label="Status filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="inactive">Inactive</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {(productsQ.error || actionError) && (
        <div className="mb-3 flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          <AlertCircle className="h-4 w-4" />
          {actionError ?? `Could not load products: ${(productsQ.error as Error).message}`}
        </div>
      )}

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Brand" columnKey="brand_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Code" columnKey="code" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Type" columnKey="product_type" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Variant" columnKey="sku_variant" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Therapy area" columnKey="therapy_area_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Molecule" columnKey="molecule_name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-28" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {productsQ.isLoading ? (
              <TableRow><TableCell colSpan={9} className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading products…</TableCell></TableRow>
            ) : emptyMsg ? (
              <TableRow><TableCell colSpan={9} className="py-8 text-center text-sm text-muted-foreground">{emptyMsg}</TableCell></TableRow>
            ) : table.rows.map((p) => (
              <TableRow key={p.id}>
                <TableCell>{p.brand_name ?? "-"}</TableCell>
                <TableCell className="font-medium">{p.name}</TableCell>
                <TableCell className="font-mono text-xs">{p.code}</TableCell>
                <TableCell>{p.product_type ?? "-"}</TableCell>
                <TableCell>{p.sku_variant ?? "-"}</TableCell>
                <TableCell>{p.therapy_area_name ?? "-"}</TableCell>
                <TableCell>{p.molecule_name ?? "-"}</TableCell>
                <TableCell><Badge variant={p.status === "active" ? "default" : "secondary"}>{p.status}</Badge></TableCell>
                <TableCell>
                  <div className="flex items-center justify-end gap-1">
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${p.code}`} onClick={() => { setEditing(p); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost" className="h-7 w-7"
                      aria-label={p.status === "active" ? `Deactivate ${p.code}` : `Activate ${p.code}`}
                      title={p.status === "active" ? "Deactivate" : "Activate"}
                      onClick={() => setStatus.mutate({ id: p.id, active: p.status !== "active" })}
                    >
                      {p.status === "active" ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
                    </Button>
                    {p.usage.total > 0 ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span><Button size="icon" variant="ghost" className="h-7 w-7" disabled aria-label={`Delete ${p.code}`}><Trash2 className="h-3.5 w-3.5" /></Button></span>
                        </TooltipTrigger>
                        <TooltipContent>Used by {usageText(p.usage)}. Deactivate it instead.</TooltipContent>
                      </Tooltip>
                    ) : (
                      <Button
                        size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" aria-label={`Delete ${p.code}`}
                        onClick={async () => {
                          if (await confirm({ title: `Delete product ${p.name} (${p.code})?`, confirmLabel: "Delete" })) remove.mutate(p.id);
                        }}
                      >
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

      <ProductDialog open={open} onOpenChange={setOpen} editing={editing} />
      {dialog}
    </div>
  );
}
