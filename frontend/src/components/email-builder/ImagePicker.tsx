/**
 * The builder's image picker: the tenant's email-ready pictures (DAM, "Publish for email").
 * Only those are offered — an email may never load a picture from anywhere else.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { apiFetch } from "@/lib/api";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Loader2 } from "lucide-react";
import type { EmailImage } from "./design-types";

export function ImagePickerDialog({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (img: EmailImage) => void;
}) {
  const [filter, setFilter] = useState("");
  const images = useQuery({
    queryKey: ["email-layout-images"],
    queryFn: () => apiFetch<{ images: EmailImage[] }>("/api/admin/email-layouts/email-images"),
    enabled: open,
  });
  const rows = (images.data?.images ?? []).filter(
    (i) => !filter.trim() || i.fileName.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Pick a picture</DialogTitle>
        </DialogHeader>
        <Input placeholder="Filter by file name…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        {images.isLoading && <div className="py-8 flex justify-center"><Loader2 className="h-5 w-5 animate-spin" /></div>}
        {!images.isLoading && rows.length === 0 && (
          <p className="text-sm text-muted-foreground py-6">
            No email-ready pictures yet. Open the{" "}
            <Link to="/app/dam/assets" className="underline" onClick={onClose}>Asset Library</Link>, approve an image and
            use <span className="font-medium">Publish for email</span> on its Distribution tab — it then appears here.
          </p>
        )}
        <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 max-h-[50vh] overflow-y-auto pr-1">
          {rows.map((img) => (
            <button
              key={img.id}
              type="button"
              className="border rounded-md p-1.5 hover:border-primary focus:border-primary text-left"
              onClick={() => { onPick(img); onClose(); }}
            >
              <div className="h-20 bg-muted/40 rounded flex items-center justify-center overflow-hidden">
                {/* Same-origin path; the public-asset route serves it without a session anyway. */}
                <img src={img.path} alt={img.alt} className="max-h-full max-w-full object-contain" loading="lazy" />
              </div>
              <div className="mt-1 text-[11px] truncate" title={img.fileName}>{img.fileName}</div>
              {img.width && img.height && (
                <div className="text-[10px] text-muted-foreground">{img.width} × {img.height}</div>
              )}
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
