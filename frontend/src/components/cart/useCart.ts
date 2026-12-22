import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";

/**
 * The caller's document cart (backend routes/cart.ts). One cached id list
 * drives every +/− toggle and the nav badge; any add/remove invalidates the
 * whole ["cart"] family so they all stay in step.
 */

export interface CartIdsResponse { ids: number[]; count: number; capacity: number }
export interface AddToCartResult { added: number; already_present: number; skipped: number; count: number; capacity: number }

export const CART_KEY = ["cart"] as const;

export function useCartIds(enabled = true) {
  return useQuery({
    queryKey: [...CART_KEY, "ids"],
    queryFn: () => apiFetch<CartIdsResponse>("/api/cart/ids"),
    enabled,
    staleTime: 15_000,
  });
}

export function useCartCount() {
  return useQuery({
    queryKey: [...CART_KEY, "count"],
    queryFn: () => apiFetch<{ count: number; capacity: number }>("/api/cart/count"),
    refetchInterval: 60_000,
    staleTime: 15_000,
  });
}

export function useCartMutations() {
  const qc = useQueryClient();
  const invalidate = () => { void qc.invalidateQueries({ queryKey: CART_KEY }); };
  const add = useMutation({
    mutationFn: (ids: number[]) => apiPost<AddToCartResult>("/api/cart", { document_ids: ids }),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Could not add to cart", description: e.message, variant: "destructive" }),
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiDelete<{ removed: number }>(`/api/cart/${id}`),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Could not remove from cart", description: e.message, variant: "destructive" }),
  });
  const empty = useMutation({
    mutationFn: () => apiDelete<{ removed: number }>("/api/cart"),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Could not empty the cart", description: e.message, variant: "destructive" }),
  });
  return { add, remove, empty };
}
