import { memo } from "react";
import { ChevronDown, FileText, Link2, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { MAX_ATTACHMENT_LABEL_LENGTH, type DistributedDocument } from "../crm-metadata-form";

interface Props {
  brandName: string;
  sourceDoc: DistributedDocument | null;
  attachedDocs: DistributedDocument[];
  /** The link text of each document, by document number. */
  labels: Record<string, string>;
  onLabel: (documentNumber: string, label: string) => void;
  open: boolean;
  onToggle: () => void;
  onChange: () => void;
}

/** What the doctor reads as the link: this text, never the web address. Left empty, the document's title is used. */
function LabelInput({ doc, labels, onLabel }: { doc: DistributedDocument; labels: Record<string, string>; onLabel: Props["onLabel"] }) {
  const id = `crm-label-${doc.id}`;
  return (
    <div className="mt-1.5 space-y-0.5">
      <label htmlFor={id} className="text-[11px] font-medium text-muted-foreground">Link text in the email</label>
      <Input
        id={id}
        value={labels[doc.documentNumber] ?? ""}
        onChange={(e) => onLabel(doc.documentNumber, e.target.value)}
        placeholder={doc.title}
        maxLength={MAX_ATTACHMENT_LABEL_LENGTH}
        className="h-8 text-sm"
        data-testid={`input-label-${doc.documentNumber}`}
      />
    </div>
  );
}

/** The documents this email is about and may carry, foldable to a one-line summary. */
export const DocumentsPanel = memo(function DocumentsPanel({ brandName, sourceDoc, attachedDocs, labels, onLabel, open, onToggle, onChange }: Props) {
  const summary = `${sourceDoc ? sourceDoc.title : "No main document"}${
    attachedDocs.length > 0 ? ` + ${attachedDocs.length} attachment${attachedDocs.length === 1 ? "" : "s"}` : ""
  }`;
  return (
    <Card className="p-4 space-y-3" data-testid="crm-documents-panel">
      <div className="flex items-start justify-between gap-3">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls="crm-documents-body"
          data-testid="toggle-documents"
          className="min-w-0 flex-1 text-left flex items-start gap-2"
        >
          <ChevronDown className={`h-4 w-4 mt-0.5 shrink-0 transition-transform ${open ? "" : "-rotate-90"}`} />
          <span className="min-w-0">
            <span className="text-sm font-semibold flex items-center gap-1.5"><Paperclip className="h-4 w-4 text-indigo-600" /> Documents in this email</span>
            <span className="block text-[11px] text-muted-foreground">
              {open
                ? `${brandName ? `${brandName}. ` : ""}Each document reaches the doctor as a labelled, view-only CMS link where the Attached documents element sits.`
                : summary}
            </span>
          </span>
        </button>
        <Button size="sm" variant="outline" className="shrink-0" onClick={onChange}>Change</Button>
      </div>
      <div id="crm-documents-body" className={open ? "space-y-3" : "hidden"}>
        <p className="text-[11px] text-muted-foreground" data-testid="preview-link-note">
          When you publish, each document gets a permanent preview link on this application&apos;s address (
          <span className="font-mono">{window.location.origin}/v/…</span>) and the labelled links are written into the email where the Attached documents element sits, the main document first. The doctor clicks the label and the CMS opens the document.
        </p>
        {sourceDoc ? (
          <div className="rounded-lg bg-muted/40 px-3 py-2 flex items-start gap-2.5">
            <FileText className="h-4 w-4 mt-0.5 text-indigo-600 shrink-0" />
            <div className="min-w-0 flex-1 text-sm">
              <div className="font-medium break-words">{sourceDoc.title}</div>
              <div className="text-[11px] font-mono text-muted-foreground">
                {sourceDoc.documentNumber} · {sourceDoc.productSkuCode} · {sourceDoc.mlrReference}
                {(sourceDoc.products ?? []).length > 0 && ` · ${(sourceDoc.products ?? []).map((p) => p.code).join(", ")}`}
              </div>
              <div className="text-[11px] text-muted-foreground mt-0.5">
                The document this email is about. Linked automatically, first in the list; the doctor sees the text below, not the address.
              </div>
              <LabelInput doc={sourceDoc} labels={labels} onLabel={onLabel} />
            </div>
          </div>
        ) : (
          <p className="text-xs text-amber-700">Pick the brand and the document this email is about in Details &amp; fields.</p>
        )}
        {attachedDocs.map((x) => (
          <div key={x.id} className="rounded-lg border px-3 py-2 flex items-start gap-2.5">
            <Link2 className="h-4 w-4 mt-0.5 text-indigo-600 shrink-0" />
            <div className="min-w-0 flex-1 text-sm">
              <div className="font-medium break-words">{x.title}</div>
              <div className="text-[11px] text-muted-foreground">
                <span className="font-mono">{x.documentNumber}</span>
              </div>
              <LabelInput doc={x} labels={labels} onLabel={onLabel} />
            </div>
          </div>
        ))}
        {attachedDocs.length === 0 && sourceDoc && (
          <p className="text-xs text-muted-foreground">No extra documents for reps to attach. Add some in Details &amp; fields if the email should carry more.</p>
        )}
      </div>
    </Card>
  );
});
