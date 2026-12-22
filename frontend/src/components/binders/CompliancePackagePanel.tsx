import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, FileCode, FileText, Loader2, ShieldAlert } from "lucide-react";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/hooks/use-toast";

export interface CompliancePackage {
  id: number;
  binder_id: number;
  brand_id: number | null;
  country_code: string;
  submission_date: string | null;
  application_number: string | null;
  package_kind: "post_marketing" | "pre_clearance" | "standard";
  professional_or_consumer: "professional" | "consumer" | null;
  secondary_brand_ids: number[];
  package_insert_label: string | null;
  package_insert_date: string | null;
  applicant_json: Record<string, string>;
  official_json: Record<string, string>;
  comments: string | null;
  enforce_steady_state: boolean;
}

interface Checklist {
  can_generate: boolean;
  blockers: string[];
  missing_fields: Array<{ no: string; label: string }>;
  missing_piece_fields: Array<{ document_id: number; document_number: string; field: string }>;
  pieces: Array<{ document_id: number; document_number: string; material_id: string | null; title: string; version_label: string | null; bound: boolean; material_type: string | null; dissemination_date: string | null }>;
  ignored: Array<{ document_id: number; document_number: string; title: string; reason: string }>;
  blocking: Array<{ document_id: number; document_number: string; title: string; reason: string }>;
}

interface FormRow {
  id: number; version_no: number; generated_by_name: string | null; generated_at: string; document_count: number;
  status: "generated" | "xml_only"; error_message: string | null; pdf_path: string | null;
}

export const useComplianceEnabled = () => useQuery({
  queryKey: ["compliance-packages", "settings"],
  queryFn: () => apiFetch<{ enabled: boolean }>("/api/compliance-packages/settings"),
  staleTime: 60_000,
}).data?.enabled === true;

