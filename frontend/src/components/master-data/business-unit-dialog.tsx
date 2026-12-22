import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiPost, apiPatch } from "@/lib/api";

export interface BusinessUnit {
  id: number;
  name: string;
  slug: string;
  status: string;
  division_count: number;
}

export interface BusinessUnitDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: BusinessUnit | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function BusinessUnitDialog({ open, onOpenChange, editing, onSaved }: BusinessUnitDialogProps) {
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
        ? apiPatch(`/api/admin/reference/business-units/${editing.id}`, payload)
        : apiPost("/api/admin/reference/business-units", payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "business-units"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setServerError(e.message),
  });

  const isValid = name.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Business Unit" : "New Business Unit"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-1">
          <div className="space-y-1.5">
            <label className="text-sm font-medium">Name</label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Oncology" data-testid="input-bu-name" />
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium">Status</label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger data-testid="select-bu-status"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {serverError && (
            <p className="text-sm text-destructive" data-testid="text-bu-server-error">{serverError}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={!isValid || saveMutation.isPending}
            onClick={() => saveMutation.mutate({ name: name.trim(), status })}
            data-testid="button-save-bu"
          >
            {saveMutation.isPending && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
