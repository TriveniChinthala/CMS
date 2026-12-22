import { memo, useCallback, type RefObject } from "react";
import {
  AlignCenter, AlignLeft, AlignRight, Baseline, Bold, Heading2, Highlighter, Italic, List, RemoveFormatting, Strikethrough, Type, Underline,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";

interface Props {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** The colours to offer: the chosen brand's, or neutral ones for the plain email. */
  colors: { text: string[]; highlight: string[] };
  sizes: readonly number[];
  /** The email has a brand look: only then does styling reach the doctor (the plain layout sends text). */
  branded: boolean;
}

type Edit = (sel: string, ctx: { before: string; after: string }) => { text: string; select?: "all" | "inside"; from?: number; to?: number } | null;

/**
 * Put new text where the selection was, as the browser's own typing would, so Ctrl+Z still undoes it and the
 * field's onChange runs. Falls back to setRangeText + an input event where execCommand is unavailable.
 */
function replaceRange(el: HTMLTextAreaElement, start: number, end: number, text: string) {
  el.focus();
  el.setSelectionRange(start, end);
  const done = typeof document.execCommand === "function" && document.execCommand("insertText", false, text);
  if (!done) {
    el.setRangeText(text, start, end, "end");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

const OPEN_SPAN = /^<span style="([^"]*)">([\s\S]*)<\/span>$/;

function mergeStyle(existing: string, prop: string, value: string | null): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";")) {
    const i = part.indexOf(":");
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  if (value === null) map.delete(prop);
  else map.set(prop, value);
  return [...map].map(([k, v]) => `${k}:${v}`).join(";");
}

/**
 * Select text in the body and style it: bold, italic, underline, strike-through, colour, highlight, size, alignment,
 * heading, bullet list. It writes HTML around the selection, the same HTML the body already holds, so the text
 * designer needs no second format. Colours come from the brand's palette and fonts stay the brand's.
 */
