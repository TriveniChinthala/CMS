import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, Loader2, Upload, FileSpreadsheet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { useConfirm } from "@/hooks/use-confirm";
import { ReferenceSearch } from "@/components/admin/reference-table";
import {
  TERM_TYPE_LABEL, TERM_TYPE_VARIANT, SEVERITY_VARIANT,
  type TerminologyRule, type TermType, type TermSeverity,
} from "@/components/ai/terminology";

// ---------------------------------------------------------------------------
// AI Feature 1 — Allowed / Prohibited Terms Management.
//
// This is ONE of three term surfaces in the app, deliberately. The other two
// are still live and are not replaced by this screen:
//   * Admin → Regulatory Rules → "Flagged Terms" (compliance_screening_terms)
//     is the real-time claim screening gate. Everything in it was copied here
//     once by migration 060 so the AI scan can see it; the two lists are
//     independent from that point on.
//   * Admin → Brand Guidelines (brand_voice_guidelines) holds per-brand
//     preferred/prohibited vocabulary used to GUIDE AI generation. The scan
//     reads it live and merges it in; it is not duplicated here.
// The banner below says this to the admin, because "why are there three lists"
// is otherwise a fair question.
// ---------------------------------------------------------------------------

interface Brand { id: number; name: string }
interface Country { country_code: string; country_name: string | null }
interface RulesResponse { rules: TerminologyRule[]; total: number; page: number; page_size: number }

const ALL = "all";
const NONE = "__none__";

const CATEGORIES = ["promotional", "safety", "claim", "medical", "competitor", "compliance_screening", "brand_voice", "other"];

interface FormState {
  term: string;
  term_type: TermType;
  preferred_alternative: string;
  category: string;
  scope_brand_id: string;
  scope_country_code: string;
  reason: string;
  severity: TermSeverity;
}

const EMPTY_FORM: FormState = {
  term: "",
  term_type: "prohibited",
  preferred_alternative: "",
  category: "promotional",
  scope_brand_id: NONE,
  scope_country_code: NONE,
  reason: "",
  severity: "error",
};

