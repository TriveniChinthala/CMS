import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Palette, Plus, X } from "lucide-react";

interface Brand { id: number; name: string; }
interface Guidelines {
  brand_id: number | null;
  primary_color: string; secondary_color: string; accent_color: string | null;
  background_color: string | null; text_color: string | null;
  approved_colors: string[];
  primary_font: string; secondary_font: string | null; approved_fonts: string[];
  heading1_size: number; heading2_size: number; heading3_size: number;
  body_size: number; caption_size: number; footnote_size: number;
  logo_position: "top-left" | "top-right" | "top-center";
  header_height_mm: number; footer_height_mm: number;
  safety_section_min_pct: number; approval_code_position: string;
  disclaimer_text: string | null; copyright_text: string | null;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <Label>{label}</Label>
      <div className="flex gap-2 items-center">
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} className="h-9 w-12 rounded border cursor-pointer" />
        <Input value={value} onChange={(e) => onChange(e.target.value)} className="font-mono text-sm" maxLength={7} />
      </div>
    </div>
  );
}

// Section B — Brand Guidelines Engine admin page. Edits the tenant-wide
// default (brand = "All Brands") or a specific brand's overrides.
export default function BrandGuidelinesPage() {
  const qc = useQueryClient();
  const [brandId, setBrandId] = useState<string>("0");
  const [newColor, setNewColor] = useState("#000000");
  const [newFont, setNewFont] = useState("");

  const brandsQ = useQuery({ queryKey: ["bg-brands"], queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands") });
  const guidelinesQ = useQuery({
    queryKey: ["brand-guidelines", brandId],
    queryFn: () => apiFetch<Guidelines>(`/api/admin/brand-guidelines/${brandId}`),
  });

  const [form, setForm] = useState<Guidelines | null>(null);
  useEffect(() => { setForm(guidelinesQ.data ?? null); }, [guidelinesQ.data]);

  const createMut = useMutation({
    mutationFn: () => apiPost<Guidelines>("/api/admin/brand-guidelines", { brandId: Number(brandId) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["brand-guidelines", brandId] }),
  });

  const saveMut = useMutation({
    mutationFn: (patch: Record<string, unknown>) => apiPut<Guidelines>(`/api/admin/brand-guidelines/${brandId}`, patch),
    onSuccess: (data) => { setForm(data); qc.invalidateQueries({ queryKey: ["brand-guidelines", brandId] }); },
  });

  function set<K extends keyof Guidelines>(key: K, value: Guidelines[K]) {
    setForm((f) => (f ? { ...f, [key]: value } : f));
  }
  function save() {
    if (!form) return;
    saveMut.mutate({
      primaryColor: form.primary_color, secondaryColor: form.secondary_color,
      accentColor: form.accent_color ?? undefined, backgroundColor: form.background_color ?? undefined,
      textColor: form.text_color ?? undefined, approvedColors: form.approved_colors,
      primaryFont: form.primary_font, secondaryFont: form.secondary_font ?? undefined,
      approvedFonts: form.approved_fonts,
      heading1Size: form.heading1_size, heading2Size: form.heading2_size, heading3Size: form.heading3_size,
      bodySize: form.body_size, captionSize: form.caption_size, footnoteSize: form.footnote_size,
      logoPosition: form.logo_position, headerHeightMm: form.header_height_mm, footerHeightMm: form.footer_height_mm,
      safetySectionMinPct: form.safety_section_min_pct, approvalCodePosition: form.approval_code_position,
      disclaimerText: form.disclaimer_text ?? undefined, copyrightText: form.copyright_text ?? undefined,
    });
  }

  const notFound = guidelinesQ.isError && brandId !== "0";

  return (
    <div className="p-8 space-y-8 max-w-4xl">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Palette className="h-5 w-5" /> Brand Guidelines</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Colors, fonts, typography, and layout rules the template editor (Templates) enforces when designers build content.
        </p>
      </div>

      <Card className="p-4">
        <Label>Brand</Label>
        <Select value={brandId} onValueChange={setBrandId}>
          <SelectTrigger className="max-w-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="0">All Brands (tenant-wide default)</SelectItem>
            {activeOnly(brandsQ.data, brandId).map((b) => <SelectItem key={b.id} value={String(b.id)}>{b.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </Card>

      {notFound && (
        <Card className="p-4 space-y-2">
          <p className="text-sm text-muted-foreground">This brand has no guidelines yet — it inherits the tenant-wide default.</p>
          <Button onClick={() => createMut.mutate()} disabled={createMut.isPending}>Create brand-specific guidelines</Button>
        </Card>
      )}

      {form && (
        <>
          <Card className="p-4 space-y-4">
            <h2 className="text-sm font-medium">Colors</h2>
            <div className="grid grid-cols-3 gap-4">
              <ColorField label="Primary" value={form.primary_color} onChange={(v) => set("primary_color", v)} />
              <ColorField label="Secondary" value={form.secondary_color} onChange={(v) => set("secondary_color", v)} />
              <ColorField label="Accent" value={form.accent_color ?? "#EE6C4D"} onChange={(v) => set("accent_color", v)} />
              <ColorField label="Background" value={form.background_color ?? "#FFFFFF"} onChange={(v) => set("background_color", v)} />
              <ColorField label="Text" value={form.text_color ?? "#333333"} onChange={(v) => set("text_color", v)} />
            </div>
            <div>
              <Label>Approved color palette</Label>
              <div className="flex flex-wrap gap-2 mt-1">
                {form.approved_colors.map((c) => (
                  <Badge key={c} variant="secondary" className="gap-1 pl-1">
                    <span className="inline-block h-3 w-3 rounded-sm border" style={{ backgroundColor: c }} />
                    <span className="font-mono">{c}</span>
                    <button onClick={() => set("approved_colors", form.approved_colors.filter((x) => x !== c))}>
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
              <div className="flex gap-2 mt-2">
                <input type="color" value={newColor} onChange={(e) => setNewColor(e.target.value)} className="h-9 w-12 rounded border cursor-pointer" />
                <Button
                  size="sm" variant="outline"
                  onClick={() => { if (HEX_RE.test(newColor) && !form.approved_colors.includes(newColor)) set("approved_colors", [...form.approved_colors, newColor]); }}
                >
                  <Plus className="h-4 w-4 mr-1" /> Add color
                </Button>
              </div>
            </div>
          </Card>

          <Card className="p-4 space-y-4">
            <h2 className="text-sm font-medium">Typography</h2>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Primary font</Label>
                <Input value={form.primary_font} onChange={(e) => set("primary_font", e.target.value)} />
              </div>
              <div>
                <Label>Secondary font</Label>
                <Input value={form.secondary_font ?? ""} onChange={(e) => set("secondary_font", e.target.value)} />
              </div>
            </div>
            <div>
              <Label>Approved fonts</Label>
              <div className="flex flex-wrap gap-2 mt-1">
                {form.approved_fonts.map((f) => (
                  <Badge key={f} variant="secondary" className="gap-1">
                    {f}
                    <button onClick={() => set("approved_fonts", form.approved_fonts.filter((x) => x !== f))}>
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
              <div className="flex gap-2 mt-2">
                <Input value={newFont} onChange={(e) => setNewFont(e.target.value)} placeholder="e.g. Helvetica" className="max-w-xs" />
                <Button
                  size="sm" variant="outline"
                  onClick={() => { const f = newFont.trim(); if (f && !form.approved_fonts.includes(f)) { set("approved_fonts", [...form.approved_fonts, f]); setNewFont(""); } }}
                >
                  <Plus className="h-4 w-4 mr-1" /> Add font
                </Button>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-4">
              {([
                ["heading1_size", "H1 size"], ["heading2_size", "H2 size"], ["heading3_size", "H3 size"],
                ["body_size", "Body size"], ["caption_size", "Caption size"], ["footnote_size", "Footnote size"],
              ] as const).map(([key, label]) => (
                <div key={key}>
                  <Label>{label}</Label>
                  <Input type="number" value={form[key]} onChange={(e) => set(key, Number(e.target.value) as never)} />
                </div>
              ))}
            </div>
          </Card>

          <Card className="p-4 space-y-4">
            <h2 className="text-sm font-medium">Layout</h2>
            <div className="grid grid-cols-3 gap-4">
              <div>
                <Label>Logo position</Label>
                <Select value={form.logo_position} onValueChange={(v) => set("logo_position", v as Guidelines["logo_position"])}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="top-left">Top left</SelectItem>
                    <SelectItem value="top-right">Top right</SelectItem>
                    <SelectItem value="top-center">Top center</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Header height (mm)</Label>
                <Input type="number" value={form.header_height_mm} onChange={(e) => set("header_height_mm", Number(e.target.value))} />
              </div>
              <div>
                <Label>Footer height (mm)</Label>
                <Input type="number" value={form.footer_height_mm} onChange={(e) => set("footer_height_mm", Number(e.target.value))} />
              </div>
              <div>
                <Label>Safety section — minimum % of page</Label>
                <Input type="number" value={form.safety_section_min_pct} onChange={(e) => set("safety_section_min_pct", Number(e.target.value))} />
              </div>
              <div>
                <Label>Approval code position</Label>
                <Input value={form.approval_code_position} onChange={(e) => set("approval_code_position", e.target.value)} />
              </div>
            </div>
            <div>
              <Label>Disclaimer text</Label>
              <Textarea rows={2} value={form.disclaimer_text ?? ""} onChange={(e) => set("disclaimer_text", e.target.value)} />
            </div>
            <div>
              <Label>Copyright text</Label>
              <Input value={form.copyright_text ?? ""} onChange={(e) => set("copyright_text", e.target.value)} />
            </div>
          </Card>

          <Card className="p-4">
            <h2 className="text-sm font-medium mb-3">Preview</h2>
            <div
              className="rounded-md border overflow-hidden"
              style={{ backgroundColor: form.background_color ?? "#fff", color: form.text_color ?? "#333", fontFamily: form.primary_font }}
            >
              <div style={{ backgroundColor: form.primary_color, height: `${form.header_height_mm * 2}px` }} className="flex items-center px-4">
                <span style={{ color: "#fff", fontWeight: 600 }}>Brand Header</span>
              </div>
              <div className="p-4 space-y-2">
                <div style={{ fontSize: form.heading1_size * 0.5, fontWeight: 700 }}>Sample Headline</div>
                <div style={{ fontSize: form.body_size * 0.5 }}>Sample body copy showing the primary font and body size.</div>
              </div>
              <div style={{ backgroundColor: form.secondary_color, height: `${form.footer_height_mm * 2}px` }} />
            </div>
          </Card>

          <Button onClick={save} disabled={saveMut.isPending}>{saveMut.isPending ? "Saving…" : "Save guidelines"}</Button>
        </>
      )}
    </div>
  );
}
