import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { keyFromLabel, RESERVED_FIELD_KEYS } from "./crm-email/field-key";
import { Label } from "@/components/ui/label";
import { SearchableMultiSelect, SearchableSelect } from "@/components/ui/searchable-select";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

/** A product row a document holds; it goes to Salesforce as productName / productCode. */
export interface DocumentProduct {
  id: number;
  name: string;
  code: string;
  skuVariant: string | null;
}

export interface DistributedDocument {
  id: number;
  documentNumber: string;
  title: string;
  brand: string;
  productSkuCode: string;
  /** The document's product rows (its own first). One is used automatically; with several the author picks. */
  products: DocumentProduct[];
  mlrReference: string;
  language: "English" | "Hindi" | "Other";
  /** G3: promotional or non-promotional; the email takes its kind from its document. */
  contentType?: "promotional" | "non_promotional";
  expiresAt: string | null;
  lastDistributedAt: string;
}

/** Documents already distributed to the CRM — the only valid source for the CRM details. */
export function useDistributedDocuments(enabled = true) {
  return useQuery({
    queryKey: ["/api/admin/crm-email-templates/distributed-documents"],
    queryFn: () =>
      apiFetch<{ rows: DistributedDocument[] }>(
        "/api/admin/crm-email-templates/distributed-documents",
      ).then((r) => r.rows),
    enabled,
  });
}

/** A brand of the Product Master (an email without documents is for any of them). */
export function useProductMasterBrands(enabled = true) {
  return useQuery({
    queryKey: ["crm-product-master-brands"],
    queryFn: () => apiFetch<Array<{ id: number; name: string }>>("/api/admin/reference/brands"),
    enabled,
  });
}

/** An active Product Master SKU of a brand (GET /api/skus?brand_id=). */
export interface BrandSku {
  id: number;
  code: string;
  label: string;
  product_id: number | null;
  product_name: string | null;
  product_code: string | null;
  sku_variant: string | null;
}

export function useBrandSkus(brandId: number | null) {
  return useQuery({
    queryKey: ["/api/skus", brandId],
    queryFn: () => apiFetch<BrandSku[]>(`/api/skus?brand_id=${brandId}`),
    enabled: brandId != null,
  });
}

export const skuOptionLabel = (s: BrandSku) =>
  `${s.code} — ${s.label}${s.product_name ? ` (${s.product_name}${s.sku_variant ? ` - ${s.sku_variant}` : ""})` : ""}`;

/** A field the rep fills in (Veeva "input field" / "picklist"); the rest of the template is locked. */
export interface CrmTemplateField {
  key: string;
  type: "text" | "picklist";
  label: string;
  required: boolean;
  defaultValue: string;
  /** text only */
  maxLength: number;
  /** picklist only: one option per line in the editor, "value" or "value | label" */
  options: { value: string; label: string }[];
  /** picklist only: what the email shows for the chosen option, its value (default) or its label */
  emit?: "value" | "label";
}

/**
 * CRM details captured when a template is submitted for CRM approval. Brand,
 * SKU, MLR reference and language are NOT typed: they come from the distributed
 * document the email is for (and are re-derived on the server). The rest map
 * 1:1 to the Salesforce `/cms/v1/email-template` request body.
 */
export interface CrmMetadataValue {
  /** Distributed document the details are taken from. */
  sourceDocumentId: number | null;
  /**
   * An email WITHOUT documents: the Product Master SKU its brand, SKU code and product come from (the server reads
   * them; nothing is typed). Its language is chosen, and its MLR reference is its own approval code, set when MLR
   * approves it. Null for an email about a document.
   */
  skuId: number | null;
  cmsDocumentId: string;
  templateName: string;
  brand: string;
  language: "English" | "Hindi" | "Other";
  productSkuCode: string;
  /**
   * The product row of the document the email is for. Only the id is sent (to pick one of several variant rows); the
   * server takes the name and code from the document. Name and code are shown read-only.
   */
  productId: number | null;
  productName: string;
  productCode: string;
  mlrReference: string;
  /** Document numbers (cmsDocumentIds) of distributed documents reps may attach. */
  allowedContent: string[];
  /** The link text of each document, by document number; a document without one is named by its title. */
  attachmentLabels: Record<string, string>;
  /** The brand theme id that gives the email its look; empty = the plain email. */
  theme: string;
  /** The footer lines of a branded email, newline separated; empty = the standard address. */
  footer: string;
  /** Rep-fillable fields; each must appear as {{key}} in the subject or body. */
  fields: CrmTemplateField[];
  /** G3: for a non-promotional email, whether the doctor's opt-in is required (an opt-out always blocks). */
  consentCheck: "required" | "not_required";
  /** G1: the template's fragment slot settings (used only when the body has {{insertEmailFragments}}). */
  fragmentSlot: FragmentSlotValue;
}

