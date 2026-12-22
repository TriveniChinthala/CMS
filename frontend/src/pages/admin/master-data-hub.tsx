import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, ExternalLink, History, Loader2, Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiFetch } from "@/lib/api";
import { HUB_API, HUB_KEY, localTime, timeAgo, type InventoryRow } from "@/lib/master-data-hub";
import { MASTER_DATA_TYPE_ENTRIES, useMasterDataDialogs } from "@/components/master-data/master-data-dialogs";
import { HierarchyTree } from "@/components/master-data/hierarchy-tree";
import { ProductsGrid } from "@/components/master-data/products-grid";
import { QualityPanel } from "@/components/master-data/quality-panel";
import { RecentChanges, useChanges } from "@/components/master-data/recent-changes";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

// Admin Console > Master Data: one place to see every master data type, create a record, walk the hierarchy, look at the
// products in the layout of the upload sheet, spot data quality problems and see what changed lately. It only reads:
// creating and editing open the same dialogs as the Reference Data screens, and importing and exporting are the
// existing master data upload and download.

/** The types the existing download can export, by the slug that download knows. */
const EXPORTS: Array<{ slug: string; label: string; csv: boolean }> = [
  { slug: "therapy_areas", label: "Therapy Areas", csv: true },
  { slug: "molecules", label: "Molecules", csv: true },
  { slug: "brands", label: "Brands", csv: true },
  { slug: "products", label: "Products", csv: true },
  { slug: "skus", label: "SKUs", csv: true },
  { slug: "divisions", label: "Divisions", csv: true },
  { slug: "business_units", label: "Business Units", csv: true },
  { slug: "countries_in_scope", label: "Countries", csv: true },
  { slug: "regulatory_authorities", label: "Regulatory Authorities", csv: true },
];
const download = (slug: string, format: "xlsx" | "csv") => `${HUB_API}/${slug}/template?format=${format}&include_data=1`;

