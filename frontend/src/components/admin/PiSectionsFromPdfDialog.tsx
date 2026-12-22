import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileText, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiPost } from "@/lib/api";

// ---------------------------------------------------------------------------
// Create PI sections from the attached PI PDF.
//
// What a reviewer must not be able to misread:
//   1. The split is RULE-BASED, not AI: the PDF is cut at its headings. Say so.
//   2. Nothing is saved until they confirm, and only what is ticked.
//   3. Sections already in this PI are never changed or replaced. Claims may be
//      linked to them, so a name that already exists is skipped and shown as such.
//   4. Names, codes and text are editable here, because a PDF is never perfectly
//      regular.
// ---------------------------------------------------------------------------

interface ProposedSection {
  section_code: string | null;
  section_name: string;
  content: string;
  page_start: number;
  page_end: number;
  char_count: number;
  warnings: string[];
  already_exists: boolean;
}
interface ProposeResponse {
  file_name: string | null;
  layout: "numbered" | "named" | "none";
  used_subsections: boolean;
  page_count: number;
  notes: string[];
  existing_section_count: number;
  sections: ProposedSection[];
}
export interface ImportedSection {
  id: number;
  section_name: string;
  section_code: string | null;
  content: string | null;
  ordinal: number;
}
interface ImportResponse {
  requested: number;
  created: ImportedSection[];
  skipped: { section_name: string; reason: "already_exists" | "duplicate_in_request" }[];
}
interface Row extends ProposedSection {
  selected: boolean;
  expanded: boolean;
}

const LAYOUT_LABEL: Record<string, string> = { numbered: "numbered headings", named: "named headings", none: "no standard headings" };

