import { memo, useState } from "react";
import { ChevronDown, Code2, ListFilter, Paperclip, PanelLeftClose, PanelLeftOpen, SlidersHorizontal, Sparkles, Type, Puzzle } from "lucide-react";
import { Card } from "@/components/ui/card";
import type { CrmTemplateField } from "../crm-metadata-form";
import { CRM_ELEMENT_GROUPS, type CrmElement } from "./layouts";

function ElementIcon({ kind }: { kind: CrmElement["kind"] }) {
  const cls = "h-4 w-4 mt-0.5 shrink-0 text-indigo-600";
  if (kind === "text-field") return <Type className={cls} />;
  if (kind === "picklist-field") return <ListFilter className={cls} />;
  if (kind === "attachments") return <Paperclip className={cls} />;
  if (kind === "merge") return <SlidersHorizontal className={cls} />;
  if (kind === "fragment-slot") return <Puzzle className={cls} />;
  return <Code2 className={cls} />;
}

function Group({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
      >
        {title}
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
      </button>
      {open && (
        <>
          {note && <p className="text-[11px] text-muted-foreground">{note}</p>}
          <div className="space-y-1.5">{children}</div>
        </>
      )}
    </div>
  );
}

const itemClass =
  "w-full text-left rounded-lg border px-2.5 py-2 hover:border-indigo-300 hover:bg-indigo-50/50 dark:hover:bg-indigo-950/20 transition-colors flex items-start gap-2";

interface Props {
  open: boolean;
  onToggle: () => void;
  fields: CrmTemplateField[];
  /** Tokens already used in the subject / body. */
  used: ReadonlySet<string>;
  onElement: (el: CrmElement) => void;
  onInsertToken: (token: string) => void;
  /** The tenant has a brand theme: only then are the brand blocks offered. */
  hasThemes: boolean;
  /** G1: a fragment gets no fragment slot. */
  kind?: "template" | "fragment";
}

/**
 * The palette of things to add. Open it is a column; folded it is a narrow rail on
 * wide screens (so the editor gets the width) and a one-line bar on phones.
 */
export const ElementsPanel = memo(function ElementsPanel({ open, onToggle, fields, used, onElement, onInsertToken, hasThemes, kind = "template" }: Props) {
  if (!open) {
    return (
      <>
        {/* Wide screens: a rail */}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={false}
          aria-label="Show elements"
          title="Show elements"
          data-testid="toggle-elements"
          className="hidden lg:flex flex-col items-center gap-3 rounded-xl border bg-card py-3 w-full hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-colors lg:sticky lg:top-4"
        >
          <PanelLeftOpen className="h-4 w-4 text-indigo-600" />
          <Sparkles className="h-4 w-4 text-indigo-600" />
          <span className="text-[11px] font-semibold tracking-wide text-muted-foreground [writing-mode:vertical-rl]">ELEMENTS</span>
        </button>
        {/* Phones and tablets: one line */}
        <Card className="p-3 lg:hidden">
          <button type="button" onClick={onToggle} aria-expanded={false} data-testid="toggle-elements-mobile" className="w-full flex items-center justify-between text-left">
            <span>
              <span className="text-sm font-semibold flex items-center gap-1.5"><Sparkles className="h-4 w-4 text-indigo-600" /> Elements</span>
              <span className="block text-[11px] text-muted-foreground">Folded. Tap to show the elements.</span>
            </span>
            <ChevronDown className="h-4 w-4 -rotate-90 shrink-0" />
          </button>
        </Card>
      </>
    );
  }

  return (
    <Card className="p-3 space-y-3 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto" data-testid="crm-elements">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded
        aria-label="Fold elements"
        data-testid="toggle-elements"
        className="w-full flex items-center justify-between text-left"
      >
        <span>
          <span className="text-sm font-semibold flex items-center gap-1.5"><Sparkles className="h-4 w-4 text-indigo-600" /> Elements</span>
          <span className="block text-[11px] text-muted-foreground">Tap to add at the cursor.</span>
        </span>
        <PanelLeftClose className="h-4 w-4 shrink-0 text-muted-foreground" />
      </button>
      <div className="space-y-3">
        {fields.length > 0 && (
          <Group title="Your rep fields" note="Click to place a field you already made.">
            {fields.map((f) => {
              const placed = used.has(f.key);
              return (
                <button key={f.key} type="button" onClick={() => onInsertToken(f.key)} data-testid={`field-insert-${f.key}`} className={itemClass}>
                  <ElementIcon kind={f.type === "picklist" ? "picklist-field" : "text-field"} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-medium">{f.label || f.key}</span>
                    <span className="block text-[11px] text-muted-foreground truncate">{`{{${f.key}}}`}</span>
                  </span>
                  <span className={`text-[10px] font-medium shrink-0 ${placed ? "text-emerald-600" : "text-amber-600"}`}>{placed ? "placed" : "not placed"}</span>
                </button>
              );
            })}
          </Group>
        )}
        {CRM_ELEMENT_GROUPS.filter((g) => (hasThemes || !g.branded) && (kind === "template" || !g.templatesOnly)).map((g) => (
          <Group key={g.id} title={g.title} note={g.note}>
            {g.items.map((el) => (
              <button key={el.id} type="button" onClick={() => onElement(el)} data-testid={`element-${el.id}`} className={itemClass}>
                <ElementIcon kind={el.kind} />
                <span className="min-w-0">
                  <span className="block text-xs font-medium">{el.label}</span>
                  <span className="block text-[11px] text-muted-foreground truncate">{el.hint}</span>
                </span>
              </button>
            ))}
          </Group>
        ))}
      </div>
    </Card>
  );
});
