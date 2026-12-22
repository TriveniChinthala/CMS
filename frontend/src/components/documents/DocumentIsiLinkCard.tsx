import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldAlert, X } from "lucide-react";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { toast } from "@/hooks/use-toast";

/**
 * The Important Safety Information this document carries — Roadmap #28.
 *
 * Sits directly beneath DocumentPiLinkCard and is built to match it, because
 * the two are halves of one question: which safety and label content was this
 * material written against? Splitting them across different surfaces would
 * make the review gate (which accepts EITHER) look arbitrary.
 *
 * Two real differences from the PI card, both following the data:
 *
 *   * A document can carry SEVERAL ISI documents (different markets, different
 *     indications), so this is a list with add/remove rather than one value
 *     with a picker. That is why it is stored in document_references, which is
 *     many-to-many, rather than as a column.
 *
 *   * The picker only offers documents whose content subtype really is
 *     Important Safety Information. The server refuses anything else outright,
 *     so this narrows the choice rather than being the control.
 */

interface IsiLink {
  id: number;
  target_document_id: number;
  document_number: string | null;
  title: string | null;
}

interface CandidateDoc {
  id: number;
  document_number: string;
  title: string;
  document_type_code?: string | null;
}

export function DocumentIsiLinkCard({
  documentId,
  canEdit,
}: {
  documentId: number;
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<string>("");

  const linksQ = useQuery({
    queryKey: ["document", documentId, "isi-links"],
    queryFn: () => apiFetch<{ isi_links: IsiLink[] }>(`/api/documents/${documentId}/isi-links`),
  });

  const candidatesQ = useQuery({
    queryKey: ["document", documentId, "isi-candidates"],
    queryFn: () => apiFetch<CandidateDoc[]>(`/api/documents/${documentId}/isi-candidates`),
    // Only fetched once the picker is actually opened.
    enabled: adding,
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["document", documentId, "isi-links"] });
    qc.invalidateQueries({ queryKey: ["document", documentId] });
  };

  const addMut = useMutation({
    mutationFn: (isiDocumentId: number) =>
      apiPost(`/api/documents/${documentId}/isi-links`, { isi_document_id: isiDocumentId }),
    onSuccess: () => {
      toast({ title: "ISI linked" });
      setAdding(false);
      setChoice("");
      invalidate();
    },
    onError: (e: Error) =>
      toast({ title: "Could not link the ISI", description: e.message, variant: "destructive" }),
  });

  const removeMut = useMutation({
    mutationFn: (isiDocumentId: number) =>
      apiDelete(`/api/documents/${documentId}/isi-links/${isiDocumentId}`),
    onSuccess: () => { toast({ title: "ISI link removed" }); invalidate(); },
    onError: (e: Error) =>
      toast({ title: "Could not remove the link", description: e.message, variant: "destructive" }),
  });

  const links = linksQ.data?.isi_links ?? [];

  const options = useMemo(() => {
    const linked = new Set(links.map((l) => l.target_document_id));
    return (candidatesQ.data ?? [])
      .filter((d) => d.id !== documentId && !linked.has(d.id))
      .map((d) => ({
        value: String(d.id),
        label: `${d.document_number} — ${d.title}`,
        keywords: `${d.document_number} ${d.title}`,
      }));
  }, [candidatesQ.data, links, documentId]);

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm"
      data-testid="isi-link-card">
      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="text-muted-foreground">Important Safety Information:</span>

      {links.length === 0 ? (
        <span className="text-muted-foreground italic" data-testid="text-isi-links-empty">
          No ISI linked
        </span>
      ) : (
        <span className="flex flex-wrap items-center gap-1.5">
          {links.map((l) => (
            <span key={l.id}
              className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-xs"
              data-testid={`isi-link-${l.target_document_id}`}>
              <span className="font-medium">{l.document_number ?? `#${l.target_document_id}`}</span>
              <span className="text-muted-foreground max-w-[14rem] truncate">{l.title}</span>
              {canEdit && (
                <button
                  className="text-muted-foreground hover:text-destructive"
                  disabled={removeMut.isPending}
                  onClick={() => removeMut.mutate(l.target_document_id)}
                  aria-label="Remove ISI link"
                  data-testid={`btn-remove-isi-${l.target_document_id}`}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ))}
        </span>
      )}

      {canEdit && (adding ? (
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="min-w-[240px] flex-1">
            <SearchableSelect
              options={options}
              value={choice}
              onChange={setChoice}
              placeholder={candidatesQ.isLoading ? "Loading…" : "Select an ISI document…"}
              searchPlaceholder="Search by number or title…"
              emptyLabel="No Important Safety Information documents found."
              disabled={candidatesQ.isLoading || addMut.isPending}
              testId="select-isi-document"
            />
          </div>
          <Button size="sm" disabled={!choice || addMut.isPending}
            onClick={() => addMut.mutate(Number(choice))}
            data-testid="button-save-isi-link">
            {addMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Link"}
          </Button>
          <Button size="sm" variant="ghost" disabled={addMut.isPending}
            onClick={() => { setChoice(""); setAdding(false); }}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs"
          onClick={() => setAdding(true)} data-testid="button-add-isi-link">
          {links.length === 0 ? "Link an ISI" : "Add another"}
        </Button>
      ))}
    </div>
  );
}

export default DocumentIsiLinkCard;
