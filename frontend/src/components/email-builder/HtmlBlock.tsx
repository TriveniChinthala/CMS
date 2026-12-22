/**
 * Pasted HTML in the email builder (plan Phase 5).
 *
 *  - HtmlImportDialog: paste, see what the server's cleaning removed (a report and a preview) BEFORE anything is
 *    stored, then import — the outside pictures are copied into the asset library as drafts.
 *  - HtmlBlockView: the Custom HTML block on the canvas, in a sandbox without scripts.
 *  - HtmlBlockInspector: change the words, links and pictures of the pasted email without touching its structure;
 *    the code view (and changing the HTML at all) needs the import permission.
 *
 * Pasted markup is never put into this page: it is shown only inside sandboxed frames, and edited as text through
 * DOMParser documents (inert: nothing loads or runs). The server cleans it again on every save.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Code2, FileInput, Image as ImageIcon, Loader2, Trash2 } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import type { EmailBlock, EmailFont } from "./design-types";

export interface HtmlImportAccess {
  enabled: boolean;
  allowed: boolean;
}

/** May the signed-in user paste HTML here? (Switched on for the tenant, and the permission.) */
export function useHtmlImportAccess() {
  return useQuery({
    queryKey: ["email-html-import-access"],
    queryFn: () => apiFetch<HtmlImportAccess>("/api/admin/email-layouts/html-import"),
    staleTime: 60_000,
  });
}

interface ImportReport {
  removed: Array<{ what: string; count: number }>;
  outsideImages: Array<{ marker: string; url: string }>;
  warnings: string[];
}
interface ImportResult {
  block: { html: string; css: string };
  design: { rows: unknown[] } | null;
  /** The pasted email's colours and font (a whole-email import applies them to the layout). */
  look?: Partial<{ primary: string; onPrimary: string; ink: string; background: string; font: EmailFont }>;
  report: ImportReport;
  images: Array<{ marker: string; url: string; assetId: number | null; error: string | null }>;
}

const PLACEHOLDER_CSS =
  "img:not([src]){outline:2px dashed #f59e0b;outline-offset:-2px;min-width:120px;min-height:60px;background:#fffbeb}";

