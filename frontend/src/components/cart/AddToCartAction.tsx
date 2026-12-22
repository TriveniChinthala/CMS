import { useState } from "react";
import { CheckCircle2, ShoppingCart } from "lucide-react";
import { apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { BulkActionWizard } from "@/components/documents/bulk/BulkActionWizard";
import { useCartIds, type AddToCartResult } from "./useCart";
import { useQueryClient } from "@tanstack/react-query";
import { CART_KEY } from "./useCart";

/** Bulk "Add to Cart" for the documents toolbar (refine → confirm → result). */
export function AddToCartAction({ selectedIds }: { selectedIds: number[] }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const idsQ = useCartIds();
  const count = idsQ.data?.count ?? 0;
  const capacity = idsQ.data?.capacity ?? 1000;
  const full = count >= capacity;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="gap-1.5"
        onClick={() => setOpen(true)}
        disabled={full}
        title={full ? `Your cart is full (${capacity} documents). Remove some first.` : undefined}
        data-testid="button-bulk-add-to-cart"
      >
        <ShoppingCart className="h-3.5 w-3.5" /> Add to Cart
      </Button>
      <BulkActionWizard
        open={open}
        onOpenChange={setOpen}
        title={`Add ${selectedIds.length} document${selectedIds.length === 1 ? "" : "s"} to your cart`}
        description={`Your cart is private to you and holds up to ${capacity} documents (it has ${count}). Documents you cannot read are never added.`}
        initialIds={selectedIds}
        steps={["refine", "confirm"]}
        permissionAction="cart_add"
        renderSummary={({ ids }) => (
          <p className="text-sm">
            Add {ids.length} document{ids.length === 1 ? "" : "s"} to your cart ({count} already in it).
            {count + ids.length > capacity && (
              <span className="block text-red-700 mt-1">
                That would exceed the {capacity}-document limit — deselect some or empty the cart first.
              </span>
            )}
          </p>
        )}
        submit={async (ids) => {
          const r = await apiPost<AddToCartResult>("/api/cart", { document_ids: ids });
          void qc.invalidateQueries({ queryKey: CART_KEY });
          return {
            kind: "custom",
            node: (
              <p className="text-sm flex items-center gap-1.5 text-emerald-700" data-testid="cart-add-result">
                <CheckCircle2 className="h-4 w-4" />
                {r.added} added{r.already_present > 0 ? `, ${r.already_present} already in the cart` : ""}
                {r.skipped > 0 ? `, ${r.skipped} skipped (no access)` : ""}. Your cart now has {r.count}.
              </p>
            ),
          };
        }}
        finishLabel="Add to cart"
      />
    </>
  );
}
