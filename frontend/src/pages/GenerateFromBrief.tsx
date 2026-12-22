import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sparkles, AlertTriangle, ShieldCheck, Lightbulb } from "lucide-react";
import { BRIEF_GUIDANCE } from "@/lib/briefGuidance";
import { ApprovedClaimsPicker } from "@/components/briefs/ApprovedClaimsPicker";
import { SearchableSelect } from "@/components/ui/searchable-select";

interface Brand { id: number; name: string; }
interface ObjectType { id: number; name: string; slug: string; }
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }
interface ContentTaxonomyRow { id: number; type_code: string; type_label: string; }
interface ComplianceFinding { rule_key: string; message: string; severity: string; }
interface BriefResult {
  documentId: number; documentNumber: string; designInstanceId: number;
  claimsUsed: { claimId: number; claimText: string; sectionName: string | null }[];
  safetyClaimsPaired: { claimId: number; claimText: string }[];
  unpairedClaimIds: number[];
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  preCheckSuggested: number;
  disclaimer: string;
}

// "Generate from Brief" — brand + country + content subtype + hand-picked
// approved claims -> a real document with its Design Editor pre-filled.
// Claims/safety text come verbatim from the claims library (services/
// briefGenerator.ts); only the framing headline/body copy is AI-drafted.
export default function GenerateFromBriefPage() {
  const statusQ = useQuery({ queryKey: ["ai-status"], queryFn: () => apiFetch<{ available: boolean }>("/api/ai/status") });
  const brandsQ = useQuery({ queryKey: ["brief-brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const objectTypesQ = useQuery({ queryKey: ["brief-object-types"], queryFn: () => apiFetch<ObjectType[]>("/api/object-types") });
  const subtypesQ = useQuery({ queryKey: ["content-taxonomy"], queryFn: () => apiFetch<ContentTaxonomyRow[]>("/api/content-types?active=1") });

  const [brandId, setBrandId] = useState("");
  const [countryCode, setCountryCode] = useState("IND");
  const [objectTypeId, setObjectTypeId] = useState("");
  const [documentTypeId, setDocumentTypeId] = useState("");
  const [brief, setBrief] = useState("");
  const [selectedClaims, setSelectedClaims] = useState<Set<number>>(new Set());

  const generateMut = useMutation({
    mutationFn: () =>
      apiPost<BriefResult>("/api/ai/generate-from-brief", {
        brandId: Number(brandId), countryCode, objectTypeId: Number(objectTypeId), documentTypeId: Number(documentTypeId),
        brief: brief.trim(), claimIds: Array.from(selectedClaims),
      }),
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

  function toggleClaim(id: number) {
    setSelectedClaims((s) => { const next = new Set(s); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }

  const result = generateMut.data;
  const aiOff = statusQ.data && !statusQ.data.available;
  const canGenerate = brandId && countryCode.length === 3 && objectTypeId && documentTypeId && brief.trim() && selectedClaims.size > 0 && !aiOff;

  const selectedSubtype = subtypesQ.data?.find((s) => String(s.id) === documentTypeId);
  const guidance = selectedSubtype ? BRIEF_GUIDANCE[selectedSubtype.type_code] : undefined;

  return (
    <div className="p-8 space-y-8 max-w-3xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Sparkles className="h-5 w-5" /> Generate from Brief</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Write a one-line brief, pick your approved claims, and get a structured first draft — already loaded into
          the Design Editor with brand-enforced styling, real PI-referenced claims, and paired safety information.
        </p>
      </div>

      {aiOff && (
        <Card className="p-4 border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-600" />
          <p className="text-sm">AI features are not configured for this environment (no <code>ANTHROPIC_API_KEY</code> set).</p>
        </Card>
      )}

      <Card className="p-4 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label>Brand</Label>
            <Select value={brandId} onValueChange={(v) => { setBrandId(v); setSelectedClaims(new Set()); }}>
              <SelectTrigger><SelectValue placeholder="Select a brand" /></SelectTrigger>
              <SelectContent>{activeOnly(brandsQ.data, brandId).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div>
            <Label htmlFor="brief-country">Target country</Label>
            <SearchableSelect
              id="brief-country"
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
            <Label>Object type</Label>
            <Select value={objectTypeId} onValueChange={setObjectTypeId}>
              <SelectTrigger><SelectValue placeholder="Select an object type" /></SelectTrigger>
              <SelectContent>{(objectTypesQ.data ?? []).map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div>
            <Label>Content subtype</Label>
            <Select value={documentTypeId} onValueChange={setDocumentTypeId}>
              <SelectTrigger><SelectValue placeholder="Select a subtype" /></SelectTrigger>
              <SelectContent>{(subtypesQ.data ?? []).map((s) => <SelectItem key={s.id} value={String(s.id)}>{s.type_label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>

        {guidance && (
          <div className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-sm">
            <Lightbulb className="h-4 w-4 mt-0.5 shrink-0 text-amber-500" />
            <div className="space-y-1.5">
              <p>{guidance.overview}</p>
              <ul className="list-disc pl-4 text-muted-foreground space-y-0.5">
                {guidance.tips.map((tip) => <li key={tip}>{tip}</li>)}
              </ul>
            </div>
          </div>
        )}

        <div>
          <Label htmlFor="brief-text">Brief</Label>
          <Textarea id="brief-text" rows={2} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder='e.g. "Empazox-L CV outcomes visual aid for endocrinologists in Vietnam."' />
        </div>

        <div>
          <Label>Approved claims to build from {!brandId && <span className="text-muted-foreground">(select a brand first)</span>}</Label>
          {/* Shared with the Smart Brief Wizard's Claims step (Roadmap #58) —
              this list used to be inline here and was extracted unchanged, so
              both screens show the same claims from the same endpoint. */}
          <ApprovedClaimsPicker brandId={brandId} selected={selectedClaims} onToggle={toggleClaim} />
        </div>

        <Button onClick={() => generateMut.mutate()} disabled={!canGenerate || generateMut.isPending}>
          <Sparkles className="h-4 w-4 mr-1" /> {generateMut.isPending ? "Generating…" : "Generate"}
        </Button>
        {generateMut.isError && <p className="text-sm text-destructive">{(generateMut.error as Error).message}</p>}
      </Card>

      {result && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-green-600" />
            <span className="text-sm font-medium">Draft created: {result.documentNumber}</span>
            <Badge variant={result.passed ? "default" : "destructive"} className="ml-auto">
              {result.passed ? "No blocking issues" : "Blocking issues found"}
            </Badge>
          </div>

          <div className="text-sm space-y-1">
            <p className="text-muted-foreground">Claims used (verbatim from your approved library):</p>
            {result.claimsUsed.map((c) => (
              <div key={c.claimId} className="pl-3 border-l-2">
                {c.claimText}{c.sectionName ? <span className="text-muted-foreground"> — PI ref: {c.sectionName}</span> : null}
              </div>
            ))}
          </div>

          {result.safetyClaimsPaired.length > 0 ? (
            <div className="text-sm space-y-1">
              <p className="text-muted-foreground">Safety information (auto-paired):</p>
              {result.safetyClaimsPaired.map((c) => <div key={c.claimId} className="pl-3 border-l-2">{c.claimText}</div>)}
            </div>
          ) : (
            <p className="text-sm text-amber-600">No paired safety claim found — add safety information manually before review.</p>
          )}

          {result.complianceFindings.length > 0 && (
            <ul className="text-sm space-y-1 border-t pt-2">
              {result.complianceFindings.map((f) => (
                <li key={f.rule_key} className="flex items-start gap-2">
                  <Badge variant={f.severity === "must" ? "destructive" : "secondary"} className="mt-0.5 shrink-0">{f.severity}</Badge>
                  <span>{f.message}</span>
                </li>
              ))}
            </ul>
          )}

          <p className="text-sm border-t pt-2">
            MLR pre-check flagged <strong>{result.preCheckSuggested}</strong> rule-based item{result.preCheckSuggested !== 1 ? "s" : ""} for
            reviewer attention on the MLR Checklist tab.
          </p>

          <div className="flex gap-2 pt-1">
            <Link to={`/app/documents/${result.documentId}/design-editor`}><Button size="sm">Open Design Editor</Button></Link>
            <Link to={`/app/documents/${result.documentId}`}><Button size="sm" variant="outline">Open Document</Button></Link>
          </div>

          <p className="text-xs text-muted-foreground border-t pt-2">{result.disclaimer}</p>
        </Card>
      )}
    </div>
  );
}
