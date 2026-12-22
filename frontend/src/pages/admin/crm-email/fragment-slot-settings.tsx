import { memo, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Puzzle } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { apiFetch } from "@/lib/api";
import type { FragmentSlotValue } from "../crm-metadata-form";

/** G1: the library rows the slot can list (fragments only). */
interface LibraryRow {
  eventType: string;
  kind?: "template" | "fragment";
  label: string;
  lifecycle: null | { status: string; cmsDocumentId: string | null; productId?: number | null; productName?: string | null };
}

const LISTABLE = new Set(["approved", "published", "publish_failed"]);
export const MAX_FRAGMENTS_PER_EMAIL = 5;

interface Props {
  value: FragmentSlotValue;
  onChange: (next: FragmentSlotValue) => void;
  /** The email's own product: a restricted slot lists only fragments of it. */
  productId: number | null;
  error?: string;
  disabled?: boolean;
}

/**
 * The template's fragment slot: how many approved fragments a rep may add (D-6: 0–3 by default), whether only fragments
 * of the email's product qualify, and an optional allow-list. Reviewed and approved with the template; the server
 * checks the same rules at submit.
 */
export const FragmentSlotSettings = memo(function FragmentSlotSettings({ value, onChange, productId, error, disabled }: Props) {
  const library = useQuery({
    queryKey: ["/api/admin/crm-email-templates/library"],
    queryFn: () => apiFetch<{ templates: LibraryRow[] }>("/api/admin/crm-email-templates/library"),
  });
  const fragments = useMemo(
    () => (library.data?.templates ?? []).filter(
      (t) => t.kind === "fragment" && t.lifecycle?.cmsDocumentId && LISTABLE.has(t.lifecycle.status)
        && (!value.restrictToProduct || productId == null || t.lifecycle.productId === productId),
    ),
    [library.data, value.restrictToProduct, productId],
  );
  const set = (patch: Partial<FragmentSlotValue>) => onChange({ ...value, ...patch });
  const toggle = (id: string, on: boolean) =>
    set({ allowedFragmentCmsDocumentIds: on ? [...value.allowedFragmentCmsDocumentIds, id].sort() : value.allowedFragmentCmsDocumentIds.filter((x) => x !== id) });
  const clamp = (n: number, lo: number) => Math.max(lo, Math.min(MAX_FRAGMENTS_PER_EMAIL, Number.isFinite(n) ? Math.trunc(n) : lo));

  return (
    <Card className="p-4 space-y-3" data-testid="fragment-slot-settings">
      <div>
        <h2 className="text-sm font-semibold flex items-center gap-1.5"><Puzzle className="h-4 w-4 text-indigo-600" /> Email fragments</h2>
        <p className="text-xs text-muted-foreground">
          Reps add approved fragments where the Fragment slot sits. The reviewers approve these settings with the email;
          each fragment has its own approval. Required content stays in this email, never in a fragment.
        </p>
      </div>
      <fieldset disabled={disabled} className="space-y-3 min-w-0 disabled:opacity-80">
        <div className="grid grid-cols-2 gap-3 max-w-xs">
          <div className="space-y-1">
            <Label htmlFor="fragment-min">At least</Label>
            <Input id="fragment-min" type="number" inputMode="numeric" min={0} max={MAX_FRAGMENTS_PER_EMAIL} value={value.min}
              onChange={(e) => set({ min: clamp(Number(e.target.value), 0) })} data-testid="fragment-min" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fragment-max">At most</Label>
            <Input id="fragment-max" type="number" inputMode="numeric" min={1} max={MAX_FRAGMENTS_PER_EMAIL} value={value.max}
              onChange={(e) => set({ max: clamp(Number(e.target.value), 1) })} data-testid="fragment-max" />
          </div>
        </div>
        {value.min > value.max && <p className="text-xs text-destructive">"At least" cannot be more than "At most".</p>}
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={value.restrictToProduct} onCheckedChange={(c) => set({ restrictToProduct: c === true })} data-testid="fragment-restrict" />
          <span>
            Only fragments of this email's product
            <span className="block text-xs text-muted-foreground">Recommended: the doctor's consent is for this product.</span>
          </span>
        </label>
        <div className="space-y-1.5">
          <p className="text-xs font-medium">Allowed fragments</p>
          <p className="text-xs text-muted-foreground">None ticked: reps may pick any approved fragment that fits the rule above.</p>
          {library.isLoading ? (
            <p className="text-xs text-muted-foreground">Loading fragments…</p>
          ) : fragments.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="no-fragments">No approved fragments yet{value.restrictToProduct ? " for this product" : ""}.</p>
          ) : (
            <ul className="space-y-1">
              {fragments.map((f) => {
                const id = f.lifecycle!.cmsDocumentId!;
                return (
                  <li key={id}>
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox checked={value.allowedFragmentCmsDocumentIds.includes(id)} onCheckedChange={(c) => toggle(id, c === true)} data-testid={`fragment-allow-${id}`} />
                      <span className="min-w-0">
                        {f.label} <span className="text-xs text-muted-foreground font-mono">{id}</span>
                        {f.lifecycle?.productName && <span className="text-xs text-muted-foreground"> · {f.lifecycle.productName}</span>}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {error && <p className="text-xs text-destructive" data-testid="fragment-slot-error">{error}</p>}
      </fieldset>
    </Card>
  );
});