function Inventory({ openNew }: { openNew: (key: InventoryRow["key"]) => void }) {
  const q = useQuery({
    queryKey: [HUB_KEY, "inventory"],
    queryFn: () => apiFetch<{ types: InventoryRow[] }>(`${HUB_API}/inventory`).then((r) => r.types),
  });
  const rows = q.data ?? [];
  return (
    <section className="rounded-md border border-border bg-card" data-testid="inventory" aria-labelledby="inventory-title">
      <div className="border-b border-border px-4 py-3">
        <h2 id="inventory-title" className="text-sm font-semibold">Inventory</h2>
        <p className="text-xs text-muted-foreground">Every master data type of this organisation, counted by the server.</p>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Active</TableHead>
            <TableHead className="text-right">Inactive</TableHead>
            <TableHead>Last changed</TableHead>
            <TableHead className="w-48" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {q.isLoading ? (
            <TableRow><TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Counting…</TableCell></TableRow>
          ) : q.error ? (
            <TableRow><TableCell colSpan={6} className="py-6 text-center text-sm text-destructive">Could not load the inventory: {(q.error as Error).message}</TableCell></TableRow>
          ) : rows.map((r) => (
            <TableRow key={r.key} data-testid={`inventory-${r.key}`}>
              <TableCell className="text-sm font-medium">{r.label}</TableCell>
              <TableCell className="text-right tabular-nums">{r.total}</TableCell>
              <TableCell className="text-right tabular-nums">{r.active}</TableCell>
              <TableCell className="text-right tabular-nums" title={r.has_status ? undefined : "This type has no status: every record counts as active."}>
                {r.has_status ? r.inactive : <span className="text-muted-foreground">-</span>}
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs text-muted-foreground" title={localTime(r.last_changed)}>
                {r.total === 0 && !r.last_changed ? "-" : timeAgo(r.last_changed)}
              </TableCell>
              <TableCell>
                <div className="flex items-center justify-end gap-1">
                  <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" asChild>
                    <Link to={r.list_path}><ExternalLink className="h-3 w-3" /> Open list</Link>
                  </Button>
                  <Button size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" onClick={() => openNew(r.key)} aria-label={`New ${r.singular}`}>
                    <Plus className="h-3 w-3" /> New
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function LastImportCard() {
  const q = useChanges("");
  const last = q.data?.last_import ?? null;
  return (
    <section className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border bg-card px-4 py-3" data-testid="last-import">
      <Upload className="h-4 w-4 text-muted-foreground" />
      <div className="min-w-0 flex-1 text-sm">
        <span className="font-medium">Last import</span>
        {q.isLoading ? (
          <span className="ml-2 text-muted-foreground">…</span>
        ) : last ? (
          <>
            <span className="ml-2 font-mono text-xs">{last.entity || "upload"}</span>
            <span className="ml-2 text-xs text-muted-foreground" title={localTime(last.at)}>{timeAgo(last.at)} by {last.actor}</span>
            <Badge variant={last.succeeded ? "secondary" : "outline"} className={`ml-2 text-[10px] ${last.succeeded ? "" : "border-red-300 text-red-700"}`}>{last.succeeded ? "succeeded" : "failed"}</Badge>
          </>
        ) : (
          <span className="ml-2 text-muted-foreground">No import yet.</span>
        )}
        <p className="text-[11px] text-muted-foreground">An import's report is shown when you upload and is not kept; the audit log records who ran it and how it ended.</p>
      </div>
      <Button size="sm" variant="outline" className="gap-1.5" asChild><Link to="/app/admin/solution-template"><Upload className="h-3.5 w-3.5" /> Import / Export page</Link></Button>
      <Button size="sm" variant="ghost" className="gap-1.5" asChild><Link to="/app/admin/audit-log"><History className="h-3.5 w-3.5" /> Audit log</Link></Button>
    </section>
  );
}

export default function MasterDataHubPage() {
  const qc = useQueryClient();
  // The Products tab, export and "New product" exist only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const [params, setParams] = useSearchParams();
  const tabs = productsOn ? ["overview", "hierarchy", "products"] : ["overview", "hierarchy"];
  const tab = tabs.includes(params.get("tab") ?? "") ? params.get("tab")! : "overview";
  const exports = EXPORTS.filter((e) => productsOn || e.slug !== "products");
  const typeEntries = MASTER_DATA_TYPE_ENTRIES.filter((t) => productsOn || t.key !== "products");
  // Whatever is saved through a dialog, every view of the hub is read again.
  const dialogs = useMasterDataDialogs(() => { void qc.invalidateQueries({ queryKey: [HUB_KEY] }); });

  return (
    <div className="space-y-5 p-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-foreground">Master Data</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Therapy areas, molecules, brands, {productsOn ? "products, " : ""}SKUs and the other reference data, in one place. Records are created and edited in the same dialogs as under Reference Data.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" className="gap-1.5" data-testid="new-menu"><Plus className="h-4 w-4" /> New</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Create a record of type…</DropdownMenuLabel>
              {typeEntries.map((t) => (
                <DropdownMenuItem key={t.key} onSelect={() => dialogs.openNew(t.key)} data-testid={`new-${t.key}`}>{t.singular}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size="sm" variant="outline" className="gap-1.5" asChild>
            <Link to="/app/admin/solution-template"><Upload className="h-4 w-4" /> Import</Link>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" className="gap-1.5"><Download className="h-4 w-4" /> Export</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Download current data (the master data download)</DropdownMenuLabel>
              <DropdownMenuItem asChild><a href={download("product_catalog", "xlsx")}>Whole catalog (.xlsx, all sheets)</a></DropdownMenuItem>
              <DropdownMenuSeparator />
              {exports.map((e) => (
                <DropdownMenuSub key={e.slug}>
                  <DropdownMenuSubTrigger>{e.label}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuItem asChild><a href={download(e.slug, "xlsx")}>Excel (.xlsx)</a></DropdownMenuItem>
                    {e.csv && <DropdownMenuItem asChild><a href={download(e.slug, "csv")}>CSV (.csv)</a></DropdownMenuItem>}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setParams(v === "overview" ? {} : { tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="overview" data-testid="tab-overview">Overview</TabsTrigger>
          <TabsTrigger value="hierarchy" data-testid="tab-hierarchy">Hierarchy</TabsTrigger>
          {productsOn && <TabsTrigger value="products" data-testid="tab-products">Products</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview" className="mt-4 space-y-4">
          <Inventory openNew={dialogs.openNew} />
          <LastImportCard />
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <QualityPanel openEdit={dialogs.openEdit} />
            <RecentChanges />
          </div>
        </TabsContent>
        <TabsContent value="hierarchy" className="mt-4">
          <HierarchyTree openChild={dialogs.openChild} openEdit={dialogs.openEdit} />
        </TabsContent>
        {productsOn && (
          <TabsContent value="products" className="mt-4">
            <ProductsGrid openEdit={dialogs.openEdit} />
          </TabsContent>
        )}
      </Tabs>
      {dialogs.element}
    </div>
  );
}
