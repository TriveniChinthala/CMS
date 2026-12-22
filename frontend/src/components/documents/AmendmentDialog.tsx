import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileEdit, Loader2, Route } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

export const AMENDMENT_TYPES: { value: string; label: string }[] = [
  { value: "minor_correction", label: "Minor correction" },
  { value: "safety_update", label: "Safety update" },
  { value: "labeling_change", label: "Labeling change" },
  { value: "new_clinical_data", label: "New clinical data" },
  { value: "error_correction", label: "Error correction" },
  { value: "regulatory_change", label: "Regulatory change" },
  { value: "brand_update", label: "Brand update" },
  { value: "expiry_renewal", label: "Expiry renewal" },
];

const MIN_REASON = 20;

/**
 * F6 — the tenant's change-type → review-route policy, fetched so the dialog
 * can say what WILL happen before the requester commits to a reason.
 */
interface RoutingRule {
  amendment_type: string;
  review_path: "none" | "layout_only" | "marketing_only" | "medical_only" | "full_mlr";
  auto_requires_full_review: boolean;
  description: string | null;
}

const REVIEW_PATH_LABELS: Record<RoutingRule["review_path"], string> = {
  none: "No further review",
  layout_only: "Layout Review Only",
  marketing_only: "Marketing Review Only",
  medical_only: "Medical Review Only",
  full_mlr: "Full Medical/Legal/Regulatory Review",
};

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId: number;
  documentNumber: string;
}

