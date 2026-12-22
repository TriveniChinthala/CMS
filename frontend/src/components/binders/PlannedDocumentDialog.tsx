import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

/**
 * Add a planned-document slot to a section. A slot is a placeholder, not a
 * document: nothing enters the library until someone uses "Create document"
 * on it, and the new document then fills the slot.
 */
export function PlannedDocumentDialog({
  open, onOpenChange, binderId, sectionName, onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  binderId: number;
  sectionName: string;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState("");
  const [objectType, setObjectType] = useState("");
  const [docType, setDocType] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setTitle(""); setObjectType(""); setDocType(""); } }, [open]);
  const ots = useQuery({ queryKey: ["object-types"], queryFn: () => apiFetch<Array<{ id: number; name: string }>>("/api/object-types"), enabled: open });
  const dts = useQuery({ queryKey: ["content-types", "active"], queryFn: () => apiFetch<Array<{ id: number; type_label: string }>>("/api/content-types?active=1"), enabled: open });

  async function save() {
    setBusy(true);
    try {
      await apiPost(`/api/document-binders/${binderId}/planned`, {
        title: title.trim(),
        ...(objectType ? { object_type_id: Number(objectType) } : {}),
        ...(docType ? { document_type_id: Number(docType) } : {}),
      });
      toast({ title: "Planned document added" });
      onSaved();
      onOpenChange(false);
    } catch (e) {
      toast({ title: "Not added", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add planned document</DialogTitle>
          <DialogDescription>
            A placeholder in “{sectionName}” for a document that still has to be created. It does not create an empty
            document; use Create document on the slot when you are ready.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="planned-title">Title</Label>
            <Input id="planned-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} autoFocus />
          </div>
          <div className="space-y-1">
            <Label htmlFor="planned-ot">Content type (optional)</Label>
            <select id="planned-ot" className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={objectType} onChange={(e) => setObjectType(e.target.value)}>
              <option value="">—</option>
              {(ots.data ?? []).map((o) => <option key={o.id} value={String(o.id)}>{o.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="planned-dt">Document type (optional)</Label>
            <select id="planned-dt" className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={docType} onChange={(e) => setDocType(e.target.value)}>
              <option value="">—</option>
              {(Array.isArray(dts.data) ? dts.data : []).map((d) => <option key={d.id} value={String(d.id)}>{d.type_label}</option>)}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={busy || !title.trim()} onClick={() => void save()}>
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Add
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
