import { ShieldAlert, FileText, Tag, ListChecks } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export interface ContentIncompleteDetails {
  missing_assets: boolean;
  missing_claims: boolean;
  destination_stage_name: string;
  document_number: string;
  document_type_label?: string | null;
  /** CMS-289: areas with unchecked MLR items on a stage whose gate is on. */
  mlr_unchecked?: { area: string; unchecked: number }[];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  details: ContentIncompleteDetails | null;
  onGoToAssets: () => void;
  onGoToClaims: () => void;
  onGoToMlr?: () => void;
}

export function ContentIncompleteDialog({ open, onOpenChange, details, onGoToAssets, onGoToClaims, onGoToMlr }: Props) {
  if (!details) return null;
  const { missing_assets, missing_claims, destination_stage_name, document_type_label, mlr_unchecked = [] } = details;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[600px]" data-testid="dialog-content-incomplete">
        <DialogHeader>
          <div className="flex items-start gap-3">
            <div className="rounded-full bg-amber-100 p-2 flex-shrink-0">
              <ShieldAlert className="h-6 w-6 text-amber-600" />
            </div>
            <div className="flex-1">
              <DialogTitle className="text-amber-900">Content Incomplete</DialogTitle>
              <DialogDescription className="text-amber-800/90 mt-1">
                {mlr_unchecked.length > 0 && !missing_assets && !missing_claims
                  ? "This stage"
                  : <span className="font-medium">{destination_stage_name}</span>} requires the following before this document can advance:
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3">
          {missing_assets && (
            <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3" data-testid="check-missing-assets">
              <div className="flex items-start gap-3">
                <div className="mt-0.5">
                  <FileText className="h-5 w-5 text-amber-700" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-amber-950">At least one asset uploaded</div>
                  <p className="text-sm text-amber-900/80 mt-0.5">
                    Medical reviewers need the actual artwork or content to review. Upload the{" "}
                    {document_type_label ? document_type_label.toLowerCase() : "asset"} on the Assets tab.
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2 border-amber-300 hover:bg-amber-100 text-amber-900"
                    onClick={onGoToAssets}
                    data-testid="btn-go-to-assets"
                  >
                    Go to Assets Tab
                  </Button>
                </div>
              </div>
            </div>
          )}

          {missing_claims && (
            <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3" data-testid="check-missing-claims">
              <div className="flex items-start gap-3">
                <div className="mt-0.5">
                  <Tag className="h-5 w-5 text-amber-700" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-amber-950">At least one claim linked</div>
                  <p className="text-sm text-amber-900/80 mt-0.5">
                    Medical reviewers verify claims against PI and approved fact base. Link the claims this document supports on the Claims tab.
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2 border-amber-300 hover:bg-amber-100 text-amber-900"
                    onClick={onGoToClaims}
                    data-testid="btn-go-to-claims"
                  >
                    Go to Claims Tab
                  </Button>
                </div>
              </div>
            </div>
          )}

          {mlr_unchecked.length > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50/60 p-3" data-testid="check-mlr-unchecked">
              <div className="flex items-start gap-3">
                <div className="mt-0.5">
                  <ListChecks className="h-5 w-5 text-amber-700" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-amber-950">MLR checklist complete</div>
                  <p className="text-sm text-amber-900/80 mt-0.5">
                    Every checklist item for this stage must be marked before the document moves on. Still unchecked:{" "}
                    {mlr_unchecked.map((a) => `${a.area} ${a.unchecked}`).join(", ")}.
                  </p>
                  {onGoToMlr && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-2 border-amber-300 hover:bg-amber-100 text-amber-900"
                      onClick={onGoToMlr}
                      data-testid="btn-go-to-mlr"
                    >
                      Go to MLR Checklist Tab
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} data-testid="btn-close-content-incomplete">
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
