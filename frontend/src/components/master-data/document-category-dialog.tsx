import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { apiPost, apiPut } from "@/lib/api";

export interface DocumentCategory {
  id: number;
  name: string;
  created_at: string;
  document_count: number;
  scoped_role_count: number;
}

export interface DocumentCategoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: DocumentCategory | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function DocumentCategoryDialog({ open, onOpenChange, editing, onSaved }: DocumentCategoryDialogProps) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setServerError(null);
    }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (payload: { name: string }) =>
      editing
        ? apiPut(`/api/admin/reference/document-categories/${editing.id}`, payload)
        : apiPost("/api/admin/reference/document-categories", payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "document-categories"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) =>
      setServerError(
        e.message === "name_already_exists"
          ? "A category with that name already exists."
          : e.message === "name_required"
            ? "Enter a name."
            : e.message,
      ),
  });

  const isValid = name.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Rename Category" : "New Category"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-1">
          <div className="space-y-1.5">
            <label className="text-sm font-medium">Name</label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Pre-Launch"
              data-testid="input-category-name"
            />
            {editing && (
              <p className="text-[11px] text-muted-foreground">
                Renaming is safe — access rules reference the category itself, so nobody's
                access changes.
              </p>
            )}
          </div>
          {serverError && (
            <p className="text-sm text-destructive" data-testid="text-category-server-error">{serverError}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={!isValid || saveMutation.isPending}
            onClick={() => saveMutation.mutate({ name: name.trim() })}
            data-testid="button-save-category"
          >
            {saveMutation.isPending && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
