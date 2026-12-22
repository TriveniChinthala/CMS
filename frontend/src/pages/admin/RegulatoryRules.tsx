import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Gavel, Plus, Trash2, Pencil, X } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";
import { SearchableSelect } from "@/components/ui/searchable-select";

// Migration 056 widened this table for the country regulatory checklist
// (Innovation Feature 4). The original four fields keep their meaning; the new
// ones are all optional so the existing three-field create form still works.
interface RegulatoryRule {
  id: number; country_code: string; rule_key: string; rule_text: string; severity: "must" | "should" | "info";
  rule_code: string | null;
  rule_name: string | null;
  rule_description: string | null;
  rule_type: string;
  check_method: string;
  regulation_reference: string | null;
  guidance_text: string | null;
  automated_check_config: unknown;
  is_active: number;
  sort_order: number;
}
interface Country { id: number; country_code: string; country_name: string | null; is_home?: boolean; }

const RULE_TYPES = [
  { value: "required_element", label: "Required element" },
  { value: "prohibited_element", label: "Prohibited element" },
  { value: "disclosure_rule", label: "Disclosure" },
  { value: "format_rule", label: "Format" },
  { value: "filing_rule", label: "Filing" },
  { value: "language_rule", label: "Language" },
];
const CHECK_METHODS = [
  { value: "manual", label: "Manual" },
  { value: "automated_text", label: "Automated — text search" },
  { value: "automated_metadata", label: "Automated — metadata" },
];
// Stored severity -> the label the checklist UI shows. The database keeps
// must/should/info; required/recommended/informational are presentation names
// for exactly those three levels.
const SEVERITY_LABEL: Record<string, string> = {
  must: "Required", should: "Recommended", info: "Informational",
};

const SEVERITY_VARIANT: Record<string, "destructive" | "secondary" | "outline"> = {
  must: "destructive", should: "secondary", info: "outline",
};

