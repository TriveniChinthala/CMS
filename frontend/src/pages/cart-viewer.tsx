import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { CART_KEY } from "@/components/cart/useCart";
import { ViewerSection } from "@/components/documents/MultiDocumentViewer";
import type { CartPage } from "./cart";

/**
 * Multi-document viewer for the cart (Veeva: opening a document from the cart
 * scrolls through the documents on the current cart page).
 *
 * A stacked, lazily-rendered preview of the up-to-25 documents on one cart
 * page. The per-document section (components/documents/MultiDocumentViewer)
 * is shared with the binder "View all documents" viewer; every file goes
 * through GET /api/assets/:id/file — the same gated, audited endpoint the
 * document viewer uses.
 */
export default function CartViewer() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1);
  const focusDoc = Number(params.get("doc")) || null;

  const q = useQuery({
    queryKey: [...CART_KEY, "page", page],
    queryFn: () => apiFetch<CartPage>(`/api/cart?page=${page}`),
  });
  const data = q.data;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.per_page)) : 1;

  // Bring the document the user clicked into view once its section exists.
  useEffect(() => {
    if (!data || !focusDoc) return;
    const el = document.getElementById(`cart-viewer-doc-${focusDoc}`);
    el?.scrollIntoView({ block: "start" });
  }, [data, focusDoc]);

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <div className="sticky top-0 z-10 bg-background/95 backdrop-blur py-2 mb-4 flex items-center gap-2 border-b">
        <Button variant="ghost" size="sm" onClick={() => navigate("/app/cart")} data-testid="button-back-to-cart">
          <ArrowLeft className="h-4 w-4 mr-1" /> Back to Cart
        </Button>
        <span className="text-sm text-muted-foreground flex-1">
          {data ? `Cart page ${page} of ${totalPages} · ${data.items.length} document${data.items.length === 1 ? "" : "s"}` : ""}
        </span>
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setParams({ page: String(page - 1) })}>
          <ChevronLeft className="h-4 w-4" /> Previous page
        </Button>
        <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setParams({ page: String(page + 1) })}>
          Next page <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      {q.isLoading && <p className="text-muted-foreground">Loading…</p>}
      {data && data.items.length === 0 && <p className="text-muted-foreground">Your cart is empty.</p>}
      <div className="space-y-6">
        {(data?.items ?? []).map((it, i) => (
          <ViewerSection key={it.document_id} item={it} index={(page - 1) * (data?.per_page ?? 25) + i + 1} total={data?.total ?? 0} />
        ))}
      </div>
    </div>
  );
}
