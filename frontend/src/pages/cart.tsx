import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Eye, ShoppingCart, Trash2, X } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useConfirm } from "@/hooks/use-confirm";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DocThumbnail } from "@/components/documents/doc-thumbnail";
import { DocumentBulkToolbar, ExportJobStatus } from "@/components/documents/DocumentBulkToolbar";
import { ArchivedBadge } from "@/components/documents/ArchivedBadge";
import { BulkActionWizard } from "@/components/documents/bulk/BulkActionWizard";
import { CART_KEY, useCartMutations } from "@/components/cart/useCart";

export interface CartItem {
  document_id: number;
  added_at: string;
  document_number: string;
  title: string;
  content_type: string;
  current_stage_name: string | null;
  current_stage_color: string | null;
  document_type_label: string | null;
  is_disabled: number;
  thumbnail_asset_id: number | null;
  thumbnail_mime_type: string | null;
  preview_asset_id: number | null;
  preview_mime_type: string | null;
  preview_file_name: string | null;
}

export interface CartPage {
  items: CartItem[];
  total: number;
  page: number;
  per_page: number;
  capacity: number;
  pruned: number;
}

/**
 * The user's personal document cart (Veeva "Using Cart"): a private,
 * persistent working set. From here the user can remove documents, empty the
 * cart, download files as a ZIP (viewable renditions or source files — the
 * same export job, with every download rule applied), start any bulk action
 * on a selection, or open documents in the multi-document viewer.
 */
