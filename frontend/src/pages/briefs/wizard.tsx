import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertTriangle, ArrowLeft, ArrowRight, Check, Download, FileText, Lightbulb, Save,
  ShieldCheck, Sparkles, Wand2,
} from "lucide-react";
import { BRIEF_GUIDANCE } from "@/lib/briefGuidance";
import { ApprovedClaimsPicker } from "@/components/briefs/ApprovedClaimsPicker";
import MetadataSuggest from "@/components/ai/MetadataSuggest";
import PersonaPicker from "@/components/briefs/PersonaPicker";
import PerformanceInsightsCard from "@/components/briefs/PerformanceInsightsCard";
import VariantGenerator from "@/components/briefs/VariantGenerator";
import { SearchableSelect } from "@/components/ui/searchable-select";

// ---------------------------------------------------------------------------
// Smart Brief Wizard — Roadmap #58.
//
// A NEW PAGE, deliberately not a rewrite of GenerateFromBrief.tsx. The
// reasoning is recorded in pages/briefs/index.tsx's header; the short version
// is that the one-shot screen is a different job (I know what I want, generate
// it) and folding it in would have made every quick generation first create a
// persisted brief row.
//
// The two screens share what they should: the approved-claims picker is one
// component (components/briefs/ApprovedClaimsPicker.tsx, extracted from the
// original), and "generate now" calls the same server function the one-shot
// screen does.
// ---------------------------------------------------------------------------

type FieldKey =
  | "audience_specialty" | "audience_segment" | "audience_geography"
  | "primary_message" | "supporting_messages" | "claim_ids" | "creative_direction"
  | "spec_format" | "spec_dimensions" | "spec_page_count" | "spec_duration_seconds" | "spec_channel";

type Requirement = "required" | "optional" | "hidden";

interface Brand { id: number; name: string; }
interface ObjectType { id: number; name: string; }
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }
interface ContentTaxonomyRow { id: number; type_code: string; type_label: string; }

interface Brief {
  id: number;
  brand_id: number | null;
  country_code: string | null;
  object_type_id: number | null;
  document_type_id: number | null;
  status: "draft" | "submitted";
  audience: { specialty?: string | null; segment?: string | null; geography?: string | null };
  key_messages: { primary?: string | null; supporting?: string[] };
  claim_ids: number[];
  creative_direction: string | null;
  specs: Record<string, unknown>;
  resulting_document_id: number | null;
}

interface Guidance {
  content_type_code: string;
  format_defaults: Record<string, unknown>;
  channel_guidance: string | null;
  compliance_reminders: string | null;
}

interface StepState { step: number; missing: FieldKey[]; complete: boolean; }

interface BriefEnvelope {
  brief: Brief;
  typeCode: string | null;
  guidance: Guidance | null;
  requirements: Record<FieldKey, Requirement>;
  steps: StepState[];
}

interface GenerationResult {
  documentId: number;
  documentNumber: string;
  claimsUsed: { claimId: number; claimText: string; sectionName: string | null }[];
  safetyClaimsPaired: { claimId: number; claimText: string }[];
  passed: boolean;
  preCheckSuggested: number;
  disclaimer: string;
}

const STEPS = [
  { step: 1, label: "Basics" },
  { step: 2, label: "Audience" },
  { step: 3, label: "Key Messages" },
  { step: 4, label: "Claims" },
  { step: 5, label: "Creative Direction" },
  { step: 6, label: "Specs & Format" },
  { step: 7, label: "Review & Submit" },
];

/** The `specs` sub-key each spec_* field reads, mirroring SPEC_FIELD_SUBKEY on the server. */
const SPEC_SUBKEY: Partial<Record<FieldKey, string>> = {
  spec_format: "format",
  spec_dimensions: "dimensions",
  spec_page_count: "page_count",
  spec_duration_seconds: "duration_seconds",
  spec_channel: "channel",
};

const FIELD_LABEL: Record<FieldKey, string> = {
  audience_specialty: "Specialty",
  audience_segment: "Audience segment",
  audience_geography: "Geography",
  primary_message: "Primary message",
  supporting_messages: "Supporting messages",
  claim_ids: "Approved claims",
  creative_direction: "Creative direction",
  spec_format: "Format",
  spec_dimensions: "Dimensions",
  spec_page_count: "Page / slide count",
  spec_duration_seconds: "Running time (seconds)",
  spec_channel: "Channel",
};