/** G1: how many approved fragments a rep may add, from which product, and optionally which ones. */
export interface FragmentSlotValue {
  min: number;
  max: number;
  restrictToProduct: boolean;
  allowedFragmentCmsDocumentIds: string[];
}

export const defaultFragmentSlot = (): FragmentSlotValue => ({ min: 0, max: 3, restrictToProduct: true, allowedFragmentCmsDocumentIds: [] });

export function parseFragmentSlot(raw: unknown): FragmentSlotValue {
  try {
    const v = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<FragmentSlotValue> | null;
    if (!v || typeof v !== "object") return defaultFragmentSlot();
    return {
      min: Number.isInteger(v.min) ? (v.min as number) : 0,
      max: Number.isInteger(v.max) ? (v.max as number) : 3,
      restrictToProduct: v.restrictToProduct !== false,
      allowedFragmentCmsDocumentIds: Array.isArray(v.allowedFragmentCmsDocumentIds) ? v.allowedFragmentCmsDocumentIds.map(String) : [],
    };
  } catch {
    return defaultFragmentSlot();
  }
}

export type CrmMetadataErrors = Partial<
  Record<keyof CrmMetadataValue | "allowedContentCmsDocumentIds", string>
>;

export function emptyCrmMetadata(
  templateKey = "",
  templateLabel = "",
): CrmMetadataValue {
  return {
    sourceDocumentId: null,
    skuId: null,
    cmsDocumentId: "",
    templateName: templateLabel || templateKey,
    brand: "",
    language: "English",
    productSkuCode: "",
    productId: null,
    productName: "",
    productCode: "",
    mlrReference: "",
    allowedContent: [],
    attachmentLabels: {},
    theme: "",
    footer: "",
    fields: [],
    consentCheck: "required",
    fragmentSlot: defaultFragmentSlot(),
  };
}

export function crmMetadataFromRow(row: {
  source_document_id: number | null;
  cms_document_id: string | null;
  template_name: string | null;
  brand: string | null;
  language: string | null;
  product_sku_code: string | null;
  product_id?: number | null;
  product_name?: string | null;
  product_code?: string | null;
  mlr_reference: string | null;
  allowed_content_ids: string | null;
  fields_json?: string | null;
  attachment_labels?: string | null;
  theme_id?: string | null;
  footer_text?: string | null;
  consent_check?: string | null;
  fragment_slot_json?: string | null;
}): CrmMetadataValue {
  let allowed: string[] = [];
  try {
    const ids = row.allowed_content_ids ? JSON.parse(row.allowed_content_ids) : [];
    allowed = Array.isArray(ids) ? ids.map(String) : [];
  } catch {
    /* ignore malformed list */
  }
  return {
    sourceDocumentId: row.source_document_id,
    // A submission keeps the SKU code, not its id: the server finds the SKU again by brand and code.
    skuId: null,
    cmsDocumentId: row.cms_document_id ?? "",
    templateName: row.template_name ?? "",
    brand: row.brand ?? "",
    language: row.language === "Hindi" || row.language === "Other" ? row.language : "English",
    productSkuCode: row.product_sku_code ?? "",
    productId: row.product_id ?? null,
    productName: row.product_name ?? "",
    productCode: row.product_code ?? "",
    mlrReference: row.mlr_reference ?? "",
    allowedContent: allowed,
    attachmentLabels: parseLabels(row.attachment_labels),
    theme: row.theme_id ?? "",
    footer: row.footer_text ?? "",
    consentCheck: row.consent_check === "not_required" ? "not_required" : "required",
    fields: parseFields(row.fields_json),
    fragmentSlot: parseFragmentSlot(row.fragment_slot_json ?? null),
  };
}

export const MAX_ATTACHMENT_LABEL_LENGTH = 80;

export function parseLabels(raw: string | Record<string, unknown> | null | undefined): Record<string, string> {
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, l]) => typeof l === "string" && l.trim() !== "")) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The text of a document's link in the email: the designer's label, else the document's title. */
export const attachmentLabel = (labels: Record<string, string>, documentNumber: string, title: string) =>
  labels[documentNumber]?.trim() || title;

export function parseFields(raw: string | null | undefined): CrmTemplateField[] {
  try {
    const list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list.map((f) => ({
      key: String(f.key ?? ""),
      type: f.type === "picklist" ? "picklist" : "text",
      label: String(f.label ?? ""),
      required: f.required === true,
      defaultValue: String(f.defaultValue ?? ""),
      maxLength: Number(f.maxLength) || 200,
      options: Array.isArray(f.options) ? f.options.map((o: { value?: string; label?: string }) => ({ value: String(o.value ?? ""), label: String(o.label ?? "") })) : [],
      emit: f.emit === "label" ? "label" : "value",
    }));
  } catch {
    return [];
  }
}

