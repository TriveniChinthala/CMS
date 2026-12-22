import { useEffect, useRef, useState, useCallback } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Canvas, Rect, type FabricObject } from "fabric";
import { apiFetch, apiPut } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ArrowLeft, Plus, Save, Trash2 } from "lucide-react";

// Section D follow-up — visual drag/resize zone editor for design_templates.
// Reuses the same Fabric.js canvas approach as pages/DesignEditor.tsx, but
// every object here IS a zone definition (not filled-in content): admins
// drag/resize rectangles to lay out the template, and the right panel edits
// that rectangle's zone_name/zone_type/constraints/mlr_checks. Saving always
// sends the full current zone list (PUT .../zones) — see
// services/designTemplates.ts's replaceDesignTemplateZones.

const ZONE_TYPES = [
  "brand_header", "brand_footer", "headline", "subheadline", "body_text", "image_zone",
  "claims_zone", "safety_info", "references", "chart_zone", "table_zone", "cta_zone",
  "disclaimer", "pi_section", "isi_section", "indication_statement", "logo_zone",
  "packshot_zone", "qr_code", "social_icons", "unsubscribe", "email_preheader", "video_zone",
];

interface DesignTemplate {
  id: number; name: string; page_width_mm: number; page_height_mm: number; page_count: number;
}
interface DesignZone {
  id: number; zone_name: string; zone_type: string; page_number: number;
  x: number; y: number; width: number; height: number;
  is_editable: number; is_required: number;
  constraints: { max_chars?: number; min_font_size?: number; max_font_size?: number };
  help_text: string | null;
  mlr_checks: number[];
}
interface ZoneObjLike {
  zoneName: string; zoneType: string; pageNumber: number; isEditable: boolean; isRequired: boolean;
  maxChars?: number; minFontSize?: number; maxFontSize?: number; helpText: string | null; mlrChecks: number[];
}

let zoneIdCounter = 0;

