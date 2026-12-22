import { Loader2, Minus, Plus, ShoppingCart } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useCartIds, useCartMutations } from "./useCart";

/**
 * +/− cart toggle for a single document (Veeva: on Library rows, tiles and
 * Doc Info). Disabled with an explanation when the cart is full.
 */
export function CartToggleButton({
  documentId,
  variant = "icon",
  className,
}: {
  documentId: number;
  variant?: "icon" | "labelled";
  className?: string;
}) {
  const idsQ = useCartIds();
  const { add, remove } = useCartMutations();
  const inCart = (idsQ.data?.ids ?? []).includes(documentId);
  const full = !inCart && (idsQ.data ? idsQ.data.count >= idsQ.data.capacity : false);
  const busy = add.isPending || remove.isPending;
  const label = inCart ? "Remove from cart" : full ? `Cart is full (${idsQ.data?.capacity ?? 1000} documents)` : "Add to cart";

  const button = (
    <Button
      type="button"
      size={variant === "icon" ? "icon" : "sm"}
      variant={inCart ? "secondary" : "outline"}
      className={cn(variant === "icon" && "h-7 w-7", className)}
      aria-label={label}
      aria-pressed={inCart}
      disabled={busy || full || idsQ.isLoading}
      data-testid={`cart-toggle-${documentId}`}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        if (inCart) remove.mutate(documentId); else add.mutate([documentId]);
      }}
    >
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : inCart ? <Minus className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
      {variant === "labelled" && (
        <span className="ml-1 inline-flex items-center gap-1">
          <ShoppingCart className="h-3.5 w-3.5" /> {inCart ? "In cart" : "Add to cart"}
        </span>
      )}
    </Button>
  );
  return (
    <Tooltip>
      {/* A disabled button swallows pointer events; the span keeps the tooltip alive. */}
      <TooltipTrigger asChild><span className="inline-flex">{button}</span></TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
