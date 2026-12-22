import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, Library } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import {
  binderDefaultValues, divisionAwareDefaults, fileIntoBinder, useBinderFromQuery,
} from "@/components/binders/binderContext";
import { sectionLabel, type BinderDetail } from "@/components/binders/binderApi";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { PRIORITIES, PRIORITY_META, type Priority } from "@/components/documents/PriorityBadge";
import MetadataSuggest from "@/components/ai/MetadataSuggest";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  RELATIONAL_PICKER_TYPES,
  RelationalReferenceFields,
} from "@/components/documents/RelationalReferenceFields";
// The dynamic-field renderer used to live inline in this file; it is shared
// with the multi-file upload grid (pages/documents/upload-multiple.tsx) so both
// render and validate exactly the same fields.
import {
  FieldRenderer,
  UNSUPPORTED_TYPES,
  renderReviewValue,
  validateDynamicFields,
  type FieldDef,
} from "@/components/documents/DocumentFieldRenderer";

interface ObjectTypeMini {
  id: number; name: string; slug: string; description: string | null;
  content_type_flag: "promotional" | "non_promotional" | null;
}
interface SchemaResp { object_type: ObjectTypeMini; fields: FieldDef[] }
// Active workflows (lifecycles) for an object type. When more than one exists
// (e.g. Wockhardt's Promotional Material has V1 + V2), the wizard shows a
// picker; otherwise the single workflow is used implicitly.
interface LifecycleMini { id: number; name: string; slug: string; version: number }

// Read-only preview of what creating a document of this type will do.
// Fetched on the Review step so users can confirm the numbering series +
// workflow before the document exists (type/workflow cannot change after).
interface CreationPreview {
  object_type_id: number;
  object_type_name: string;
  id_prefix: string;
  number_series: string;
  next_document_number: string;
  workflow: { id: number; name: string; version: number };
  first_stage_name: string;
  stages: string[];
}

// Step 27: standard content taxonomy row from GET /api/content-types?active=1
interface ContentTypeRow {
  id: number; type_code: string; type_label: string;
  description: string | null; category: string | null;
  display_order: number;
  content_type_flag: "promotional" | "non_promotional" | null;
}

