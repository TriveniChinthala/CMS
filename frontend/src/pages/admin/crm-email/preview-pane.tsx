import { memo, useEffect, useMemo, useRef } from "react";
import { Eye, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { buildResponsivePreviewHtml } from "../email-preview-html";
import type { CrmTemplateField } from "../crm-metadata-form";
import type { LivePreview } from "./use-live-preview";

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

interface Props {
  preview: LivePreview | null;
  /** Shown until the first preview arrives. */
  fallbackSubject: string;
  /** Titles of the documents reps may attach, in order. */
  attachmentTitles: string[];
  pending: boolean;
  failed: boolean;
  onRetry: () => void;
  /** When given, the header shows a close button (the pane can be hidden). */
  onClose?: () => void;
  /** The template's rep fields: each picklist is listed so the author can try its options. */
  fields?: CrmTemplateField[];
  /** The option picked in the preview for each picklist (field key -> option value). */
  choices?: Record<string, string>;
  onChoose?: (key: string, value: string) => void;
  /** "rep": each field drawn as the rep sees it (a dropdown inside the sentence); "doctor": the text the doctor gets. */
  mode?: "rep" | "doctor";
  onModeChange?: (mode: "rep" | "doctor") => void;
}

/** The option the preview uses for a picklist: the one picked, else the default, else the first. */
const selectedValue = (f: CrmTemplateField, picked?: string) =>
  f.options.find((o) => o.value === picked)?.value ?? f.options.find((o) => o.value === f.defaultValue)?.value ?? f.options[0]?.value ?? "";

/**
 * Every picklist of the template as its own dropdown, so the author sees what reps can choose and can try each option:
 * the email below shows the chosen one. This panel is part of the editor only; it is not in the email.
 */
function PicklistPanel({ fields, choices, onChoose }: { fields: CrmTemplateField[]; choices: Record<string, string>; onChoose?: (key: string, value: string) => void }) {
  const lists = fields.filter((f) => f.type === "picklist" && f.key && f.options.filter((o) => o.value.trim()).length > 0);
  if (lists.length === 0) return null;
  return (
    <div className="px-4 py-2.5 border-b space-y-2.5 bg-muted/20" data-testid="preview-picklists">
      <p className="text-[11px] text-muted-foreground">Picklists: choose an option to see the email with it. The rep chooses on the iPad.</p>
      {lists.map((f) => {
        const options = f.options.filter((o) => o.value.trim());
        const selected = selectedValue(f, choices[f.key]);
        return (
          <div key={f.key} className="space-y-1" data-testid={`preview-picklist-${f.key}`}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <label htmlFor={`preview-select-${f.key}`} className="text-xs font-medium">{f.label || f.key}</label>
              <span className="font-mono text-[11px] text-muted-foreground">{`{{${f.key}}}`}</span>
              <span className="text-[11px] text-muted-foreground">· the email shows the {f.emit === "label" ? "label" : "value"}</span>
            </div>
            <select
              id={`preview-select-${f.key}`}
              value={selected}
              onChange={(e) => onChoose?.(f.key, e.target.value)}
              className="w-full max-w-sm rounded-md border bg-background px-2 py-1 text-xs"
              data-testid={`preview-select-${f.key}`}
            >
              {options.map((o) => (
                <option key={o.value} value={o.value}>{o.label || o.value}</option>
              ))}
            </select>
          </div>
        );
      })}
    </div>
  );
}

/** A short stable hash: the frame is remounted for every new document, so a stale frame can never stay blank. */
const hashOf = (v: string) => {
  let h = 0;
  for (let i = 0; i < v.length; i++) h = (Math.imul(31, h) + v.charCodeAt(i)) | 0;
  return `${v.length}-${h}`;
};

/**
 * The email as the doctor will see it. Where {{attachments}} sits, the documents
 * appear as view-only CMS links (never files or storage addresses).
 */
export const PreviewPane = memo(function PreviewPane({ preview, fallbackSubject, attachmentTitles, pending, failed, onRetry, onClose, fields, choices, onChoose, mode = "doctor", onModeChange }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const hasFields = (fields ?? []).length > 0;
  const repView = hasFields && mode === "rep";
  const titlesKey = attachmentTitles.join("\u0000");

  // In the rep view a dropdown inside the preview reports the option picked (see PICK_BRIDGE); only a real option of a
  // real picklist of this template is taken.
  useEffect(() => {
    if (!repView || !onChoose) return;
    const listen = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return;
      const d = e.data as { cmsPreviewPick?: boolean; key?: unknown; value?: unknown } | null;
      if (!d || d.cmsPreviewPick !== true || typeof d.key !== "string" || typeof d.value !== "string") return;
      const field = (fields ?? []).find((f) => f.type === "picklist" && f.key === d.key);
      if (field && field.options.some((o) => o.value === d.value)) onChoose(field.key, d.value);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [repView, onChoose, fields]);
  const html = useMemo(() => {
    const list = attachmentTitles.length
      ? `<ul style="padding-left:18px;margin:8px 0">${attachmentTitles
          .map(
            (t) =>
              `<li style="margin:6px 0"><a href="#" style="color:#030460;font-weight:600">${esc(t)}</a><br/><span style="font-size:11px;color:#6b7280">View-only · opens in the CMS viewer</span></li>`,
          )
          .join("")}</ul>`
      : '<p style="color:#b45309;font-size:12px">[No documents selected]</p>';
    // A function replacement: the list is data, never a replacement pattern ($&, $1 ...).
    return buildResponsivePreviewHtml(preview?.html?.replace("[attachments]", () => list), { pickBridge: repView });
    // titlesKey stands for attachmentTitles (a new array every render).
  }, [preview?.html, titlesKey, repView]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Card className="overflow-hidden">
      <div className="px-4 py-2.5 border-b bg-muted/40 flex items-center justify-between gap-2">
        <span className="text-sm font-medium inline-flex items-center gap-1.5"><Eye className="h-4 w-4" /> Live preview</span>
        <span className="flex items-center gap-2">
          {hasFields && (
            <span className="inline-flex rounded-md border overflow-hidden text-[11px]" role="group" aria-label="Preview as">
              {([["rep", "Rep view"], ["doctor", "Doctor's email"]] as const).map(([m, text]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  onClick={() => onModeChange?.(m)}
                  data-testid={`preview-mode-${m}`}
                  className={`px-2 py-0.5 transition-colors ${mode === m ? "bg-indigo-600 text-white" : "bg-background hover:bg-muted"}`}
                >
                  {text}
                </button>
              ))}
            </span>
          )}
          <span className="text-[11px] text-muted-foreground">sample values</span>
          {onClose && (
            <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={onClose} aria-label="Close preview" title="Close preview" data-testid="button-close-preview">
              <X className="h-4 w-4" />
            </Button>
          )}
        </span>
      </div>
      <div className="px-4 py-2 border-b text-xs">
        <span className="text-muted-foreground">Subject: </span>
        <span className="font-medium break-words">{preview?.subject ?? fallbackSubject}</span>
      </div>
      {repView ? (
        <p className="px-4 py-2 border-b bg-muted/20 text-[11px] text-muted-foreground" data-testid="preview-rep-hint">
          Rep view, as on the iPad: change an option right in the sentence. Switch to Doctor&apos;s email to see the final text.
        </p>
      ) : (
        <PicklistPanel fields={fields ?? []} choices={choices ?? {}} onChoose={onChoose} />
      )}
      <div className="relative">
        {/* Scripts run only in the rep view, for the one fixed bridge above; the frame has no access to this page. */}
        <iframe ref={frame} key={hashOf(html)} title="Email preview" sandbox={repView ? "allow-scripts" : ""} srcDoc={html} className="w-full h-[560px] bg-white" data-testid="crm-preview" />
        {pending && (
          <span className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-full bg-background/90 border px-2 py-0.5 text-[11px] text-muted-foreground shadow-sm">
            <Loader2 className="h-3 w-3 animate-spin" /> Updating…
          </span>
        )}
        {failed && (
          <div className="absolute inset-x-3 bottom-3 rounded-md border border-destructive/30 bg-background px-3 py-2 text-xs flex items-center justify-between gap-2" role="alert">
            <span className="text-destructive">The preview could not be refreshed.</span>
            <Button size="sm" variant="outline" className="h-7" onClick={onRetry}>Try again</Button>
          </div>
        )}
      </div>
    </Card>
  );
});