export default function TemplateZoneEditorPage() {
  const { id } = useParams<{ id: string }>();
  const templateId = Number(id);
  const navigate = useNavigate();
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricRef = useRef<Canvas | null>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<FabricObject | null>(null);
  const [, forceRerender] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);

  const dataQ = useQuery({
    queryKey: ["design-template-zones-edit", templateId],
    queryFn: () => apiFetch<{ template: DesignTemplate; zones: DesignZone[] }>(`/api/design-templates/${templateId}`),
  });

  const saveMut = useMutation({
    mutationFn: (zones: unknown[]) => apiPut(`/api/design-templates/${templateId}/zones`, { zones }),
  });

  const template = dataQ.data?.template;

  useEffect(() => {
    if (!canvasElRef.current || !template) return;
    const canvas = new Canvas(canvasElRef.current, {
      width: template.page_width_mm, height: template.page_height_mm, backgroundColor: "#ffffff",
    });
    fabricRef.current = canvas;

    canvas.on("selection:created", (e) => setSelected(e.selected?.[0] ?? null));
    canvas.on("selection:updated", (e) => setSelected(e.selected?.[0] ?? null));
    canvas.on("selection:cleared", () => setSelected(null));
    canvas.on("object:modified", () => forceRerender((n) => n + 1));

    for (const z of dataQ.data!.zones) {
      canvas.add(zoneRectFromRow(z));
    }
    canvas.requestRenderAll();
    setReady(true);
    return () => { canvas.dispose(); fabricRef.current = null; setReady(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template?.id]);

  useEffect(() => {
    const canvas = fabricRef.current;
    if (!canvas) return;
    for (const obj of canvas.getObjects()) {
      const z = obj as unknown as ZoneObjLike;
      obj.visible = z.pageNumber === currentPage;
    }
    canvas.requestRenderAll();
  }, [currentPage, ready]);

  const addZone = useCallback(() => {
    const canvas = fabricRef.current;
    if (!canvas) return;
    const rect = zoneRectFromRow({
      id: 0, zone_name: `zone_${++zoneIdCounter}`, zone_type: "body_text", page_number: currentPage,
      x: 40, y: 40, width: 150, height: 60, is_editable: 1, is_required: 0, constraints: {}, help_text: null, mlr_checks: [],
    });
    canvas.add(rect);
    canvas.setActiveObject(rect);
    canvas.requestRenderAll();
  }, [currentPage]);

  function deleteSelected() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    canvas.getActiveObjects().forEach((o) => canvas.remove(o));
    canvas.discardActiveObject();
    canvas.requestRenderAll();
    setSelected(null);
  }

  function handleSave() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    const zones = canvas.getObjects().map((o) => {
      const z = o as unknown as ZoneObjLike;
      return {
        zoneName: z.zoneName, zoneType: z.zoneType, pageNumber: z.pageNumber,
        x: Math.round(o.left ?? 0), y: Math.round(o.top ?? 0),
        width: Math.round((o.width ?? 0) * (o.scaleX ?? 1)), height: Math.round((o.height ?? 0) * (o.scaleY ?? 1)),
        isEditable: z.isEditable, isRequired: z.isRequired,
        constraints: {
          ...(z.maxChars ? { max_chars: z.maxChars } : {}),
          ...(z.minFontSize ? { min_font_size: z.minFontSize } : {}),
          ...(z.maxFontSize ? { max_font_size: z.maxFontSize } : {}),
        },
        defaultContent: null,
        helpText: z.helpText,
        mlrChecks: z.mlrChecks,
      };
    });
    saveMut.mutate(zones);
  }

  function setZoneField<K extends keyof ZoneObjLike>(key: K, value: ZoneObjLike[K]) {
    if (!selected) return;
    (selected as unknown as Record<string, unknown>)[key] = value;
    fabricRef.current?.requestRenderAll();
    forceRerender((n) => n + 1);
  }

  if (dataQ.isLoading) return <p className="p-6 text-sm text-muted-foreground">Loading…</p>;
  if (!template) return <p className="p-6 text-sm text-destructive">Template not found.</p>;

  const selectedZone = selected as unknown as ZoneObjLike | null;

  return (
    <div className="flex flex-col h-[calc(100vh-100px)]">
      <div className="flex items-center gap-2 border-b pb-2 mb-2">
        <Button size="icon" variant="ghost" onClick={() => navigate("/app/admin/template-manager")}><ArrowLeft className="h-4 w-4" /></Button>
        <span className="font-medium text-sm">Zones — {template.name}</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" onClick={addZone}><Plus className="h-4 w-4 mr-1" /> Add Zone</Button>
          <Button size="sm" onClick={handleSave} disabled={saveMut.isPending}>
            <Save className="h-4 w-4 mr-1" /> {saveMut.isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      {saveMut.isSuccess && <p className="text-xs text-green-600 mb-2">Saved.</p>}
      {saveMut.isError && <p className="text-xs text-destructive mb-2">{(saveMut.error as Error).message}</p>}

      <div className="flex flex-1 gap-3 min-h-0">
        <div className="flex-1 overflow-auto flex items-start justify-center bg-muted/30 rounded-md p-4">
          <canvas ref={canvasElRef} />
        </div>

        <Card className="w-72 p-3 space-y-3 overflow-y-auto shrink-0">
          <h2 className="text-sm font-medium">Zone Properties</h2>
          {!selectedZone && <p className="text-xs text-muted-foreground">Select a zone rectangle to edit it, or Add Zone to create one.</p>}
          {selectedZone && (
            <div className="space-y-3 text-xs">
              <div>
                <Label className="text-xs">Zone name</Label>
                <Input value={selectedZone.zoneName} onChange={(e) => setZoneField("zoneName", e.target.value)} />
              </div>
              <div>
                <Label className="text-xs">Zone type</Label>
                <Select value={selectedZone.zoneType} onValueChange={(v) => setZoneField("zoneType", v)}>
                  <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
                  <SelectContent>{ZONE_TYPES.map((t) => <SelectItem key={t} value={t}>{t}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-between">
                <Label className="text-xs">Editable</Label>
                <Switch checked={selectedZone.isEditable} onCheckedChange={(v) => setZoneField("isEditable", v)} />
              </div>
              <div className="flex items-center justify-between">
                <Label className="text-xs">Required</Label>
                <Switch checked={selectedZone.isRequired} onCheckedChange={(v) => setZoneField("isRequired", v)} />
              </div>
              <div>
                <Label className="text-xs">Max characters</Label>
                <Input type="number" value={selectedZone.maxChars ?? ""} onChange={(e) => setZoneField("maxChars", e.target.value ? Number(e.target.value) : undefined)} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label className="text-xs">Min font size</Label>
                  <Input type="number" value={selectedZone.minFontSize ?? ""} onChange={(e) => setZoneField("minFontSize", e.target.value ? Number(e.target.value) : undefined)} />
                </div>
                <div>
                  <Label className="text-xs">Max font size</Label>
                  <Input type="number" value={selectedZone.maxFontSize ?? ""} onChange={(e) => setZoneField("maxFontSize", e.target.value ? Number(e.target.value) : undefined)} />
                </div>
              </div>
              <div>
                <Label className="text-xs">Help text</Label>
                <Textarea rows={2} value={selectedZone.helpText ?? ""} onChange={(e) => setZoneField("helpText", e.target.value)} />
              </div>
              <div>
                <Label className="text-xs">MLR item numbers (comma-separated)</Label>
                <Input
                  value={selectedZone.mlrChecks.join(", ")}
                  onChange={(e) => setZoneField("mlrChecks", e.target.value.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))}
                />
              </div>
              <Button size="sm" variant="destructive" onClick={deleteSelected}><Trash2 className="h-3.5 w-3.5 mr-1" /> Delete Zone</Button>
            </div>
          )}
        </Card>
      </div>

      {template.page_count > 1 && (
        <div className="flex items-center gap-1 border-t pt-2 mt-2">
          {Array.from({ length: template.page_count }, (_, i) => i + 1).map((p) => (
            <Button key={p} size="sm" variant={p === currentPage ? "default" : "outline"} onClick={() => setCurrentPage(p)}>
              Page {p}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

function zoneRectFromRow(z: {
  id: number; zone_name: string; zone_type: string; page_number: number;
  x: number; y: number; width: number; height: number; is_editable: number; is_required: number;
  constraints: { max_chars?: number; min_font_size?: number; max_font_size?: number }; help_text: string | null; mlr_checks: number[];
}): FabricObject {
  const isLocked = z.is_editable !== 1;
  const rect = new Rect({
    left: z.x, top: z.y, width: z.width, height: z.height,
    fill: isLocked ? "rgba(156,163,175,0.35)" : "rgba(59,130,246,0.15)",
    stroke: isLocked ? "#9ca3af" : "#3b82f6", strokeWidth: 1.5,
    selectable: true, evented: true,
  });
  const group = rect as unknown as ZoneObjLike & FabricObject;
  group.zoneName = z.zone_name;
  group.zoneType = z.zone_type;
  group.pageNumber = z.page_number;
  group.isEditable = z.is_editable === 1;
  group.isRequired = z.is_required === 1;
  group.maxChars = z.constraints?.max_chars;
  group.minFontSize = z.constraints?.min_font_size;
  group.maxFontSize = z.constraints?.max_font_size;
  group.helpText = z.help_text;
  group.mlrChecks = z.mlr_checks ?? [];
  // No on-canvas label: each zone rect only shows its zone_name/type/etc.
  // in the Properties panel once selected — a paired label object would
  // need its own move/resize sync with the rect, not worth the complexity
  // for what's otherwise a small, low-traffic admin tool.
  return rect;
}
