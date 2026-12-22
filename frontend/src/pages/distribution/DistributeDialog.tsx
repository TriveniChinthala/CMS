import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GraduationCap, Loader2, Megaphone, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { toast } from "@/hooks/use-toast";
import { TRAINING_TYPE_OPTIONS, type DistDetail } from "./clm-types";

type DistributionKind = "training" | "promotional";

interface SendResponse {
  status: "success" | "failed";
  http_status: number | null;
  salesforce_id: string | null;
  error: string | null;
  is_resend: boolean;
  warning?: string | null;
}

interface SendError extends Error {
  code?: string;
  status?: number;
  payload?: { requires_confirmation?: boolean };
}

const KIND_OPTIONS: {
  value: DistributionKind;
  label: string;
  hint: string;
  icon: typeof GraduationCap;
  iconClass: string;
}[] = [
  {
    value: "training",
    label: "Training material",
    hint: "Reps see it as learning content, filed under a training category.",
    icon: GraduationCap,
    iconClass: "text-blue-600",
  },
  {
    value: "promotional",
    label: "Promotional content",
    hint: "Reps see it as promotional material. No training category is attached.",
    icon: Megaphone,
    iconClass: "text-purple-600",
  },
];

/** Asks how the document is classified in the CRM, then publishes it. Owns the send request. */
export function DistributeDialog({
  open, onOpenChange, detail,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void; detail: DistDetail }>) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<DistributionKind>("training");
  const [trainingType, setTrainingType] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  // Start from how the document was last classified each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setKind(detail.document.is_training ? "training" : "promotional");
    setTrainingType(detail.document.training_type || TRAINING_TYPE_OPTIONS[0]);
    setError(null);
  }, [open, detail.document.id, detail.document.is_training, detail.document.training_type]);

  const sendMut = useMutation({
    mutationFn: (confirm: boolean) =>
      apiFetch<SendResponse>(`/api/distribution/documents/${detail.document.id}/send`, {
        method: "POST",
        body: JSON.stringify({
          ...(confirm ? { confirm: true } : {}),
          isTraining: kind === "training",
          ...(kind === "training" && trainingType ? { trainingType } : {}),
        }),
      }),
    onSuccess: (d) => {
      void queryClient.invalidateQueries({ queryKey: ["distribution"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/crm-email-templates/distributed-documents"] });
      if (d.status === "success") {
        toast({
          title: d.is_resend ? "Resent to CRM" : "Sent to CRM",
          description: [d.salesforce_id ? `CRM id ${d.salesforce_id}` : null, d.warning].filter(Boolean).join(" · ") || undefined,
          duration: d.warning ? 15000 : undefined,
        });
      } else {
        toast({ title: "CRM send failed", description: d.error ?? "The request was logged.", variant: "destructive" });
      }
    },
  });

  const needsType = kind === "training" && !trainingType;
  const busy = sendMut.isPending;

  const submit = async () => {
    if (needsType) {
      setError("Choose a training type before sending.");
      return;
    }
    setError(null);
    const alreadySent = Boolean(detail.already_distributed);
    try {
      try {
        await sendMut.mutateAsync(alreadySent);
      } catch (e) {
        const err = e as SendError;
        const conflict = err.code === "ALREADY_DISTRIBUTED" || err.status === 409 || err.payload?.requires_confirmation === true;
        // Someone sent it while this dialog was open: the user already confirmed a send, so repeat it as a resend.
        if (!conflict || alreadySent) throw e;
        await sendMut.mutateAsync(true);
      }
      onOpenChange(false);
    } catch (e) {
      const message = (e as Error).message || "Failed to send to the CRM.";
      setError(message);
      toast({ title: "Could not send to CRM", description: message, variant: "destructive" });
    }
  };

  const pick = (next: DistributionKind) => {
    setKind(next);
    setError(null);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o); }}>
      <DialogContent className="p-0 sm:max-w-lg" data-testid="modal-confirm-distribution-type">
        <DialogHeader className="space-y-1 border-b px-6 py-4 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg" data-testid="modal-title-confirm-distribution-type">
            <Send className="h-5 w-5 shrink-0 text-primary" />
            {detail.already_distributed ? "Send to CRM again" : "Send to CRM"}
          </DialogTitle>
          <DialogDescription className="text-sm">
            <span className="font-mono text-xs">{detail.document.document_number}</span>
            <span className="mx-1.5 text-muted-foreground/60">·</span>
            {detail.document.title}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 py-5">
          <p className="text-sm text-muted-foreground">How should reps see this document in the CRM?</p>
          <RadioGroup
            value={kind}
            onValueChange={(v) => pick(v as DistributionKind)}
            className="space-y-3"
            data-testid="radio-group-distribution-type"
          >
            {KIND_OPTIONS.map((o) => {
              const active = kind === o.value;
              const Icon = o.icon;
              return (
                <div
                  key={o.value}
                  className={cn(
                    "cursor-pointer rounded-xl border p-4 transition-colors",
                    active ? "border-primary bg-primary/5" : "hover:bg-muted/40",
                  )}
                  onClick={() => pick(o.value)}
                  data-testid={`radio-card-${o.value}`}
                >
                  <div className="flex items-start gap-3">
                    <RadioGroupItem value={o.value} id={`distribution-option-${o.value}`} className="mt-1" data-testid={`radio-option-${o.value}`} />
                    <div className="min-w-0 flex-1">
                      <Label htmlFor={`distribution-option-${o.value}`} className="flex cursor-pointer items-center gap-1.5 text-sm font-semibold">
                        <Icon className={cn("h-4 w-4", o.iconClass)} /> {o.label}
                      </Label>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{o.hint}</p>
                    </div>
                  </div>

                  {o.value === "training" && active && (
                    <div className="mt-3 space-y-1.5 border-t pt-3 pl-7" onClick={(e) => e.stopPropagation()}>
                      <Label htmlFor="select-distribution-training-type" className="text-xs font-medium">
                        Training type <span className="text-destructive">*</span>
                      </Label>
                      <Select value={trainingType} onValueChange={(v) => { setTrainingType(v); setError(null); }}>
                        <SelectTrigger
                          id="select-distribution-training-type"
                          className={cn("h-9 bg-background text-sm", error && needsType && "border-destructive ring-1 ring-destructive")}
                          data-testid="select-redistribute-training-type"
                        >
                          <SelectValue placeholder="Select a training type…" />
                        </SelectTrigger>
                        <SelectContent>
                          {TRAINING_TYPE_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt} data-testid={`option-redistribute-training-type-${opt}`}>
                              {opt}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
              );
            })}
          </RadioGroup>

          {detail.already_distributed && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              This document is already in the CRM. Sending again updates the existing record
              {detail.salesforce_id ? <> (<span className="font-mono">{detail.salesforce_id}</span>)</> : null}.
            </p>
          )}

          {error && (
            <p className="rounded-lg border border-destructive/20 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive" role="alert" data-testid="error-redistribute-training-type">
              {error}
            </p>
          )}
        </div>

        <DialogFooter className="flex-row items-center justify-end gap-2 border-t bg-muted/20 px-6 py-3">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)} data-testid="button-cancel-redistribute">
            Cancel
          </Button>
          <Button type="button" disabled={busy || needsType} onClick={() => void submit()} className="gap-1.5" data-testid="button-confirm-redistribute">
            {busy ? (
              <><Loader2 className="h-4 w-4 animate-spin" /> Sending…</>
            ) : (
              <><Send className="h-4 w-4" /> {detail.already_distributed ? "Send again" : "Send to CRM"}</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
