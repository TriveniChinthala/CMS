import { useState } from "react";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { DocumentPicker } from "@/components/documents/document-picker";
import { HarvestClaimsEntry } from "@/features/agent-studio/business/FeatureAgentRun";

/**
 * Claims Library entry point for Harvest: pick the source document (a PI or a
 * study publication that has been uploaded as a document), then review the
 * claims it supports. The review step is exactly the one on a document's Claims
 * tab — this only removes the need to open the document first.
 */
export function ClaimExtractFromSourceDialog({ onClose }: { onClose: () => void }) {
  const [docId, setDocId] = useState("");
  const [started, setStarted] = useState(false);

  if (started && docId) {
    return <HarvestClaimsEntry documentId={Number(docId)} onClose={onClose} />;
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-xl" data-testid="dialog-claim-extract-source">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4" /> Extract claims from a source document
          </DialogTitle>
          <DialogDescription>
            Choose the source document, such as a prescribing information or a study publication. The tool reads it
            and suggests the claims it supports, with the PI sections and safety pairings filled in for you to
            check. Nothing is created until you select claims and confirm; they start as drafts and follow the usual
            Medical approval.
          </DialogDescription>
        </DialogHeader>
        <DocumentPicker
          value={docId}
          onChange={(id) => setDocId(id)}
          placeholder="Select the source document…"
          testId="extract-source-picker"
        />
        <p className="text-xs text-muted-foreground">
          The document must already be uploaded to the CMS with its PDF. The claims take their product from it.
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!docId} onClick={() => setStarted(true)} data-testid="btn-extract-continue">
            Continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default ClaimExtractFromSourceDialog;
