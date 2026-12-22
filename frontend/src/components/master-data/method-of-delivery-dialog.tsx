import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiPost, apiPatch } from "@/lib/api";

export interface Method {
  id: number;
  name: string;
  slug: string;
  status: string;
  usage: number;
  doc_count: number;
}

export interface MethodOfDeliveryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: Method | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function MethodOfDeliveryDialog({ open, onOpenChange, editing, onSaved }: MethodOfDeliveryDialogProps) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [status, setStatus] = useState("active");
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setStatus(editing?.status ?? "active");
      setServerError(null);
    }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (payload: { name: string; status: string }) =>
      editing
        ? apiPatch(`/api/admin/reference/methods-of-delivery/${editing.id}`, payload)
        : apiPost("/api/admin/reference/methods-of-delivery", payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "methods-of-delivery"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setServerError(e.message),
  });

  const isValid = name.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Method" : "Add Method of Delivery"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input
              className="mt-1"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Face-to-Face"
              autoFocus
            />
          </div>
          <div>
            <label className="text-xs font-medium">Status</label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {serverError && <p className="text-xs text-destructive">{serverError}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            onClick={() => saveMutation.mutate({ name: name.trim(), status })}
            disabled={!isValid || saveMutation.isPending}
          >
            {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