/** An email without documents: no source document, a Product Master SKU instead. */
export const isWithoutDocuments = (v: Pick<CrmMetadataValue, "sourceDocumentId" | "skuId" | "productSkuCode">) =>
  !v.sourceDocumentId && (v.skuId != null || !!v.productSkuCode);

export function crmMetadataToRequest(v: CrmMetadataValue) {
  const withoutDocs = isWithoutDocuments(v);
  return {
    sourceDocumentId: v.sourceDocumentId,
    // An email without documents: the SKU (or, for a reopened submission, its brand and code) and the language.
    ...(withoutDocs ? { skuId: v.skuId, brand: v.brand, productSkuCode: v.productSkuCode, language: v.language } : {}),
    // Which of the document's product rows; the server derives name and code from the document.
    productId: v.productId,
    templateName: v.templateName.trim(),
    allowedContentCmsDocumentIds: v.allowedContent,
    attachmentLabels: Object.fromEntries(Object.entries(v.attachmentLabels).filter(([, l]) => l.trim() !== "").map(([n, l]) => [n, l.trim()])),
    theme: v.theme,
    footer: v.footer,
    consentCheck: v.consentCheck,
    // G1: the server keeps it only when the body has the {{insertEmailFragments}} slot.
    fragmentSlot: v.fragmentSlot,
    fields: v.fields.map((f) =>
      f.type === "text"
        ? { key: f.key.trim(), type: "text", label: f.label.trim(), required: f.required, defaultValue: f.defaultValue, maxLength: f.maxLength }
        : {
            key: f.key.trim(), type: "picklist", label: f.label.trim(), required: f.required, defaultValue: f.defaultValue,
            options: f.options.filter((o) => o.value.trim()).map((o) => ({ value: o.value.trim(), label: o.label.trim() })),
            emit: f.emit === "label" ? "label" : "value",
          },
    ),
  };
}

/** Per-field messages from an `invalid_crm_metadata` API error, if that is what it was. */
export function crmMetadataErrorsFromApi(err: unknown): CrmMetadataErrors {
  const payload = (err as { payload?: { details?: { fields?: CrmMetadataErrors } } })?.payload;
  return payload?.details?.fields ?? {};
}

export function validateCrmMetadataClient(v: CrmMetadataValue): CrmMetadataErrors {
  const e: CrmMetadataErrors = {};
  if (!v.brand && !v.sourceDocumentId) e.brand = "Select the brand this template is for.";
  if (!v.sourceDocumentId && !isWithoutDocuments(v)) {
    e.sourceDocumentId = "Select the distributed document this email is for, or choose No documents and a product SKU.";
  }
  if (!v.templateName.trim()) e.templateName = "Required.";
  const badLabel = Object.entries(v.attachmentLabels).find(([, l]) => l.trim().length > MAX_ATTACHMENT_LABEL_LENGTH || /[<>{}]/.test(l));
  if (badLabel) e.attachmentLabels = `The label of ${badLabel[0]} must be at most ${MAX_ATTACHMENT_LABEL_LENGTH} characters and cannot contain < > { }.`;
  // The same rules the server applies when the template is saved or submitted, so the author sees them while typing.
  if (v.fields.length > 20) e.fields = "At most 20 fields are allowed.";
  const keys = new Set<string>();
  for (const f of e.fields ? [] : v.fields) {
    const key = f.key.trim();
    if (!/^[a-z][a-zA-Z0-9_]{0,39}$/.test(key)) {
      e.fields = `"${f.key || "(empty)"}": the key must start with a lowercase letter and use only letters, digits and _.`;
      break;
    }
    if (RESERVED_FIELD_KEYS.has(key)) { e.fields = `"${key}" is reserved (Salesforce fills it); pick another key.`; break; }
    if (keys.has(key)) { e.fields = `The key "${f.key}" is used twice.`; break; }
    keys.add(key);
    if (!f.label.trim()) { e.fields = `Give "${key}" a label.`; break; }
    if (f.label.trim().length > 100 || /[<>]/.test(f.label) || /[<>]/.test(f.defaultValue)) {
      e.fields = `"${key}": the label is 1-100 characters, and labels and default values are plain text (no < or >).`;
      break;
    }
    if (f.type === "text") {
      if (!Number.isInteger(f.maxLength) || f.maxLength < 1 || f.maxLength > 2000) { e.fields = `"${key}": the maximum length must be 1-2000.`; break; }
      if (f.defaultValue.length > f.maxLength) { e.fields = `"${key}": the default is longer than the maximum length.`; break; }
      continue;
    }
    const options = f.options.filter((o) => o.value.trim());
    if (options.length < 2 || options.length > 50) { e.fields = `"${key}": a picklist needs 2-50 options.`; break; }
    const values = new Set<string>();
    let problem: string | null = null;
    for (const o of options) {
      const value = o.value.trim();
      const text = o.label.trim() || value;
      if (value.length > 200 || text.length > 200 || /[<>]/.test(value + text)) { problem = "every option needs plain text of 1-200 characters (no < or >)."; break; }
      if (values.has(value)) { problem = `the option "${value}" is listed twice.`; break; }
      values.add(value);
    }
    if (!problem && f.defaultValue && !values.has(f.defaultValue)) problem = "the default must be one of the options.";
    if (!problem && f.emit === "label" && new Set(options.map((o) => o.label.trim() || o.value.trim())).size !== options.length) {
      problem = "the email shows the labels, so no two options may have the same label.";
    }
    if (problem) { e.fields = `"${key}": ${problem}`; break; }
  }
  return e;
}

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  className?: string;
  children: React.ReactNode;
}

