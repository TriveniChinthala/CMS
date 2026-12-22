import { useState, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";

interface Brand { id: number; name: string; molecule_id: number | null }
interface Molecule { id: number; inn_name: string }
/** Matches GET /api/admin/reference/pi-documents */
interface PiDoc {
  id: number;
  brand_id: number | null;
  brand_name: string | null;
  country_code: string | null;
  version: string;
  status: string;
  sections: { id: number; section_code: string | null; section_name: string }[];
}
interface ClaimRow {
  id: number; claim_text: string; claim_type: string;
  brand_id: number | null; brand_name: string | null; molecule_name: string | null; approval_status: string;
}

const STEPS = ["Type & Text", "Product", "PI Sections", "Pairing"];

export default function NewClaimPage() {
  const nav = useNavigate();
  const { toast } = useToast();
  const { user, userType } = useAuth();
  const scope = user?.content_type_scope;
  const canCreatePi =
    userType === "admin"
    || (user?.roles ?? []).includes("tenant-admin")
    || scope == null
    || scope.includes("non_promotional");

  const [step, setStep] = useState(0);
  const [claimName, setClaimName] = useState("");
  const [claimText, setClaimText] = useState("");
  const [claimType, setClaimType] = useState<"efficacy" | "safety" | "patient_population" | "mechanism" | "comparative">("efficacy");
  const [brandId, setBrandId] = useState<number | null>(null);
  const [moleculeId, setMoleculeId] = useState<number | null>(null);
  const [piLinks, setPiLinks] = useState<{ pi_section_id: number; page_reference: string }[]>([]);
  const [pairedIds, setPairedIds] = useState<number[]>([]);
  const [piSearch, setPiSearch] = useState("");
  const [pairSearch, setPairSearch] = useState("");

  const brandsQ = useQuery({ queryKey: ["brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const moleculesQ = useQuery({ queryKey: ["molecules"], queryFn: () => apiFetch<Molecule[]>("/api/admin/reference/molecules") });
  const piDocsQ = useQuery({ queryKey: ["pi-documents"], queryFn: () => apiFetch<PiDoc[]>("/api/admin/reference/pi-documents") });
  const claimsQ = useQuery({ queryKey: ["admin", "claims"], queryFn: () => apiFetch<ClaimRow[]>("/api/admin/claims") });

  const eligiblePiDocs = useMemo(() => {
    const all = (piDocsQ.data ?? []).filter((pd) => pd.status === "active");
    if (!brandId) return all;
    // PI documents are brand-scoped (no molecule_id on the PI row).
    return all.filter((pd) => pd.brand_id == null || pd.brand_id === brandId);
  }, [piDocsQ.data, brandId]);

  // Pairing - only show APPROVED claims of opposite type, same brand. Same
  // null-tolerant rule as eligiblePiDocs above: a global (brand_id == null)
  // claim can pair with anything; a branded claim only pairs within its brand.
  const pairingCandidates = useMemo(() => {
    const want = claimType === "efficacy" ? "safety" : claimType === "safety" ? "efficacy" : null;
    if (!want) return [];
    return (claimsQ.data ?? []).filter((c) =>
      c.claim_type === want && c.approval_status === "approved" &&
      (brandId == null || c.brand_id == null || c.brand_id === brandId),
    );
  }, [claimsQ.data, claimType, brandId]);

  // CMS-191: when no brand is selected, eligiblePiDocs/pairingCandidates can
  // span every brand -- a search box narrows that down instead of dumping
  // the whole reference/claims library on screen.
  const piSearchQ = piSearch.trim().toLowerCase();
  const filteredPiDocs = useMemo(() => {
    if (!piSearchQ) return eligiblePiDocs;
    return eligiblePiDocs
      .map((pd) => ({
        ...pd,
        sections: pd.sections.filter((s) =>
          s.section_name.toLowerCase().includes(piSearchQ) ||
          (s.section_code ?? "").toLowerCase().includes(piSearchQ) ||
          (pd.brand_name ?? "").toLowerCase().includes(piSearchQ),
        ),
      }))
      .filter((pd) => pd.sections.length > 0);
  }, [eligiblePiDocs, piSearchQ]);

  const pairSearchQ = pairSearch.trim().toLowerCase();
  const filteredPairingCandidates = useMemo(() => {
    if (!pairSearchQ) return pairingCandidates;
    return pairingCandidates.filter((c) =>
      c.claim_text.toLowerCase().includes(pairSearchQ) ||
      (c.brand_name ?? "").toLowerCase().includes(pairSearchQ) ||
      (c.molecule_name ?? "").toLowerCase().includes(pairSearchQ),
    );
  }, [pairingCandidates, pairSearchQ]);

  const create = useMutation({
    mutationFn: () => apiPost<{ id: number }>("/api/admin/claims", {
      name: claimName.trim() || null,
      claim_text: claimText.trim(),
      claim_type: claimType,
      brand_id: brandId,
      molecule_id: moleculeId,
      pi_section_links: piLinks,
      paired_claim_ids: pairedIds,
    }),
    onSuccess: (r) => {
      toast({ title: "Claim created", description: "Now in draft. Submit for medical review when ready." });
      nav(`/app/admin/claims/${r.id}`);
    },
    onError: (e: Error) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const canNext = () => {
    if (step === 0) return claimText.trim().length >= 10 && claimType;
    if (step === 1) return true;
    if (step === 2) return piLinks.length > 0;
    if (step === 3) return true;
    return false;
  };

  const showPairingStep = claimType === "efficacy" || claimType === "safety";
  const effectiveSteps = showPairingStep ? STEPS : STEPS.slice(0, 3);

  return (
    <div className="p-8 max-w-3xl mx-auto">
      <div className="mb-4">
        <Link to="/app/admin/claims" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> Back to Claims
        </Link>
      </div>
      <h1 className="text-xl font-bold mb-1">New Claim</h1>
      <p className="text-sm text-muted-foreground mb-6">
        Build a reusable factual statement. PI section linkage is mandatory; efficacy claims must pair with safety before approval.
      </p>

      {/* Stepper */}
      <div className="flex items-center gap-2 mb-8">
        {effectiveSteps.map((label, i) => (
          <div key={label} className="flex items-center gap-2 flex-1">
            <div className={cn(
              "h-7 w-7 rounded-full flex items-center justify-center text-xs font-semibold border-2",
              i < step ? "bg-primary text-primary-foreground border-primary" :
              i === step ? "bg-background text-primary border-primary" :
              "bg-background text-muted-foreground border-border",
            )}>
              {i < step ? <Check className="h-3.5 w-3.5" /> : i + 1}
            </div>
            <span className={cn("text-xs font-medium", i === step ? "text-foreground" : "text-muted-foreground")}>{label}</span>
            {i < effectiveSteps.length - 1 && <div className="flex-1 h-px bg-border ml-2" />}
          </div>
        ))}
      </div>

      <div className="rounded-md border border-border bg-card p-6 min-h-[300px]">
        {step === 0 && (
          <div className="space-y-4">
            <div>
              <label className="text-xs font-medium">Claim Type <span className="text-destructive">*</span></label>
              <Select value={claimType} onValueChange={(v) => setClaimType(v as typeof claimType)}>
                <SelectTrigger className="mt-1" data-testid="select-claim-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="efficacy">Efficacy - must pair with a safety claim before approval</SelectItem>
                  <SelectItem value="safety">Safety</SelectItem>
                  <SelectItem value="patient_population">Indication</SelectItem>
                  <SelectItem value="mechanism">Mechanism of Action</SelectItem>
                  <SelectItem value="comparative">Other</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <label className="text-xs font-medium">Claim Name <span className="text-muted-foreground font-normal">(optional, short label)</span></label>
              <Input
                value={claimName}
                onChange={(e) => setClaimName(e.target.value)}
                placeholder="e.g. HbA1c reduction vs placebo"
                maxLength={120}
                className="mt-1"
                data-testid="input-claim-name"
              />
            </div>
            <div>
              <label className="text-xs font-medium">Claim Text <span className="text-destructive">*</span> <span className="text-muted-foreground font-normal">(min 10 chars)</span></label>
              <Textarea
                value={claimText}
                onChange={(e) => setClaimText(e.target.value)}
                placeholder="e.g. Empazox-L 10mg reduces HbA1c by 0.7% vs placebo at 24 weeks (n=512, p<0.001)."
                rows={5}
                className="mt-1"
                data-testid="input-claim-text"
              />
              <p className="text-xs text-muted-foreground mt-1">
                State the exact factual statement that may appear in promotional materials. PI section linkage in step 3 will substantiate it.
              </p>
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Scope this claim to a brand and/or molecule. Either field is optional but at least one is recommended for filtering.
            </p>
            <div>
              <label className="text-xs font-medium">Brand</label>
              <SearchableSelect
                testId="select-brand"
                triggerClassName="mt-1"
                searchPlaceholder="Search brand…"
                noneLabel="- None -"
                value={brandId != null ? String(brandId) : ""}
                options={activeOnly(brandsQ.data, brandId).map((b) => ({ value: String(b.id), label: b.name }))}
                onChange={(v) => {
                  const id = v === "" ? null : Number(v);
                  setBrandId(id);
                  // CMS-90: a brand has its own molecule (brands.molecule_id,
                  // required on the brand form) -- load it in alongside the
                  // brand instead of leaving the Molecule field to the old value.
                  // A brand stored without one: the field goes back to "None"
                  // and the user picks.
                  const brand = (brandsQ.data ?? []).find((b) => b.id === id);
                  setMoleculeId(brand?.molecule_id ?? null);
                }}
              />
            </div>
            <div>
              <label className="text-xs font-medium">Molecule (INN)</label>
              <SearchableSelect
                testId="select-molecule"
                triggerClassName="mt-1"
                searchPlaceholder="Search molecule…"
                noneLabel="- None -"
                value={moleculeId != null ? String(moleculeId) : ""}
                options={activeOnly(moleculesQ.data, moleculeId).map((m) => ({ value: String(m.id), label: m.inn_name }))}
                onChange={(v) => setMoleculeId(v === "" ? null : Number(v))}
              />
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Link this claim to specific sections of the Prescribing Information that substantiate it. At least one link is required.
            </p>
            {eligiblePiDocs.length === 0 ? (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 flex gap-2">
                <AlertTriangle className="h-4 w-4 mt-0.5" />
                <div>
                  No PI documents available {brandId ? "for the selected brand." : "yet."}
                  {canCreatePi && (
                    <>
                      {" "}
                      <Link to="/app/admin/reference/pi-documents" className="underline">Add a PI document</Link>.
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <Input
                  placeholder="Search by section, code, or brand…"
                  value={piSearch}
                  onChange={(e) => setPiSearch(e.target.value)}
                  className="h-8 text-xs"
                  data-testid="input-pi-search"
                />
                {filteredPiDocs.length === 0 && (
                  <p className="text-xs text-muted-foreground italic">No PI sections match your search.</p>
                )}
                {filteredPiDocs.map((pd) => (
                  <div key={pd.id} className="rounded-md border border-border p-3">
                    <div className="text-sm font-medium mb-2">
                      {pd.brand_name ?? "Unbranded PI"}
                      {pd.country_code ? ` · ${pd.country_code}` : ""}
                      <span className="text-muted-foreground font-normal"> v{pd.version}</span>
                    </div>
                    <div className="space-y-1.5">
                      {pd.sections.length === 0 ? (
                        <p className="text-xs text-muted-foreground italic">No sections defined.</p>
                      ) : pd.sections.map((s) => {
                        const linked = piLinks.find((l) => l.pi_section_id === s.id);
                        return (
                          <div key={s.id} className="flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              checked={!!linked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setPiLinks((cur) => [...cur, { pi_section_id: s.id, page_reference: "" }]);
                                } else {
                                  setPiLinks((cur) => cur.filter((l) => l.pi_section_id !== s.id));
                                }
                              }}
                              data-testid={`pi-section-${s.id}`}
                            />
                            <span className="font-mono text-xs text-muted-foreground w-12">{s.section_code ?? ""}</span>
                            <span className="flex-1">{s.section_name}</span>
                            {linked && (
                              <Input
                                placeholder="e.g. p.12"
                                value={linked.page_reference}
                                onChange={(e) => setPiLinks((cur) => cur.map((l) =>
                                  l.pi_section_id === s.id ? { ...l, page_reference: e.target.value } : l,
                                ))}
                                className="h-7 w-32 text-xs"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {step === 3 && showPairingStep && (
          <div className="space-y-4">
            {claimType === "efficacy" ? (
              <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900 flex gap-2">
                <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                <div>
                  <strong>Fair Balance Required.</strong> Per PhRMA Code ┬º6, efficacy claims must be paired with at least one
                  approved safety claim before this claim can be approved. You can add pairings later, but submission will fail without one.
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                Optionally pair this safety claim with one or more efficacy claims. Safety claims do not require pairing to be approved.
              </p>
            )}
            <div>
              <label className="text-xs font-medium">
                Paired {claimType === "efficacy" ? "Safety" : "Efficacy"} Claims (approved only)
              </label>
              {pairingCandidates.length > 0 && (
                <Input
                  placeholder="Search by claim text, brand, or molecule…"
                  value={pairSearch}
                  onChange={(e) => setPairSearch(e.target.value)}
                  className="mt-2 h-8 text-xs"
                  data-testid="input-pairing-search"
                />
              )}
              <div className="mt-2 space-y-2 max-h-72 overflow-y-auto">
                {pairingCandidates.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic">
                    No approved {claimType === "efficacy" ? "safety" : "efficacy"} claims available yet.
                    {claimType === "efficacy" && " You'll need to create and approve a safety claim first."}
                  </p>
                ) : filteredPairingCandidates.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic">No claims match your search.</p>
                ) : filteredPairingCandidates.map((c) => (
                  <label key={c.id} className="flex items-start gap-2 p-2 rounded-md border border-border hover:bg-muted/40 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pairedIds.includes(c.id)}
                      onChange={(e) => setPairedIds((cur) => e.target.checked ? [...cur, c.id] : cur.filter((x) => x !== c.id))}
                      data-testid={`pair-${c.id}`}
                      className="mt-1"
                    />
                    <div className="flex-1">
                      <div className="text-sm">{c.claim_text}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {c.brand_name} {c.molecule_name && `· ${c.molecule_name}`}
                      </div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between mt-6">
        <Button variant="outline" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>
          <ArrowLeft className="h-4 w-4 mr-1" /> Back
        </Button>
        {step < effectiveSteps.length - 1 ? (
          <Button onClick={() => setStep((s) => s + 1)} disabled={!canNext()} data-testid="btn-next">
            Next <ArrowRight className="h-4 w-4 ml-1" />
          </Button>
        ) : (
          <Button onClick={() => create.mutate()} disabled={!canNext() || create.isPending} data-testid="btn-create-claim">
            {create.isPending ? "Creating…" : "Create Claim"}
          </Button>
        )}
      </div>
    </div>
  );
}
