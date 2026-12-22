import { AlertTriangle, ExternalLink, FilePlus2, X } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type DuplicateMatchType = "exact_content" | "filename" | "similar_image";
export type DuplicateConfidence = "exact" | "high" | "medium";

export interface DuplicateMatch {
  type: DuplicateMatchType;
  confidence: DuplicateConfidence;
  existingAsset: {
    id: number;
    fileName: string;
    documentId: number;
    documentNumber: string;
    documentTitle: string;
    uploadedAt: string;
    uploadedBy: string;
  };
  message: string;
}

interface CardStyle {
  border: string;
  dot: string;
  label: string;
}

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

/** The "Add as new version" action posts to POST /assets/:id/versions, which
 *  requires the uploaded file to keep the family root's extension. So we only
 *  offer it for matches where consolidation can actually succeed:
 *   - exact_content: byte-identical, so the extension matches by definition.
 *   - filename: a similarly-named (often revised) file - offer it only when the
 *     extension matches the existing asset, otherwise the versions endpoint 400s.
 *  Perceptual image matches are intentionally excluded (different bytes/format). */
function canAddAsVersion(m: DuplicateMatch, uploadingFileName: string): boolean {
  if (m.type === "exact_content") return true;
  if (m.type === "filename") {
    const ext = extOf(uploadingFileName);
    return ext !== "" && ext === extOf(m.existingAsset.fileName);
  }
  return false;
}

function styleForMatch(m: DuplicateMatch): CardStyle {
  if (m.type === "exact_content") {
    return { border: "border-red-300 bg-red-50", dot: "bg-red-500", label: "Exact Match" };
  }
  if (m.type === "similar_image" && m.confidence === "high") {
    return { border: "border-amber-300 bg-amber-50", dot: "bg-amber-500", label: "Similar Image (high confidence)" };
  }
  if (m.type === "similar_image") {
    return { border: "border-slate-300 bg-slate-50", dot: "bg-slate-400", label: "Similar Image (medium confidence)" };
  }
  return { border: "border-slate-300 bg-slate-50", dot: "bg-slate-400", label: "Similar Name" };
}

export function DuplicateWarningModal({
  fileName,
  matches,
  onCancel,
  onConfirm,
  onAddAsVersion,
  errorMessage = null,
  busy = false,
}: {
  fileName: string;
  matches: DuplicateMatch[];
  onCancel: () => void;
  onConfirm: () => void;
  /** When provided, consolidatable matches gain "Open existing" + "Add as new
   *  version" actions so the user can fold the file into the existing asset's
   *  version history instead of creating a copy. Offered for exact-content
   *  matches and for similarly-named matches whose extension matches (see
   *  canAddAsVersion). */
  onAddAsVersion?: (match: DuplicateMatch) => void;
  /** Shown inline when an "Add as new version" attempt fails - the modal
   *  stays open so the user can still "Upload Anyway" or cancel. */
  errorMessage?: string | null;
  busy?: boolean;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      data-testid="modal-duplicate-warning"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-lg rounded-lg bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="h-5 w-5 text-amber-500" />
            <h2 className="text-base font-semibold text-slate-900">Potential Duplicate Detected</h2>
          </div>
          <button
            onClick={onCancel}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            aria-label="Close"
            data-testid="button-duplicate-close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 py-4">
          <p className="mb-3 text-sm text-slate-600">
            The file you're uploading{" "}
            <span className="font-medium text-slate-800">{fileName}</span> may already exist in the
            system:
          </p>

          <div className="space-y-2.5 max-h-[50vh] overflow-y-auto">
            {matches.map((m, i) => {
              const s = styleForMatch(m);
              const a = m.existingAsset;
              return (
                <div
                  key={`${a.id}-${m.type}-${i}`}
                  className={cn("rounded-md border px-3.5 py-3", s.border)}
                  data-testid={`duplicate-match-${m.type}`}
                >
                  <div className="mb-1.5 flex items-center gap-2">
                    <span className={cn("h-2.5 w-2.5 rounded-full", s.dot)} />
                    <span className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                      {s.label}
                    </span>
                  </div>
                  <p className="text-sm text-slate-700">{m.message}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    <Link
                      to={`/app/documents/${a.documentId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline"
                      data-testid={`link-duplicate-doc-${a.documentId}`}
                    >
                      {a.documentNumber}
                      <ExternalLink className="h-3 w-3" />
                    </Link>
                    <span>uploaded by {a.uploadedBy}</span>
                  </div>

                  {/* When consolidation can succeed (exact match, or a similarly
                      named file with the same extension), offer to open the
                      existing asset or add this file as a new version of that
                      family instead of creating a scattered duplicate copy. */}
                  {onAddAsVersion && canAddAsVersion(m, fileName) && (
                    <div
                      className={cn(
                        "mt-2.5 flex flex-wrap gap-2 border-t pt-2.5",
                        m.type === "exact_content" ? "border-red-200" : "border-slate-200",
                      )}
                    >
                      <Link
                        to={`/app/documents/${a.documentId}?tab=assets`}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid={`button-open-existing-${a.id}`}
                      >
                        <Button type="button" size="sm" variant="outline">
                          <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                          Open existing
                        </Button>
                      </Link>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => onAddAsVersion(m)}
                        disabled={busy}
                        data-testid={`button-add-version-${a.id}`}
                        title="Add this file as a new version of the existing asset instead of creating a duplicate copy"
                      >
                        <FilePlus2 className="h-3.5 w-3.5 mr-1.5" />
                        Add as new version
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {errorMessage && (
          <div
            className="mx-5 mb-1 rounded-md border border-red-300 bg-red-50 px-3.5 py-2.5"
            data-testid="text-duplicate-version-error"
          >
            <p className="text-sm font-medium text-red-800">Couldn't add as a new version</p>
            <p className="mt-0.5 text-sm text-red-700">
              {errorMessage} You can still upload this file as a separate copy below.
            </p>
          </div>
        )}

        <div className="flex justify-end gap-2 border-t px-5 py-3.5">
          <Button variant="outline" size="sm" onClick={onCancel} disabled={busy} data-testid="button-duplicate-cancel">
            Cancel
          </Button>
          <Button size="sm" onClick={onConfirm} disabled={busy} data-testid="button-duplicate-confirm">
            {busy ? "Uploading…" : "Upload Anyway"}
          </Button>
        </div>
      </div>
    </div>
  );
}