function Field({ id, label, hint, error, className, children }: FieldProps) {
  return (
    <div className={`space-y-1 min-w-0 ${className ?? ""}`}>
      <Label htmlFor={id} className="text-xs font-medium">
        {label}
      </Label>
      {children}
      {error ? (
        <p className="text-[11px] text-destructive" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** Whether the email shows the chosen option's value or its label. Shared by both field editors. */
export function ShowInEmail({ id, value, onChange, disabled }: { id: string; value?: "value" | "label"; onChange: (v: "value" | "label") => void; disabled?: boolean }) {
  return (
    <div className="space-y-1 pt-1">
      <Label htmlFor={id} className="text-xs">In the email, show the option&apos;s</Label>
      <select
        id={id}
        value={value === "label" ? "label" : "value"}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === "label" ? "label" : "value")}
        className="w-full rounded-md border bg-background px-3 py-2 text-sm"
        data-testid="select-field-emit"
      >
        <option value="value">Value (the text before “|”)</option>
        <option value="label">Label (what the rep reads on the iPad)</option>
      </select>
      <p className="text-[11px] text-muted-foreground">Decides which text goes into the doctor&apos;s email where the field sits. With labels, no two options may share a label.</p>
    </div>
  );
}

const optionsToText = (o: { value: string; label: string }[]) =>
  o.map((x) => (x.label && x.label !== x.value ? `${x.value} | ${x.label}` : x.value)).join("\n");
const textToOptions = (t: string) =>
  t.split("\n").map((line) => {
    const [value, ...rest] = line.split("|");
    return { value: (value ?? "").trim(), label: rest.join("|").trim() };
  });

/**
 * The rep-fillable fields of the template. The wording stays locked: compliance
 * approves the text AND the allowed options; the rep fills in only these, at the
 * {{key}} positions of the subject / body.
 */
export function FieldsEditor({
  fields, onChange, error, disabled, idPrefix,
}: { fields: CrmTemplateField[]; onChange: (f: CrmTemplateField[]) => void; error?: string; disabled?: boolean; idPrefix: string }) {
  const set = (i: number, patch: Partial<CrmTemplateField>) => onChange(fields.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const add = (type: CrmTemplateField["type"]) =>
    onChange([
      ...fields,
      {
        key: "", type, label: "", required: false, defaultValue: "", maxLength: 200,
        options: type === "picklist" ? [{ value: "", label: "" }, { value: "", label: "" }] : [],
      },
    ]);
  return (
    <div className="sm:col-span-2 space-y-2" data-testid="crm-fields-editor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Label className="text-xs font-medium">Rep-fillable fields (optional)</Label>
          <p className="text-[11px] text-muted-foreground">
            The text stays locked. Reps fill in only these fields, wherever you put <span className="font-mono">{"{{key}}"}</span> in
            the subject or body.
          </p>
        </div>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => add("text")}>
            <Plus className="h-3.5 w-3.5 mr-1" /> Text input
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => add("picklist")}>
            <Plus className="h-3.5 w-3.5 mr-1" /> Picklist
          </Button>
        </div>
      </div>
      {fields.map((f, i) => {
        const fid = `${idPrefix}-field-${i}`;
        return (
          <div key={i} className="rounded-md border p-3 grid gap-2 sm:grid-cols-2" data-testid={`crm-field-${i}`}>
            <div className="space-y-1">
              <Label htmlFor={`${fid}-label`} className="text-xs">Label ({f.type === "text" ? "text input" : "picklist"})</Label>
              <Input
                id={`${fid}-label`}
                value={f.label}
                disabled={disabled}
                maxLength={100}
                onChange={(e) => set(i, { label: e.target.value, ...(f.key === "" || f.key === keyFromLabel(f.label) ? { key: keyFromLabel(e.target.value) } : {}) })}
                placeholder="e.g. Doctor name"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fid}-key`} className="text-xs">Key in the text</Label>
              <Input id={`${fid}-key`} value={f.key} disabled={disabled} className="font-mono text-sm" onChange={(e) => set(i, { key: e.target.value })} />
              {f.key && <p className="text-[11px] text-muted-foreground">Put <span className="font-mono">{`{{${f.key}}}`}</span> in the subject or body.</p>}
            </div>
            {f.type === "picklist" ? (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${fid}-options`} className="text-xs">Options — one per line (<span className="font-mono">value | label</span>)</Label>
                <textarea
                  id={`${fid}-options`}
                  defaultValue={optionsToText(f.options)}
                  disabled={disabled}
                  rows={4}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  onChange={(e) => set(i, { options: textToOptions(e.target.value) })}
                />
                <ShowInEmail id={`${fid}-emit`} value={f.emit} disabled={disabled} onChange={(emit) => set(i, { emit })} />
              </div>
            ) : (
              <div className="space-y-1">
                <Label htmlFor={`${fid}-max`} className="text-xs">Maximum length</Label>
                <Input id={`${fid}-max`} type="number" min={1} max={2000} value={f.maxLength} disabled={disabled} onChange={(e) => set(i, { maxLength: Number(e.target.value) || 200 })} />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${fid}-default`} className="text-xs">Default value</Label>
              {f.type === "picklist" ? (
                <select
                  id={`${fid}-default`}
                  value={f.defaultValue}
                  disabled={disabled}
                  onChange={(e) => set(i, { defaultValue: e.target.value })}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  data-testid="select-field-default"
                >
                  <option value="">No default (the rep chooses)</option>
                  {f.defaultValue && !f.options.some((o) => o.value.trim() === f.defaultValue) && <option value={f.defaultValue}>{f.defaultValue} (no longer an option)</option>}
                  {f.options.filter((o) => o.value.trim()).map((o) => (
                    <option key={o.value.trim()} value={o.value.trim()}>{o.label.trim() || o.value.trim()}</option>
                  ))}
                </select>
              ) : (
                <Input id={`${fid}-default`} value={f.defaultValue} disabled={disabled} onChange={(e) => set(i, { defaultValue: e.target.value })} />
              )}
            </div>
            <div className="flex items-center justify-between gap-2 sm:col-span-2">
              <label className="flex items-center gap-2 text-xs">
                <Switch checked={f.required} disabled={disabled} onCheckedChange={(v) => set(i, { required: v })} /> Required
              </label>
              <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => onChange(fields.filter((_, j) => j !== i))} aria-label={`Remove field ${f.label || i + 1}`}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
        );
      })}
      {error && <p className="text-[11px] text-destructive" role="alert">{error}</p>}
    </div>
  );
}

interface CrmMetadataFormProps {
  value: CrmMetadataValue;
  onChange: (next: CrmMetadataValue) => void;
  errors?: CrmMetadataErrors;
  idPrefix?: string;
  disabled?: boolean;
}

/** Single column on phones, two columns from `sm` up. */
export function CrmMetadataForm({
  value,
  onChange,
  errors = {},
  idPrefix = "crm",
  disabled,
}: CrmMetadataFormProps) {
  const docsQuery = useDistributedDocuments();
  const docs = docsQuery.data ?? [];
  const id = (n: string) => `${idPrefix}-${n}`;
  // The product of an email exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();

  const selected = docs.find((d) => d.id === value.sourceDocumentId);
  // A template belongs to one brand: pick the brand first, then its documents.
  const brand = value.brand || selected?.brand || "";
  // Every Product Master brand can have an email without documents; an email about a document needs a distributed one.
  const pmBrands = useProductMasterBrands().data ?? [];
  const brands = [...new Set([...docs.map((d) => d.brand), ...pmBrands.map((b) => b.name)].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const brandDocs = docs.filter((d) => d.brand === brand);

  // Whether the email is about a document or has none (then its SKU comes from the Product Master).
  const [withoutDocs, setWithoutDocs] = useState(() => isWithoutDocuments(value));
  useEffect(() => {
    if (value.sourceDocumentId) setWithoutDocs(false);
    else if (isWithoutDocuments(value)) setWithoutDocs(true);
  }, [value.sourceDocumentId, value.skuId, value.productSkuCode]); // eslint-disable-line react-hooks/exhaustive-deps
  const brandId = pmBrands.find((b) => b.name.trim().toLowerCase() === brand.trim().toLowerCase())?.id ?? null;
  const skusQuery = useBrandSkus(withoutDocs ? brandId : null);
  const skus = skusQuery.data ?? [];
  // A reopened submission carries the SKU code only: show the SKU it names.
  const pickedSku = skus.find((s) => s.id === value.skuId) ?? (value.skuId == null && value.productSkuCode ? skus.find((s) => s.code === value.productSkuCode) : undefined);

  const pickBrand = (next: string) => {
    if (next === brand) return;
    // Another brand's document, SKU and attachments no longer apply.
    onChange({ ...value, brand: next, sourceDocumentId: null, skuId: null, productSkuCode: "", productId: null, productName: "", productCode: "", mlrReference: "", allowedContent: [] });
  };

  const chooseWithoutDocs = (next: boolean) => {
    if (next === withoutDocs) return;
    setWithoutDocs(next);
    // The details of the other choice no longer apply.
    onChange({ ...value, sourceDocumentId: null, skuId: null, productSkuCode: "", productId: null, productName: "", productCode: "", mlrReference: "", allowedContent: [], attachmentLabels: {} });
  };

  const pickSku = (raw: string) => {
    const sku = skus.find((s) => String(s.id) === raw);
    onChange({
      ...value,
      skuId: sku?.id ?? null,
      productSkuCode: sku?.code ?? "",
      productId: sku?.product_id ?? null,
      productName: sku?.product_name ?? "",
      productCode: sku?.product_code ?? "",
    });
  };

  const pickSource = (raw: string) => {
    const doc = docs.find((d) => String(d.id) === raw);
    if (!doc) {
      onChange({ ...value, sourceDocumentId: null, productSkuCode: "", productId: null, productName: "", productCode: "", mlrReference: "" });
      return;
    }
    // One product row is used at once; with several the author picks below.
    const only = doc.products.length === 1 ? doc.products[0]! : null;
    onChange({
      ...value,
      sourceDocumentId: doc.id,
      brand: doc.brand,
      productSkuCode: doc.productSkuCode,
      productId: only?.id ?? null,
      productName: only?.name ?? "",
      productCode: only?.code ?? "",
      mlrReference: doc.mlrReference,
      language: doc.language,
      templateName: value.templateName.trim() ? value.templateName : doc.title,
      // The document the email is about is not also an attachment.
      allowedContent: value.allowedContent.filter((n) => n !== doc.documentNumber),
    });
  };

  const brandOptions = brands.map((b) => ({
    value: b,
    label: b,
    keywords: `${docs.filter((d) => d.brand === b).length} documents`,
  }));
  const docOptions = brandDocs.map((d) => ({
    value: String(d.id),
    label: `${d.documentNumber} — ${d.title}`,
    keywords: `${d.productSkuCode} ${d.mlrReference} ${(d.products ?? []).map((p) => `${p.name} ${p.code}`).join(" ")}`,
  }));
  const productRows = selected?.products ?? [];
  // A draft opened later carries only the document: with one product row that row is what the server will use.
  const shown = value.productName
    ? { name: value.productName, code: value.productCode }
    : withoutDocs
      ? { name: pickedSku?.product_name ?? "", code: pickedSku?.product_code ?? "" }
      : productRows.length === 1 ? { name: productRows[0]!.name, code: productRows[0]!.code } : { name: "", code: "" };
  const pickProduct = (raw: string) => {
    const p = productRows.find((r) => String(r.id) === raw) ?? null;
    onChange({ ...value, productId: p?.id ?? null, productName: p?.name ?? "", productCode: p?.code ?? "" });
  };
  // G3: an email links documents of its own kind only (promotional with promotional).
  const sourceKind = selected?.contentType ?? "promotional";
  const attachmentOptions = brandDocs
    .filter((d) => d.id !== value.sourceDocumentId && (d.contentType ?? "promotional") === sourceKind)
    .map((d) => ({ value: d.documentNumber, label: `${d.documentNumber} — ${d.title}`, keywords: d.productSkuCode }));
  const noDocs = !docsQuery.isLoading && docs.length === 0;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-3">
      <Field
        id={id("brandPick")}
        label="Brand *"
        hint="Each brand can have many templates. Pick the brand first, then the document the email is about, or No documents."
        error={errors.brand}
        className="sm:col-span-2"
      >
        <SearchableSelect
          id={id("brandPick")}
          value={brand}
          onChange={pickBrand}
          options={brandOptions}
          placeholder={docsQuery.isLoading ? "Loading brands…" : "Select a brand"}
          searchPlaceholder="Search brands…"
          emptyLabel="No brands."
          disabled={disabled || docsQuery.isLoading}
          testId="select-brand"
        />
      </Field>

      <Field id={id("docsChoice")} label="Documents" className="sm:col-span-2">
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Documents" id={id("docsChoice")}>
          {([[false, "About a distributed document"], [true, "No documents"]] as const).map(([k, l]) => (
            <Button
              key={l} type="button" size="sm" variant={withoutDocs === k ? "default" : "outline"} role="radio" aria-checked={withoutDocs === k}
              onClick={() => chooseWithoutDocs(k)} disabled={disabled} data-testid={k ? "crm-without-docs" : "crm-with-doc"}
            >
              {l}
            </Button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {withoutDocs
            ? "A text-only email: nothing is attached or linked. Brand, SKU and product come from the Product Master, and the MLR reference is the email's own approval code."
            : "The email links the document it is about; brand, SKU, MLR reference and language are taken from it."}
        </p>
      </Field>

      {withoutDocs ? (
        <>
          <Field
            id={id("skuId")}
            label="Product SKU *"
            hint={brand ? (brandId == null ? `${brand} is not in the Product Master.` : `Active SKUs of ${brand} in the Product Master.`) : "Select a brand first."}
            error={(errors as Record<string, string | undefined>).skuId ?? errors.sourceDocumentId}
            className="sm:col-span-2"
          >
            <SearchableSelect
              id={id("skuId")}
              value={pickedSku ? String(pickedSku.id) : ""}
              onChange={pickSku}
              options={skus.map((s) => ({ value: String(s.id), label: skuOptionLabel(s), keywords: `${s.product_code ?? ""} ${s.label}` }))}
              placeholder={skusQuery.isLoading ? "Loading SKUs…" : brand ? "Select a SKU" : "Select a brand first"}
              searchPlaceholder="Search by code, name or product…"
              emptyLabel="No active SKUs for this brand."
              disabled={disabled || !brandId}
              testId="select-sku"
            />
          </Field>
        </>
      ) : (
      <Field
        id={id("source")}
        label="Document this email is about *"
        hint={
          noDocs
            ? undefined
            : brand
              ? `${brandDocs.length} distributed document${brandDocs.length === 1 ? "" : "s"} for ${brand}. Product, SKU and MLR reference are taken from it.`
              : "Select a brand to list its documents."
        }
        error={
          errors.sourceDocumentId ??
          (noDocs
            ? "No promotional documents have been distributed to the CRM yet. Distribute one first (non-promotional material is not accepted by Salesforce)."
            : undefined)
        }
        className="sm:col-span-2"
      >
        <SearchableSelect
          id={id("source")}
          value={value.sourceDocumentId ? String(value.sourceDocumentId) : ""}
          onChange={pickSource}
          options={docOptions}
          placeholder={docsQuery.isLoading ? "Loading distributed documents…" : brand ? "Select a document" : "Select a brand first"}
          searchPlaceholder="Search by number, title, SKU or MLR code…"
          emptyLabel="No distributed documents for this brand."
          disabled={disabled || docsQuery.isLoading || noDocs || !brand}
          testId="select-source-document"
        />
      </Field>
      )}

      <Field
        id={id("cmsDocumentId")}
        label="Email template CMS document ID"
        hint={
          value.cmsDocumentId
            ? "Generated by the CMS. Upsert key in Salesforce."
            : "Generated automatically when you submit (e.g. Allergo_E-2026-0001)."
        }
        error={errors.cmsDocumentId}
      >
        <Input
          id={id("cmsDocumentId")}
          value={value.cmsDocumentId}
          readOnly
          disabled
          placeholder="Auto-generated on submit"
          className="font-mono text-sm"
        />
      </Field>
      <Field
        id={id("templateName")}
        label="Template name *"
        hint="Shown to reps on the iPad (max 255)."
        error={errors.templateName}
      >
        <Input
          id={id("templateName")}
          value={value.templateName}
          onChange={(e) => onChange({ ...value, templateName: e.target.value })}
          placeholder="ACAROID Introduction"
          disabled={disabled}
        />
      </Field>

      {productsOn && selected && productRows.length > 1 && (
        <Field
          id={id("productId")}
          label="Product variant *"
          hint={`The document holds ${productRows.length} product rows. Pick the one this email is about.`}
          error={errors.productId}
          className="sm:col-span-2"
        >
          <SearchableSelect
            id={id("productId")}
            value={value.productId ? String(value.productId) : ""}
            onChange={pickProduct}
            options={productRows.map((p) => ({ value: String(p.id), label: `${p.name}${p.skuVariant ? ` - ${p.skuVariant}` : ""} (${p.code})` }))}
            placeholder="Select the product variant"
            searchPlaceholder="Search product…"
            emptyLabel="No products."
            disabled={disabled}
            testId="select-product"
          />
        </Field>
      )}
      {productsOn && (
      <>
      <Field
        id={id("productName")}
        label="Product name"
        hint={selected ? (productRows.length === 0 ? undefined : "From the document") : undefined}
        error={
          (productRows.length <= 1 ? errors.productId : undefined)
          ?? (selected && productRows.length === 0
            ? "This document has no product. Set the product on the document first (a template from before products keeps working without one)."
            : undefined)
        }
      >
        <Input
          id={id("productName")}
          value={shown.name}
          readOnly
          disabled
          placeholder={value.sourceDocumentId && !shown.name ? "Product not set" : "Filled from the document"}
          data-testid="input-product-name"
        />
      </Field>
      <Field id={id("productCode")} label="Product code" hint={selected && productRows.length > 0 ? "From the document" : undefined}>
        <Input
          id={id("productCode")}
          value={shown.code}
          readOnly
          disabled
          className="font-mono text-sm"
          placeholder={value.sourceDocumentId && !shown.code ? "Product not set" : "Filled from the document"}
          data-testid="input-product-code"
        />
      </Field>
      </>
      )}
      <Field id={id("productSkuCode")} label="Product SKU code" hint={selected ? "From the document" : withoutDocs && pickedSku ? "From the Product Master" : undefined}>
        <Input
          id={id("productSkuCode")}
          value={value.productSkuCode || pickedSku?.code || ""}
          readOnly
          disabled
          className="font-mono text-sm"
          placeholder="Filled from the document"
        />
      </Field>
      {withoutDocs ? (
        <Field id={id("language")} label="Language *" hint="The language of this email.">
          <select
            id={id("language")}
            value={value.language}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, language: e.target.value === "Hindi" || e.target.value === "Other" ? e.target.value : "English" })}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            data-testid="select-language"
          >
            <option value="English">English</option>
            <option value="Hindi">Hindi</option>
            <option value="Other">Other</option>
          </select>
        </Field>
      ) : (
        <Field id={id("language")} label="Language" hint={selected ? "From the document" : undefined}>
          <Input id={id("language")} value={selected || value.sourceDocumentId ? value.language : ""} readOnly disabled placeholder="Filled from the document" />
        </Field>
      )}
      <Field id={id("contentKind")} label="Content" hint={selected ? "From the document" : undefined}>
        <Input id={id("contentKind")} value={withoutDocs ? "Promotional" : selected ? (sourceKind === "non_promotional" ? "Non-promotional" : "Promotional") : ""} readOnly disabled placeholder="Filled from the document" />
      </Field>
      {sourceKind === "non_promotional" && (
        <Field id={id("consentCheck")} label="Consent" hint="Non-promotional only. A doctor who opted out never receives it.">
          <select
            id={id("consentCheck")}
            value={value.consentCheck}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, consentCheck: e.target.value === "not_required" ? "not_required" : "required" })}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          >
            <option value="required">Opt-in required</option>
            <option value="not_required">Opt-in not required (medical information, service email)</option>
          </select>
        </Field>
      )}
      <Field id={id("mlrReference")} label="MLR reference" hint={selected ? "Latest approval code of the document" : withoutDocs ? "The email's own approval code" : undefined}>
        <Input
          id={id("mlrReference")}
          value={value.mlrReference}
          readOnly
          disabled
          className="font-mono text-sm"
          placeholder={withoutDocs ? "Set when MLR approves the email" : "Filled from the document"}
        />
      </Field>

      {!withoutDocs && (
      <Field
        id={id("allowedContent")}
        label="Documents reps may attach (optional)"
        hint={brand ? `Other distributed ${brand} documents. Each appears as a view-only CMS link where {{attachments}} sits.` : "Select a brand first."}
        error={errors.allowedContentCmsDocumentIds}
        className="sm:col-span-2"
      >
        <SearchableMultiSelect
          id={id("allowedContent")}
          values={value.allowedContent}
          onChange={(vals) => onChange({ ...value, allowedContent: vals })}
          options={attachmentOptions}
          placeholder="Select distributed documents"
          searchPlaceholder="Search distributed documents…"
          emptyLabel="No distributed documents found."
          disabled={disabled || docsQuery.isLoading || noDocs || !brand}
          testId="select-allowed-attachments"
        />
      </Field>
      )}
      <FieldsEditor
        fields={value.fields}
        onChange={(fields) => onChange({ ...value, fields })}
        error={errors.fields}
        disabled={disabled}
        idPrefix={idPrefix}
      />
    </div>
  );
}