function formatContentFlag(flag: "promotional" | "non_promotional" | null | undefined): string | null {
  if (flag === "non_promotional") return "Non-Promotional";
  if (flag === "promotional") return "Promotional";
  return null;
}
export default function NewDocument() {
  const navigate = useNavigate();
  const { toast } = useToast();

  const otsQ = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectTypeMini[]>("/api/object-types"),
  });

  const ots = otsQ.data ?? [];

  // CMS-73: the content-type step is ALWAYS shown, even when only one option is
  // available. This used to auto-pick a lone ObjectType and jump straight to
  // Details, which made sense when every tenant had exactly one. Now that the
  // list is filtered by the role's content access, "exactly one" is the normal
  // case for a promotional-only user — and auto-picking silently removed their
  // type-selection step, so the wizard showed only Details and Review. Users
  // need to see which kind of material they are creating, and the step count
  // must not change depending on who is logged in.
  const [picked, setPicked] = useState<number | null>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const pickedType = ots.find((o) => o.id === picked);

  // "Create new document here" from a binder page: ?binder_id= pre-fills the
  // binder's context defaults (editable) and files the new document into it.
  const [searchParams] = useSearchParams();
  const { binderId, detail: binderDetail } = useBinderFromQuery(searchParams.get("binder_id"));
  // A planned-document slot (binder templates): its title, content type and
  // document type pre-fill the form, and saving fills the slot.
  const plannedRaw = searchParams.get("planned_slot_id");
  const plannedId = plannedRaw && /^\d+$/.test(plannedRaw) ? Number(plannedRaw) : null;
  const plannedQ = useQuery({
    queryKey: ["binder-planned", plannedId],
    queryFn: () => apiFetch<{ planned: { id: number; binder_id: number; title: string; object_type_id: number | null; document_type_id: number | null; resulting_document_id: number | null } }>(`/api/document-binders/planned/${plannedId}`),
    enabled: plannedId != null,
  });
  const planned = plannedQ.data?.planned ?? null;
  useEffect(() => {
    if (planned?.object_type_id && picked == null && ots.some((o) => o.id === planned.object_type_id)) {
      setPicked(planned.object_type_id);
      setStep(2);
    }
  }, [planned, ots, picked]);

  return (
    <div className="p-8 max-w-4xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <button onClick={() => navigate("/app/documents")} className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-2">
            <ArrowLeft className="h-3.5 w-3.5" /> Documents
          </button>
          <h1 className="text-2xl font-semibold">
            New Document{step !== 1 && pickedType?.name ? ` (${pickedType.name})` : ""}
          </h1>
        </div>
        <StepIndicator step={step} />
      </div>

      {binderId != null && binderDetail && (
        <div className="mb-4 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900 flex items-start gap-2" data-testid="new-doc-binder-banner">
          <Library className="h-4 w-4 mt-0.5 shrink-0" />
          <p>
            The new document will be filed in{" "}
            <b>{sectionLabel(binderDetail.binder, binderDetail.show_section_numbers)}</b>.
            {" "}Its brand, molecule, therapy area and country defaults are pre-filled — change them if they do not apply.
          </p>
        </div>
      )}

      {step === 1 && (
        <PickObjectTypeStep
          objectTypes={ots}
          loading={otsQ.isLoading}
          onPick={(id) => { setPicked(id); setStep(2); }}
        />
      )}
      {picked != null && (step === 2 || step === 3) && (
        <FillFormStep
          objectTypeId={picked}
          objectTypeName={pickedType?.name ?? ""}
          objectTypeContentFlag={pickedType?.content_type_flag ?? null}
          reviewing={step === 3}
          onBack={() => setStep(1)}
          onNext={() => setStep(3)}
          onEdit={() => setStep(2)}
          binder={binderDetail?.effective_defaults ?? null}
          initialTitle={planned?.title ?? ""}
          initialDocumentTypeId={planned?.document_type_id ?? null}
          onCreated={async (id) => {
            if (planned && planned.resulting_document_id === null) {
              try {
                await apiPost(`/api/document-binders/planned/${planned.id}/fill`, { document_id: id });
                toast({ title: "Document created and the planned slot filled" });
                navigate(`/app/binders/${planned.binder_id}`);
                return;
              } catch (e) {
                toast({ title: "Document created, but the planned slot could not be filled", description: (e as Error).message, variant: "destructive" });
              }
            } else if (binderId != null) {
              try {
                await fileIntoBinder(binderId, id);
                toast({ title: "Document created and filed in the binder" });
                navigate(`/app/binders/${binderId}`, { state: { createdDocumentId: id } });
                return;
              } catch (e) {
                toast({ title: "Document created, but it could not be filed in the binder", description: (e as Error).message, variant: "destructive" });
              }
            } else {
              toast({ title: "Document created" });
            }
            navigate(`/app/documents/${id}`);
          }}
        />
      )}
    </div>
  );
}

// CMS-73: always three steps. The count previously collapsed to two when the
// tenant had a single ObjectType, which meant the wizard looked structurally
// different depending on the user's content access once the list became filtered.
function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  const labels = [["1", "Type"], ["2", "Details"], ["3", "Review"]] as const;
  const effective = step;
  return (
    <div className="flex items-center gap-2 text-xs">
      {labels.map(([n, lbl], i) => {
        const idx = i + 1;
        const active = idx === effective;
        const done = idx < effective;
        return (
          <div key={n} className="flex items-center gap-2">
            <span className={cn(
              "h-6 w-6 rounded-full flex items-center justify-center font-medium",
              active && "bg-primary text-primary-foreground",
              done && "bg-emerald-100 text-emerald-700",
              !active && !done && "bg-muted text-muted-foreground",
            )}>{done ? <Check className="h-3.5 w-3.5" /> : n}</span>
            <span className={cn(active ? "font-medium" : "text-muted-foreground")}>{lbl}</span>
            {i < labels.length - 1 && <span className="text-muted-foreground mx-1">→</span>}
          </div>
        );
      })}
    </div>
  );
}

