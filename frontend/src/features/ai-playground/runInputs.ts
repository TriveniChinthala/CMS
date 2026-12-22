/**
 * Testing-tab input generation from a published workflow's declared inputs
 * (`spec.inputs`: name -> type). Document inputs are CMS references resolved and
 * authorized by the server; nothing here sends paths or storage keys.
 */
export type InputKind =
  | "document"
  | "documents"
  | "taxonomy"
  | "strings"
  | "string"
  | "number"
  | "boolean"
  | "json";

export type DocumentChoice = { asset_id: number } | { pi_document_id: number };

export function inputKind(type: string): InputKind {
  const t = type.trim();
  if (t === "DocumentRef") return "document";
  if (/^list\[DocumentRef\]$/.test(t)) return "documents";
  if (t === "SectionTaxonomy") return "taxonomy";
  if (/^list\[str(ing)?\]$/.test(t)) return "strings";
  if (t === "str" || t === "string") return "string";
  if (["int", "integer", "float", "number"].includes(t)) return "number";
  if (t === "bool" || t === "boolean") return "boolean";
  return "json";
}

/** Harvest workflows take server-bound inputs; the Testing tab uses the Harvest route. */
export function isHarvestProfile(inputs: Record<string, unknown>) {
  const keys = Object.keys(inputs).sort();
  return (
    keys.length === 2 &&
    keys[0] === "context" &&
    keys[1] === "documents" &&
    inputs.documents === "array" &&
    inputs.context === "object"
  );
}

export function declaredInputs(spec: unknown): Record<string, string> {
  const inputs =
    spec && typeof spec === "object" && !Array.isArray(spec)
      ? (spec as { inputs?: unknown }).inputs
      : undefined;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return {};
  return Object.fromEntries(
    Object.entries(inputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
  );
}

export interface InputValue {
  text?: string;
  checked?: boolean;
  documents?: DocumentChoice[];
}

/** Build the job `inputs` object, or throw a reviewer-readable error. */
export function buildInputs(
  declared: Record<string, string>,
  values: Record<string, InputValue>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(declared)) {
    const v = values[name] ?? {};
    const kind = inputKind(type);
    if (kind === "document") {
      const doc = v.documents?.[0];
      if (!doc) throw new Error(`Choose a CMS document for "${name}".`);
      out[name] = doc;
    } else if (kind === "documents") {
      if (!v.documents?.length) throw new Error(`Choose at least one CMS document for "${name}".`);
      out[name] = v.documents;
    } else if (kind === "strings") {
      out[name] = (v.text ?? "")
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (kind === "string") {
      if (!(v.text ?? "").trim()) throw new Error(`Enter a value for "${name}".`);
      out[name] = v.text;
    } else if (kind === "number") {
      const n = Number(v.text);
      if (!(v.text ?? "").trim() || !Number.isFinite(n))
        throw new Error(`Enter a number for "${name}".`);
      out[name] = n;
    } else if (kind === "boolean") {
      out[name] = v.checked === true;
    } else {
      try {
        out[name] = JSON.parse(v.text ?? "");
      } catch {
        throw new Error(`Enter valid JSON for "${name}" (${type}).`);
      }
    }
  }
  return out;
}