// Every AI/MCP feature that screens or generates content against a country's
// rules (the MCP check_claim_compliance tool, the AI content generator,
// localization, repurposing, compliance scoring) reads this table live —
// editing it here takes effect immediately, no migration/deploy needed.
export default function RegulatoryRulesPage() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();  
  const [countryFilter, setCountryFilter] = useState("all");
  const [editing, setEditing] = useState<RegulatoryRule | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    countryCode: "IND", ruleKey: "", ruleText: "", severity: "must" as "must" | "should" | "info",
    ruleName: "", ruleType: "required_element", checkMethod: "manual",
    regulationReference: "", guidanceText: "", searchTerms: "",
  });

  const rulesQ = useQuery({
    queryKey: ["regulatory-rules"],
    queryFn: () => apiFetch<{ rules: RegulatoryRule[] }>("/api/admin/regulatory-rules"),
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
    if (!form.countryCode && countryOptions.length > 0) {
      setForm((f) => ({ ...f, countryCode: countryOptions[0].value }));
    }
  }, [form.countryCode, countryOptions]);

  const createMut = useMutation({
    mutationFn: () => apiPost("/api/admin/regulatory-rules", {
      countryCode: form.countryCode,
      ruleKey: form.ruleKey,
      ruleText: form.ruleText,
      severity: form.severity,
      ruleName: form.ruleName || form.ruleKey,
      ruleDescription: form.ruleText,
      ruleType: form.ruleType,
      checkMethod: form.checkMethod,
      regulationReference: form.regulationReference || null,
      guidanceText: form.guidanceText || null,
      automatedCheckConfig: form.checkMethod === "automated_text" && form.searchTerms.trim()
        ? { search_terms: form.searchTerms.split(",").map((t) => t.trim()).filter(Boolean), match: "any" }
        : {},
    }),
    onSuccess: () => { setCreating(false); resetForm(); qc.invalidateQueries({ queryKey: ["regulatory-rules"] }); },
  });
  const updateMut = useMutation({
    mutationFn: (patch: { ruleText: string; severity: string }) => apiPut(`/api/admin/regulatory-rules/${editing!.id}`, patch),
    onSuccess: () => { setEditing(null); qc.invalidateQueries({ queryKey: ["regulatory-rules"] }); },
  });
  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/regulatory-rules/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["regulatory-rules"] }),
  });

  function resetForm() {
    setForm({
      countryCode: "", ruleKey: "", ruleText: "", severity: "must",
      ruleName: "", ruleType: "required_element", checkMethod: "manual",
      regulationReference: "", guidanceText: "", searchTerms: "",
    });
  }

  const rules = rulesQ.data?.rules ?? [];
  const countries = Array.from(new Set(rules.map((r) => r.country_code))).sort();
  const filtered = countryFilter === "all" ? rules : rules.filter((r) => r.country_code === countryFilter);

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      {dialog}
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Gavel className="h-5 w-5" /> Regulatory Rules</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Per-country promotional-claim rules. Used by AI content generation, compliance scoring,
          localization and the MCP compliance tool, and by the per-document Regulatory Checklist
          (the Regulatory tab on any document). Add a country or edit rule text here — no deploy
          required.
          <br />
          <span className="text-xs">
            The shipped rule set is <strong>baseline configurable data</strong>, not regulatory or
            legal advice. Review every rule, its wording and its regulation reference against the
            regulations currently in force for your markets before relying on it.
          </span>
        </p>
      </div>

      <Card className="p-4 flex items-center justify-between gap-4">
        <Select value={countryFilter} onValueChange={setCountryFilter}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All countries</SelectItem>
            {countries.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4 mr-1" /> Add rule</Button>
      </Card>

      {creating && (
        <Card className="p-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Country code</Label>
              <SearchableSelect
                id="ai-country"
                value={form.countryCode}
                onChange={(e) => setForm((f) => ({ ...f, countryCode: form.countryCode ?? "" }))}
                options={countryOptions}
                placeholder="Select a country"
                searchPlaceholder="Search country…"
                emptyLabel="No countries found."
                disabled={countriesQ.isLoading}
              />
            </div>
            <div>
              <Label>Severity</Label>
              <Select value={form.severity} onValueChange={(v) => setForm((f) => ({ ...f, severity: v as typeof f.severity }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="must">Must</SelectItem>
                  <SelectItem value="should">Should</SelectItem>
                  <SelectItem value="info">Info</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div>
            <Label>Rule key</Label>
            <Input value={form.ruleKey} onChange={(e) => setForm((f) => ({ ...f, ruleKey: e.target.value }))} placeholder="e.g. fair_balance_required" />
          </div>
          <div>
            <Label>Rule name</Label>
            <Input value={form.ruleName} onChange={(e) => setForm((f) => ({ ...f, ruleName: e.target.value }))} placeholder="Short display name (defaults to the rule key)" />
          </div>
          <div>
            <Label>Rule text / description</Label>
            <Textarea rows={2} value={form.ruleText} onChange={(e) => setForm((f) => ({ ...f, ruleText: e.target.value }))} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Rule type</Label>
              <Select value={form.ruleType} onValueChange={(v) => setForm((f) => ({ ...f, ruleType: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {RULE_TYPES.map((t) => <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Check method</Label>
              <Select value={form.checkMethod} onValueChange={(v) => setForm((f) => ({ ...f, checkMethod: v }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {CHECK_METHODS.map((t) => <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          {form.checkMethod === "automated_text" && (
            <div>
              <Label>Search terms (comma separated)</Label>
              <Input
                value={form.searchTerms}
                onChange={(e) => setForm((f) => ({ ...f, searchTerms: e.target.value }))}
                placeholder="important safety information, ISI"
              />
              <p className="text-xs text-muted-foreground mt-1">
                For a <strong>prohibited element</strong> rule, finding a term is the failure.
                {" "}<code>{"{{molecule_inn}}"}</code> and <code>{"{{brand_name}}"}</code> are
                replaced with the document's own values.
              </p>
            </div>
          )}
          <div>
            <Label>Regulation reference</Label>
            <Input value={form.regulationReference} onChange={(e) => setForm((f) => ({ ...f, regulationReference: e.target.value }))} placeholder="e.g. 21 CFR 202.1(e)" />
          </div>
          <div>
            <Label>Reviewer guidance</Label>
            <Textarea rows={2} value={form.guidanceText} onChange={(e) => setForm((f) => ({ ...f, guidanceText: e.target.value }))} placeholder="What a reviewer should actually look at" />
          </div>
          <div className="flex gap-2">
            <Button onClick={() => createMut.mutate()} disabled={createMut.isPending}>Save</Button>
            <Button variant="outline" onClick={() => { setCreating(false); resetForm(); }}>Cancel</Button>
          </div>
          {createMut.isError && <p className="text-sm text-destructive">{(createMut.error as Error).message}</p>}
        </Card>
      )}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Country</TableHead>
              <TableHead>Rule</TableHead>
              <TableHead>Text</TableHead>
              <TableHead>Check</TableHead>
              <TableHead>Severity</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map((r) => (
              <TableRow key={r.id}>
                <TableCell><Badge variant="outline">{r.country_code}</Badge></TableCell>
                <TableCell className="text-xs">
                  <div className="font-medium">{r.rule_name ?? r.rule_key}</div>
                  <div className="font-mono text-[10px] text-muted-foreground">{r.rule_code ?? r.rule_key}</div>
                  {r.regulation_reference && (
                    <div className="text-[10px] text-muted-foreground">{r.regulation_reference}</div>
                  )}
                </TableCell>
                <TableCell className="text-sm max-w-md">
                  {editing?.id === r.id ? (
                    <Textarea rows={2} value={editing.rule_text} onChange={(e) => setEditing({ ...editing, rule_text: e.target.value })} />
                  ) : r.rule_text}
                </TableCell>
                <TableCell className="text-xs">
                  <Badge variant="outline" className="text-[10px]">
                    {CHECK_METHODS.find((m) => m.value === r.check_method)?.label ?? r.check_method}
                  </Badge>
                  <div className="text-[10px] text-muted-foreground mt-0.5">
                    {RULE_TYPES.find((t) => t.value === r.rule_type)?.label ?? r.rule_type}
                  </div>
                </TableCell>
                <TableCell>
                  {editing?.id === r.id ? (
                    <Select value={editing.severity} onValueChange={(v) => setEditing({ ...editing, severity: v as RegulatoryRule["severity"] })}>
                      <SelectTrigger className="w-28 h-8"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="must">Must</SelectItem>
                        <SelectItem value="should">Should</SelectItem>
                        <SelectItem value="info">Info</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : (
                    <Badge variant={SEVERITY_VARIANT[r.severity]}>{SEVERITY_LABEL[r.severity] ?? r.severity}</Badge>
                  )}
                </TableCell>
                <TableCell className="flex gap-1">
                  {editing?.id === r.id ? (
                    <>
                      <Button size="icon" variant="ghost" onClick={() => updateMut.mutate({ ruleText: editing.rule_text, severity: editing.severity })}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" onClick={() => setEditing(null)}><X className="h-4 w-4" /></Button>
                    </>
                  ) : (
                    <>
                      <Button size="icon" variant="ghost" onClick={() => setEditing(r)}><Pencil className="h-4 w-4" /></Button>
                      <Button
                        size="icon" variant="ghost"
                        onClick={() =>
                          confirm({ title: "Delete rule", description: `"${r.rule_key}" (${r.country_code}) will be permanently removed.`, confirmLabel: "Delete" })
                            .then((ok) => { if (ok) deleteMut.mutate(r.id); })
                        }
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {filtered.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground py-8">No rules yet.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <FlaggedTermsCard />
    </div>
  );
}

interface ScreeningTerm { id: number; term: string; }

// The "unqualified superlative" list the compliance screen (MCP tool, AI
// generator, localization, repurposing, scoring) flags — previously a
// hardcoded JS array, now tenant-editable.
function FlaggedTermsCard() {
  const qc = useQueryClient();
  const [newTerm, setNewTerm] = useState("");
  const termsQ = useQuery({
    queryKey: ["compliance-terms"],
    queryFn: () => apiFetch<{ terms: ScreeningTerm[] }>("/api/admin/compliance-terms"),
  });
  const addMut = useMutation({
    mutationFn: () => apiPost("/api/admin/compliance-terms", { term: newTerm.trim() }),
    onSuccess: () => { setNewTerm(""); qc.invalidateQueries({ queryKey: ["compliance-terms"] }); },
  });
  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/compliance-terms/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["compliance-terms"] }),
  });

  return (
    <Card className="p-4 space-y-3">
      <div>
        <h2 className="text-sm font-medium">Flagged Terms</h2>
        <p className="text-xs text-muted-foreground">
          Unqualified superlative/absolute language the compliance screen flags as a blocking issue, across every AI
          surface and the MCP compliance tool.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {(termsQ.data?.terms ?? []).map((t) => (
          <Badge key={t.id} variant="secondary" className="gap-1">
            {t.term}
            <button onClick={() => deleteMut.mutate(t.id)}><Trash2 className="h-3 w-3" /></button>
          </Badge>
        ))}
      </div>
      <div className="flex gap-2 max-w-sm">
        <Input value={newTerm} onChange={(e) => setNewTerm(e.target.value)} placeholder="e.g. risk-free" />
        <Button size="sm" onClick={() => addMut.mutate()} disabled={!newTerm.trim() || addMut.isPending}>
          <Plus className="h-4 w-4 mr-1" /> Add
        </Button>
      </div>
    </Card>
  );
}