function PickObjectTypeStep({ objectTypes, loading, onPick }: {
  objectTypes: ObjectTypeMini[]; loading: boolean; onPick: (id: number) => void;
}) {
  if (loading) return <div className="text-muted-foreground">Loading…</div>;
  if (objectTypes.length === 0) {
    // CMS-73: this list is filtered by the role's content-type access, so an
    // empty list can mean either "none defined" or "none you may work in".
    // Don't assert the first — it sends the user to an admin screen that already
    // has content types in it.
    return (
      <Card className="p-6">
        <p className="text-sm text-muted-foreground">
          There are no content types available to you. This is either because none are
          configured yet, or because your role does not cover the ones that exist.
          Ask a Tenant Admin to check{" "}
          <Link to="/app/admin/content-types" className="underline">Content Types</Link>{" "}
          and your role&apos;s content access.
        </p>
      </Card>
    );
  }
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {objectTypes.map((ot) => (
        <button
          key={ot.id}
          onClick={() => onPick(ot.id)}
          className="text-left p-5 rounded-md border bg-card hover:border-primary hover:bg-primary/5 transition-colors"
        >
          <div className="font-medium">{ot.name}</div>
          {ot.description && <div className="text-sm text-muted-foreground mt-1">{ot.description}</div>}
        </button>
      ))}
    </div>
  );
}

function validateDocumentForm(params: {
  title: string;
  documentTypeId: number | null;
  divisions: Array<{ id: number; name: string; slug: string }>;
  divisionId: number | null;
  methods: Array<{ id: number; name: string; slug: string }>;
  methodIds: number[];
  fields: FieldDef[];
  values: Record<string, unknown>;
}): Record<string, string> {
  const { title, documentTypeId, divisions, divisionId, methods, methodIds, fields, values } = params;
  const errs: Record<string, string> = {};
  if (!title.trim()) errs.__title = "Title is required";
  if (documentTypeId == null) errs.__document_type = "Document type is required";
  if (divisions.length > 0 && divisionId == null) errs.__division = "Division is required";
  if (methods.length > 0 && methodIds.length === 0) errs.__method_ids = "At least one method of delivery is required";
  Object.assign(errs, validateDynamicFields(fields, values));
  return errs;
}

const DOC_TYPE_FIELD_MIN_PX = 36;
const DOC_TYPE_FIELD_MAX_PX = 280;

/** Grows to fit the selected description; the corner grip still lets the user resize. */
function ResizableFieldShell({
  resizable,
  resetKey,
  invalid,
  children,
}: {
  resizable: boolean;
  resetKey: string | number;
  invalid?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const userResizedRef = useRef(false);

  const fitToContent = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (!resizable) {
      el.style.height = `${DOC_TYPE_FIELD_MIN_PX}px`;
      return;
    }
    el.style.height = "auto";
    const next = Math.min(
      DOC_TYPE_FIELD_MAX_PX,
      Math.max(DOC_TYPE_FIELD_MIN_PX, el.scrollHeight + 4),
    );
    el.style.height = `${next}px`;
  }, [resizable]);

  useEffect(() => {
    userResizedRef.current = false;
    const id = requestAnimationFrame(() => fitToContent());
    return () => cancelAnimationFrame(id);
  }, [resetKey, fitToContent]);

  useEffect(() => {
    const onResize = () => {
      if (!userResizedRef.current) fitToContent();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fitToContent]);

  const onGripPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const el = ref.current;
    if (!el) return;
    userResizedRef.current = true;
    const startY = e.clientY;
    const startH = el.getBoundingClientRect().height;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(
        DOC_TYPE_FIELD_MAX_PX,
        Math.max(DOC_TYPE_FIELD_MIN_PX, startH + ev.clientY - startY),
      );
      el.style.height = `${next}px`;
    };
    const onUp = () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div
      ref={ref}
      className={cn(
        "relative min-h-9 w-full overflow-hidden rounded-md border bg-transparent shadow-sm",
        invalid ? "border-red-500" : "border-input",
        "focus-within:ring-1 focus-within:ring-ring",
      )}
    >
      {children}
      {resizable && (
        <button
          type="button"
          aria-label="Drag to adjust field height"
          title="Drag to adjust field height"
          className="absolute bottom-0 right-0 z-10 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-px text-muted-foreground/80 hover:text-foreground"
          onPointerDown={onGripPointerDown}
        >
          <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden>
            <path
              d="M2 10 L10 2 M6 10 L10 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </div>
  );
}

