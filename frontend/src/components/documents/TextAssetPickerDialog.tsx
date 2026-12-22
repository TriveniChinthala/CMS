import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";

// ---------------------------------------------------------------------------
// Reusable Text Assets picker (Roadmap #27).
//
// Modelled on LibraryPickerDialog, which does the same job for DAM images.
//
// ONLY APPROVED SNIPPETS ARE OFFERED. The list is filtered server-side by
// `status=approved`, not client-side: a draft snippet must never even be
// visible as something a designer could drop into material. The server refuses
// a usage record for a non-approved asset as well, so this is narrowing the
// choice rather than being the control.
// ---------------------------------------------------------------------------

export interface PickedTextAsset {
  id: number;
  name: string;
  asset_type: string;
  content: string;
  /**
   * The version of the module this text came from (migration 094). Carried
   * through the pick so the canvas can record WHICH version it rendered — the
   * id alone already pins that, but the number is what makes a saved canvas
   * readable without a lookup, and what a "this document carries v1, v2 exists"
   * warning is written against.
   */
  version: number;
}

interface TextAssetRow extends PickedTextAsset {
  approval_status: string;
  usage_count: number;
  document_count: number;
}

// Roadmap #97 widened the library with two structured module types. They are
// listed so the filter and the badges cover every type the server can return —
// an unlabelled type would render as its raw slug. Both are still offered here:
// this picker inserts a snippet's TEXT into a design zone, and an image
// module's content is its approved alt text / caption, which is a legitimate
// (if unusual) thing to place on a canvas.
const TYPE_LABELS: Record<string, string> = {
  headline: "Headline",
  copy_block: "Copy block",
  cta: "Call to action",
  boilerplate: "Boilerplate",
  image: "Image",
  claim_block: "Claim",
};

export function TextAssetPickerDialog({
  open, onOpenChange, onPick, zoneType,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (asset: PickedTextAsset) => void;
  /** Pre-filters the list when the palette button implies a type (the
   *  Headline button offers headlines first). Purely a convenience. */
  zoneType?: string | null;
}) {
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>(
    zoneType === "headline" ? "headline" : "",
  );

  const assetsQ = useQuery({
    queryKey: ["text-assets", "picker", typeFilter, search],
    queryFn: () => {
      const params = new URLSearchParams({ status: "approved" });
      if (typeFilter) params.set("asset_type", typeFilter);
      if (search.trim()) params.set("search", search.trim());
      return apiFetch<TextAssetRow[]>(`/api/admin/text-assets?${params.toString()}`);
    },
    enabled: open,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="dialog-text-asset-picker">
        <DialogHeader>
          <DialogTitle>Insert pre-approved copy</DialogTitle>
          <DialogDescription>
            Only approved text assets are shown. Inserting one records where it
            was used.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Search snippets…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-7 text-xs"
              data-testid="input-text-asset-search"
            />
          </div>
          <select
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            data-testid="select-text-asset-type"
          >
            <option value="">All types</option>
            {Object.entries(TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>

        <div className="max-h-[24rem] overflow-y-auto space-y-2">
          {assetsQ.isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : (assetsQ.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground italic p-4 text-center"
              data-testid="text-assets-empty">
              No approved text assets match. Snippets must clear review before
              they can be used.
            </p>
          ) : (
            (assetsQ.data ?? []).map((a) => (
              <div key={a.id}
                className="rounded-md border border-border bg-card p-3 flex items-start gap-3"
                data-testid={`text-asset-option-${a.id}`}>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span className="text-sm font-medium">{a.name}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {TYPE_LABELS[a.asset_type] ?? a.asset_type}
                    </Badge>
                    {a.usage_count > 0 && (
                      <span className="text-[10px] text-muted-foreground">
                        used {a.usage_count}×
                        {a.document_count !== a.usage_count && ` in ${a.document_count} doc${a.document_count === 1 ? "" : "s"}`}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground whitespace-pre-wrap">{a.content}</div>
                </div>
                <Button size="sm" className="h-7 text-xs shrink-0"
                  onClick={() => onPick({
                    id: a.id, name: a.name, asset_type: a.asset_type, content: a.content,
                    // Defaulted rather than assumed present: the list endpoint
                    // returns `version` since migration 094, but a cached
                    // response from before it would not, and a canvas tagged
                    // `textAssetVersion: undefined` is worse than one tagged 1.
                    version: a.version ?? 1,
                  })}
                  data-testid={`btn-insert-text-asset-${a.id}`}>
                  Insert
                </Button>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
