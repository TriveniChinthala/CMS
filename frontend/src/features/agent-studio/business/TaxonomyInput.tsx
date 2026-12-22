import { useState } from "react";
import { Plus, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export interface TaxonomyEntry {
  code: string;
  title: string;
  aliases?: string[];
  parent_code?: string | null;
}
export interface Taxonomy {
  taxonomy_id: string;
  version: string;
  entries: TaxonomyEntry[];
}
export interface TaxonomyValue {
  taxonomy: Taxonomy;
  /** Codes the reviewer requires before import (required_section_codes). */
  required: string[];
}

export const emptyTaxonomy: TaxonomyValue = {
  taxonomy: { taxonomy_id: "", version: "", entries: [] },
  required: [],
};

/** Text forms accepted by `piReviewInputs`, which keeps the server-side checks unchanged. */
export function taxonomyTexts(value: TaxonomyValue) {
  return { taxonomyText: JSON.stringify(value.taxonomy), codesText: value.required.join(",") };
}

/** Parse a SectionTaxonomy JSON file, keeping aliases and parent codes. */
export function parseTaxonomy(text: string): Taxonomy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("The file is not valid JSON.");
  }
  const o = raw as Record<string, unknown>;
  if (!o || typeof o !== "object" || !Array.isArray(o.entries))
    throw new Error("The file must contain taxonomy_id, version and an entries list.");
  const entries: TaxonomyEntry[] = [];
  for (const e of o.entries as unknown[]) {
    const r = e as Record<string, unknown>;
    if (!r || typeof r.code !== "string" || typeof r.title !== "string")
      throw new Error("Each entry needs a code and a title.");
    entries.push({
      code: r.code,
      title: r.title,
      ...(Array.isArray(r.aliases) ? { aliases: r.aliases.filter((a): a is string => typeof a === "string") } : {}),
      ...(typeof r.parent_code === "string" ? { parent_code: r.parent_code } : {}),
    });
  }
  return { taxonomy_id: String(o.taxonomy_id ?? ""), version: String(o.version ?? ""), entries };
}

/**
 * Structured SectionTaxonomy input: load a JSON file or enter entries, preview
 * them, and tick the sections the reviewer requires.
 */
export function TaxonomyInput({
  value,
  onChange,
  label = "Approved PI taxonomy",
}: {
  value: TaxonomyValue;
  onChange: (v: TaxonomyValue) => void;
  label?: string;
}) {
  const [error, setError] = useState("");
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const { taxonomy, required } = value;
  const setTaxonomy = (t: Taxonomy) =>
    onChange({ taxonomy: t, required: required.filter((c) => t.entries.some((e) => e.code === c)) });
  const setEntry = (i: number, patch: Partial<TaxonomyEntry>) => {
    const old = taxonomy.entries[i]!;
    const entries = taxonomy.entries.map((e, j) => (j === i ? { ...e, ...patch } : e));
    const req = patch.code !== undefined ? required.map((c) => (c === old.code ? patch.code! : c)) : required;
    onChange({ taxonomy: { ...taxonomy, entries }, required: req });
  };
  const duplicate = new Set(
    taxonomy.entries.map((e) => e.code).filter((c, i, all) => c && all.indexOf(c) !== i),
  );
  const load = (text: string) => {
    try {
      const t = parseTaxonomy(text);
      onChange({ taxonomy: t, required: [] });
      setError("");
      setPasting(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <fieldset className="grid gap-3 rounded-md border p-3" data-testid="taxonomy-input">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-muted">
          <Upload aria-hidden className="size-4" />
          Load taxonomy file (.json)
          <input
            type="file"
            accept="application/json,.json"
            className="sr-only"
            aria-label="Load taxonomy file"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              if (file.size > 1_000_000) {
                setError("The taxonomy file is larger than 1 MB.");
                return;
              }
              load(await file.text());
            }}
          />
        </label>
        <Button type="button" size="sm" variant="ghost" onClick={() => setPasting(!pasting)}>
          {pasting ? "Close" : "Paste JSON instead"}
        </Button>
      </div>
      {pasting && (
        <div className="grid gap-1.5">
          <Textarea
            aria-label="Taxonomy JSON"
            rows={5}
            className="font-mono text-xs"
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder='{"taxonomy_id": "…", "version": "…", "entries": [{"code": "4.1", "title": "…"}]}'
          />
          <Button type="button" size="sm" variant="outline" className="justify-self-start" onClick={() => load(pasted)}>
            Use this JSON
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          Taxonomy ID
          <Input aria-label="Taxonomy ID" value={taxonomy.taxonomy_id} onChange={(e) => setTaxonomy({ ...taxonomy, taxonomy_id: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          Taxonomy version
          <Input aria-label="Taxonomy version" value={taxonomy.version} onChange={(e) => setTaxonomy({ ...taxonomy, version: e.target.value })} />
        </label>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm" aria-label="Taxonomy sections">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="p-1 font-medium">Required</th>
              <th className="p-1 font-medium">Code</th>
              <th className="p-1 font-medium">Title</th>
              <th className="p-1 font-medium">
                <span className="sr-only">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {taxonomy.entries.map((entry, i) => (
              <tr key={i}>
                <td className="p-1">
                  <input
                    type="checkbox"
                    aria-label={"Require section " + (entry.code || i + 1)}
                    checked={!!entry.code && required.includes(entry.code)}
                    disabled={!entry.code}
                    onChange={(e) =>
                      onChange({
                        taxonomy,
                        required: e.target.checked ? [...required, entry.code] : required.filter((c) => c !== entry.code),
                      })
                    }
                  />
                </td>
                <td className="p-1">
                  <Input aria-label={"Code of section " + (i + 1)} className="h-8 w-24" value={entry.code} onChange={(e) => setEntry(i, { code: e.target.value })} />
                  {duplicate.has(entry.code) && <span className="text-xs text-destructive">Duplicate code</span>}
                </td>
                <td className="p-1">
                  <Input aria-label={"Title of section " + (i + 1)} className="h-8" value={entry.title} onChange={(e) => setEntry(i, { title: e.target.value })} />
                  {entry.aliases?.length ? <span className="text-[11px] text-muted-foreground">Aliases: {entry.aliases.join(", ")}</span> : null}
                </td>
                <td className="p-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    aria-label={"Remove section " + (entry.code || i + 1)}
                    onClick={() => setTaxonomy({ ...taxonomy, entries: taxonomy.entries.filter((_, j) => j !== i) })}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!taxonomy.entries.length && <p className="text-xs text-muted-foreground">No sections yet. Load a file or add sections.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => setTaxonomy({ ...taxonomy, entries: [...taxonomy.entries, { code: "", title: "" }] })}>
          <Plus aria-hidden /> Add section
        </Button>
        {taxonomy.entries.length > 0 && (
          <>
            <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ taxonomy, required: taxonomy.entries.map((e) => e.code).filter(Boolean) })}>
              Require all
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ taxonomy, required: [] })}>
              Require none
            </Button>
          </>
        )}
        <span className="text-xs text-muted-foreground">
          {taxonomy.entries.length} section{taxonomy.entries.length === 1 ? "" : "s"} · {required.length} required
        </span>
      </div>
    </fieldset>
  );
}