function FillFormStep({ objectTypeId, objectTypeName, objectTypeContentFlag, reviewing, onBack, onNext, onEdit, onCreated, binder = null, initialTitle = "", initialDocumentTypeId = null }: {
  objectTypeId: number;
  objectTypeName: string;
  objectTypeContentFlag: "promotional" | "non_promotional" | null;
  reviewing: boolean;
  onBack: () => void;
  onNext: () => void;
  onEdit: () => void;
  onCreated: (id: number) => void | Promise<void>;
  /** Binder context defaults (own or inherited) that pre-fill empty fields (editable). */
  binder?: BinderDetail["effective_defaults"] | null;
  /** From a planned-document slot (editable). */
  initialTitle?: string;
  initialDocumentTypeId?: number | null;
}) {
  const schemaQ = useQuery({
    queryKey: ["object-type-schema", objectTypeId],
    queryFn: () => apiFetch<SchemaResp>(`/api/object-types/${objectTypeId}/schema`),
  });
  // Step 27: standardized content-type taxonomy - required for every new doc.
  // CMS-210: filtered server-side to the Document Types an admin has linked
  // to this Content Type (object_type_id), via object_type_document_types.
  const contentTypesQ = useQuery({
    queryKey: ["content-types", "active", objectTypeId],
    queryFn: () => apiFetch<ContentTypeRow[]>(`/api/content-types?active=1&object_type_id=${objectTypeId}`),
  });
  // Divisions - required for every new doc (app-layer validation).
  interface DivisionMini { id: number; name: string; slug: string }
  const divisionsQ = useQuery({
    queryKey: ["divisions", "active"],
    queryFn: () => apiFetch<DivisionMini[]>("/api/divisions?active=1"),
  });
  const divisions = divisionsQ.data ?? [];

  // Methods of Delivery - optional multi-select (required when tenant has methods).
  interface MethodMini { id: number; name: string; slug: string }
  const methodsQ = useQuery({
    queryKey: ["methods-of-delivery", "active"],
    queryFn: () => apiFetch<MethodMini[]>("/api/methods-of-delivery?active=1"),
  });
  const methods = methodsQ.data ?? [];
  // Active workflows for this object type. Picker shown only when >1 exists;
  // defaults to the first (lowest version = original workflow).
  const lifecyclesQ = useQuery({
    queryKey: ["object-type-lifecycles", objectTypeId],
    queryFn: () => apiFetch<LifecycleMini[]>(`/api/object-types/${objectTypeId}/lifecycles`),
  });
  const lifecycles = useMemo(() => lifecyclesQ.data ?? [], [lifecyclesQ.data]);
  const [lifecycleId, setLifecycleId] = useState<number | null>(null);
  useEffect(() => {
    if (lifecycleId == null && lifecycles.length > 0) setLifecycleId(lifecycles[0].id);
  }, [lifecycles, lifecycleId]);

  // Creation guardrail preview — fetched once the workflow choice is resolved
  // so the Review step can confirm the numbering series + approval workflow.
  const previewQ = useQuery({
    queryKey: ["creation-preview", objectTypeId, lifecycleId],
    queryFn: () => {
      const lcSuffix = lifecycleId != null ? "?lifecycle_id=" + String(lifecycleId) : "";
      return apiFetch<CreationPreview>(`/api/object-types/${objectTypeId}/creation-preview` + lcSuffix);
    },
    enabled: lifecycles.length === 0 ? !lifecyclesQ.isLoading : lifecycleId != null,
  });
  const preview = previewQ.data ?? null;

  const [values, setValues] = useState<Record<string, unknown>>({});
  const [title, setTitle] = useState(initialTitle);
  const [documentTypeId, setDocumentTypeId] = useState<number | null>(initialDocumentTypeId);
  const [divisionId, setDivisionId] = useState<number | null>(null);
  // Migration 051 — task priority. Defaults to 'medium', matching the column.
  const [priority, setPriority] = useState<Priority>("medium");
  const [methodIds, setMethodIds] = useState<number[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const fields = schemaQ.data?.fields ?? [];

  // Binder context defaults: applied once, to empty fields only, when the
  // form's schema arrives — and re-applied (still only to empty fields) after
  // the division changes, because choosing a division clears the product
  // hierarchy. Every pre-filled value stays editable.
  const binderDefaultsApplied = useRef(false);
  useEffect(() => {
    if (!binder || binderDefaultsApplied.current || !schemaQ.data) return;
    binderDefaultsApplied.current = true;
    setValues((v) => ({ ...v, ...binderDefaultValues(schemaQ.data!.fields, binder, v) }));
  }, [binder, schemaQ.data]);
  // Defend against a non-array payload (e.g. {} from a mis-awaited API) so
  // the form never crashes with "contentTypes is not iterable". The server already
  // returns only the Document Types an admin linked to this material type, so the
  // list is shown as it is: a document type's own promotional flag neither hides it
  // nor changes the content type of the document (that is the material type's).
  const contentTypes = Array.isArray(contentTypesQ.data) ? contentTypesQ.data : [];
  const selectedDocumentType = contentTypes.find((ct) => ct.id === documentTypeId);
  // Group taxonomy by category, preserving the server-sent display_order within each group.
  const groupedContentTypes = useMemo(() => {
    const m = new Map<string, ContentTypeRow[]>();
    for (const r of contentTypes) {
      const k = r.category ?? "Other";
      const arr = m.get(k) ?? [];
      arr.push(r);
      m.set(k, arr);
    }
    return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [contentTypes]);

  function setField(slug: string, value: unknown) {
    setValues((v) => ({ ...v, [slug]: value }));
    setErrors((e) => { const n = { ...e }; delete n[slug]; return n; });
  }

  function validate(): boolean {
    const errs = validateDocumentForm({ title, documentTypeId, divisions, divisionId, methods, methodIds, fields, values });
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function submit() {
    setServerError(null);
    if (!validate()) return;
    setSubmitting(true);
    try {
      const res = await apiPost<{ id: number }>("/api/documents", {
        object_type_id: objectTypeId,
        title: title.trim(),
        data: values,
        document_type_id: documentTypeId,
        ...(divisionId != null ? { division_id: divisionId } : {}),
        priority,
        ...(methodIds.length > 0 ? { method_ids: methodIds } : {}),
        // Always send the user's selected workflow when one is resolved so the
        // explicit choice flows through; if omitted the server deterministically
        // defaults to the original (lowest-version) lifecycle.
        ...(lifecycleId != null ? { lifecycle_id: lifecycleId } : {}),
      });
      await onCreated(res.id);
    } catch (e) {
      setServerError((e as Error).message);
      setSubmitting(false);
    }
  }

  if (schemaQ.isLoading) return <div className="text-muted-foreground">Loading form…</div>;
  if (schemaQ.error) return <div className="text-red-600">Failed to load form: {(schemaQ.error as Error).message}</div>;

  return (
    <div>
      {!reviewing && (
        <Card className="p-6 space-y-5">
          <div className="space-y-1.5">
            <Label htmlFor="doc-title">Title <span className="text-red-600">*</span></Label>
            <Input
              id="doc-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Internal title for this document"
            />
            {errors.__title && <p className="text-xs text-red-600">{errors.__title}</p>}
          </div>

          {/* F8/F5 — classify the title (plus any free-text already entered)
              against this tenant's own taxonomy and pre-fill what it can. The
              author still confirms every value; see MetadataSuggest. */}
          <MetadataSuggest
            getText={() => {
              const extra = Object.values(values)
                .filter((v): v is string => typeof v === "string" && v.trim().length > 3)
                .join("\n");
              return [title, extra].filter(Boolean).join("\n");
            }}
            onApply={(applied) => {
              // A suggested document type is taken only if this material type offers it: it never puts in a type the
              // author could not have chosen from the list.
              if (typeof applied.content_type_id === "number" && contentTypes.some((ct) => ct.id === applied.content_type_id)) {
                setDocumentTypeId(applied.content_type_id);
                setErrors((e) => { const n = { ...e }; delete n.__document_type; return n; });
              }
              if (typeof applied.priority === "string") {
                setPriority(applied.priority as Priority);
              }
              // Brand / molecule / therapy / indication live in the dynamic
              // per-object-type field payload, keyed by field slug. Only set a
              // key the schema actually declares, so applying a suggestion can
              // never smuggle an unknown field into `data`.
              const slugs = new Set(fields.map((f) => f.slug));
              const intoValues: Record<string, unknown> = {};
              const map: Record<string, string> = {
                brand_id: "brand_id",
                molecule_id: "molecule_id",
                therapy_id: "therapy_area_id",
                indication_id: "indication_id",
              };
              for (const [from, slug] of Object.entries(map)) {
                if (applied[from] !== undefined && slugs.has(slug)) intoValues[slug] = applied[from];
              }
              if (Object.keys(intoValues).length > 0) {
                setValues((v) => ({ ...v, ...intoValues }));
              }
            }}
          />

          {/* Step 27: standard document-type taxonomy - required, grouped by category.
               The content type (Promotional / Non-Promotional) is the one of the material type
               chosen in step 1; picking a Document Type never changes it. */}
          <div className="space-y-1.5">
            <Label htmlFor="doc-document-type">Document Type <span className="text-red-600">*</span></Label>
            <ResizableFieldShell
              resizable={Boolean(selectedDocumentType?.description)}
              resetKey={documentTypeId ?? "empty"}
              invalid={Boolean(errors.__document_type)}
            >
              <Select
                value={documentTypeId == null ? "" : String(documentTypeId)}
                onValueChange={(v) => {
                  setDocumentTypeId(v ? Number(v) : null);
                  setErrors((e) => { const n = { ...e }; delete n.__document_type; return n; });
                }}
              >
                <SelectTrigger
                  id="doc-document-type"
                  disabled={contentTypesQ.isLoading}
                  className="h-auto min-h-9 w-full items-start whitespace-normal rounded-[5px] border-0 py-2 shadow-none focus:ring-0 focus:ring-offset-0 [&>span]:line-clamp-none"
                >
                  {selectedDocumentType ? (
                    <span
                      className="min-w-0 flex-1 whitespace-normal break-words pr-6 text-left leading-snug [overflow-wrap:anywhere]"
                      title={
                        selectedDocumentType.description
                          ? `${selectedDocumentType.type_label} - ${selectedDocumentType.description}`
                          : selectedDocumentType.type_label
                      }
                    >
                      <span className="font-medium">{selectedDocumentType.type_label}</span>
                      {selectedDocumentType.description ? (
                        <span className="text-xs font-normal text-muted-foreground">
                          {" - "}{selectedDocumentType.description}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <SelectValue placeholder={contentTypesQ.isLoading ? "Loading document types…" : "Select the document type for this document"} />
                  )}
                </SelectTrigger>
                <SelectContent className="max-h-[min(24rem,var(--radix-select-content-available-height))] w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-trigger-width)] overflow-x-hidden">
                  {contentTypesQ.isLoading ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">
                      Loading document types…
                    </div>
                  ) : groupedContentTypes.length === 0 ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">
                      No document types available for this content type.
                    </div>
                  ) : (
                    groupedContentTypes.map(([category, group]) => (
                      <div key={category}>
                        <div className="px-2 py-1.5 text-[10px] uppercase tracking-wide font-semibold text-muted-foreground bg-muted/40">
                          {category}
                        </div>
                        {group.map((r) => (
                          <SelectItem
                            key={r.id}
                            value={String(r.id)}
                            textValue={r.type_label}
                            description={r.description || undefined}
                          >
                            {r.type_label}
                          </SelectItem>
                        ))}
                      </div>
                    ))
                  )}
                </SelectContent>
              </Select>
            </ResizableFieldShell>
            {errors.__document_type && <p className="text-xs text-red-600">{errors.__document_type}</p>}
          </div>
          {/* Division picker - required when tenant has divisions configured */}
          {divisions.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="doc-division">Division <span className="text-red-600">*</span></Label>
              <Select
                value={divisionId == null ? "" : String(divisionId)}
                onValueChange={(v) => {
                  setDivisionId(v ? Number(v) : null);
                  // Brand options are division-scoped — clear product hierarchy on change.
                  const cleared: Record<string, unknown> = { ...values };
                  for (const f of fields) {
                    if (RELATIONAL_PICKER_TYPES.has(f.field_type) || f.field_type === "sku_picker") {
                      setField(f.slug, f.field_type === "sku_picker" ? [] : null);
                      cleared[f.slug] = f.field_type === "sku_picker" ? [] : null;
                    }
                  }
                  if (binder && v) {
                    void divisionAwareDefaults(fields, binder, cleared, Number(v)).then((d) => {
                      if (Object.keys(d).length > 0) setValues((cur) => ({ ...cur, ...d }));
                    });
                  }
                  setErrors((e) => { const n = { ...e }; delete n.__division; return n; });
                }}
              >
                <SelectTrigger id="doc-division">
                  <SelectValue placeholder={divisionsQ.isLoading ? "Loading divisions…" : "Select the division"} />
                </SelectTrigger>
                <SelectContent>
                  {divisions.map((d) => (
                    <SelectItem key={d.id} value={String(d.id)}>{d.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errors.__division && <p className="text-xs text-red-600">{errors.__division}</p>}
            </div>
          )}

          {/* Priority picker (migration 051) — drives the SLA multiplier on every
              stage this document passes through, and the My Tasks ordering. */}
          <div className="space-y-1.5">
            <Label htmlFor="doc-priority">Priority</Label>
            <Select value={priority} onValueChange={(v) => setPriority(v as Priority)}>
              <SelectTrigger id="doc-priority" data-testid="select-doc-priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRIORITIES.map((p) => (
                  <SelectItem key={p} value={p}>{PRIORITY_META[p].label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Urgent and High shorten every stage deadline by that stage&rsquo;s configured
              multiplier and sort the document to the top of reviewers&rsquo; task lists.
            </p>
          </div>

          {/* Workflow picker - only when this object type has >1 active workflow */}
          {lifecycles.length > 1 && (
            <div className="space-y-1.5">
              <Label htmlFor="doc-workflow">Workflow <span className="text-red-600">*</span></Label>
              <Select
                value={lifecycleId == null ? "" : String(lifecycleId)}
                onValueChange={(v) => setLifecycleId(v ? Number(v) : null)}
              >
                <SelectTrigger id="doc-workflow">
                  <SelectValue placeholder="Select the approval workflow" />
                </SelectTrigger>
                <SelectContent>
                  {lifecycles.map((l) => (
                    <SelectItem key={l.id} value={String(l.id)} textValue={l.name}>
                      <div className="flex items-center gap-2">
                        <span>{l.name}</span>
                        <span className="text-[10px] uppercase tracking-wide opacity-60">v{l.version}</span>
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Choose which approval process this document follows. This cannot be changed later.
              </p>
            </div>
          )}

          <RelationalReferenceFields
            fields={fields}
            values={values}
            errors={errors}
            onFieldChange={setField}
            divisionId={divisionId}
            requireDivision={divisions.length > 0}
          />

          {/* SKU sits directly under Molecule (relational group), before Country / other fields. */}
          {fields.filter((f) => f.field_type === "sku_picker").map((f) => (
            <FieldRenderer
              key={f.id}
              field={f}
              value={values[f.slug]}
              error={errors[f.slug]}
              onChange={(v) => setField(f.slug, v)}
              allValues={values}
              allFields={fields}
            />
          ))}

          {/* Method of Delivery - multi-select, required when tenant has methods configured */}
          {methods.length > 0 && (
            <div className="space-y-1.5">
              <Label>Method of Delivery <span className="text-red-600">*</span></Label>
              <div className="border rounded-md p-2 space-y-1 max-h-48 overflow-y-auto">
                {methods.map((m) => {
                  const checked = methodIds.includes(m.id);
                  return (
                    <label key={m.id} className="flex items-center gap-2 text-sm cursor-pointer">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(c) => {
                          setMethodIds(c ? [...methodIds, m.id] : methodIds.filter((x) => x !== m.id));
                          setErrors((e) => { const n = { ...e }; delete n.__method_ids; return n; });
                        }}
                      />
                      {m.name}
                    </label>
                  );
                })}
              </div>
              {errors.__method_ids && <p className="text-xs text-red-600">{errors.__method_ids}</p>}
            </div>
          )}

          {fields.filter((f) => !RELATIONAL_PICKER_TYPES.has(f.field_type) && f.field_type !== "sku_picker").map((f) => (
            <FieldRenderer
              key={f.id}
              field={f}
              value={values[f.slug]}
              error={errors[f.slug]}
              onChange={(v) => setField(f.slug, v)}
              allValues={values}
              allFields={fields}
            />
          ))}
          {fields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              This content type has no fields configured yet. Ask an admin to add fields in{" "}
              <Link to="/app/admin/content-types" className="underline">Content Types</Link>.
            </p>
          )}
          <div className="flex justify-between pt-2">
            <Button variant="outline" onClick={onBack}>
              <ArrowLeft className="h-4 w-4 mr-1.5" /> Back
            </Button>
            <Button onClick={() => { if (validate()) onNext(); }}>
              Review <ArrowRight className="h-4 w-4 ml-1.5" />
            </Button>
          </div>
        </Card>
      )}

      {reviewing && (
        <Card className="p-6 space-y-4">
          <h2 className="font-semibold text-lg">Review</h2>

          {/* Creation guardrail — confirm numbering series + workflow before
              the document is created (type/workflow cannot change afterwards). */}
          {preview ? (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm space-y-1">
              <p className="font-medium text-amber-900">Please confirm before creating</p>
              <p className="text-amber-900">
                This will create{" "}
                <span className="font-mono font-semibold">{preview.next_document_number}</span>{" "}
                (series <span className="font-mono">{preview.number_series}</span>) as{" "}
                <span className="font-semibold">{preview.object_type_name}</span> and route it
                through the <span className="font-semibold">{preview.workflow.name}</span> workflow,
                starting at the <span className="font-semibold">{preview.first_stage_name}</span> stage.
              </p>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {preview.stages.map((s, i) => (
                  <span key={`${s}-${i}`} className="flex items-center gap-1.5">
                    <span
                      className={cn(
                        "px-2 py-0.5 rounded-full border text-xs",
                        i === 0
                          ? "bg-amber-200/70 border-amber-400 font-semibold text-amber-900"
                          : "bg-white/70 border-amber-300 text-amber-800",
                      )}
                    >
                      {s}
                    </span>
                    {i < preview.stages.length - 1 && (
                      <ArrowRight className="h-3 w-3 text-amber-500" />
                    )}
                  </span>
                ))}
              </div>
              <p className="text-xs text-amber-800 pt-1">
                The content type and workflow cannot be changed after creation. If this is not
                the right type, go back and pick a different one.
              </p>
            </div>
          ) : previewQ.isLoading ? (
            <div className="rounded-md border bg-muted/40 p-4 text-sm text-muted-foreground">
              Loading creation summary…
            </div>
          ) : previewQ.isError ? (
            <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
              Could not load the creation summary ({(previewQ.error as Error).message}). You can
              still create the document, but double-check the content type before proceeding.
            </div>
          ) : null}

          <dl className="divide-y">
            <div className="grid grid-cols-3 py-2 text-sm">
              <dt className="text-muted-foreground">Title</dt>
              <dd className="col-span-2">{title}</dd>
            </div>
            {objectTypeName && (
              <div className="grid grid-cols-3 py-2 text-sm">
                <dt className="text-muted-foreground">Content Type</dt>
                <dd className="col-span-2">{objectTypeName}</dd>
              </div>
            )}
            {formatContentFlag(objectTypeContentFlag) && (
              <div className="grid grid-cols-3 py-2 text-sm">
                {/* The promotional flag of the type above (the admin screen calls it "Content classification"). */}
                <dt className="text-muted-foreground">Content classification</dt>
                <dd className="col-span-2">{formatContentFlag(objectTypeContentFlag)}</dd>
              </div>
            )}
            {selectedDocumentType && (
              <div className="grid grid-cols-3 py-2 text-sm">
                <dt className="text-muted-foreground">Document Type</dt>
                <dd className="col-span-2">
                  {selectedDocumentType.type_label}
                  {selectedDocumentType.category ? ` · ${selectedDocumentType.category}` : ""}
                </dd>
              </div>
            )}
            {divisionId != null && (
              <div className="grid grid-cols-3 py-2 text-sm">
                <dt className="text-muted-foreground">Division</dt>
                <dd className="col-span-2">{divisions.find((d) => d.id === divisionId)?.name ?? divisionId}</dd>
              </div>
            )}
            {methodIds.length > 0 && (
              <div className="grid grid-cols-3 py-2 text-sm">
                <dt className="text-muted-foreground">Method of Delivery</dt>
                <dd className="col-span-2">{methodIds.map((id) => methods.find((m) => m.id === id)?.name ?? id).join(", ")}</dd>
              </div>
            )}
            {fields.filter((f) => !UNSUPPORTED_TYPES.has(f.field_type)).map((f) => (
              <div key={f.id} className="grid grid-cols-3 py-2 text-sm">
                <dt className="text-muted-foreground">{f.name}</dt>
                <dd className="col-span-2">{renderReviewValue(f, values[f.slug])}</dd>
              </div>
            ))}
          </dl>
          {serverError && (
            <p className="text-sm text-red-600 border border-red-200 bg-red-50 p-2 rounded">
              {serverError}
            </p>
          )}
          <div className="flex justify-between pt-2">
            <Button variant="outline" onClick={onEdit} disabled={submitting}>
              <ArrowLeft className="h-4 w-4 mr-1.5" /> Edit
            </Button>
            <Button onClick={submit} disabled={submitting}>
              {submitting ? "Creating…" : "Create document"}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