export default function TerminologyManagement() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();

  const [termType, setTermType] = useState(ALL);
  const [category, setCategory] = useState(ALL);
  const [brandFilter, setBrandFilter] = useState(ALL);
  const [countryFilter, setCountryFilter] = useState(ALL);
  const [search, setSearch] = useState("");

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TerminologyRule | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [serverError, setServerError] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importResult, setImportResult] = useState<{ imported: number; skipped: { row: number; term: string; reason: string }[] } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const params = new URLSearchParams({ page_size: "500" });
  if (termType !== ALL) params.set("term_type", termType);
  if (category !== ALL) params.set("category", category);
  if (brandFilter !== ALL) params.set("scope_brand_id", brandFilter);
  if (countryFilter !== ALL) params.set("scope_country_code", countryFilter);
  if (search.trim()) params.set("q", search.trim());
  const queryString = params.toString();

  const { data, isLoading } = useQuery({
    queryKey: ["terminology-rules", queryString],
    queryFn: () => apiFetch<RulesResponse>(`/api/terminology-rules?${queryString}`),
  });
  const brandsQ = useQuery({
    queryKey: ["terminology-brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });
  const countriesQ = useQuery({
    queryKey: ["terminology-countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const brands = brandsQ.data ?? [];
  const countries = countriesQ.data ?? [];
  const rules = data?.rules ?? [];
  const brandName = (id: number | null) => brands.find((b) => b.id === id)?.name ?? null;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["terminology-rules"] });

  useEffect(() => {
    if (!open) return;
    setServerError(null);
    setForm(editing
      ? {
        term: editing.term,
        term_type: editing.term_type,
        preferred_alternative: editing.preferred_alternative ?? "",
        category: editing.category ?? "other",
        scope_brand_id: editing.scope_brand_id == null ? NONE : String(editing.scope_brand_id),
        scope_country_code: editing.scope_country_code ?? NONE,
        reason: editing.reason ?? "",
        severity: editing.severity,
      }
      : EMPTY_FORM);
  }, [open, editing]);

  const payload = () => ({
    term: form.term.trim(),
    term_type: form.term_type,
    preferred_alternative: form.preferred_alternative.trim() || null,
    category: form.category === "other" ? null : form.category,
    scope_brand_id: form.scope_brand_id === NONE ? null : Number(form.scope_brand_id),
    scope_country_code: form.scope_country_code === NONE ? null : form.scope_country_code,
    reason: form.reason.trim() || null,
    severity: form.severity,
  });

  const saveMutation = useMutation({
    mutationFn: () => editing
      ? apiPut(`/api/terminology-rules/${editing.id}`, payload())
      : apiPost("/api/terminology-rules", payload()),
    onSuccess: () => { invalidate(); setOpen(false); },
    onError: (e: Error) => setServerError(
      e.message === "term_exists"
        ? "A rule for this term already exists in the same scope."
        : e.message,
    ),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/terminology-rules/${id}`),
    onSuccess: invalidate,
  });

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!importFile) throw new Error("Choose a CSV file first.");
      const csv = await importFile.text();
      return apiPost<{ imported: number; skipped: { row: number; term: string; reason: string }[] }>(
        "/api/terminology-rules/import", { csv },
      );
    },
    onSuccess: (r) => { setImportResult(r); setImportError(null); invalidate(); },
    onError: (e: Error) => { setImportError(e.message); setImportResult(null); },
  });

  const onDelete = async (r: TerminologyRule) => {
    if (await confirm({
      title: `Deactivate "${r.term}"?`,
      description: "The rule stops being scanned for. Existing findings that reference it are kept for audit.",
      confirmLabel: "Deactivate",
      variant: "destructive",
    })) deleteMutation.mutate(r.id);
  };

  return (
    <div className="p-8">
      <div className="flex items-start justify-between mb-2 gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-foreground">Terminology</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Teach the system which terms are approved and which must never appear, scoped per brand, country and language.
            The AI Pre-Review scan on every document uses this list.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => { setImportResult(null); setImportError(null); setImportFile(null); setImportOpen(true); }}>
            <Upload className="h-4 w-4" /> Import CSV
          </Button>
          <Button size="sm" className="gap-1.5" onClick={() => { setEditing(null); setOpen(true); }}>
            <Plus className="h-4 w-4" /> Add Term
          </Button>
        </div>
      </div>

      <div className="mb-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        Two related lists still live elsewhere and are not replaced by this screen:{" "}
        <strong>Regulatory Rules → Flagged Terms</strong> remains the real-time claim screening gate (its terms were
        copied here once so the AI scan can see them), and <strong>Brand Guidelines</strong> holds each brand&apos;s
        preferred/prohibited vocabulary, which the scan reads live and merges in.
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="min-w-[220px] flex-1">
          <ReferenceSearch value={search} onChange={setSearch} placeholder="Search term or alternative…" />
        </div>
        <Select value={termType} onValueChange={setTermType}>
          <SelectTrigger className="w-[150px]"><SelectValue placeholder="Type" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All types</SelectItem>
            <SelectItem value="prohibited">Prohibited</SelectItem>
            <SelectItem value="deprecated">Deprecated</SelectItem>
            <SelectItem value="preferred">Non-preferred form</SelectItem>
            <SelectItem value="allowed">Allowed</SelectItem>
          </SelectContent>
        </Select>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger className="w-[180px]"><SelectValue placeholder="Category" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All categories</SelectItem>
            {CATEGORIES.filter((c) => c !== "other").map((c) => (
              <SelectItem key={c} value={c}>{c.replace(/_/g, " ")}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={brandFilter} onValueChange={setBrandFilter}>
          <SelectTrigger className="w-[160px]"><SelectValue placeholder="Brand" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All brands</SelectItem>
            {brands.map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={countryFilter} onValueChange={setCountryFilter}>
          <SelectTrigger className="w-[160px]"><SelectValue placeholder="Country" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All countries</SelectItem>
            {countries.map((c) => (
              <SelectItem key={c.country_code} value={c.country_code}>
                {c.country_code} — {c.country_name ?? ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Term</TableHead>
              <TableHead className="w-[150px]">Type</TableHead>
              <TableHead>Use instead</TableHead>
              <TableHead className="w-[150px]">Category</TableHead>
              <TableHead className="w-[130px]">Brand</TableHead>
              <TableHead className="w-[90px]">Country</TableHead>
              <TableHead className="w-[110px]">Severity</TableHead>
              <TableHead className="w-[90px] text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">Loading…</TableCell></TableRow>
            ) : rules.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">
                No terms match these filters. Click + Add Term to create one.
              </TableCell></TableRow>
            ) : rules.map((r) => (
              <TableRow key={r.id} data-testid={`term-row-${r.id}`}>
                <TableCell className="font-medium">{r.term}</TableCell>
                <TableCell>
                  <Badge variant={TERM_TYPE_VARIANT[r.term_type]}>{TERM_TYPE_LABEL[r.term_type]}</Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">{r.preferred_alternative ?? "—"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{(r.category ?? "—").replace(/_/g, " ")}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{brandName(r.scope_brand_id) ?? "All brands"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{r.scope_country_code ?? "All"}</TableCell>
                <TableCell><Badge variant={SEVERITY_VARIANT[r.severity]}>{r.severity}</Badge></TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(r); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon" variant="ghost"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => onDelete(r)}
                      title="Deactivate"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {data && <p className="mt-2 text-xs text-muted-foreground">{data.total} term{data.total === 1 ? "" : "s"}</p>}

      {/* --- Add / Edit --------------------------------------------------- */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Term" : "Add Term"}</DialogTitle>
            <DialogDescription>
              Prohibited terms are flagged as violations. A &ldquo;non-preferred form&rdquo; is flagged only as advice to use
              its alternative. Allowed terms are never flagged and are given to the spelling check as approved vocabulary.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Term <span className="text-destructive">*</span></label>
                <Input className="mt-1" value={form.term} autoFocus
                  onChange={(e) => setForm({ ...form, term: e.target.value })} placeholder="e.g. breakthrough" />
              </div>
              <div>
                <label className="text-xs font-medium">Type</label>
                <Select value={form.term_type} onValueChange={(v) => setForm({ ...form, term_type: v as TermType })}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="prohibited">Prohibited</SelectItem>
                    <SelectItem value="deprecated">Deprecated</SelectItem>
                    <SelectItem value="preferred">Non-preferred form</SelectItem>
                    <SelectItem value="allowed">Allowed</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium">Preferred alternative</label>
              <Input className="mt-1" value={form.preferred_alternative}
                onChange={(e) => setForm({ ...form, preferred_alternative: e.target.value })}
                placeholder="e.g. well-tolerated" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Category</label>
                <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => <SelectItem key={c} value={c}>{c.replace(/_/g, " ")}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium">Severity</label>
                <Select value={form.severity} onValueChange={(v) => setForm({ ...form, severity: v as TermSeverity })}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="error">Error</SelectItem>
                    <SelectItem value="warning">Warning</SelectItem>
                    <SelectItem value="info">Info</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Scope: brand</label>
                <Select value={form.scope_brand_id} onValueChange={(v) => setForm({ ...form, scope_brand_id: v })}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>All brands</SelectItem>
                    {activeOnly(brands, form.scope_brand_id).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium">Scope: country</label>
                <Select value={form.scope_country_code} onValueChange={(v) => setForm({ ...form, scope_country_code: v })}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>All countries</SelectItem>
                    {countries.map((c) => (
                      <SelectItem key={c.country_code} value={c.country_code}>
                        {c.country_code} — {c.country_name ?? ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <label className="text-xs font-medium">Reason shown to reviewers</label>
              <Textarea className="mt-1" rows={2} value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
                placeholder="e.g. Superlative without substantiation — use 'novel' or 'innovative'" />
            </div>
            {serverError && <p className="text-xs text-destructive">{serverError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button disabled={!form.term.trim() || saveMutation.isPending} onClick={() => saveMutation.mutate()}>
              {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* --- CSV import ---------------------------------------------------- */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Import terms from CSV</DialogTitle>
            <DialogDescription>
              Columns, in order: <code>term, term_type, preferred_alternative, category, reason, severity</code>.
              A header row is detected and skipped. Rows that fail validation are reported and skipped — the rest still import.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <input
              ref={fileInput} type="file" accept=".csv,text/csv" className="hidden"
              onChange={(e) => { setImportFile(e.target.files?.[0] ?? null); setImportResult(null); setImportError(null); e.target.value = ""; }}
            />
            <Button variant="outline" onClick={() => fileInput.current?.click()} className="gap-2">
              <FileSpreadsheet className="h-4 w-4" />
              {importFile ? importFile.name : "Choose a .csv file…"}
            </Button>
            {importError && <p className="text-xs text-destructive">{importError}</p>}
            {importResult && (
              <div className="rounded-md border border-border bg-muted/40 p-3 text-xs">
                <p className="font-medium">Imported {importResult.imported} term{importResult.imported === 1 ? "" : "s"}.</p>
                {importResult.skipped.length > 0 && (
                  <>
                    <p className="mt-2 font-medium">Skipped {importResult.skipped.length}:</p>
                    <ul className="mt-1 space-y-0.5 max-h-40 overflow-y-auto">
                      {importResult.skipped.map((s, i) => (
                        <li key={i} className="text-muted-foreground">
                          Row {s.row}{s.term ? ` (“${s.term}”)` : ""}: {s.reason.replace(/_/g, " ")}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportOpen(false)}>Close</Button>
            <Button disabled={!importFile || importMutation.isPending} onClick={() => importMutation.mutate()}>
              {importMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Import"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {dialog}
    </div>
  );
}