export function AmendmentDialog({ open, onOpenChange, documentId, documentNumber }: Props) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [amendmentType, setAmendmentType] = useState("minor_correction");
  const [reason, setReason] = useState("");
  const [scope, setScope] = useState<"minor" | "full">("minor");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rulesQ = useQuery({
    queryKey: ["amendment-routing-rules"],
    queryFn: () => apiFetch<{ rules: RoutingRule[] }>("/api/documents/amendment-routing-rules"),
    enabled: open,
    staleTime: 5 * 60 * 1000,
  });
  const rule = rulesQ.data?.rules.find((r) => r.amendment_type === amendmentType) ?? null;

  // The rule decides, with one exception the server honours: a requester may
  // always ESCALATE a minor type to a full review. So the Scope radio stays —
  // but it is disabled (and shown as forced) when the rule mandates a full
  // review, because in that direction the choice was never real.
  const routeForcesFullReview = rule?.auto_requires_full_review === true;
  const effectiveScope: "minor" | "full" = routeForcesFullReview ? "full" : scope;

  const reasonValid = reason.trim().length >= MIN_REASON;

  async function handleSubmit() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{
        amendmentId: number;
        requiresFullReview: boolean;
        childDocumentNumber: string | null;
      }>(`/api/documents/${documentId}/amend`, {
        method: "POST",
        body: JSON.stringify({
          amendment_type: amendmentType,
          reason: reason.trim(),
          requires_full_review: effectiveScope === "full",
        }),
      });
      toast({
        title: res.requiresFullReview
          ? `Full review started${res.childDocumentNumber ? ` as ${res.childDocumentNumber}` : ""}.`
          : `Amendment opened on ${documentNumber}.`,
        description: res.requiresFullReview
          ? "The document re-enters the workflow from the first stage."
          : "The document is unlocked for editing until you complete the amendment.",
      });
      onOpenChange(false);
      setReason("");
      qc.invalidateQueries({ queryKey: ["document", documentId] });
    } catch (e) {
      const err = e as Error & { payload?: { message?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!submitting) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileEdit className="h-4 w-4" /> Request Amendment
          </DialogTitle>
          <DialogDescription>
            Amend approved document <span className="font-mono">{documentNumber}</span> without
            discarding the reviews it has already passed.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="amendment-type">Amendment type</Label>
            <Select value={amendmentType} onValueChange={setAmendmentType}>
              <SelectTrigger id="amendment-type" data-testid="select-amendment-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AMENDMENT_TYPES.map((t) => (
                  <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {rule && (
            <Alert data-testid="alert-amendment-route">
              <Route className="h-4 w-4" />
              <AlertDescription className="text-xs">
                This amendment type follows the{" "}
                <strong>{REVIEW_PATH_LABELS[rule.review_path]}</strong> path.
                {rule.description ? ` ${rule.description}` : ""}
                {routeForcesFullReview && (
                  <span className="mt-1 block">
                    Your organisation requires a full review for this type, so the scope below is
                    fixed.
                  </span>
                )}
              </AlertDescription>
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label>Scope</Label>
            <RadioGroup
              value={effectiveScope}
              onValueChange={(v) => setScope(v as "minor" | "full")}
              disabled={routeForcesFullReview}
            >
              <label
                className={`flex items-start gap-2 rounded-md border p-3 ${
                  routeForcesFullReview ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                }`}
              >
                <RadioGroupItem value="minor" id="scope-minor" className="mt-0.5" />
                <span className="text-sm">
                  <span className="font-medium">Minor amendment</span>
                  <span className="block text-xs text-muted-foreground">
                    The document is unlocked for editing. A Medical Reviewer signs off, a new
                    approval code is issued, and the old code is superseded. Everything you change
                    is diffed and recorded on the amendment.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 rounded-md border p-3 cursor-pointer">
                <RadioGroupItem value="full" id="scope-full" className="mt-0.5" />
                <span className="text-sm">
                  <span className="font-medium">Full review</span>
                  <span className="block text-xs text-muted-foreground">
                    Runs the complete lifecycle again on a new child document, exactly like
                    Restart Approval Workflow. The approved original is untouched until the child
                    is approved.
                  </span>
                </span>
              </label>
            </RadioGroup>
            {!routeForcesFullReview && rule && (
              <p className="text-xs text-muted-foreground">
                You may choose a full review even though policy does not require one for this type.
                You cannot choose less scrutiny than the policy requires.
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="amendment-reason">
              Reason <span className="text-muted-foreground font-normal">(min {MIN_REASON} characters)</span>
            </Label>
            <Textarea
              id="amendment-reason"
              data-testid="input-amendment-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="What needs to change, and why?"
            />
            <p className={reasonValid ? "text-xs text-muted-foreground" : "text-xs text-amber-600"}>
              {reason.trim().length} / {MIN_REASON}
            </p>
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={!reasonValid || submitting} data-testid="button-confirm-amendment">
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Open Amendment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Completion dialog — mints the new approval code, so it takes a password
// re-auth and a real Medical Reviewer e-signature.
// ---------------------------------------------------------------------------

export function CompleteAmendmentDialog({
  open, onOpenChange, documentId, documentNumber, amendmentId,
}: Props & { amendmentId: number }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [statement, setStatement] = useState(
    "I have reviewed this amendment and confirm the content remains medically accurate.",
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{ approvalCode: string; supersededCode: string | null; fieldsChanged: string[] }>(
        `/api/documents/${documentId}/amend/${amendmentId}/complete`,
        {
          method: "POST",
          body: JSON.stringify({
            password,
            esignature: { meaning: "general", statement_text: statement.trim(), intent: "approve" },
          }),
        },
      );
      toast({
        title: `Amendment completed on ${documentNumber}.`,
        description:
          `New approval code ${res.approvalCode} issued` +
          (res.supersededCode ? `, superseding ${res.supersededCode}.` : "."),
      });
      onOpenChange(false);
      setPassword("");
      qc.invalidateQueries({ queryKey: ["document", documentId] });
    } catch (e) {
      const err = e as Error & { payload?: { message?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!submitting) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Complete amendment</DialogTitle>
          <DialogDescription>
            Signing off re-locks <span className="font-mono">{documentNumber}</span>, issues a new
            approval code and supersedes the previous one. Requires a Medical Reviewer.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="complete-statement">E-signature statement</Label>
            <Textarea
              id="complete-statement"
              rows={2}
              value={statement}
              onChange={(e) => setStatement(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="complete-password">Confirm your password</Label>
            <input
              id="complete-password"
              data-testid="input-complete-amendment-password"
              type="password"
              autoComplete="current-password"
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={!password || submitting}>
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Sign &amp; Complete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