/** The block as a small document for a sandboxed frame (relative /api/... pictures resolve against this page). */
function frameDoc(html: string, css: string | undefined): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:Arial,sans-serif}${PLACEHOLDER_CSS}</style>${css ? `<style>${css}</style>` : ""}</head><body>${html}</body></html>`;
}

/** The Custom HTML block on the canvas: its real look, no scripts, grown to its height. */
export function HtmlBlockView({ b }: { b: EmailBlock }) {
  const ref = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(120);
  const doc = useMemo(() => frameDoc(b.html ?? "", b.css), [b.html, b.css]);
  if (!(b.html ?? "").trim()) {
    return (
      <div className="h-20 rounded border-2 border-dashed flex items-center justify-center gap-2 text-sm text-muted-foreground">
        <Code2 className="h-4 w-4" /> Custom HTML — paste it in the panel on the right
      </div>
    );
  }
  return (
    <iframe
      ref={ref}
      title="Custom HTML"
      // allow-same-origin WITHOUT allow-scripts: nothing in it can run; the parent may read its height.
      sandbox="allow-same-origin"
      srcDoc={doc}
      className="pointer-events-none block w-full rounded border-0 bg-white"
      style={{ height }}
      onLoad={() => {
        const d = ref.current?.contentDocument;
        if (d) setHeight(Math.min(4000, Math.max(40, d.documentElement.scrollHeight)));
      }}
    />
  );
}

/** Paste -> report and preview (nothing stored) -> import (pictures copied into the library as drafts). */
export function HtmlImportDialog({
  open, whole, onClose, onImported,
}: {
  open: boolean;
  /** A whole email (replaces the design) or a fragment for one Custom HTML block. */
  whole: boolean;
  onClose: () => void;
  onImported: (result: ImportResult) => void;
}) {
  const [html, setHtml] = useState("");
  const [checked, setChecked] = useState<null | { report: ImportReport; preview: string; bytes: number }>(null);
  const [busy, setBusy] = useState<"check" | "import" | null>(null);
  const [done, setDone] = useState<ImportResult | null>(null);
  useEffect(() => {
    if (open) { setHtml(""); setChecked(null); setDone(null); setBusy(null); }
  }, [open]);

  const check = async () => {
    setBusy("check");
    try {
      setChecked(await apiPost<{ report: ImportReport; preview: string; bytes: number }>("/api/admin/email-layouts/import-html", { html, whole, apply: false }));
    } catch (err) {
      toast({ title: "Could not read the HTML", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };
  const runImport = async () => {
    setBusy("import");
    try {
      const res = await apiPost<ImportResult>("/api/admin/email-layouts/import-html", { html, whole, apply: true });
      setDone(res);
      onImported(res);
    } catch (err) {
      toast({ title: "Import failed", description: (err as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !busy) onClose(); }}>
      <DialogContent className="max-w-4xl" data-testid="dialog-html-import">
        <DialogHeader>
          <DialogTitle>{whole ? "Paste a whole email" : "Paste HTML into this block"}</DialogTitle>
          <DialogDescription>
            {whole
              ? "The email keeps its design. Its words, links and pictures stay editable; the place for attached documents is added after it (Mandatory information and Footer are optional blocks you can drag in)."
              : "The HTML keeps its design inside this block. Its words, links and pictures stay editable."}
            {" "}Anything unsafe is removed and you see what before it is imported.
          </DialogDescription>
        </DialogHeader>

        {!checked && !done && (
          <Textarea
            value={html}
            onChange={(e) => setHtml(e.target.value)}
            placeholder="Paste the email's HTML here (everything from <!DOCTYPE html> to </html>, or a part of it)…"
            className="h-72 font-mono text-xs"
            data-testid="input-paste-html"
          />
        )}

        {checked && !done && (
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2 text-sm">
              <h4 className="font-semibold">What the cleaning did</h4>
              {checked.report.removed.length === 0 ? (
                <p className="flex items-center gap-1.5 text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Nothing unsafe was found.</p>
              ) : (
                <ul className="list-disc pl-5 text-xs space-y-0.5" data-testid="import-report-removed">
                  {checked.report.removed.map((r) => <li key={r.what}>Removed {r.count} {r.what}</li>)}
                </ul>
              )}
              {checked.report.outsideImages.length > 0 && (
                <p className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                  {checked.report.outsideImages.length} picture{checked.report.outsideImages.length === 1 ? " is" : "s are"} not from the asset library.
                  Importing copies {checked.report.outsideImages.length === 1 ? "it" : "them"} into the library as draft assets: approve and publish
                  each for email, then choose it for its place. Until then the email cannot be published.
                </p>
              )}
              {checked.report.warnings.map((w, i) => (
                <p key={i} className="flex items-start gap-1.5 text-xs text-amber-800"><AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" /> {w}</p>
              ))}
              <p className="text-[11px] text-muted-foreground">Cleaned size: {Math.round(checked.bytes / 1024)} KB.</p>
            </div>
            <div>
              <h4 className="mb-1 text-sm font-semibold">Preview after cleaning</h4>
              <iframe title="Cleaned preview" sandbox="" srcDoc={checked.preview} className="h-80 w-full rounded border bg-white" />
            </div>
          </div>
        )}

        {done && (
          <div className="space-y-2 text-sm" data-testid="import-done">
            <p className="flex items-center gap-1.5 text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Imported.</p>
            {done.images.length > 0 && (
              <ul className="space-y-1 text-xs">
                {done.images.map((i) => (
                  <li key={i.marker} className={i.assetId ? "" : "text-red-700"}>
                    {i.assetId
                      ? <>Picture {i.marker}: copied into the asset library as draft asset #{i.assetId} — approve it, publish it for email, then choose it in the block.</>
                      : <>Picture {i.marker} ({i.url}) could not be copied: {i.error}. Choose a library picture for it.</>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <DialogFooter>
          {!done && checked && (
            <Button variant="ghost" onClick={() => setChecked(null)} disabled={!!busy}>Back to the HTML</Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={!!busy}>{done ? "Close" : "Cancel"}</Button>
          {!checked && !done && (
            <Button onClick={check} disabled={!html.trim() || !!busy} data-testid="button-check-html">
              {busy === "check" && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />} Check it
            </Button>
          )}
          {checked && !done && (
            <Button onClick={runImport} disabled={!!busy} data-testid="button-import-html">
              {busy === "import" && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
              <FileInput className="h-4 w-4 mr-1.5" /> {whole ? "Import (replaces the design)" : "Import"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Editing the pasted email's content without touching its structure
// ---------------------------------------------------------------------------

/** Parse into an inert document (nothing loads or runs), change it, serialise it back. */
function editHtml(html: string, fn: (body: HTMLElement) => void): string {
  const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${html}</body></html>`, "text/html");
  fn(doc.body);
  return doc.body.innerHTML;
}