export const TextToolbar = memo(function TextToolbar({ textareaRef, colors, sizes, branded }: Props) {
  const run = useCallback(
    (edit: Edit) => {
      const el = textareaRef.current;
      if (!el) return;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? start;
      const value = el.value;
      const out = edit(value.slice(start, end), { before: value.slice(0, start), after: value.slice(end) });
      if (!out) return;
      const from = out.from ?? start;
      const to = out.to ?? end;
      replaceRange(el, from, to, out.text);
      const base = from;
      if (out.select === "inside") {
        const pos = base + (out.text.indexOf("></") + 1 || out.text.length);
        el.setSelectionRange(pos, pos);
      } else {
        el.setSelectionRange(base, base + out.text.length);
      }
    },
    [textareaRef],
  );

  /** <tag>…</tag> around the selection, or removed when the selection already is. */
  const toggleTag = (tag: string) =>
    run((sel, { before, after }) => {
      const open = `<${tag}>`;
      const close = `</${tag}>`;
      if (sel.startsWith(open) && sel.endsWith(close) && sel.length >= open.length + close.length) return { text: sel.slice(open.length, sel.length - close.length) };
      if (before.endsWith(open) && after.startsWith(close)) {
        const el = textareaRef.current!;
        const s = (el.selectionStart ?? 0) - open.length;
        return { text: sel, from: s, to: s + open.length + sel.length + close.length };
      }
      return { text: `${open}${sel}${close}`, select: sel ? undefined : "inside" };
    });

  /** A <span style="prop:value"> around the selection, merged with a span it already is. */
  const setSpan = (prop: string, value: string | null) =>
    run((sel) => {
      const m = OPEN_SPAN.exec(sel);
      if (m) {
        const style = mergeStyle(m[1], prop, value);
        return { text: style ? `<span style="${style}">${m[2]}</span>` : m[2] };
      }
      if (value === null) return null;
      return { text: `<span style="${prop}:${value}">${sel}</span>`, select: sel ? undefined : "inside" };
    });

  const align = (where: "left" | "center" | "right") =>
    run((sel) => {
      const m = /^<div style="text-align:(left|center|right)">([\s\S]*)<\/div>$/.exec(sel);
      const inner = m ? m[2] : sel;
      return where === "left" && m ? { text: inner } : { text: `<div style="text-align:${where}">${inner}</div>` };
    });

  const heading = () =>
    run((sel) => {
      const m = /^<h2>([\s\S]*)<\/h2>$/.exec(sel);
      return m ? { text: m[1] } : { text: `<h2>${sel || "Heading"}</h2>` };
    });

  const bullets = () =>
    run((sel) => {
      const lines = (sel || "Point").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return { text: `<ul>\n${lines.map((l) => `  <li>${l}</li>`).join("\n")}\n</ul>\n` };
    });

  const clear = () => run((sel) => (sel ? { text: sel.replace(/<\/?(strong|b|em|i|u|s|span)\b[^>]*>/gi, "") } : null));

  const keep = (e: React.MouseEvent) => e.preventDefault(); // a click must not take the selection away from the text
  const btn = "h-8 w-8";
  const Tool = ({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) => (
    <Button type="button" variant="ghost" size="icon" className={btn} title={label} aria-label={label} onMouseDown={keep} onClick={onClick}>{children}</Button>
  );
  const Swatches = ({ list, onPick, label }: { list: string[]; onPick: (hex: string | null) => void; label: string }) => (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5 max-w-[180px]">
        {list.map((hex) => (
          <button
            key={hex} type="button" title={hex} aria-label={`${label} ${hex}`} onMouseDown={keep} onClick={() => onPick(hex)}
            className="h-6 w-6 rounded-full border border-black/15 shadow-sm hover:scale-110 transition-transform" style={{ background: hex }}
          />
        ))}
      </div>
      <button type="button" onMouseDown={keep} onClick={() => onPick(null)} className="text-[11px] text-muted-foreground hover:underline">Remove {label.toLowerCase()}</button>
    </div>
  );

  return (
    <div className="space-y-1" data-testid="text-toolbar">
      <div className="flex flex-wrap items-center gap-0.5 rounded-md border bg-muted/30 px-1 py-0.5" role="toolbar" aria-label="Text style">
        <Tool label="Bold" onClick={() => toggleTag("strong")}><Bold className="h-4 w-4" /></Tool>
        <Tool label="Italic" onClick={() => toggleTag("em")}><Italic className="h-4 w-4" /></Tool>
        <Tool label="Underline" onClick={() => toggleTag("u")}><Underline className="h-4 w-4" /></Tool>
        <Tool label="Strike-through" onClick={() => toggleTag("s")}><Strikethrough className="h-4 w-4" /></Tool>
        <Separator orientation="vertical" className="mx-1 h-5" />
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="icon" className={btn} title="Text colour" aria-label="Text colour" onMouseDown={keep}><Baseline className="h-4 w-4" /></Button>
          </PopoverTrigger>
          <PopoverContent className="w-auto p-3" onOpenAutoFocus={(e) => e.preventDefault()} align="start">
            <Swatches list={colors.text} label="Colour" onPick={(hex) => setSpan("color", hex)} />
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="icon" className={btn} title="Highlight" aria-label="Highlight" onMouseDown={keep}><Highlighter className="h-4 w-4" /></Button>
          </PopoverTrigger>
          <PopoverContent className="w-auto p-3" onOpenAutoFocus={(e) => e.preventDefault()} align="start">
            <Swatches list={colors.highlight} label="Highlight" onPick={(hex) => setSpan("background-color", hex)} />
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="icon" className={btn} title="Text size" aria-label="Text size" onMouseDown={keep}><Type className="h-4 w-4" /></Button>
          </PopoverTrigger>
          <PopoverContent className="w-32 p-1" onOpenAutoFocus={(e) => e.preventDefault()} align="start">
            {sizes.map((px) => (
              <button key={px} type="button" onMouseDown={keep} onClick={() => setSpan("font-size", `${px}px`)} className="block w-full rounded px-2 py-1 text-left hover:bg-muted" style={{ fontSize: Math.min(px, 22) }}>
                {px}px
              </button>
            ))}
            <button type="button" onMouseDown={keep} onClick={() => setSpan("font-size", null)} className="block w-full rounded px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted">Normal size</button>
          </PopoverContent>
        </Popover>
        <Separator orientation="vertical" className="mx-1 h-5" />
        <Tool label="Align left" onClick={() => align("left")}><AlignLeft className="h-4 w-4" /></Tool>
        <Tool label="Centre" onClick={() => align("center")}><AlignCenter className="h-4 w-4" /></Tool>
        <Tool label="Align right" onClick={() => align("right")}><AlignRight className="h-4 w-4" /></Tool>
        <Separator orientation="vertical" className="mx-1 h-5" />
        <Tool label="Heading" onClick={heading}><Heading2 className="h-4 w-4" /></Tool>
        <Tool label="Bullet list" onClick={bullets}><List className="h-4 w-4" /></Tool>
        <Tool label="Clear formatting of the selection" onClick={clear}><RemoveFormatting className="h-4 w-4" /></Tool>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Select text, then style it.
        {branded ? " Colours come from the brand's palette; fonts stay the brand's." : " Colours and styles reach the doctor with a Brand look; the Plain layout sends the text only."}
      </p>
    </div>
  );
});
