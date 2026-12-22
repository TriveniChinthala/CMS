import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";

export interface ApprovedClaim {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
}

/**
 * The approved-claims fetch and selection list.
 *
 * EXTRACTED VERBATIM from pages/GenerateFromBrief.tsx, which had it inline,
 * so the Smart Brief Wizard's Claims step (Roadmap #58) is the same control
 * against the same endpoint rather than a second implementation of it. The
 * one-shot Generate from Brief screen now renders this component too, so the
 * two cannot drift — a claim that appears on one screen appears on the other.
 *
 * Deliberately unchanged from the original in every visible respect: same
 * query key shape, same `?status=approved&brand_id=` endpoint, same
 * brand-gated enabling, same empty state.
 */
export function ApprovedClaimsPicker({
  brandId,
  selected,
  onToggle,
  disabled = false,
}: {
  brandId: string;
  selected: Set<number>;
  onToggle: (id: number) => void;
  disabled?: boolean;
}) {
  const claimsQ = useQuery({
    queryKey: ["brief-claims", brandId],
    queryFn: () => apiFetch<ApprovedClaim[]>(`/api/admin/claims?status=approved&brand_id=${brandId}`),
    enabled: !!brandId,
  });

  return (
    <div className="border rounded-md max-h-56 overflow-y-auto mt-1">
      {(claimsQ.data ?? []).map((c) => (
        <label
          key={c.id}
          className="flex items-start gap-2 px-3 py-2 border-b last:border-0 hover:bg-muted/50 cursor-pointer text-sm"
        >
          <Checkbox
            checked={selected.has(c.id)}
            onCheckedChange={() => onToggle(c.id)}
            disabled={disabled}
            className="mt-0.5"
          />
          <Badge variant={c.claim_type === "safety" ? "secondary" : "outline"} className="shrink-0">
            {c.claim_type}
          </Badge>
          <span>{c.claim_text}</span>
        </label>
      ))}
      {brandId && (claimsQ.data?.length ?? 0) === 0 && (
        <p className="text-sm text-muted-foreground text-center py-4">No approved claims for this brand yet.</p>
      )}
    </div>
  );
}
