import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Loader2 } from "lucide-react";
import { apiFetch, apiPatch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { toast } from "@/hooks/use-toast";

/**
 * The Prescribing Information this document relies on — Roadmap #22.
 *
 * Sits under the header alongside the binder card, for the same reason that one
 * does: it is one line of metadata, and the question "which label was this
 * written against?" should not be behind a tab.
 *
 * The link is what the PI-update cascade queries. When the PI is superseded or
 * edited, every document pointing at it is flagged for re-review and its owner
 * is notified — so setting this is not bookkeeping, it is opting the document
 * into change propagation. The copy below says so, because a user who thinks
 * this is a display field will not bother filling it in.
 */

interface PiDoc {
  id: number;
  brand_id: number | null;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  status: string;
}

const NONE = "__none__";

export function DocumentPiLinkCard({
  documentId,
  piDocumentId,
  canEdit,
  needsPiRereview,
}: {
  documentId: number;
  piDocumentId: number | null;
  canEdit: boolean;
  /** True when this document is currently flagged BY a PI change. */
  needsPiRereview: boolean;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<string>(
    piDocumentId != null ? String(piDocumentId) : NONE,
  );

  const piQ = useQuery({
    queryKey: ["pi-documents"],
    queryFn: () => apiFetch<PiDoc[]>("/api/admin/reference/pi-documents"),
    // Only fetched once the user actually opens the picker — the list is
    // tenant-wide and irrelevant to the read-only view.
    enabled: editing,
  });

  const options = useMemo(() => {
    const rows = piQ.data ?? [];
    return [
      { value: NONE, label: "No PI linked" },
      ...rows.map((p) => ({
        value: String(p.id),
        label: [p.brand_name ?? "Unbranded", `v${p.version}`, p.country_code ?? ""]
          .filter(Boolean)
          .join(" · "),
        keywords: [p.brand_name ?? "", p.version, p.country_code ?? ""].join(" "),
        description: p.status !== "active" ? `Status: ${p.status}` : undefined,
      })),
    ];
  }, [piQ.data]);

  const current = useMemo(
    () => (piQ.data ?? []).find((p) => p.id === piDocumentId) ?? null,
    [piQ.data, piDocumentId],
  );

  const saveMut = useMutation({
    mutationFn: (next: number | null) =>
      apiPatch<{ pi_document_id: number | null }>(
        `/api/documents/${documentId}/pi-link`,
        { pi_document_id: next },
      ),
    onSuccess: (data) => {
      toast({
        title: data.pi_document_id == null ? "PI link cleared" : "PI link updated",
        description:
          data.pi_document_id == null
            ? "This document no longer tracks a Prescribing Information document."
            : "This document will be flagged for re-review when that PI changes.",
      });
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ["document", documentId] });
      void qc.invalidateQueries({ queryKey: ["documents"] });
    },
    onError: (e: Error) => {
      toast({ title: "Could not update PI link", description: e.message, variant: "destructive" });
    },
  });

  const label = piDocumentId == null
    ? "No PI linked"
    : current
      ? [current.brand_name ?? "Unbranded", `v${current.version}`, current.country_code ?? ""]
          .filter(Boolean)
          .join(" · ")
      : `PI #${piDocumentId}`;

  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm">
      <BookOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="text-muted-foreground">Prescribing Information:</span>

      {editing ? (
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="min-w-[240px] flex-1">
            <SearchableSelect
              options={options}
              value={choice}
              onChange={setChoice}
              placeholder={piQ.isLoading ? "Loading…" : "Select a PI document…"}
              searchPlaceholder="Search by brand, version or country…"
              emptyLabel="No PI documents found."
              disabled={piQ.isLoading || saveMut.isPending}
              testId="select-pi-document"
            />
          </div>
          <Button
            size="sm"
            disabled={saveMut.isPending}
            onClick={() => saveMut.mutate(choice === NONE ? null : Number(choice))}
            data-testid="button-save-pi-link"
          >
            {saveMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={saveMut.isPending}
            onClick={() => {
              setChoice(piDocumentId != null ? String(piDocumentId) : NONE);
              setEditing(false);
            }}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <>
          <span
            className={piDocumentId == null ? "text-muted-foreground italic" : "font-medium"}
            data-testid="text-pi-link"
          >
            {label}
          </span>
          {needsPiRereview && (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">
              Label changed — re-review pending
            </span>
          )}
          {canEdit && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setEditing(true)}
              data-testid="button-edit-pi-link"
            >
              {piDocumentId == null ? "Link a PI" : "Change"}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

export default DocumentPiLinkCard;