interface Area { marker: string; tag: string; text: string; formatted: boolean; inner: string }
interface Picture { marker: string; src: string | null; alt: string; assetId: string | null }
interface LinkRow { index: number; text: string; href: string }

function readContent(html: string): { areas: Area[]; pictures: Picture[]; links: LinkRow[] } {
  const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${html}</body></html>`, "text/html");
  const areas: Area[] = [...doc.body.querySelectorAll<HTMLElement>("[data-cms-edit]")].map((el) => ({
    marker: el.getAttribute("data-cms-edit") ?? "",
    tag: el.tagName.toLowerCase(),
    text: el.innerText ?? el.textContent ?? "",
    // Inline formatting (bold, links, colours) means plain-text editing would lose it.
    formatted: [...el.children].some((c) => c.tagName !== "BR"),
    inner: el.innerHTML,
  }));
  const pictures: Picture[] = [...doc.body.querySelectorAll("img")].map((img) => ({
    marker: img.getAttribute("data-cms-img") ?? "",
    src: img.getAttribute("src"),
    alt: img.getAttribute("alt") ?? "",
    assetId: img.getAttribute("data-cms-asset"),
  }));
  const links: LinkRow[] = [...doc.body.querySelectorAll("a[href]")].map((a, index) => ({
    index, text: (a.textContent ?? "").trim().slice(0, 60), href: a.getAttribute("href") ?? "",
  }));
  return { areas, pictures, links };
}

const escapeText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Put a library picture in a pasted email's picture place. */
export function setHtmlPicture(html: string, marker: string, path: string, alt: string): string {
  return editHtml(html, (body) => {
    const img = body.querySelector(`img[data-cms-img="${CSS.escape(marker)}"]`);
    if (!img) return;
    img.setAttribute("src", path);
    if (!img.getAttribute("alt")) img.setAttribute("alt", alt);
    img.removeAttribute("data-cms-asset");
  });
}

export function HtmlBlockInspector({
  b, access, contentLocked, onChange, onPickPicture, onDelete, onPaste,
}: {
  b: EmailBlock;
  access: HtmlImportAccess | undefined;
  contentLocked: boolean;
  onChange: (fn: (b: EmailBlock) => void) => void;
  onPickPicture: (marker: string) => void;
  onDelete: () => void;
  onPaste: () => void;
}) {
  // Changing the HTML at all (words included) is checked on save: the switch and the permission.
  const canEdit = !!access?.enabled && !!access?.allowed && !contentLocked;
  const { areas, pictures, links } = useMemo(() => readContent(b.html ?? ""), [b.html]);
  const [code, setCode] = useState<null | { html: string; css: string }>(null);
  const setHtml = (next: string) => onChange((x) => { x.html = next; });

  return (
    <div className="space-y-3 rounded-md border p-2.5" data-testid="html-block-inspector">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold">Custom HTML</span>
        <Button size="icon" variant="ghost" className="h-6 w-6 text-red-600" onClick={onDelete} aria-label="Delete block">
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      {contentLocked && <p className="text-[10px] text-amber-700">The content of this block is locked.</p>}
      {!contentLocked && access && !access.enabled && (
        <p className="text-[10px] text-amber-700">Pasted HTML is switched off for this organisation: this block can be kept or removed, not changed.</p>
      )}
      {!contentLocked && access?.enabled && !access.allowed && (
        <p className="text-[10px] text-amber-700">Changing pasted HTML needs the “Paste and edit email HTML” permission.</p>
      )}
      {canEdit && (
        <Button size="sm" variant="outline" className="h-7 w-full text-xs" onClick={onPaste} data-testid="button-paste-into-block">
          <FileInput className="h-3.5 w-3.5 mr-1" /> {(b.html ?? "").trim() ? "Replace with pasted HTML…" : "Paste HTML…"}
        </Button>
      )}

      {pictures.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold uppercase text-muted-foreground">Pictures</div>
          {pictures.map((p) => (
            <div key={p.marker} className="space-y-1 rounded border p-1.5">
              <div className="flex items-center gap-1.5">
                {p.src
                  ? <img src={p.src} alt="" className="h-8 w-12 object-contain border rounded" />
                  : <span className="flex h-8 w-12 items-center justify-center rounded border border-dashed border-amber-400 bg-amber-50"><ImageIcon className="h-3.5 w-3.5 text-amber-600" /></span>}
                <Button size="sm" variant="outline" className="h-6 text-[10px]" disabled={!canEdit} onClick={() => onPickPicture(p.marker)}>
                  {p.src ? "Change" : "Choose from library"}
                </Button>
              </div>
              {!p.src && (
                <p className="text-[10px] text-amber-800">
                  {p.assetId
                    ? `Copied into the library as draft asset #${p.assetId}: approve and publish it for email, then choose it here.`
                    : "Not from the asset library: choose one."}
                </p>
              )}
              <Input
                className="h-7 text-xs" placeholder="Alternative text" value={p.alt} disabled={!canEdit}
                onChange={(e) => setHtml(editHtml(b.html ?? "", (body) => {
                  body.querySelector(`img[data-cms-img="${CSS.escape(p.marker)}"]`)?.setAttribute("alt", e.target.value);
                }))}
              />
            </div>
          ))}
        </div>
      )}

      {links.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold uppercase text-muted-foreground">Links</div>
          {links.map((l) => (
            <div key={l.index}>
              <Label className="text-[10px] text-muted-foreground">{l.text || "(no text)"}</Label>
              <Input
                className="h-7 text-xs" value={l.href} disabled={!canEdit}
                onChange={(e) => setHtml(editHtml(b.html ?? "", (body) => {
                  body.querySelectorAll("a[href]")[l.index]?.setAttribute("href", e.target.value);
                }))}
              />
            </div>
          ))}
          <p className="text-[10px] text-muted-foreground">https, mailto: or tel: only; anything else is removed on save.</p>
        </div>
      )}

      {areas.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold uppercase text-muted-foreground">Text</div>
          {areas.map((a) => (
            <div key={a.marker}>
              <Label className="text-[10px] text-muted-foreground">
                {a.tag.toUpperCase()}{a.formatted ? " — has formatting (tags shown)" : ""}
              </Label>
              <Textarea
                className={`min-h-[52px] text-xs ${a.formatted ? "font-mono" : ""}`}
                value={a.formatted ? a.inner : a.text}
                disabled={!canEdit}
                onChange={(e) => setHtml(editHtml(b.html ?? "", (body) => {
                  const el = body.querySelector<HTMLElement>(`[data-cms-edit="${CSS.escape(a.marker)}"]`);
                  if (!el) return;
                  // Plain text keeps line breaks as <br>; formatted areas are edited as their markup.
                  el.innerHTML = a.formatted ? e.target.value : escapeText(e.target.value).replace(/\n/g, "<br>");
                }))}
              />
            </div>
          ))}
        </div>
      )}

      {canEdit && (
        <div className="space-y-1.5">
          {!code ? (
            <Button size="sm" variant="ghost" className="h-7 w-full text-xs" onClick={() => setCode({ html: b.html ?? "", css: b.css ?? "" })} data-testid="button-html-code">
              <Code2 className="h-3.5 w-3.5 mr-1" /> Edit the code
            </Button>
          ) : (
            <>
              <Label className="text-[10px]">HTML</Label>
              <Textarea className="min-h-[160px] font-mono text-[11px]" value={code.html} onChange={(e) => setCode({ ...code, html: e.target.value })} />
              <Label className="text-[10px]">Styles (mobile rules)</Label>
              <Textarea className="min-h-[70px] font-mono text-[11px]" value={code.css} onChange={(e) => setCode({ ...code, css: e.target.value })} />
              <div className="flex gap-1.5">
                <Button size="sm" className="h-7 flex-1 text-xs" onClick={() => { onChange((x) => { x.html = code.html; x.css = code.css; }); setCode(null); }}>
                  Apply
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setCode(null)}>Cancel</Button>
              </div>
              <p className="text-[10px] text-muted-foreground">The server cleans the code again when it saves: anything unsafe is removed.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