export default function CartPageView() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, userType } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");
  const { confirm, dialog } = useConfirm();
  const { remove, empty } = useCartMutations();
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<number[]>([]);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [rendition, setRendition] = useState<"viewable" | "source">("viewable");
  const [includeCsv, setIncludeCsv] = useState(true);

  const cartQ = useQuery({
    queryKey: [...CART_KEY, "page", page],
    queryFn: () => apiFetch<CartPage>(`/api/cart?page=${page}`),
  });
  const data = cartQ.data;
  const items = data?.items ?? [];
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.per_page)) : 1;
  useEffect(() => { if (data && page > totalPages) setPage(totalPages); }, [data, page, totalPages]);

  // Selection survives paging; drop ids that left the cart.
  useEffect(() => {
    if (!data) return;
    void apiFetch<{ ids: number[] }>("/api/cart/ids").then((r) => {
      setSelected((prev) => prev.filter((id) => r.ids.includes(id)));
    });
  }, [data]);

  const allOnPage = items.length > 0 && items.every((i) => selected.includes(i.document_id));
  const refresh = () => { void qc.invalidateQueries({ queryKey: CART_KEY }); void qc.invalidateQueries({ queryKey: ["documents"] }); };

  async function selectWholeCart() {
    const r = await apiFetch<{ ids: number[] }>("/api/cart/ids");
    setSelected(r.ids);
  }

  const downloadIds = selected.length > 0 ? selected : null;

  return (
    <div className="p-8">
      {dialog}
      <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <ShoppingCart className="h-6 w-6 text-primary" /> Cart
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Your private working set of documents — {data?.total ?? 0} of {data?.capacity ?? 1000}.
            Only you can see it; it grants no access to anything.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            className="gap-1.5"
            disabled={(data?.total ?? 0) === 0}
            onClick={async () => {
              const ids = downloadIds ?? (await apiFetch<{ ids: number[] }>("/api/cart/ids")).ids;
              setSelected(ids);
              setDownloadOpen(true);
            }}
            data-testid="button-cart-download"
          >
            <Download className="h-4 w-4" /> Download{selected.length > 0 ? ` (${selected.length})` : " all"}
          </Button>
          <Button
            variant="outline"
            className="gap-1.5 text-red-700"
            disabled={(data?.total ?? 0) === 0 || empty.isPending}
            onClick={async () => {
              if (await confirm({
                title: "Empty your cart?",
                description: "This removes every document from your cart. The documents themselves are not affected.",
                confirmLabel: "Empty cart",
              })) {
                empty.mutate(undefined, { onSuccess: () => setSelected([]) });
              }
            }}
            data-testid="button-empty-cart"
          >
            <Trash2 className="h-4 w-4" /> Empty cart
          </Button>
        </div>
      </div>

      {data && data.pruned > 0 && (
        <p className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {data.pruned} document{data.pruned === 1 ? " was" : "s were"} removed from your cart because you can no longer
          access {data.pruned === 1 ? "it" : "them"} (access changed, or the document was archived).
        </p>
      )}

      <DocumentBulkToolbar
        selectedIds={selected}
        isTenantAdmin={isTenantAdmin}
        isViewOnly={isViewOnly}
        showUpload={false}
        onClearSelection={() => setSelected([])}
        onChanged={refresh}
        extraActions={
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            onClick={async () => {
              for (const id of selected) await remove.mutateAsync(id);
              setSelected([]);
            }}
            data-testid="button-remove-selected-from-cart"
          >
            <X className="h-3.5 w-3.5" /> Remove from cart
          </Button>
        }
      />

      {selected.length > 0 && selected.length < (data?.total ?? 0) && allOnPage && (
        <p className="mb-2 text-sm">
          All {items.length} on this page are selected.{" "}
          <button className="underline text-primary" onClick={() => void selectWholeCart()}>
            Select all {data?.total} in the cart
          </button>
        </p>
      )}

      <Card className="overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="w-9 p-2">
                <Checkbox
                  checked={allOnPage}
                  aria-label="Select all on this page"
                  onCheckedChange={() => {
                    const ids = items.map((i) => i.document_id);
                    setSelected((prev) => (allOnPage ? prev.filter((id) => !ids.includes(id)) : Array.from(new Set([...prev, ...ids]))));
                  }}
                />
              </th>
              <th className="w-20 p-2" />
              <th className="text-left p-2">Document</th>
              <th className="text-left p-2">Type</th>
              <th className="text-left p-2">Stage</th>
              <th className="text-left p-2">Added</th>
              <th className="w-24 p-2" />
            </tr>
          </thead>
          <tbody>
            {cartQ.isLoading && <tr><td colSpan={7} className="p-8 text-center text-muted-foreground">Loading…</td></tr>}
            {!cartQ.isLoading && items.length === 0 && (
              <tr><td colSpan={7} className="p-10 text-center text-muted-foreground">
                Your cart is empty. Add documents with the <b>+</b> button on the Documents list or a document&apos;s page.
              </td></tr>
            )}
            {items.map((it) => (
              <tr key={it.document_id} className="border-t hover:bg-muted/30" data-testid={`cart-row-${it.document_id}`}>
                <td className="p-2">
                  <Checkbox
                    checked={selected.includes(it.document_id)}
                    aria-label={`Select ${it.document_number}`}
                    onCheckedChange={() => setSelected((prev) => (prev.includes(it.document_id) ? prev.filter((x) => x !== it.document_id) : [...prev, it.document_id]))}
                  />
                </td>
                <td className="p-1">
                  <div className="w-16 [&>div]:h-12 rounded overflow-hidden">
                    <DocThumbnail assetId={it.thumbnail_asset_id} mimeType={it.thumbnail_mime_type} title={it.title} docId={it.document_id} />
                  </div>
                </td>
                <td className="p-2">
                  <button
                    className="text-left hover:underline"
                    onClick={() => navigate(`/app/cart/view?page=${page}&doc=${it.document_id}`)}
                    title="Open in the cart viewer"
                  >
                    <span className="font-mono text-xs block">
                      {it.document_number}
                      {it.is_disabled === 1 && <ArchivedBadge className="ml-1.5" />}
                    </span>
                    <span className="font-medium">{it.title}</span>
                  </button>
                </td>
                <td className="p-2 text-xs">{it.document_type_label ?? "—"}</td>
                <td className="p-2 text-xs">
                  {it.current_stage_name && (
                    <span className="inline-flex px-1.5 py-0.5 rounded border" style={{ borderColor: it.current_stage_color ?? undefined, color: it.current_stage_color ?? undefined }}>
                      {it.current_stage_name}
                    </span>
                  )}
                </td>
                <td className="p-2 text-xs text-muted-foreground">{new Date(it.added_at).toLocaleDateString()}</td>
                <td className="p-2">
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="View" onClick={() => navigate(`/app/cart/view?page=${page}&doc=${it.document_id}`)}>
                      <Eye className="h-3.5 w-3.5" />
                    </Button>
                    <Button asChild size="icon" variant="ghost" className="h-7 w-7" aria-label="Open document">
                      <Link to={`/app/documents/${it.document_id}`}>↗</Link>
                    </Button>
                    <Button
                      size="icon" variant="ghost" className="h-7 w-7 text-red-700" aria-label={`Remove ${it.document_number} from cart`}
                      onClick={() => remove.mutate(it.document_id)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {data && data.total > data.per_page && (
        <div className="flex items-center justify-end gap-2 mt-3 text-sm">
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
          <span>Page {page} of {totalPages}</span>
          <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}

      {/* Download (ZIP) — the documents export job, with the rendition choice. */}
      <BulkActionWizard
        open={downloadOpen}
        onOpenChange={setDownloadOpen}
        title={`Download ${selected.length} document${selected.length === 1 ? "" : "s"} from your cart`}
        description="Builds a ZIP in the background; you will get a notification with the download link when it is ready (available for 24 hours)."
        initialIds={selected}
        steps={["refine", "configure", "confirm"]}
        permissionAction="export"
        renderConfigure={() => (
          <div className="space-y-3 text-sm">
            <fieldset className="space-y-1.5">
              <legend className="font-medium mb-1">Files</legend>
              <label className="flex items-start gap-2">
                <input type="radio" name="cart-rendition" checked={rendition === "viewable"} onChange={() => setRendition("viewable")} className="mt-1" />
                <span><b>Viewable renditions</b> — what the document viewer shows (PDF rendition for Office files). Approved documents ship their watermarked copy.</span>
              </label>
              <label className="flex items-start gap-2">
                <input type="radio" name="cart-rendition" checked={rendition === "source"} onChange={() => setRendition("source")} className="mt-1" />
                <span>
                  <b>Source files</b> — the original uploads. Approved documents still ship only their watermarked copy; where
                  your organisation restricts source downloads, a document you did not create needs an approved
                  source-download request, otherwise it is skipped and listed.
                </span>
              </label>
            </fieldset>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={includeCsv} onChange={(e) => setIncludeCsv(e.target.checked)} /> Include metadata.csv
            </label>
          </div>
        )}
        renderSummary={({ ids }) => (
          <p className="text-sm">
            ZIP of {ids.length} document{ids.length === 1 ? "" : "s"}: {rendition === "source" ? "source files" : "viewable renditions"}
            {includeCsv ? " + metadata.csv" : ""}. Documents whose file cannot be exported under the rules above are listed as skipped.
          </p>
        )}
        submit={async (ids) => {
          const res = await apiPost<{ job_id: number }>("/api/documents/bulk/export", {
            document_ids: ids, include_assets: true, include_metadata_csv: includeCsv, rendition,
          });
          return { kind: "custom", node: <ExportJobStatus jobId={res.job_id} /> };
        }}
        finishLabel="Build ZIP"
      />
    </div>
  );
}
