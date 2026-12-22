import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LayoutTemplate, Copy, Plus, PenSquare, Mail, Paintbrush } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";

interface EmailLayoutListRow {
  id: number; name: string; description: string | null; brand_id: number | null; language: string | null;
  status: "draft" | "published" | "retired"; latest_version: number; draft_open: boolean;
}

interface DesignTemplate {
  id: number; name: string; subtype_code: string; brand_id: number | null;
  page_width_mm: number; page_height_mm: number; page_count: number; orientation: string; is_standard: number;
}
interface DesignTemplateZone {
  id: number; zone_name: string; zone_type: string; page_number: number;
  x: number; y: number; width: number; height: number; is_required: number;
}
interface ContentTaxonomyRow { id: number; type_code: string; type_label: string; category: string | null; }
interface Brand { id: number; name: string; }

// Section B — Standard Template Library admin page. Browses the 13 standard
// templates (migration 038) and any brand-specific copies (Section D's
// "Duplicate for this brand" action, exposed here too).
export default function TemplateManagerPage() {
  // Email layouts are for every tenant; only the line about CRM email templates needs Approved Email.
  const emailOn = useCrmFunctions().email_template;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const startNewEmail = searchParams.get("new") === "email";
  const [subtypeFilter, setSubtypeFilter] = useState<string>(startNewEmail ? "email" : "all");
  const [brandFilter, setBrandFilter] = useState<string>("all");
  const [viewingId, setViewingId] = useState<number | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<number | null>(null);
  const [dupName, setDupName] = useState("");
  const [dupBrandId, setDupBrandId] = useState("");
  const [creating, setCreating] = useState(startNewEmail);
  const [newName, setNewName] = useState("");
  const [newSubtype, setNewSubtype] = useState(startNewEmail ? "email" : "");
  const [newStarter, setNewStarter] = useState("branded");

  const subtypesQ = useQuery({ queryKey: ["content-taxonomy"], queryFn: () => apiFetch<ContentTaxonomyRow[]>("/api/content-types?active=1") });
  const brandsQ = useQuery({ queryKey: ["tm-brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const templatesQ = useQuery({
    queryKey: ["design-templates", subtypeFilter, brandFilter],
    queryFn: () => {
      const params = new URLSearchParams();
      if (subtypeFilter !== "all") params.set("subtype_code", subtypeFilter);
      if (brandFilter !== "all") params.set("brand_id", brandFilter);
      return apiFetch<{ templates: DesignTemplate[] }>(`/api/design-templates?${params.toString()}`);
    },
  });
  const detailQ = useQuery({
    queryKey: ["design-template", viewingId],
    queryFn: () => apiFetch<{ template: DesignTemplate; zones: DesignTemplateZone[] }>(`/api/design-templates/${viewingId}`),
    enabled: viewingId != null,
  });

  const duplicateMut = useMutation({
    mutationFn: () => apiPost(`/api/design-templates/${duplicatingId}/duplicate`, { brandId: Number(dupBrandId), name: dupName.trim() }),
    onSuccess: () => { setDuplicatingId(null); setDupName(""); qc.invalidateQueries({ queryKey: ["design-templates"] }); },
  });

  // Subtype "email" gets the visual email builder (migration 168), not positioned zones:
  // an email is a flowed 600 px stack, which the zone model cannot express.
  const createMut = useMutation({
    mutationFn: async () => {
      if (newSubtype === "email") {
        const made = await apiPost<{ layout: { id: number } }>("/api/admin/email-layouts", { name: newName.trim(), starter: newStarter });
        return { kind: "email" as const, id: made.layout.id };
      }
      const template = await apiPost<DesignTemplate>("/api/design-templates", { name: newName.trim(), subtypeCode: newSubtype });
      return { kind: "zones" as const, id: template.id };
    },
    onSuccess: (made) =>
      navigate(made.kind === "email" ? `/app/admin/template-manager/email/${made.id}` : `/app/admin/template-manager/${made.id}/zones`),
    onError: (e: Error) => { /* e.g. name taken */ window.alert(e.message); },
  });

  const { confirm, dialog: confirmDialog } = useConfirm();
  const subtypes = subtypesQ.data ?? [];
  const emailLayoutsQ = useQuery({
    queryKey: ["email-layouts", brandFilter],
    queryFn: () => apiFetch<{ layouts: EmailLayoutListRow[] }>(`/api/admin/email-layouts${brandFilter !== "all" ? `?brand_id=${brandFilter}` : ""}`),
  });
  const duplicateEmailMut = useMutation({
    mutationFn: (l: EmailLayoutListRow) => apiPost<{ layout: { id: number } }>(`/api/admin/email-layouts/${l.id}/duplicate`, { name: `${l.name} (copy)` }),
    onSuccess: (made) => navigate(`/app/admin/template-manager/email/${made.layout.id}`),
    onError: (e: Error) => window.alert(e.message),
  });
  const retireEmailMut = useMutation({
    mutationFn: (id: number) => apiPost(`/api/admin/email-layouts/${id}/retire`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["email-layouts"] }),
  });
  const brandName = (id: number | null) => id == null ? "Standard (all brands)" : (brandsQ.data ?? []).find((b) => b.id === id)?.name ?? `Brand #${id}`;
  const templates = templatesQ.data?.templates ?? [];

  return (
    <div className="p-8 space-y-8 max-w-5xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><LayoutTemplate className="h-5 w-5" /> Standard Template Library</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Standard, pre-built layouts per content subtype. Duplicate a standard template to customize it for a specific brand.
        </p>
      </div>

      <Card className="p-4 flex gap-4 items-center">
        <div>
          <Select value={subtypeFilter} onValueChange={setSubtypeFilter}>
            <SelectTrigger className="w-56"><SelectValue placeholder="All subtypes" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All subtypes</SelectItem>
              {subtypes.map((s) => <SelectItem key={s.type_code} value={s.type_code}>{s.type_label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Select value={brandFilter} onValueChange={setBrandFilter}>
            <SelectTrigger className="w-56"><SelectValue placeholder="All brands" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All brands</SelectItem>
              {(brandsQ.data ?? []).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {/* With a subtype filtered, a new template starts in that subtype (Email → the email designer). */}
        <Button className="ml-auto" onClick={() => { setCreating(true); if (subtypeFilter !== "all" && !newSubtype) setNewSubtype(subtypeFilter); }}><Plus className="h-4 w-4 mr-1" /> New Template</Button>
      </Card>

      {creating && (
        <Card className="p-4 flex flex-wrap items-end gap-3">
          <div>
            <label className="text-xs text-muted-foreground">Name</label>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Regional Leave-Behind" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground">Content subtype</label>
            <Select value={newSubtype} onValueChange={setNewSubtype}>
              <SelectTrigger className="w-56"><SelectValue placeholder="Select a subtype" /></SelectTrigger>
              <SelectContent>
                {/* Only "email" opens the email designer; other mail-like subtypes (Emailer, Mailing/Letter) are zone layouts. */}
                {subtypes.map((s) => (
                  <SelectItem key={s.type_code} value={s.type_code}>
                    {s.type_code === "email" ? `${s.type_label} (email designer)` : s.type_label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={() => createMut.mutate()} disabled={!newName.trim() || !newSubtype || createMut.isPending}>
            {createMut.isPending ? "Creating…" : newSubtype === "email" ? "Create & design email" : "Create & edit zones"}
          </Button>
          <Button variant="outline" onClick={() => setCreating(false)}>Cancel</Button>
          {(!newName.trim() || !newSubtype) && (
            <p className="w-full text-xs text-muted-foreground" data-testid="new-template-hint">
              Enter a name and choose a content subtype. For an email, choose <span className="font-medium">Email (email designer)</span>.
            </p>
          )}
          {emailOn && newSubtype && newSubtype !== "email" && /mail/i.test(`${newSubtype} ${subtypes.find((x) => x.type_code === newSubtype)?.type_label ?? ""}`) && (
            <div className="w-full rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300" data-testid="new-template-not-email">
              {subtypes.find((x) => x.type_code === newSubtype)?.type_label ?? newSubtype} is a positioned-zone layout (like print), not an email.
              Approved Email layouts are made in the email designer.{" "}
              <button type="button" className="font-medium underline" onClick={() => setNewSubtype("email")}>Use Email instead</button>
            </div>
          )}
          {newSubtype === "email" && (
            <div className="w-full">
              <label className="text-xs text-muted-foreground">Start from</label>
              <div className="mt-1 grid grid-cols-2 lg:grid-cols-4 gap-2">
                {([
                  ["branded", "Branded product email", "Logo, brand band, headline, text, documents"],
                  ["followup", "Simple follow-up", "A short note after a visit, documents up front"],
                  ["newsletter", "Newsletter", "Picture-led, with a two-column section"],
                  ["blank", "Blank canvas", "Start from scratch and design everything yourself"],
                ] as const).map(([key, label, hint]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setNewStarter(key)}
                    className={`rounded-md border p-2.5 text-left text-xs hover:border-primary/60 ${newStarter === key ? "border-primary ring-1 ring-primary" : ""}`}
                  >
                    <div className="font-medium">{label}</div>
                    <div className="text-[10px] text-muted-foreground leading-tight mt-0.5">{hint}</div>
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-muted-foreground mt-1">
                Every start can be reshaped freely in the builder; the mandatory information and footer are required before publishing.
              </p>
            </div>
          )}
        </Card>
      )}

      {(subtypeFilter === "all" || subtypeFilter === "email") && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold flex items-center gap-1.5"><Mail className="h-4 w-4" /> Email layouts</h2>
            <Badge variant="outline" className="text-[10px]">visual builder</Badge>
            <span className="text-xs text-muted-foreground">Drag-and-drop email designs{emailOn ? "; CRM email templates start from a published layout." : "."}</span>
            <Button
              size="sm"
              variant="outline"
              className="ml-auto gap-1"
              data-testid="button-new-email-layout"
              onClick={() => { setCreating(true); setNewSubtype("email"); window.scrollTo({ top: 0, behavior: "smooth" }); }}
            >
              <Plus className="h-3.5 w-3.5" /> New email layout
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-4">
            {(emailLayoutsQ.data?.layouts ?? []).filter((l) => l.status !== "retired").map((l) => (
              <Card key={l.id} className="p-4 space-y-2">
                <div className="rounded border bg-muted flex items-center justify-center text-xs text-muted-foreground" style={{ height: "50px" }}>
                  600×auto
                </div>
                <div className="font-medium text-sm">{l.name}</div>
                <div className="flex flex-wrap gap-1 text-xs">
                  <Badge variant="secondary">email</Badge>
                  <Badge variant={l.status === "published" ? "default" : "outline"}>{l.status}</Badge>
                  <Badge variant="outline">v{l.latest_version}{l.draft_open ? " draft" : ""}</Badge>
                </div>
                <div className="text-xs text-muted-foreground">{brandName(l.brand_id)}</div>
                <div className="flex gap-2 pt-1 flex-wrap">
                  <Button size="sm" variant="outline" onClick={() => navigate(`/app/admin/template-manager/email/${l.id}`)}>
                    <Paintbrush className="h-3.5 w-3.5 mr-1" /> Design
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => duplicateEmailMut.mutate(l)} disabled={duplicateEmailMut.isPending}>
                    <Copy className="h-3.5 w-3.5 mr-1" /> Duplicate
                  </Button>
                  <Button
                    size="sm" variant="ghost" className="text-red-600"
                    onClick={async () => {
                      if (await confirm({
                        title: `Retire "${l.name}"?`,
                        description: "New templates can no longer start from it. Published versions already copied into templates are unaffected.",
                        confirmLabel: "Retire",
                        variant: "destructive",
                      })) retireEmailMut.mutate(l.id);
                    }}
                  >
                    Retire
                  </Button>
                </div>
              </Card>
            ))}
            {(emailLayoutsQ.data?.layouts ?? []).filter((l) => l.status !== "retired").length === 0 && (
              <Card className="p-4 col-span-3 text-sm text-muted-foreground">
                No email layouts yet. Use <span className="font-medium">New Template</span> above and pick the subtype{" "}
                <span className="font-medium">Email</span> to open the visual builder.
              </Card>
            )}
          </div>
        </div>
      )}
      {confirmDialog}

      <div className="grid grid-cols-3 gap-4">
        {templates.map((t) => (
          <Card key={t.id} className="p-4 space-y-2">
            <div
              className="rounded border bg-muted flex items-center justify-center text-xs text-muted-foreground"
              style={{ height: '50px' }}
            >
              {t.page_width_mm}×{t.page_height_mm}
            </div>
            <div className="font-medium text-sm">{t.name}</div>
            <div className="flex flex-wrap gap-1 text-xs">
              <Badge variant="secondary">{t.subtype_code}</Badge>
              {t.is_standard ? <Badge>Standard</Badge> : <Badge variant="outline">Custom</Badge>}
              <Badge variant="outline">{t.page_count} page{t.page_count !== 1 ? "s" : ""}</Badge>
            </div>
            <div className="text-xs text-muted-foreground">{brandName(t.brand_id)}</div>
            <div className="flex gap-2 pt-1 flex-wrap">
              <Button size="sm" variant="outline" onClick={() => setViewingId(t.id)}>Preview</Button>
              <Button size="sm" variant="outline" onClick={() => navigate(`/app/admin/template-manager/${t.id}/zones`)}>
                <PenSquare className="h-3.5 w-3.5 mr-1" /> Edit Zones
              </Button>
              <Button size="sm" variant="outline" onClick={() => { setDuplicatingId(t.id); setDupName(`${t.name} (copy)`); }}>
                <Copy className="h-3.5 w-3.5 mr-1" /> Duplicate
              </Button>
            </div>
          </Card>
        ))}
        {templates.length === 0 && (
          <p className="col-span-3 text-center text-sm text-muted-foreground py-8">No templates match this filter.</p>
        )}
      </div>

      <Dialog open={viewingId != null} onOpenChange={(open) => !open && setViewingId(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-auto">
          <DialogHeader><DialogTitle>{detailQ.data?.template.name}</DialogTitle></DialogHeader>
          <div className="space-y-1">
            {(detailQ.data?.zones ?? []).map((z) => (
              <div key={z.id} className="flex items-center gap-2 text-sm border-b py-1.5">
                <Badge variant="outline" className="w-10 justify-center">p{z.page_number}</Badge>
                <span className="font-mono w-40 truncate">{z.zone_name}</span>
                <span className="text-muted-foreground w-32">{z.zone_type}</span>
                <span className="text-xs text-muted-foreground">{z.x},{z.y} · {z.width}×{z.height}</span>
                {z.is_required ? <Badge variant="destructive" className="ml-auto">Required</Badge> : null}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={duplicatingId != null} onOpenChange={(open) => !open && setDuplicatingId(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Duplicate template for a brand</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Select value={dupBrandId} onValueChange={setDupBrandId}>
                <SelectTrigger><SelectValue placeholder="Select a brand" /></SelectTrigger>
                <SelectContent>
                  {activeOnly(brandsQ.data, dupBrandId).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <Input value={dupName} onChange={(e) => setDupName(e.target.value)} placeholder="New template name" />
            <Button onClick={() => duplicateMut.mutate()} disabled={!dupBrandId || !dupName.trim() || duplicateMut.isPending}>
              {duplicateMut.isPending ? "Duplicating…" : "Duplicate"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
