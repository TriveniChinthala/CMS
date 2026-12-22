import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { sectionLabel, type BinderRow, type BinderVisibility, type OutlineMember } from "./binderApi";
import { VisibilityPicker } from "./BinderBadges";

/** Create a section (sibling or child) — name + optional section number. */
export function SectionNameDialog({
  open, title, description, initialName = "", initialNumber = "", submitLabel, busy, onCancel, onSubmit,
  askNumber = true,
}: {
  open: boolean;
  title: string;
  description?: string;
  initialName?: string;
  initialNumber?: string;
  submitLabel: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (v: { name: string; section_number: string }) => void;
  askNumber?: boolean;
}) {
  const [name, setName] = useState(initialName);
  const [num, setNum] = useState(initialNumber);
  useEffect(() => { if (open) { setName(initialName); setNum(initialNumber); } }, [open, initialName, initialNumber]);
  const submit = () => { if (name.trim()) onSubmit({ name: name.trim(), section_number: num.trim() }); };
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="space-y-3">
          {askNumber && (
            <div className="space-y-1">
              <Label htmlFor="section-number">Section number (optional)</Label>
              <Input id="section-number" value={num} maxLength={20} placeholder="e.g. 1.2" onChange={(e) => setNum(e.target.value)} />
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="section-name">Name</Label>
            <Input
              id="section-name" autoFocus value={name} maxLength={120} placeholder="e.g. Print materials"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button disabled={!name.trim() || busy} onClick={submit}>
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}{submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Move… dialog for a section (new parent) or a document (target section). */
export function MoveDialog({
  open, title, description, options, initial, busy, onCancel, onSubmit, allowRoot, showNumbers,
}: {
  open: boolean;
  title: string;
  description: string;
  options: Array<{ id: number; name: string; section_number: string | null; depth: number }>;
  initial: number | "root";
  busy: boolean;
  onCancel: () => void;
  onSubmit: (target: number | null) => void;
  allowRoot: boolean;
  showNumbers: boolean;
}) {
  const [target, setTarget] = useState<string>(String(initial));
  useEffect(() => { if (open) setTarget(String(initial)); }, [open, initial]);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <select
          className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          aria-label="Destination"
          data-testid="move-destination"
        >
          {allowRoot && <option value="root">Top level</option>}
          {options.map((o) => (
            <option key={o.id} value={String(o.id)}>{" ".repeat(o.depth * 3)}{sectionLabel(o, showNumbers)}</option>
          ))}
        </select>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button disabled={busy} onClick={() => onSubmit(target === "root" ? null : Number(target))}>
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface NamedRow { id: number; name?: string; inn_name?: string }
interface CountryRow { country_code: string; country_name: string | null }

/**
 * Binder settings: context defaults (brand / molecule / therapy area /
 * country, used to pre-fill documents created in the binder), the numbering
 * switch (root binders only — it governs the whole tree) and the thumbnail
 * (any readable member of the binder).
 */
export function BinderSettingsDialog({
  open, binder, isRoot, members, busy, onCancel, onSubmit,
}: {
  open: boolean;
  binder: BinderRow;
  isRoot: boolean;
  members: OutlineMember[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (patch: Record<string, unknown>) => void;
}) {
  const brands = useQuery({ queryKey: ["ref", "brands"], queryFn: () => apiFetch<NamedRow[]>("/api/admin/reference/brands"), enabled: open });
  const molecules = useQuery({ queryKey: ["ref", "molecules"], queryFn: () => apiFetch<NamedRow[]>("/api/admin/reference/molecules"), enabled: open });
  const areas = useQuery({ queryKey: ["ref", "therapy-areas"], queryFn: () => apiFetch<NamedRow[]>("/api/admin/reference/therapy-areas"), enabled: open });
  const countries = useQuery({ queryKey: ["ref", "countries"], queryFn: () => apiFetch<CountryRow[]>("/api/admin/reference/countries"), enabled: open });

  const [brand, setBrand] = useState("");
  const [molecule, setMolecule] = useState("");
  const [area, setArea] = useState("");
  const [country, setCountry] = useState("");
  const [numbers, setNumbers] = useState(true);
  const [thumb, setThumb] = useState("");
  useEffect(() => {
    if (!open) return;
    setBrand(binder.brand_id ? String(binder.brand_id) : "");
    setMolecule(binder.molecule_id ? String(binder.molecule_id) : "");
    setArea(binder.therapy_area_id ? String(binder.therapy_area_id) : "");
    setCountry(binder.target_country ?? "");
    setNumbers(binder.show_section_numbers);
    setThumb(binder.thumbnail_document_id ? String(binder.thumbnail_document_id) : "");
  }, [open, binder]);

  const uniqueMembers = useMemo(() => {
    const seen = new Set<number>();
    return members.filter((m) => (seen.has(m.document_id) ? false : (seen.add(m.document_id), true)));
  }, [members]);

  const sel = (id: string, value: string, set: (v: string) => void, rows: NamedRow[] | undefined, label: string) => (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <select id={id} className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={value} onChange={(e) => set(e.target.value)}>
        <option value="">— none —</option>
        {activeOnly(rows, value).map((r) => <option key={r.id} value={String(r.id)}>{r.name ?? r.inn_name}</option>)}
      </select>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Binder settings</DialogTitle>
          <DialogDescription>
            Context defaults pre-fill new documents created in this binder; the author can change them
            before saving. They never change existing documents.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {sel("ctx-brand", brand, setBrand, brands.data, "Brand / product")}
          {sel("ctx-molecule", molecule, setMolecule, molecules.data, "Molecule")}
          {sel("ctx-area", area, setArea, areas.data, "Therapy area")}
          <div className="space-y-1">
            <Label htmlFor="ctx-country">Country code</Label>
            <Input id="ctx-country" list="ctx-country-list" value={country} maxLength={3} placeholder="e.g. IN" onChange={(e) => setCountry(e.target.value.toUpperCase())} />
            <datalist id="ctx-country-list">
              {(countries.data ?? []).map((c) => <option key={c.country_code} value={c.country_code}>{c.country_name ?? ""}</option>)}
            </datalist>
          </div>
          {isRoot && (
            <label className="flex items-center justify-between gap-2 text-sm">
              <span>Show section numbers (applies to the whole binder)</span>
              <Switch checked={numbers} onCheckedChange={setNumbers} aria-label="Show section numbers" />
            </label>
          )}
          <div className="space-y-1">
            <Label htmlFor="ctx-thumb">Thumbnail</Label>
            <select id="ctx-thumb" className="w-full rounded-md border bg-background px-2.5 py-2 text-sm" value={thumb} onChange={(e) => setThumb(e.target.value)}>
              <option value="">Default icon</option>
              {uniqueMembers.map((m) => <option key={m.document_id} value={String(m.document_id)}>{m.document_number} — {m.title}</option>)}
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button
            disabled={busy}
            onClick={() => onSubmit({
              brand_id: brand ? Number(brand) : null,
              molecule_id: molecule ? Number(molecule) : null,
              therapy_area_id: area ? Number(area) : null,
              target_country: country.trim() || null,
              thumbnail_document_id: thumb ? Number(thumb) : null,
              ...(isRoot ? { show_section_numbers: numbers } : {}),
            })}
          >
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Who may see the binder (migration 112): All users / Division only (needs a
 * brand) / Private. Only the creator or a tenant admin is offered this; the
 * server enforces the same rule. Unlike the settings, visibility can change
 * while the binder is locked (the brand cannot).
 */
export function VisibilityDialog({
  open, binder, locked, busy, onCancel, onSubmit,
}: {
  open: boolean;
  binder: BinderRow;
  locked: boolean;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (patch: { visibility_scope: BinderVisibility; brand_id?: number }) => void;
}) {
  const [scope, setScope] = useState<BinderVisibility>("tenant");
  const [brand, setBrand] = useState("");
  useEffect(() => {
    if (!open) return;
    setScope(binder.visibility_scope ?? "tenant");
    setBrand(binder.brand_id ? String(binder.brand_id) : "");
  }, [open, binder]);
  const brands = useQuery({
    queryKey: ["ref", "brands"],
    queryFn: () => apiFetch<NamedRow[]>("/api/admin/reference/brands"),
    enabled: open && scope === "division",
  });
  const brandChanged = scope === "division" && brand !== (binder.brand_id ? String(binder.brand_id) : "");
  const invalid = scope === "division" && !brand;
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Who can see this binder</DialogTitle>
          <DialogDescription>
            Applies to this binder and every section inside it. It never makes a document readable to
            someone who could not already read it.
          </DialogDescription>
        </DialogHeader>
        <VisibilityPicker<BinderVisibility> value={scope} onChange={setScope} name="edit-binder-visibility" />
        {scope === "division" && (
          <div className="space-y-1">
            <Label htmlFor="visibility-brand">Brand</Label>
            <select
              id="visibility-brand"
              className="w-full rounded-md border bg-background px-2.5 py-2 text-sm"
              value={brand}
              disabled={locked}
              onChange={(e) => setBrand(e.target.value)}
              data-testid="select-visibility-brand"
            >
              <option value="">— choose a brand —</option>
              {activeOnly(brands.data, brand).map((r) => <option key={r.id} value={String(r.id)}>{r.name ?? r.inn_name}</option>)}
            </select>
            {locked && <p className="text-xs text-muted-foreground">The binder is locked: its brand cannot change.</p>}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button
            disabled={busy || invalid}
            onClick={() => onSubmit({ visibility_scope: scope, ...(brandChanged && brand ? { brand_id: Number(brand) } : {}) })}
            data-testid="button-save-visibility"
          >
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Archive confirmation (migration 113): a reason is required. Archiving hides
 * the binder from the default views, makes it read-only and switches its
 * filing rules off; it never changes a document.
 */
export function ArchiveDialog({
  open, binderName, busy, onCancel, onSubmit,
}: {
  open: boolean;
  binderName: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  useEffect(() => { if (open) setReason(""); }, [open]);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Archive "{binderName}"?</DialogTitle>
          <DialogDescription>
            The binder is hidden from the binder list and panel (use "Show archived" to see it), becomes
            read-only, and its filing rules stop. The documents in it are not changed in any way. You can
            restore it at any time.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1">
          <Label htmlFor="archive-reason">Reason (required)</Label>
          <Textarea
            id="archive-reason"
            value={reason}
            maxLength={1000}
            rows={3}
            placeholder="e.g. Campaign ended"
            onChange={(e) => setReason(e.target.value)}
            data-testid="input-archive-reason"
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button disabled={busy || !reason.trim()} onClick={() => onSubmit(reason.trim())} data-testid="button-confirm-archive">
            {busy && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Archive
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