export function PackageFieldsEditor({ value, onChange, limitToBrandIds = null }: {
  value: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  /** "Limit to products on selected documents": only these primary products are offered. */
  limitToBrandIds?: number[] | null;
}) {
  const allBrands = useQuery({ queryKey: ["ref", "brands"], queryFn: () => apiFetch<Array<{ id: number; name: string }>>("/api/admin/reference/brands") });
  const brands = { data: activeOnly(allBrands.data, value.brand_id as number | null | undefined).filter((b) => !limitToBrandIds || limitToBrandIds.includes(b.id)) };
  const set = (k: string, v: unknown) => onChange({ ...value, [k]: v });
  const nested = (k: "applicant" | "official", f: string, v: string) => onChange({ ...value, [k]: { ...((value[k] as Record<string, string>) ?? {}), [f]: v } });
  const nv = (k: "applicant" | "official", f: string) => ((value[k] as Record<string, string> | undefined)?.[f] ?? "");
  const input = (id: string, label: string, v: string, on: (s: string) => void, type = "text", hint?: string) => (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} type={type} value={v} onChange={(e) => on(e.target.value)} className="h-8" />
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
  const secondary = (value.secondary_brand_ids as number[] | undefined) ?? [];
  return (
    <div className="space-y-4" data-testid="package-fields">
      <p className="text-xs text-muted-foreground">
        Everything below is entered by you — this system holds no application, applicant or official records, so
        nothing is pre-filled. Leave a field blank if you do not have it; it will print as NOT PROVIDED.
      </p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="space-y-1">
          <Label htmlFor="pkg-brand" className="text-xs">3. Primary product</Label>
          <select id="pkg-brand" className="w-full h-8 rounded-md border bg-background px-2 text-sm" value={value.brand_id == null ? "" : String(value.brand_id)} onChange={(e) => set("brand_id", e.target.value ? Number(e.target.value) : null)}>
            <option value="">— choose —</option>
            {(brands.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </div>
        {input("pkg-date", "1. Date submitted", String(value.submission_date ?? ""), (s) => set("submission_date", s || null), "date")}
        {input("pkg-app", "2. NDA / ANDA / BLA number", String(value.application_number ?? ""), (s) => set("application_number", s))}
        {input("pkg-pi", "5. Package insert ID (label number)", String(value.package_insert_label ?? ""), (s) => set("package_insert_label", s))}
        {input("pkg-pidate", "5. Package insert date", String(value.package_insert_date ?? ""), (s) => set("package_insert_date", s || null), "date")}
        <div className="space-y-1">
          <Label htmlFor="pkg-aud" className="text-xs">7a. Professional or consumer</Label>
          <select id="pkg-aud" className="w-full h-8 rounded-md border bg-background px-2 text-sm" value={String(value.professional_or_consumer ?? "")} onChange={(e) => set("professional_or_consumer", e.target.value || null)}>
            <option value="">— not provided —</option>
            <option value="professional">Professional</option>
            <option value="consumer">Consumer</option>
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="pkg-kind" className="text-xs">Submission type (label only)</Label>
          <select id="pkg-kind" className="w-full h-8 rounded-md border bg-background px-2 text-sm" value={String(value.package_kind ?? "standard")} onChange={(e) => set("package_kind", e.target.value)}>
            <option value="standard">Standard</option>
            <option value="post_marketing">Post-marketing</option>
            <option value="pre_clearance">Pre-clearance</option>
          </select>
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label className="text-xs">Secondary products (supplementary sheet)</Label>
          <div className="flex flex-wrap gap-2 rounded border p-1.5 max-h-20 overflow-y-auto">
            {activeOnly(allBrands.data, (value.secondary_brand_ids as number[] | undefined) ?? []).filter((b) => b.id !== value.brand_id).map((b) => (
              <label key={b.id} className="flex items-center gap-1 text-xs">
                <Checkbox checked={secondary.includes(b.id)} onCheckedChange={(c) => set("secondary_brand_ids", c ? [...secondary, b.id] : secondary.filter((x) => x !== b.id))} />
                {b.name}
              </label>
            ))}
          </div>
        </div>
      </div>
      <fieldset className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <legend className="text-xs font-semibold mb-1">6 / 8. Manufacturer / applicant</legend>
        {input("app-name", "6. Applicant name", nv("applicant", "name"), (s) => nested("applicant", "name", s))}
        {input("app-a1", "8. Address line 1", nv("applicant", "address1"), (s) => nested("applicant", "address1", s))}
        {input("app-a2", "8. Address line 2", nv("applicant", "address2"), (s) => nested("applicant", "address2", s))}
        {input("app-city", "8. City", nv("applicant", "city"), (s) => nested("applicant", "city", s))}
        {input("app-state", "8. State", nv("applicant", "state"), (s) => nested("applicant", "state", s))}
        {input("app-country", "8. Country", nv("applicant", "country"), (s) => nested("applicant", "country", s))}
        {input("app-zip", "8. ZIP code", nv("applicant", "zip"), (s) => nested("applicant", "zip", s))}
      </fieldset>
      <fieldset className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <legend className="text-xs font-semibold mb-1">9 / 10. Responsible official</legend>
        {input("off-name", "10. Typed name", nv("official", "name"), (s) => nested("official", "name", s))}
        {input("off-title", "10. Title", nv("official", "title"), (s) => nested("official", "title", s))}
        {input("off-phone", "9a. Telephone", nv("official", "phone"), (s) => nested("official", "phone", s))}
        {input("off-fax", "9b. Fax", nv("official", "fax"), (s) => nested("official", "fax", s))}
        {input("off-email", "9c. Email", nv("official", "email"), (s) => nested("official", "email", s), "email")}
      </fieldset>
      <div className="space-y-1">
        <Label htmlFor="pkg-comments" className="text-xs">Comments</Label>
        <Textarea id="pkg-comments" rows={2} value={String(value.comments ?? "")} onChange={(e) => set("comments", e.target.value)} />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={value.enforce_steady_state !== false} onCheckedChange={(c) => set("enforce_steady_state", !!c)} />
        Only approved (steady-state) documents may be transmitted
      </label>
    </div>
  );
}

function toBody(p: CompliancePackage): Record<string, unknown> {
  return {
    brand_id: p.brand_id, submission_date: p.submission_date, application_number: p.application_number ?? "",
    package_kind: p.package_kind, professional_or_consumer: p.professional_or_consumer,
    secondary_brand_ids: p.secondary_brand_ids ?? [], package_insert_label: p.package_insert_label ?? "",
    package_insert_date: p.package_insert_date, applicant: p.applicant_json ?? {}, official: p.official_json ?? {},
    comments: p.comments ?? "", enforce_steady_state: p.enforce_steady_state,
  };
}

/** The binder page's "Compliance Package" tab. */
export function CompliancePackagePanel({ pkg, onChanged, canEdit = true }: { pkg: CompliancePackage; onChanged: () => void; /** Binder manage rights (GET /api/document-binders/:id permissions). */ canEdit?: boolean }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Record<string, unknown>>(toBody(pkg));
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  useEffect(() => { setDraft(toBody(pkg)); }, [pkg]);
  const checklistQ = useQuery({ queryKey: ["compliance-packages", pkg.id, "checklist"], queryFn: () => apiFetch<Checklist>(`/api/compliance-packages/${pkg.id}/checklist`) });
  const formsQ = useQuery({ queryKey: ["compliance-packages", pkg.id, "forms"], queryFn: () => apiFetch<{ forms: FormRow[] }>(`/api/compliance-packages/${pkg.id}/forms`) });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["compliance-packages", pkg.id] });
    onChanged();
  };

  async function save() {
    setSaving(true);
    try {
      await apiPatch(`/api/compliance-packages/${pkg.id}`, draft);
      toast({ title: "Package details saved" });
      refresh();
    } catch (e) {
      toast({ title: "Not saved", description: (e as Error).message, variant: "destructive" });
    } finally { setSaving(false); }
  }

  async function generate() {
    setGenerating(true);
    try {
      const { job_id } = await apiPost<{ job_id: number }>(`/api/compliance-packages/${pkg.id}/generate`, {});
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const job = await apiFetch<{ status: string; summary: { notification_message?: string; error?: string } | null }>(`/api/documents/bulk/jobs/${job_id}?results=0`);
        if (job.status !== "queued" && job.status !== "running") {
          const failed = !!job.summary?.error || job.status === "failed";
          toast({ title: failed ? "Data sheet not generated" : "Form 2253 data sheet generated", description: job.summary?.notification_message, variant: failed ? "destructive" : undefined });
          break;
        }
      }
      refresh();
    } catch (e) {
      toast({ title: "Generation not started", description: (e as Error).message, variant: "destructive" });
    } finally { setGenerating(false); }
  }

  const cl = checklistQ.data;
  return (
    <div className="space-y-4" data-testid="compliance-package-panel">
      <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex gap-2">
        <ShieldAlert className="h-4 w-4 shrink-0" />
        Generates a Form 2253 DATA SHEET (PDF + XML) to verify and transcribe into the official FDA Form 2253 — it is not
        the official form. Country: United States only.
      </div>
      <Card className="p-4 space-y-3">
        <h3 className="text-sm font-semibold">Package details</h3>
        <PackageFieldsEditor value={draft} onChange={setDraft} />
        <Button size="sm" disabled={saving || !canEdit} onClick={() => void save()} data-testid="package-save">
          {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save details
        </Button>
      </Card>

      <Card className="p-4 space-y-2" data-testid="package-checklist">
        <h3 className="text-sm font-semibold">Pre-generation checklist</h3>
        {!cl ? <p className="text-sm text-muted-foreground">Loading…</p> : (
          <>
            {cl.blockers.map((b) => <p key={b} className="text-sm text-red-700 flex gap-1.5"><AlertTriangle className="h-4 w-4 shrink-0" />{b}</p>)}
            {cl.blocking.length > 0 && (
              <ul className="text-xs text-red-800 list-disc pl-5">{cl.blocking.map((d) => <li key={d.document_id}>{d.document_number} — {d.title} ({d.reason.replace("_", " ")})</li>)}</ul>
            )}
            {cl.missing_fields.length > 0
              ? <p className="text-sm text-amber-800">Will print as NOT PROVIDED: {cl.missing_fields.map((f) => `${f.no} ${f.label}`).join(" · ")}</p>
              : <p className="text-sm text-emerald-700 flex gap-1.5"><CheckCircle2 className="h-4 w-4" /> All submission fields provided.</p>}
            {cl.missing_piece_fields.length > 0 && (
              <p className="text-xs text-amber-800">Pieces missing data: {cl.missing_piece_fields.map((f) => `${f.document_number} (${f.field})`).join(", ")}</p>
            )}
            <p className="text-xs text-muted-foreground">
              {cl.pieces.length} piece(s) in material-ID order{cl.pieces.length > 8 ? " — pieces 9 onwards go on continuation pages" : ""}.
              {cl.ignored.length > 0 && ` ${cl.ignored.length} document(s) ignored (not this package's products): ${cl.ignored.map((d) => d.document_number).join(", ")}.`}
            </p>
            <ol className="text-xs list-decimal pl-5 max-h-40 overflow-y-auto">
              {cl.pieces.map((p) => <li key={p.document_id}><span className="font-mono">{p.material_id ?? "—"}</span> · {p.title} ({p.document_number} v{p.version_label ?? "?"}{p.bound ? ", bound" : ""})</li>)}
            </ol>
            <Button size="sm" disabled={!cl.can_generate || generating} onClick={() => void generate()} data-testid="package-generate">
              {generating && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Generate 2253 data sheet
            </Button>
          </>
        )}
      </Card>

      <Card className="p-4 space-y-2" data-testid="package-forms">
        <h3 className="text-sm font-semibold">Generated versions</h3>
        {(formsQ.data?.forms ?? []).length === 0 && <p className="text-xs text-muted-foreground">None yet. Each generation is kept as a new version; earlier versions are never overwritten.</p>}
        <ul className="space-y-1">
          {(formsQ.data?.forms ?? []).map((f) => (
            <li key={f.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">Version {f.version_no}</span>
              <span className="text-xs text-muted-foreground flex-1">
                {new Date(f.generated_at).toLocaleString()} · {f.generated_by_name ?? "—"} · {f.document_count} piece(s)
                {f.status === "xml_only" && " · PDF failed, XML only"}
              </span>
              {f.pdf_path && (
                <a className="text-xs underline inline-flex items-center gap-1" href={`/api/compliance-packages/${pkg.id}/forms/${f.id}/pdf?inline=1`} target="_blank" rel="noreferrer" data-testid={`form-pdf-${f.version_no}`}>
                  <FileText className="h-3.5 w-3.5" /> PDF
                </a>
              )}
              <a className="text-xs underline inline-flex items-center gap-1" href={`/api/compliance-packages/${pkg.id}/forms/${f.id}/xml?inline=1`} target="_blank" rel="noreferrer" data-testid={`form-xml-${f.version_no}`}>
                <FileCode className="h-3.5 w-3.5" /> XML
              </a>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
