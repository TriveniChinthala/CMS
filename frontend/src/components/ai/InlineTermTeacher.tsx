import { useCallback, useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Ban, Check, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiPost } from "@/lib/api";
import { guessCategory, type TermSeverity, type TermType } from "@/components/ai/terminology";

// ---------------------------------------------------------------------------
// AI Feature 1 — inline "teach the AI" on the document detail page.
//
// Select text anywhere inside the wrapped region, and a small floating bar
// offers "Mark as Prohibited" / "Mark as Allowed". Either opens a mini-form
// pre-filled with the selected text, a guessed category, and the document's own
// brand/country as the default scope — the values a reviewer would otherwise
// have to re-enter on the Admin → Terminology screen.
//
// SCOPE LIMIT, deliberate: this listens to real DOM text selection, so it works
// over the rendered document metadata, field values and claim text. It does NOT
// work over a PDF asset preview — those viewers are rendered with
// `renderTextLayer={false}` (see components/documents/AssetsTab.tsx), so there
// is no selectable text there to capture. Turning the text layer on is a change
// to the annotation/pan interaction model and is out of scope here; a reviewer
// who spots a bad term in a PDF adds it from the Terminology screen instead.
// ---------------------------------------------------------------------------

interface Props {
  /** The document being read, used to pre-fill the rule's default scope. */
  brandId: number | null;
  countryCode: string | null;
  children: React.ReactNode;
}

const MAX_TERM_LENGTH = 200;

interface Draft {
  term: string;
  termType: TermType;
  category: string;
  severity: TermSeverity;
  alternative: string;
  reason: string;
}

export default function InlineTermTeacher({ brandId, countryCode, children }: Props) {
  const qc = useQueryClient();
  const [anchor, setAnchor] = useState<{ x: number; y: number; text: string } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [scopeToDocument, setScopeToDocument] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const onMouseUp = useCallback(() => {
    // Defer so the browser has committed the selection.
    window.setTimeout(() => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || sel.isCollapsed || !text || text.length > MAX_TERM_LENGTH) {
        setAnchor(null);
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) { setAnchor(null); return; }
      setAnchor({ x: rect.left + rect.width / 2, y: rect.top, text });
    }, 0);
  }, []);

  useEffect(() => {
    if (!anchor || draft) return;
    const dismiss = () => setAnchor(null);
    window.addEventListener("scroll", dismiss, true);
    return () => window.removeEventListener("scroll", dismiss, true);
  }, [anchor, draft]);

  const openDraft = (termType: TermType) => {
    if (!anchor) return;
    setDraft({
      term: anchor.text,
      termType,
      category: termType === "allowed" ? "medical" : guessCategory(anchor.text),
      severity: termType === "allowed" ? "info" : "error",
      alternative: "",
      reason: "",
    });
    setError(null);
    setSaved(false);
    setAnchor(null);
    window.getSelection()?.removeAllRanges();
  };

  const saveMut = useMutation({
    mutationFn: () => {
      if (!draft) throw new Error("nothing to save");
      return apiPost("/api/terminology-rules", {
        term: draft.term,
        term_type: draft.termType,
        preferred_alternative: draft.alternative.trim() || null,
        category: draft.category,
        reason: draft.reason.trim() || null,
        severity: draft.severity,
        scope_brand_id: scopeToDocument ? brandId : null,
        scope_country_code: scopeToDocument ? countryCode : null,
      });
    },
    onSuccess: () => {
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["terminology-rules"] });
      window.setTimeout(() => setDraft(null), 900);
    },
    onError: (e: Error) => setError(
      e.message === "term_exists"
        ? "A rule for this term already exists in this scope."
        : e.message,
    ),
  });

  return (
    <div onMouseUp={onMouseUp} className="relative">
      {children}

      {anchor && !draft && (
        <div
          className="fixed z-50 -translate-x-1/2 -translate-y-full mb-1 flex items-center gap-1 rounded-md border border-border bg-popover px-1 py-1 shadow-md"
          style={{ left: anchor.x, top: anchor.y - 6 }}
          data-testid="inline-term-teacher-bar"
        >
          <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => openDraft("prohibited")}>
            <Ban className="h-3.5 w-3.5 text-destructive" /> Mark as Prohibited
          </Button>
          <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={() => openDraft("allowed")}>
            <Check className="h-3.5 w-3.5 text-emerald-600" /> Mark as Allowed
          </Button>
        </div>
      )}

      {draft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseUp={(e) => e.stopPropagation()}>
          <div className="w-full max-w-md rounded-lg border border-border bg-card p-4 shadow-lg">
            <div className="flex items-start justify-between mb-3">
              <div>
                <h3 className="text-sm font-semibold">
                  {draft.termType === "allowed" ? "Mark as an allowed term" : "Mark as a prohibited term"}
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {draft.termType === "allowed"
                    ? "Allowed terms are never flagged, and the spelling check is told they are correct."
                    : "Prohibited terms are flagged on every future AI Pre-Review scan."}
                </p>
              </div>
              <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => setDraft(null)}>
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium">Term</label>
                <Input className="mt-1" value={draft.term} onChange={(e) => setDraft({ ...draft, term: e.target.value })} />
              </div>

              {draft.termType !== "allowed" && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs font-medium">Category</label>
                      <Select value={draft.category} onValueChange={(v) => setDraft({ ...draft, category: v })}>
                        <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {["promotional", "safety", "claim", "medical", "competitor"].map((c) => (
                            <SelectItem key={c} value={c}>{c}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <label className="text-xs font-medium">Severity</label>
                      <Select value={draft.severity} onValueChange={(v) => setDraft({ ...draft, severity: v as TermSeverity })}>
                        <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="error">Error</SelectItem>
                          <SelectItem value="warning">Warning</SelectItem>
                          <SelectItem value="info">Info</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-medium">Use instead (optional)</label>
                    <Input className="mt-1" value={draft.alternative}
                      onChange={(e) => setDraft({ ...draft, alternative: e.target.value })}
                      placeholder="e.g. well-tolerated" />
                  </div>
                  <div>
                    <label className="text-xs font-medium">Why (shown to reviewers)</label>
                    <Textarea className="mt-1" rows={2} value={draft.reason}
                      onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
                  </div>
                </>
              )}

              <label className="flex items-start gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox" className="mt-0.5" checked={scopeToDocument}
                  onChange={(e) => setScopeToDocument(e.target.checked)}
                />
                <span>
                  Apply only to this document&apos;s brand{countryCode ? ` and country (${countryCode})` : ""}.
                  Uncheck to apply across the whole tenant.
                </span>
              </label>

              {error && <p className="text-xs text-destructive">{error}</p>}
              {saved && <p className="text-xs text-emerald-600">Saved. Future scans will use this rule.</p>}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <Button size="sm" variant="outline" onClick={() => setDraft(null)}>Cancel</Button>
              <Button size="sm" disabled={!draft.term.trim() || saveMut.isPending || saved} onClick={() => saveMut.mutate()}>
                {saveMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save term"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
