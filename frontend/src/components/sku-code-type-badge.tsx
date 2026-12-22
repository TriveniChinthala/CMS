import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * How a SKU's code was made. A System SKU's code is built from its brand, strength, pack size and dosage form; a Custom
 * SKU's code was generated once from a SKU code template and a product row.
 */
export type SkuCodeMode = "system" | "custom";

export const isSkuCodeMode = (v: unknown): v is SkuCodeMode => v === "system" || v === "custom";

export const SKU_CODE_MODE_LABEL: Record<SkuCodeMode, string> = { system: "System", custom: "Custom" };

/** The System / Custom badge shown wherever a SKU is chosen or shown. Draws nothing for a value it does not know. */
export function SkuCodeTypeBadge({ mode, className }: { mode: string | null | undefined; className?: string }) {
  if (!isSkuCodeMode(mode)) return null;
  const custom = mode === "custom";
  return (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0 px-1.5 py-0 text-[10px] font-medium leading-4",
        custom
          ? "border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300"
          : "text-muted-foreground",
        className,
      )}
      title={
        custom
          ? "Custom SKU: its code was generated from a SKU code template."
          : "System SKU: its code is built from the brand, strength, pack size and dosage form."
      }
      data-testid={`badge-sku-${mode}`}
    >
      {SKU_CODE_MODE_LABEL[mode]}
    </Badge>
  );
}