export default function BriefWizardPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [countryCode, setCountryCode] = useState("IND");

  const briefQ = useQuery({
    queryKey: ["brief", id],
    queryFn: () => apiFetch<BriefEnvelope>(`/api/briefs/${id}`),
    enabled: !!id,
  });

  const countriesQ = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const countryOptions = (countriesQ.data ?? []).map((country) => {
    const code = country.country_code.toUpperCase();
    return {
      value: code,
      label: country.country_name ? `${code} — ${country.country_name}` : code,
      keywords: `${country.country_name ?? ""} ${code}`,
    };
  });

  useEffect(() => {
    if (!countryCode && countryOptions.length > 0) {
      setCountryCode(countryOptions[0].value);
    }
  }, [countryCode, countryOptions]);

  const brandsQ = useQuery({ queryKey: ["brief-brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const objectTypesQ = useQuery({ queryKey: ["brief-object-types"], queryFn: () => apiFetch<ObjectType[]>("/api/object-types") });
  const subtypesQ = useQuery({ queryKey: ["content-taxonomy"], queryFn: () => apiFetch<ContentTaxonomyRow[]>("/api/content-types?active=1") });

  const [step, setStep] = useState(1);
  const [draft, setDraft] = useState<Brief | null>(null);
  const [generation, setGeneration] = useState<GenerationResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Server state is the source of truth for the FIELD CONFIGURATION (which
  // fields are required/hidden, what the defaults are) — the local copy holds
  // only the author's in-progress answers between saves.
  useEffect(() => {
    if (briefQ.data) setDraft(briefQ.data.brief);
  }, [briefQ.data]);

  const requirements = briefQ.data?.requirements;
  const guidance = briefQ.data?.guidance ?? null;
  const typeCode = briefQ.data?.typeCode ?? null;
  const fallbackGuidance = typeCode ? BRIEF_GUIDANCE[typeCode] : undefined;

  function requirementFor(key: FieldKey): Requirement {
    return requirements?.[key] ?? "optional";
  }
  function isHidden(key: FieldKey): boolean { return requirementFor(key) === "hidden"; }
  function isRequired(key: FieldKey): boolean { return requirementFor(key) === "required"; }

  const saveMut = useMutation({
    mutationFn: (patch: Partial<Brief>) => apiPatch<{ brief: Brief }>(`/api/briefs/${id}`, patch),
    onSuccess: () => { setError(null); void queryClient.invalidateQueries({ queryKey: ["brief", id] }); },
    onError: (e: Error) => setError(e.message),
  });

  const submitMut = useMutation({
    mutationFn: () => apiPost<{ brief: Brief }>(`/api/briefs/${id}/submit`, {}),
    onSuccess: () => { setError(null); void queryClient.invalidateQueries({ queryKey: ["brief", id] }); },
    onError: (e: Error) => setError(e.message),
  });

  const generateMut = useMutation({
    mutationFn: () => apiPost<{ brief: Brief; generation: GenerationResult }>(`/api/briefs/${id}/submit-and-generate`, {}),
    onSuccess: (data) => {
      setError(null);
      setGeneration(data.generation);
      void queryClient.invalidateQueries({ queryKey: ["brief", id] });
    },
    onError: (e: Error) => setError(e.message),
  });

  function patchDraft(patch: Partial<Brief>) {
    setDraft((d) => (d ? { ...d, ...patch } : d));
  }

  function setSpec(key: FieldKey, value: string) {
    const subkey = SPEC_SUBKEY[key];
    if (!subkey || !draft) return;
    const next = { ...draft.specs };
    if (value.trim() === "") delete next[subkey];
    else next[subkey] = key === "spec_page_count" || key === "spec_duration_seconds" ? Number(value) : value;
    patchDraft({ specs: next });
  }

  function specValue(key: FieldKey): string {
    const subkey = SPEC_SUBKEY[key];
    if (!subkey || !draft) return "";
    const v = draft.specs[subkey];
    return v === undefined || v === null ? "" : String(v);
  }

  function saveCurrent() {
    if (!draft) return;
    saveMut.mutate({
      brand_id: draft.brand_id, country_code: countryCode,
      object_type_id: draft.object_type_id, document_type_id: draft.document_type_id,
      audience: draft.audience, key_messages: draft.key_messages,
      claim_ids: draft.claim_ids, creative_direction: draft.creative_direction,
      specs: draft.specs,
    } as Partial<Brief>);
  }

  /**
   * Required fields gate advancing, computed locally from the same
   * `requirements` map the server validates against — so the Next button and
   * the submit endpoint agree, and the server remains the authority either way.
   */
  const missingOnStep = useMemo<FieldKey[]>(() => {
    if (!draft || !requirements) return [];
    if (step === 1) {
      return [];
    }
    const stepFields: Record<number, FieldKey[]> = {
      2: ["audience_specialty", "audience_segment", "audience_geography"],
      3: ["primary_message", "supporting_messages"],
      4: ["claim_ids"],
      5: ["creative_direction"],
      6: ["spec_format", "spec_dimensions", "spec_page_count", "spec_duration_seconds", "spec_channel"],
    };
    const filled = (key: FieldKey): boolean => {
      switch (key) {
        case "audience_specialty": return !!draft.audience.specialty?.trim();
        case "audience_segment": return !!draft.audience.segment?.trim();
        case "audience_geography": return !!draft.audience.geography?.trim();
        case "primary_message": return !!draft.key_messages.primary?.trim();
        case "supporting_messages": return (draft.key_messages.supporting ?? []).length > 0;
        case "claim_ids": return draft.claim_ids.length > 0;
        case "creative_direction": return !!draft.creative_direction?.trim();
        default: return specValue(key).trim() !== "";
      }
    };
    return (stepFields[step] ?? []).filter((k) => isRequired(k) && !filled(k));
  }, [draft, requirements, step]);

  const basicsComplete = !!draft?.brand_id && !!draft?.object_type_id
    && !!draft?.document_type_id ;
  const canAdvance = step === 1 ? basicsComplete : missingOnStep.length === 0;
  const submitted = draft?.status === "submitted";

  if (briefQ.isLoading || !draft) {
    return <p className="text-sm text-muted-foreground">Loading brief…</p>;
  }
  if (briefQ.isError) {
    return <p className="text-sm text-destructive">{(briefQ.error as Error).message}</p>;
  }

  const selectedClaims = new Set(draft.claim_ids);
  function toggleClaim(claimId: number) {
    setDraft((d) => {
      if (!d) return d;
      const next = new Set(d.claim_ids);
      if (next.has(claimId)) next.delete(claimId); else next.add(claimId);
      return { ...d, claim_ids: Array.from(next) };
    });
  }

  function field(key: FieldKey, control: React.ReactNode) {
    if (isHidden(key)) return null;
    return (
      <div key={key}>
        <Label>
          {FIELD_LABEL[key]}
          {isRequired(key)
            ? <span className="text-destructive ml-1">*</span>
            : <span className="text-muted-foreground ml-1 text-xs">(optional)</span>}
        </Label>
        {control}
      </div>
    );
  }

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Wand2 className="h-5 w-5" /> Smart Brief
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            A guided brief, adapted to the content type you pick. Saved as you go — you can leave and come back.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {/* Roadmap #60 — the formatted brief document. Plain anchors rather
              than fetch calls: both responses are files served with their own
              Content-Disposition, and the session cookie goes with the request. */}
          <a href={`/api/briefs/${id}/document?format=html`} target="_blank" rel="noreferrer">
            <Button variant="outline" size="sm"><FileText className="h-4 w-4 mr-1" /> HTML</Button>
          </a>
          <a href={`/api/briefs/${id}/document?format=pdf`}>
            <Button variant="outline" size="sm"><Download className="h-4 w-4 mr-1" /> PDF</Button>
          </a>
          <Link to="/app/briefs"><Button variant="outline" size="sm">All briefs</Button></Link>
        </div>
      </div>

      {/* Step rail */}
      <div className="flex flex-wrap gap-1">
        {STEPS.map((s) => {
          const serverStep = briefQ.data?.steps.find((x) => x.step === s.step);
          const done = serverStep?.complete ?? false;
          return (
            <button
              key={s.step}
              onClick={() => setStep(s.step)}
              className={`text-xs px-2.5 py-1.5 rounded-md border transition-colors ${
                step === s.step ? "bg-primary text-primary-foreground border-primary"
                  : done ? "bg-muted border-transparent" : "border-dashed text-muted-foreground"
              }`}
            >
              {done && step !== s.step ? <Check className="h-3 w-3 inline mr-1" /> : null}
              {s.step}. {s.label}
            </button>
          );
        })}
      </div>

      {submitted && (
        <Card className="p-3 flex items-center gap-2 border-green-600/40 bg-green-50 dark:bg-green-950/20">
          <ShieldCheck className="h-4 w-4 text-green-600 shrink-0" />
          <span className="text-sm">
            This brief has been submitted and can no longer be edited.
            {draft.resulting_document_id
              ? <> A draft document was generated from it.</>
              : <> It was saved without generating — hand it to your agency or designer.</>}
          </span>
        </Card>
      )}

      {/* Per-type guidance. Prefers the tenant's admin-configured prose
          (Roadmap #59) and falls back to the shipped BRIEF_GUIDANCE constant
          for a content type with no configured row. */}
      {(guidance?.channel_guidance || fallbackGuidance) && step !== 7 && (
        <Card className="p-3 flex items-start gap-2 bg-muted/40">
          <Lightbulb className="h-4 w-4 mt-0.5 shrink-0 text-amber-500" />
          <div className="space-y-1.5 text-sm">
            <p>{guidance?.channel_guidance ?? fallbackGuidance?.overview}</p>
            {guidance?.compliance_reminders
              ? <p className="text-muted-foreground">{guidance.compliance_reminders}</p>
              : (
                <ul className="list-disc pl-4 text-muted-foreground space-y-0.5">
                  {(fallbackGuidance?.tips ?? []).map((tip) => <li key={tip}>{tip}</li>)}
                </ul>
              )}
          </div>
        </Card>
      )}

      <Card className="p-4 space-y-4">
        {/* ---------------------------------------------------------------- */}
        {step === 1 && (
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label>Brand <span className="text-destructive">*</span></Label>
              <Select
                value={draft.brand_id ? String(draft.brand_id) : ""}
                onValueChange={(v) => patchDraft({ brand_id: Number(v), claim_ids: [] })}
                disabled={submitted}
              >
                <SelectTrigger><SelectValue placeholder="Select a brand" /></SelectTrigger>
                <SelectContent>{activeOnly(brandsQ.data, draft.brand_id).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="wiz-country">Target country <span className="text-destructive">*</span></Label>
              <SearchableSelect
                id="wiz-country"
                value={countryCode}
                onChange={(value) => setCountryCode(value.toUpperCase())}
                options={countryOptions}
                placeholder="Select a country"
                searchPlaceholder="Search country…"
                emptyLabel="No countries found."
                disabled={countriesQ.isLoading}
              />
            </div>
            <div>
              <Label>Object type <span className="text-destructive">*</span></Label>
              <Select
                value={draft.object_type_id ? String(draft.object_type_id) : ""}
                onValueChange={(v) => patchDraft({ object_type_id: Number(v) })}
                disabled={submitted}
              >
                <SelectTrigger><SelectValue placeholder="Select an object type" /></SelectTrigger>
                <SelectContent>{(objectTypesQ.data ?? []).map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label>Content subtype <span className="text-destructive">*</span></Label>
              <Select
                value={draft.document_type_id ? String(draft.document_type_id) : ""}
                onValueChange={(v) => patchDraft({ document_type_id: Number(v) })}
                disabled={submitted}
              >
                <SelectTrigger><SelectValue placeholder="Select a subtype" /></SelectTrigger>
                <SelectContent>{(subtypesQ.data ?? []).map((s) => <SelectItem key={s.id} value={String(s.id)}>{s.type_label}</SelectItem>)}</SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">
                Save after choosing — the remaining steps adapt to this content type.
              </p>
            </div>
            {/* F5 — auto-suggest the brief's metadata from whatever the author
                has already written. Applied only on an explicit click. */}
            {!submitted && (
              <div className="col-span-2">
                <MetadataSuggest
                  label="Suggest from my description"
                  hints={{ brand_id: draft.brand_id, country_code: draft.country_code }}
                  getText={() => [
                    draft.key_messages.primary ?? "",
                    ...(draft.key_messages.supporting ?? []),
                    draft.creative_direction ?? "",
                    draft.audience.specialty ?? "",
                    draft.audience.segment ?? "",
                  ].filter(Boolean).join("\n")}
                  onApply={(applied) => {
                    const patch: Partial<Brief> = {};
                    if (typeof applied.content_type_id === "number") {
                      patch.document_type_id = applied.content_type_id;
                    }
                    if (typeof applied.brand_id === "number") patch.brand_id = applied.brand_id;
                    if (Array.isArray(applied.target_countries) && applied.target_countries.length > 0) {
                      patch.country_code = String(applied.target_countries[0]).toUpperCase().slice(0, 2);
                    }
                    if (Object.keys(patch).length > 0) patchDraft(patch);
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 2 && (
          <div className="space-y-4">
            {/* F2 — personas as selectable cards. Picking one fills the
                specialty field, which is what the generator resolves the
                persona from, so the free-text inputs below stay authoritative
                and a tenant with no personas configured sees no change. */}
            <PersonaPicker
              value={draft.audience.specialty ?? null}
              disabled={submitted}
              onSelect={(persona) => patchDraft({
                audience: {
                  ...draft.audience,
                  specialty: persona.persona_name,
                  segment: draft.audience.segment ?? persona.practice_setting ?? null,
                },
              })}
            />
            {field("audience_specialty", (
              <Input
                disabled={submitted} value={draft.audience.specialty ?? ""}
                onChange={(e) => patchDraft({ audience: { ...draft.audience, specialty: e.target.value } })}
                placeholder="e.g. Endocrinologists"
              />
            ))}
            {field("audience_segment", (
              <Input
                disabled={submitted} value={draft.audience.segment ?? ""}
                onChange={(e) => patchDraft({ audience: { ...draft.audience, segment: e.target.value } })}
                placeholder="e.g. Hospital specialists, high prescribers"
              />
            ))}
            {field("audience_geography", (
              <Input
                disabled={submitted} value={draft.audience.geography ?? ""}
                onChange={(e) => patchDraft({ audience: { ...draft.audience, geography: e.target.value } })}
                placeholder="e.g. Metro cities"
              />
            ))}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 3 && (
          <div className="space-y-4">
            {/* F3 — how comparable material has actually performed, or an
                explicit "not enough data yet" rather than a percentage from
                two sends. */}
            <PerformanceInsightsCard
              brandId={draft.brand_id}
              contentTypeId={draft.document_type_id}
              countryCode={countryCode}
            />
            {field("primary_message", (
              <Textarea
                rows={2} disabled={submitted} value={draft.key_messages.primary ?? ""}
                onChange={(e) => patchDraft({ key_messages: { ...draft.key_messages, primary: e.target.value } })}
                placeholder="The one thing this piece must land."
              />
            ))}
            {field("supporting_messages", (
              <Textarea
                rows={3} disabled={submitted}
                value={(draft.key_messages.supporting ?? []).join("\n")}
                onChange={(e) => patchDraft({
                  key_messages: {
                    ...draft.key_messages,
                    supporting: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean),
                  },
                })}
                placeholder="One supporting message per line."
              />
            ))}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 4 && (
          isHidden("claim_ids") ? (
            <p className="text-sm text-muted-foreground">This content type does not use claims.</p>
          ) : (
            <div>
              <Label>
                {FIELD_LABEL.claim_ids}
                {isRequired("claim_ids")
                  ? <span className="text-destructive ml-1">*</span>
                  : <span className="text-muted-foreground ml-1 text-xs">(optional for this content type)</span>}
                {!draft.brand_id && <span className="text-muted-foreground ml-1">— select a brand on step 1 first</span>}
              </Label>
              {/* The same picker the one-shot Generate from Brief screen uses. */}
              <ApprovedClaimsPicker
                brandId={draft.brand_id ? String(draft.brand_id) : ""}
                selected={selectedClaims}
                onToggle={toggleClaim}
                disabled={submitted}
              />
            </div>
          )
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 5 && (
          <div className="space-y-4">
            {field("creative_direction", (
              <Textarea
                rows={4} disabled={submitted} value={draft.creative_direction ?? ""}
                onChange={(e) => patchDraft({ creative_direction: e.target.value })}
                placeholder="Tone, visual references, layout constraints, anything the designer needs."
              />
            ))}
            {isHidden("creative_direction") && (
              <p className="text-sm text-muted-foreground">This content type does not collect creative direction.</p>
            )}
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 6 && (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Pre-filled from this content type&rsquo;s defaults. Change anything that does not apply.
            </p>
            {(["spec_format", "spec_dimensions", "spec_channel"] as FieldKey[]).map((key) =>
              field(key, (
                <Input disabled={submitted} value={specValue(key)} onChange={(e) => setSpec(key, e.target.value)} />
              )),
            )}
            <div className="grid grid-cols-2 gap-4">
              {(["spec_page_count", "spec_duration_seconds"] as FieldKey[]).map((key) =>
                field(key, (
                  <Input
                    type="number" min={0} disabled={submitted}
                    value={specValue(key)} onChange={(e) => setSpec(key, e.target.value)}
                  />
                )),
              )}
            </div>
          </div>
        )}

        {/* ---------------------------------------------------------------- */}
        {step === 7 && (
          <div className="space-y-4 text-sm">
            <ReviewSection title="Basics">
              <ReviewRow label="Brand" value={brandsQ.data?.find((b) => b.id === draft.brand_id)?.name ?? "—"} />
              <ReviewRow label="Country" value={countryCode ?? "—"} />
              <ReviewRow label="Object type" value={objectTypesQ.data?.find((o) => o.id === draft.object_type_id)?.name ?? "—"} />
              <ReviewRow label="Content subtype" value={subtypesQ.data?.find((s) => s.id === draft.document_type_id)?.type_label ?? "—"} />
            </ReviewSection>

            {!isHidden("audience_specialty") || !isHidden("audience_segment") || !isHidden("audience_geography") ? (
              <ReviewSection title="Audience">
                {!isHidden("audience_specialty") && <ReviewRow label="Specialty" value={draft.audience.specialty ?? "—"} />}
                {!isHidden("audience_segment") && <ReviewRow label="Segment" value={draft.audience.segment ?? "—"} />}
                {!isHidden("audience_geography") && <ReviewRow label="Geography" value={draft.audience.geography ?? "—"} />}
              </ReviewSection>
            ) : null}

            <ReviewSection title="Key messages">
              <ReviewRow label="Primary" value={draft.key_messages.primary ?? "—"} />
              {!isHidden("supporting_messages") && (
                <ReviewRow label="Supporting" value={(draft.key_messages.supporting ?? []).join(" · ") || "—"} />
              )}
            </ReviewSection>

            {!isHidden("claim_ids") && (
              <ReviewSection title="Claims">
                <p className="text-muted-foreground">{draft.claim_ids.length} approved claim{draft.claim_ids.length === 1 ? "" : "s"} selected.</p>
              </ReviewSection>
            )}

            {!isHidden("creative_direction") && (
              <ReviewSection title="Creative direction">
                <p className="whitespace-pre-wrap">{draft.creative_direction ?? "—"}</p>
              </ReviewSection>
            )}

            <ReviewSection title="Specs">
              {Object.keys(draft.specs).length === 0
                ? <p className="text-muted-foreground">—</p>
                : Object.entries(draft.specs).map(([k, v]) => (
                    <ReviewRow key={k} label={k.replace(/_/g, " ")} value={String(v)} />
                  ))}
            </ReviewSection>

            {!submitted && (
              <div className="border-t pt-4 space-y-3">
                <p className="text-muted-foreground">
                  Generate a first draft now, or save the brief for an agency or designer to execute.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => generateMut.mutate()} disabled={generateMut.isPending || submitMut.isPending}>
                    <Sparkles className="h-4 w-4 mr-1" />
                    {generateMut.isPending ? "Generating…" : "Submit & generate draft"}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => submitMut.mutate()}
                    disabled={generateMut.isPending || submitMut.isPending}
                  >
                    <FileText className="h-4 w-4 mr-1" />
                    {submitMut.isPending ? "Saving…" : "Submit without generating"}
                  </Button>
                </div>

                {/* F1 — one brief, one document per content type, all filed
                    under one campaign. Separate from the single-draft button
                    above because it answers with per-variant outcomes. */}
                <VariantGenerator
                  briefId={draft.id}
                  currentDocumentTypeId={draft.document_type_id}
                  subtypes={subtypesQ.data ?? []}
                  claimIds={draft.claim_ids}
                  audience={draft.audience.specialty ?? null}
                  onGenerated={() => { void queryClient.invalidateQueries({ queryKey: ["brief", id] }); }}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 text-sm text-destructive border-t pt-3">
            <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {missingOnStep.length > 0 && !submitted && (
          <p className="text-xs text-amber-600 border-t pt-3">
            This content type requires: {missingOnStep.map((k) => FIELD_LABEL[k]).join(", ")}.
          </p>
        )}

        {/* Navigation */}
        <div className="flex items-center gap-2 border-t pt-4">
          <Button variant="outline" size="sm" disabled={step === 1} onClick={() => setStep((s) => s - 1)}>
            <ArrowLeft className="h-4 w-4 mr-1" /> Back
          </Button>
          {!submitted && (
            <Button variant="outline" size="sm" onClick={saveCurrent} disabled={saveMut.isPending}>
              <Save className="h-4 w-4 mr-1" /> {saveMut.isPending ? "Saving…" : "Save draft"}
            </Button>
          )}
          <div className="flex-1" />
          {step < 7 && (
            <Button
              size="sm"
              disabled={!canAdvance && !submitted}
              onClick={() => { if (!submitted) saveCurrent(); setStep((s) => s + 1); }}
            >
              Next <ArrowRight className="h-4 w-4 ml-1" />
            </Button>
          )}
        </div>
      </Card>

      {generation && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-green-600" />
            <span className="text-sm font-medium">Draft created: {generation.documentNumber}</span>
            <Badge variant={generation.passed ? "default" : "destructive"} className="ml-auto">
              {generation.passed ? "No blocking issues" : "Blocking issues found"}
            </Badge>
          </div>
          <div className="text-sm space-y-1">
            <p className="text-muted-foreground">Claims used (verbatim from your approved library):</p>
            {generation.claimsUsed.map((c) => (
              <div key={c.claimId} className="pl-3 border-l-2">
                {c.claimText}{c.sectionName ? <span className="text-muted-foreground"> — PI ref: {c.sectionName}</span> : null}
              </div>
            ))}
          </div>
          {generation.safetyClaimsPaired.length > 0 ? (
            <div className="text-sm space-y-1">
              <p className="text-muted-foreground">Safety information (auto-paired):</p>
              {generation.safetyClaimsPaired.map((c) => <div key={c.claimId} className="pl-3 border-l-2">{c.claimText}</div>)}
            </div>
          ) : (
            <p className="text-sm text-amber-600">No paired safety claim found — add safety information manually before review.</p>
          )}
          <p className="text-sm border-t pt-2">
            MLR pre-check flagged <strong>{generation.preCheckSuggested}</strong> rule-based item
            {generation.preCheckSuggested !== 1 ? "s" : ""} for reviewer attention.
          </p>
          <div className="flex gap-2 pt-1">
            <Button size="sm" onClick={() => navigate(`/app/documents/${generation.documentId}/design-editor`)}>
              Open Design Editor
            </Button>
            <Button size="sm" variant="outline" onClick={() => navigate(`/app/documents/${generation.documentId}`)}>
              Open Document
            </Button>
          </div>
          <p className="text-xs text-muted-foreground border-t pt-2">{generation.disclaimer}</p>
        </Card>
      )}
    </div>
  );
}

function ReviewSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

function ReviewRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <span className="text-muted-foreground min-w-36 capitalize">{label}</span>
      <span className="flex-1">{value}</span>
    </div>
  );
}
