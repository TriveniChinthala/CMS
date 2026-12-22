/**
 * Copy Document with Reason — Roadmap #21.
 *
 * The reason is REQUIRED and is not a free-text box: it is written to
 * content_reuse_metrics.reuse_type, which the reuse-rate reporting groups by,
 * so it has to come from a fixed vocabulary. The two options here are the two
 * the backend accepts (services/documentCopy.ts, COPY_REASON_TO_REUSE_TYPE).
 */

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Copy, Loader2 } from "lucide-react";
import { apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type CopyReason = "localize" | "repurpose";

const REASONS: Array<{ value: CopyReason; label: string; hint: string }> = [
  {
    value: "localize",
    label: "Localize",
    hint: "Same material, adapted for another market or language.",
  },
  {
    value: "repurpose",
    label: "Repurpose",
    hint: "Same market, reworked into a different kind of material.",
  },
];

export interface CopyDocumentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentId: number;
  documentNumber: string;
  documentTitle: string;
}

export default function CopyDocumentDialog({
  open,
  onOpenChange,
  documentId,
  documentNumber,
  documentTitle,
}: CopyDocumentDialogProps) {
  const navigate = useNavigate();
  const [reason, setReason] = useState<CopyReason | "">("");
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setReason("");
    setTitle("");
    setError(null);
    setSubmitting(false);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const handleSubmit = async () => {
    if (!reason) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await apiPost<{
        document: { id: number; document_number: string };
        reuse_type: string;
      }>(`/api/documents/${documentId}/copy`, {
        reason,
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      toast({
        title: "Document copied",
        description: `${result.document.document_number} created from ${documentNumber}.`,
      });
      handleOpenChange(false);
      navigate(`/app/documents/${result.document.id}`);
    } catch (e: unknown) {
      // apiFetch decorates the Error with `payload` and `code` (lib/api.ts) and
      // already prefers the server's `detail`/`message` for `e.message`, so the
      // fallback here is genuinely readable.
      const err = e as Error & { code?: string };
      const friendly: Record<string, string> = {
        view_only_role: "Your role can browse documents but cannot create them.",
        forbidden: "You do not have access to this document.",
        content_type_not_permitted:
          "You are not permitted to create documents of this content type.",
        not_found: "This document no longer exists.",
      };
      setError(friendly[err.code ?? ""] ?? err.message ?? "An unexpected error occurred.");
      setSubmitting(false);
    }
  };

  const selected = REASONS.find((r) => r.value === reason);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>Copy Document</DialogTitle>
          <DialogDescription>
            Creates a new draft carrying this document's metadata, and records why it was
            copied so the reuse shows up in content-reuse reporting.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
            <div className="font-medium">{documentTitle}</div>
            <div className="text-xs text-muted-foreground">{documentNumber}</div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="copy-reason">
              Reason <span className="text-red-600">*</span>
            </Label>
            <Select
              value={reason}
              onValueChange={(v) => setReason(v as CopyReason)}
            >
              <SelectTrigger id="copy-reason" data-testid="select-copy-reason">
                <SelectValue placeholder="Select a reason…" />
              </SelectTrigger>
              <SelectContent>
                {REASONS.map((r) => (
                  <SelectItem key={r.value} value={r.value}>
                    {r.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {selected && (
              <p className="text-xs text-muted-foreground">{selected.hint}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="copy-title">
              New title{" "}
              <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id="copy-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={`Copy of ${documentTitle}`}
              data-testid="input-copy-title"
            />
          </div>

          <p className="text-xs text-muted-foreground">
            The copy starts as a new draft at the first stage of the current workflow. It does
            not inherit this document's approval, approval code or expiry.
          </p>

          {error && (
            <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
              {error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={!reason || submitting}
            data-testid="button-confirm-copy"
            className="gap-1.5"
          >
            {submitting
              ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Copying…</>
              : <><Copy className="h-3.5 w-3.5" /> Copy Document</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
