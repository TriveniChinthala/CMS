import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Search, Trash2 } from "lucide-react";
import { apiDelete, apiFetch, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

export type Criteria = Record<string, Array<number | string>>;

export interface FilingRuleValue {
  allow_auto_filing: boolean;
  document_type_id: number | null;
  criteria: Criteria;
  propagate_to_subsections: boolean;
}

export const EMPTY_RULE: FilingRuleValue = {
  allow_auto_filing: true, document_type_id: null, criteria: {}, propagate_to_subsections: false,
};

interface Option { value: string; label: string }

/**
 * The option lists behind each filing criterion — the same reference data the
 * Library filters and the New Document pickers read.
 */
export function useFilingOptions(enabled: boolean) {
  const useQ = <T,>(key: string, url: string) => useQuery({ queryKey: ["filing-options", key], queryFn: () => apiFetch<T>(url), enabled });
  const fields = useQ<{ languages: Option[]; max_rules_per_binder: number }>("fields", "/api/document-binders/filing-fields");
  const brands = useQ<Array<{ id: number; name: string }>>("brands", "/api/admin/reference/brands");
  const molecules = useQ<Array<{ id: number; inn_name: string }>>("molecules", "/api/admin/reference/molecules");
  const areas = useQ<Array<{ id: number; name: string }>>("areas", "/api/admin/reference/therapy-areas");
  const countries = useQ<Array<{ country_code: string; country_name: string | null }>>("countries", "/api/admin/reference/countries");
  const divisions = useQ<Array<{ id: number; name: string }>>("divisions", "/api/divisions?active=1");
  const campaigns = useQ<{ campaigns: Array<{ id: number; name: string }> }>("campaigns", "/api/campaigns");
  const docTypes = useQ<Array<{ id: number; type_label: string; category: string | null }>>("doctypes", "/api/content-types?active=1");
  const options: Record<string, Option[]> = useMemo(() => ({
    brand_id: activeOnly(brands.data).map((b) => ({ value: String(b.id), label: b.name })),
    molecule_id: activeOnly(molecules.data).map((m) => ({ value: String(m.id), label: m.inn_name })),
    therapy_area_id: activeOnly(areas.data).map((a) => ({ value: String(a.id), label: a.name })),
    target_country: (countries.data ?? []).map((c) => ({ value: c.country_code, label: c.country_name ? `${c.country_name} (${c.country_code})` : c.country_code })),
    division_id: (divisions.data ?? []).map((d) => ({ value: String(d.id), label: d.name })),
    campaign_id: (campaigns.data?.campaigns ?? []).map((c) => ({ value: String(c.id), label: c.name })),
    content_type: [{ value: "promotional", label: "Promotional" }, { value: "non_promotional", label: "Non-promotional" }],
    language: fields.data?.languages ?? [],
  }), [brands.data, molecules.data, areas.data, countries.data, divisions.data, campaigns.data, fields.data]);
  return {
    options,
    documentTypes: (Array.isArray(docTypes.data) ? docTypes.data : []).map((d) => ({ value: String(d.id), label: d.category ? `${d.type_label} · ${d.category}` : d.type_label })),
    maxRules: fields.data?.max_rules_per_binder ?? 75,
  };
}

export const CRITERIA_LABELS: Array<{ key: string; label: string; numeric: boolean }> = [
  { key: "brand_id", label: "Brand / product", numeric: true },
  { key: "molecule_id", label: "Molecule", numeric: true },
  { key: "therapy_area_id", label: "Therapy area", numeric: true },
  { key: "target_country", label: "Country", numeric: false },
  { key: "division_id", label: "Division", numeric: true },
  { key: "campaign_id", label: "Campaign", numeric: true },
  { key: "content_type", label: "Content type", numeric: false },
  { key: "language", label: "Language", numeric: false },
];

/** A compact multi-select checklist (with a filter box for long lists). */
function MultiPick({ label, options, value, onChange }: { label: string; options: Option[]; value: string[]; onChange: (v: string[]) => void }) {
  const [q, setQ] = useState("");
  const shown = options.filter((o) => !q || o.label.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="space-y-1">
      <Label className="text-xs">{label}{value.length > 0 && <span className="text-muted-foreground"> · {value.length} selected</span>}</Label>
      {options.length > 8 && (
        <div className="relative">
          <Search className="absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input className="h-7 pl-7 text-xs" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter…" />
        </div>
      )}
      <div className="max-h-28 overflow-y-auto rounded border p-1.5 space-y-0.5">
        {shown.length === 0 && <p className="text-xs text-muted-foreground">No options.</p>}
        {shown.map((o) => (
          <label key={o.value} className="flex items-center gap-1.5 text-xs cursor-pointer">
            <Checkbox checked={value.includes(o.value)} onCheckedChange={(c) => onChange(c ? [...value, o.value] : value.filter((x) => x !== o.value))} />
            <span className="truncate">{o.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** Rule editor body — shared by the binder dialog and the template editor. */
export function FilingRuleEditor({ value, onChange, enabled = true }: { value: FilingRuleValue; onChange: (v: FilingRuleValue) => void; enabled?: boolean }) {
  const { options, documentTypes } = useFilingOptions(enabled);
  const set = (patch: Partial<FilingRuleValue>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={value.allow_auto_filing} onCheckedChange={(c) => set({ allow_auto_filing: !!c })} data-testid="rule-allow" />
        Allow auto-filing into this section
      </label>
      <div className="space-y-1">
        <Label htmlFor="rule-doctype">Document type</Label>
        <select
          id="rule-doctype"
          className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
          value={value.document_type_id == null ? "" : String(value.document_type_id)}
          onChange={(e) => set({ document_type_id: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">Any document type</option>
          {documentTypes.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
        </select>
        <p className="text-xs text-muted-foreground">A chosen type also matches its subtypes.</p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {CRITERIA_LABELS.map((f) => (
          <MultiPick
            key={f.key}
            label={f.label}
            options={options[f.key] ?? []}
            value={(value.criteria[f.key] ?? []).map(String)}
            onChange={(v) => {
              const next = { ...value.criteria };
              if (v.length === 0) delete next[f.key];
              else next[f.key] = f.numeric ? v.map(Number) : v;
              set({ criteria: next });
            }}
          />
        ))}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={value.propagate_to_subsections} onCheckedChange={(c) => set({ propagate_to_subsections: !!c })} data-testid="rule-propagate" />
        Propagate fields and values to subsections
      </label>
      <p className="text-xs text-muted-foreground">
        Values chosen for more than one field must all match; several values for one field match any of them.
        A subsection that has its own value for a field uses it instead of the propagated one.
      </p>
    </div>
  );
}

/** "Set filing rules" for one binder section. */
export function FilingRuleDialog({
  open, onOpenChange, binderId, sectionName, onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  binderId: number;
  sectionName: string;
  onSaved: () => void;
}) {
  const ruleQ = useQuery({
    queryKey: ["document-binders", "filing-rule", binderId],
    queryFn: () => apiFetch<{ rule: FilingRuleValue & { criteria_json: Criteria } | null; tree_rule_count: number; max_rules: number; effective: { criteria: Criteria; document_type_id: number | null; inherited_from: number[] } | null }>(`/api/document-binders/${binderId}/filing-rule`),
    enabled: open,
  });
  const [value, setValue] = useState<FilingRuleValue>(EMPTY_RULE);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open || !ruleQ.data) return;
    const r = ruleQ.data.rule;
    setValue(r ? {
      allow_auto_filing: r.allow_auto_filing, document_type_id: r.document_type_id,
      criteria: r.criteria_json ?? {}, propagate_to_subsections: r.propagate_to_subsections,
    } : EMPTY_RULE);
  }, [open, ruleQ.data]);

  async function save() {
    setBusy(true);
    try {
      await apiPut(`/api/document-binders/${binderId}/filing-rule`, value);
      toast({ title: "Filing rule saved", description: "Run Auto-File Documents to apply it." });
      onSaved();
      onOpenChange(false);
    } catch (e) {
      toast({ title: "Rule not saved", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      await apiDelete(`/api/document-binders/${binderId}/filing-rule`);
      toast({ title: "Filing rule removed" });
      onSaved();
      onOpenChange(false);
    } catch (e) {
      toast({ title: "Rule not removed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="filing-rule-dialog">
        <DialogHeader>
          <DialogTitle>Filing rules — {sectionName}</DialogTitle>
          <DialogDescription>
            Auto-filing adds documents that match and that you can view, and removes previously auto-filed ones
            that no longer match an enabled rule. Switching a rule off keeps what it already filed. It never touches
            documents filed by hand, version-bound documents, documents under a legal hold, or anything in a locked
            or archived binder. It runs only when someone presses Auto-File.
            {ruleQ.data && ` This binder has ${ruleQ.data.tree_rule_count} of at most ${ruleQ.data.max_rules} rules.`}
          </DialogDescription>
        </DialogHeader>
        {ruleQ.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : <FilingRuleEditor value={value} onChange={setValue} enabled={open} />}
        {ruleQ.data?.effective && ruleQ.data.effective.inherited_from.length > 0 && (
          <p className="text-xs text-muted-foreground">This section also inherits values propagated from a section above it.</p>
        )}
        <DialogFooter className="gap-2">
          {ruleQ.data?.rule && (
            <Button variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => void remove()}>
              <Trash2 className="h-4 w-4 mr-1" /> Remove rule
            </Button>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={busy} onClick={() => void save()} data-testid="filing-rule-save">
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save rule
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
