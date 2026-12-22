import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ShieldAlert, Loader2 } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

export interface FairBalanceMissingClaim {
  id: number;
  claim_text: string;
}
export interface FairBalanceViolation {
  efficacy_claim_id: number;
  efficacy_claim_text: string;
  required_paired_safety_claim_ids: number[];
  missing_paired_claims: FairBalanceMissingClaim[];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId: number;
  violations: FairBalanceViolation[];
}

export function FairBalanceDialog({ open, onOpenChange, documentId, violations }: Props) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [submitting, setSubmitting] = useState(false);

  const missingIds = Array.from(
    new Set(violations.flatMap((v) => v.missing_paired_claims.map((c) => c.id))),
  );

  async function linkAllMissing() {
    setSubmitting(true);
    try {
      for (const claimId of missingIds) {
        await apiFetch(`/api/documents/${documentId}/claims`, {
          method: "POST",
          body: JSON.stringify({ claim_id: claimId }),
        });
      }
      toast({
        title: "Safety claims linked",
        description: `${missingIds.length} required safety claim(s) added. You can now retry the transition.`,
      });
      qc.invalidateQueries({ queryKey: ["document", documentId] });
      qc.invalidateQueries({ queryKey: ["document-claims", documentId] });
      onOpenChange(false);
    } catch (e) {
      toast({ title: "Failed to link claims", description: (e as Error).message, variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[600px]" data-testid="dialog-fair-balance">
        <DialogHeader>
          <div className="flex items-start gap-3">
            <div className="rounded-full bg-red-100 p-2 flex-shrink-0">
              <ShieldAlert className="h-6 w-6 text-red-600" />
            </div>
            <div className="flex-1">
              <DialogTitle className="text-red-900">Fair Balance Required</DialogTitle>
              <DialogDescription className="text-red-700/90 mt-1">
                This document cannot be approved until every efficacy claim is balanced by its required safety claims (PhRMA Code §6, 21 CFR 202.1(e)).
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4 max-h-[420px] overflow-y-auto -mx-1 px-1">
          {violations.map((v) => (
            <div key={v.efficacy_claim_id} className="rounded-md border border-red-200 bg-red-50/50">
              <div className="border-b border-red-200 px-3 py-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-red-700">Blocked efficacy claim</div>
                <div className="text-sm text-red-950 mt-0.5" data-testid={`fb-eff-${v.efficacy_claim_id}`}>
                  {v.efficacy_claim_text}
                </div>
              </div>
              <div className="px-3 py-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-red-700 mb-1.5">
                  Missing safety claim{v.missing_paired_claims.length === 1 ? "" : "s"} ({v.missing_paired_claims.length})
                </div>
                <ul className="space-y-1.5">
                  {v.missing_paired_claims.map((c) => (
                    <li key={c.id} className="text-sm text-red-900 flex gap-2" data-testid={`fb-missing-${c.id}`}>
                      <span className="text-red-400 leading-5">•</span>
                      <span className="flex-1">{c.claim_text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Close
          </Button>
          <Button
            onClick={linkAllMissing}
            disabled={submitting || missingIds.length === 0}
            className="bg-red-600 hover:bg-red-700 text-white"
            data-testid="btn-link-all-missing"
          >
            {submitting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
            Link All Missing ({missingIds.length})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