export function PiSectionsFromPdfDialog({
  open, onOpenChange, piDocId, version, onImported,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  piDocId: number;
  version: string;
  onImported: (created: ImportedSection[]) => void;
}>) {
  const { toast } = useToast();
  const [granularity, setGranularity] = useState<"auto" | "top" | "sub">("auto");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProposeResponse | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  // Read the PDF whenever the dialog opens or the sub-section choice changes.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true); setError(null);
    apiPost<ProposeResponse>(`/api/admin/reference/pi-documents/${piDocId}/sections/propose`, { granularity })
      .then((r) => {
        if (cancelled) return;
        setResult(r);
        // Clean, new rows start ticked: the headings are structural, and the
        // confirmation below states the count. Anything with a warning, or that
        // already exists, starts unticked.
        setRows(r.sections.map((s) => ({ ...s, selected: !s.already_exists && s.warnings.length === 0, expanded: false })));
      })
      .catch((e: Error) => { if (!cancelled) { setResult(null); setRows([]); setError(e.message || "The PDF could not be read."); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, piDocId, granularity]);

  useEffect(() => { if (!open) { setResult(null); setRows([]); setGranularity("auto"); setError(null); } }, [open]);

  const patch = (i: number, p: Partial<Row>) => setRows((prev) => prev.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const selected = useMemo(() => rows.filter((r) => r.selected && !r.already_exists), [rows]);
  const blank = selected.filter((r) => !r.section_name.trim()).length;
  const emptyText = selected.filter((r) => r.content.trim().length < 40).length;
  const subOn = granularity === "sub" || (granularity === "auto" && !!result?.used_subsections);

  async function save() {
    setSaving(true);
    try {
      const r = await apiPost<ImportResponse>(`/api/admin/reference/pi-documents/${piDocId}/sections/import`, {
        confirm_count: selected.length,
        sections: selected.map((s) => ({ section_name: s.section_name.trim(), section_code: s.section_code?.trim() || null, content: s.content })),
      });
      onImported(r.created);
      const skipped = r.skipped.length;
      toast({
        title: `${r.created.length} section${r.created.length === 1 ? "" : "s"} added`,
        description: skipped > 0 ? `${skipped} skipped because the name already exists in this PI.` : "Existing sections were not changed.",
      });
      onOpenChange(false);
    } catch (e) {
      toast({ title: "Could not add sections", description: (e as Error).message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[90vh] overflow-y-auto" data-testid="dialog-pi-sections-from-pdf">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileText className="h-5 w-5" /> Create sections from the PDF</DialogTitle>
          <DialogDescription>
            The PDF is cut at its headings, for example “1 INDICATIONS AND USAGE”. This is rule-based, not AI.
            Check each section, fix any name or text, then add them. Sections already in this PI are never changed.
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground" data-testid="pi-split-loading">
            <Loader2 className="h-4 w-4 animate-spin" /> Reading the PDF…
          </div>
        )}

        {!loading && error && (
          <div className="text-sm text-destructive border border-destructive/30 rounded-md p-3" data-testid="pi-split-error">{error}</div>
        )}

        {!loading && result && (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
              <span data-testid="pi-split-summary">
                {rows.length} section{rows.length === 1 ? "" : "s"} found · {result.page_count} pages · {LAYOUT_LABEL[result.layout]}
                {result.file_name ? ` · ${result.file_name}` : ""}
              </span>
              <label className="flex items-center gap-2 cursor-pointer">
                <Checkbox
                  checked={subOn}
                  onCheckedChange={(v) => setGranularity(v ? "sub" : "top")}
                  data-testid="pi-split-subsections"
                />
                Use sub-sections (4.1, 4.2 …) as separate sections
              </label>
            </div>

            {result.notes.length > 0 && (
              <div className="rounded-md border border-amber-300/60 bg-amber-50 text-amber-900 text-xs p-3 space-y-1" data-testid="pi-split-notes">
                {result.notes.map((n) => (<div key={n} className="flex gap-2"><AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />{n}</div>))}
              </div>
            )}

            {rows.length === 0 ? (
              <p className="text-sm text-muted-foreground border border-dashed rounded-md p-4 text-center" data-testid="pi-split-empty">
                No sections could be created from this PDF. You can still add sections by hand.
              </p>
            ) : (
              <>
                <div className="flex items-center gap-2 text-xs">
                  <Button type="button" size="sm" variant="outline" className="h-7"
                    onClick={() => setRows((p) => p.map((r) => ({ ...r, selected: !r.already_exists })))}>Select all</Button>
                  <Button type="button" size="sm" variant="ghost" className="h-7"
                    onClick={() => setRows((p) => p.map((r) => ({ ...r, selected: false })))}>Clear</Button>
                  <span className="text-muted-foreground">{selected.length} selected</span>
                </div>

                <div className="space-y-2" data-testid="pi-split-list">
                  {rows.map((r, i) => (
                    <div key={`${r.section_code ?? "n"}-${i}`} className={`border rounded-md p-3 space-y-2 ${r.already_exists ? "opacity-60" : ""}`} data-testid={`pi-split-row-${i}`}>
                      <div className="flex items-center gap-2">
                        <Checkbox
                          checked={r.selected && !r.already_exists}
                          disabled={r.already_exists}
                          onCheckedChange={(v) => patch(i, { selected: !!v })}
                          data-testid={`pi-split-select-${i}`}
                        />
                        <Input className="h-8 w-16 text-sm" placeholder="Code" value={r.section_code ?? ""}
                          onChange={(e) => patch(i, { section_code: e.target.value })} disabled={r.already_exists} />
                        <Input className="h-8 text-sm flex-1" placeholder="Section name" value={r.section_name}
                          onChange={(e) => patch(i, { section_name: e.target.value })} disabled={r.already_exists} />
                        <Badge variant="outline" className="shrink-0 text-[10px]">
                          {r.page_start === r.page_end ? `p.${r.page_start}` : `p.${r.page_start}–${r.page_end}`}
                        </Badge>
                        <span className="text-[11px] text-muted-foreground w-16 text-right shrink-0">{r.char_count.toLocaleString("en-US")} ch</span>
                      </div>
                      {r.already_exists && (
                        <div className="text-xs text-muted-foreground" data-testid={`pi-split-exists-${i}`}>Already in this PI. It will not be changed.</div>
                      )}
                      {r.warnings.map((w) => (
                        <div key={w} className="text-xs text-amber-700 flex gap-1.5"><AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />{w}</div>
                      ))}
                      {!r.already_exists && (
                        r.expanded ? (
                          <>
                            <Textarea className="text-sm min-h-[140px] resize-y" value={r.content} onChange={(e) => patch(i, { content: e.target.value })} />
                            <button type="button" className="text-xs text-primary hover:underline" onClick={() => patch(i, { expanded: false })}>Hide text</button>
                          </>
                        ) : (
                          <div className="text-xs text-muted-foreground">
                            <span className="line-clamp-2">{r.content || "(no text)"}</span>
                            <button type="button" className="text-primary hover:underline mt-1" onClick={() => patch(i, { expanded: true })}>Show and edit text</button>
                          </div>
                        )
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} data-testid="btn-pi-split-close">Close</Button>
              <Button
                type="button"
                disabled={selected.length === 0 || blank > 0 || saving}
                onClick={() => setConfirmOpen(true)}
                data-testid="btn-pi-split-add"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : `Add ${selected.length} section${selected.length === 1 ? "" : "s"}`}
              </Button>
            </div>
            {blank > 0 && <p className="text-xs text-destructive text-right">Give every ticked section a name.</p>}
          </>
        )}

        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          variant="default"
          title={`Add ${selected.length} section${selected.length === 1 ? "" : "s"} to PI v${version}?`}
          description={
            "They are added after the existing sections. Existing sections and their claim links are not changed." +
            (emptyText > 0 ? ` ${emptyText} ${emptyText === 1 ? "has" : "have"} little or no text.` : "")
          }
          confirmLabel={`Add ${selected.length}`}
          onConfirm={() => { void save(); }}
        />
      </DialogContent>
    </Dialog>
  );
}

export default PiSectionsFromPdfDialog;
