import type { ReactNode } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Label } from "@/components/ui/label";

// What the SKU code templates screen and the SKU screen share: the template list (one cache), the shape the API
// answers with, and the labelled form control both dialogs use.

export const SKU_TEMPLATES_URL = "/api/admin/reference/sku-templates";
export const SKU_TEMPLATES_KEY = ["admin", "sku-templates"] as const;

export interface SkuCodeTemplate {
  id: number;
  name: string;
  template_string: string;
  /** The template rendered with the fixed sample values; null when it cannot be rendered. */
  example: string | null;
  /** Why the stored template cannot make a SKU today (one from the earlier design naming a product); empty when fine. */
  problems: string[];
  is_active: boolean;
  /** SKUs made from this template. A used template can be deactivated but not deleted. */
  used_by: number;
  /** The highest {SEQ} number handed out (numbering is per template and brand). */
  counter: number;
  created_at: string;
}

export interface SkuTemplatePlaceholder {
  token: string;
  label: string;
  description: string;
}

export interface SkuTemplatesResponse {
  rows: SkuCodeTemplate[];
  placeholders: SkuTemplatePlaceholder[];
  sample: { brand: string; sku_variant: string };
  max_code_length: number;
}

/** The SKU code templates of the tenant, with the placeholders and the sample values the template dialog needs. */
export function useSkuTemplates(enabled = true) {
  return useQuery({
    queryKey: SKU_TEMPLATES_KEY,
    queryFn: () => apiFetch<SkuTemplatesResponse>(SKU_TEMPLATES_URL),
    enabled,
  });
}

/** A template was added or changed: put it into the cached list at once, then refresh the list. */
export function cacheSkuTemplate(qc: QueryClient, template: SkuCodeTemplate): void {
  qc.setQueryData<SkuTemplatesResponse>(SKU_TEMPLATES_KEY, (cur) => {
    if (!cur) return cur;
    const rows = cur.rows.some((r) => r.id === template.id)
      ? cur.rows.map((r) => (r.id === template.id ? template : r))
      : [...cur.rows, template];
    return { ...cur, rows };
  });
  void qc.invalidateQueries({ queryKey: SKU_TEMPLATES_KEY });
}

/** A template was deleted: take it out of the cached list, then refresh the list. */
export function uncacheSkuTemplate(qc: QueryClient, id: number): void {
  qc.setQueryData<SkuTemplatesResponse>(SKU_TEMPLATES_KEY, (cur) => (cur ? { ...cur, rows: cur.rows.filter((r) => r.id !== id) } : cur));
  void qc.invalidateQueries({ queryKey: SKU_TEMPLATES_KEY });
}

/** Per-field messages from a 400 / 409 answer (`details.fields`), keeping only the given keys. */
export function apiFieldErrors<K extends string>(err: unknown, keys: readonly K[]): Partial<Record<K, string>> {
  const fields = (err as { payload?: { details?: { fields?: Record<string, unknown> } } })?.payload?.details?.fields ?? {};
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const message = fields[key];
    if (typeof message === "string" && message) out[key] = message;
  }
  return out;
}

/** The error code of an API error (`err.code`, set by apiFetch), or "". */
export const apiErrorCode = (err: unknown): string => (err as { code?: string } | null)?.code ?? "";

/** A labelled form control with its hint, or its error message when there is one. */
export function FormField({
  id, label, hint, error, className, children,
}: { id: string; label: ReactNode; hint?: ReactNode; error?: string | null; className?: string; children: ReactNode }) {
  return (
    <div className={`space-y-1 min-w-0 ${className ?? ""}`}>
      <Label htmlFor={id} className="text-xs font-medium">
        {label}
      </Label>
      {children}
      {error ? (
        <p className="text-[11px] text-destructive" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}
