import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2 } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

export const MIN_BYPASS_REASON_LENGTH = 50;

export interface BypassTargetStage {
  id: number;
  name: string;
  /** Set when entering this stage demands a signature — the form then asks for one. */
  requires_esignature?: number;
  issues_approval_code?: number;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId: number;
  documentNumber: string;
  currentStageId: number;
  /** Every stage of the document's workflow; the current one is filtered out. */
  stages: BypassTargetStage[];
}

/**
 * Tenant-admin-only forced transition. Deliberately hostile to use: a stage
 * selector, a 50-character minimum justification, a password re-auth, and —
 * when the destination stage requires one — a real e-signature. The server
 * refuses a bypass into a signature-required stage without signing details
 * rather than minting an unsigned approval code, so this form must collect
 * them up front.
 */
export function EmergencyBypassDialog({
  open, onOpenChange, documentId, documentNumber, currentStageId, stages,
}: Props) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [targetStageId, setTargetStageId] = useState<string>("");
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [statement, setStatement] = useState(
    "I authorize this emergency bypass and accept responsibility for it.",
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = useMemo(
    () => stages.filter((s) => s.id !== currentStageId),
    [stages, currentStageId],
  );
  const target = targets.find((s) => String(s.id) === targetStageId) ?? null;
  const needsSignature = target?.requires_esignature === 1 || target?.issues_approval_code === 1;

  const reasonValid = reason.trim().length >= MIN_BYPASS_REASON_LENGTH;
  const canSubmit =
    !!target && reasonValid && password.length > 0 &&
    (!needsSignature || statement.trim().length > 0) && !submitting;

  function reset() {
    setTargetStageId(""); setReason(""); setPassword(""); setError(null);
  }

  async function handleSubmit() {
    if (!target) return;
    setSubmitting(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        target_stage_id: target.id,
        reason: reason.trim(),
        password,
      };
      if (needsSignature) {
        body.esignature = {
          meaning: "general",
          statement_text: statement.trim(),
          intent: "approve",
        };
      }
      const res = await apiFetch<{ warning: string; waived_parallel_assignments: number }>(
        `/api/documents/${documentId}/emergency-bypass`,
        { method: "POST", body: JSON.stringify(body) },
      );
      toast({
        title: `Emergency bypass applied to ${documentNumber}.`,
        description: res.warning,
      });
      onOpenChange(false);
      reset();
      qc.invalidateQueries({ queryKey: ["document", documentId] });
    } catch (e) {
      const err = e as Error & { payload?: { message?: string; error?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!submitting) { onOpenChange(o); if (!o) reset(); } }}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-red-600">
            <AlertTriangle className="h-4 w-4" /> Emergency Bypass
          </DialogTitle>
          <DialogDescription>
            Force <span className="font-mono">{documentNumber}</span> past a stage it is stuck on.
            This is permanently recorded in the 21 CFR Part 11 audit trail against your account and
            notified to every tenant administrator.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              A bypass waives only the requirement that <em>you</em> hold the role for this
              transition. Legal holds, content gates, Fair Balance and e-signature capture all
              still apply.
            </AlertDescription>
          </Alert>

          <div className="space-y-1.5">
            <Label htmlFor="bypass-stage">Move to stage</Label>
            <Select value={targetStageId} onValueChange={setTargetStageId}>
              <SelectTrigger id="bypass-stage" data-testid="select-bypass-stage">
                <SelectValue placeholder="Select destination stage" />
              </SelectTrigger>
              <SelectContent>
                {targets.map((s) => (
                  <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              A bypass follows an existing workflow edge out of the current stage. To skip several
              stages, bypass one at a time — each gets its own justification.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bypass-reason">
              Justification <span className="text-muted-foreground font-normal">(min {MIN_BYPASS_REASON_LENGTH} characters)</span>
            </Label>
            <Textarea
              id="bypass-reason"
              data-testid="input-bypass-reason"
              rows={4}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why can the normal approval path not be used? Name the unavailable reviewer or the failure."
            />
            <p className={reasonValid ? "text-xs text-muted-foreground" : "text-xs text-amber-600"}>
              {reason.trim().length} / {MIN_BYPASS_REASON_LENGTH}
            </p>
          </div>

          {needsSignature && (
            <div className="space-y-1.5">
              <Label htmlFor="bypass-statement">E-signature statement</Label>
              <Textarea
                id="bypass-statement"
                rows={2}
                value={statement}
                onChange={(e) => setStatement(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                The destination stage requires an e-signature
                {target?.issues_approval_code === 1 && " and issues an approval code"} — a real,
                hash-chained signature is captured under your name.
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="bypass-password">Confirm your password</Label>
            <Input
              id="bypass-password"
              data-testid="input-bypass-password"
              type="password"
              autoComplete="current-password"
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
          <Button
            variant="destructive"
            onClick={handleSubmit}
            disabled={!canSubmit}
            data-testid="button-confirm-bypass"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Authorize Emergency Bypass
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
