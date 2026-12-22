import { useEffect, useRef, useState, useCallback } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Canvas, Textbox, Rect, Circle, Line, FabricImage, type FabricObject } from "fabric";
import { LibraryPickerDialog, type PickedAsset } from "@/components/documents/LibraryPickerDialog";
import { TextAssetPickerDialog, type PickedTextAsset } from "@/components/documents/TextAssetPickerDialog";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  ArrowLeft, Type, Heading, MessageSquareQuote, ShieldAlert, ImageIcon, Package, LogIn,
  Video, QrCode, BarChart3, Table2, Stethoscope, FileText, AlertTriangle, Copyright, Mail, Tag,
  Square, Minus, Circle as CircleIcon, Save, Eye, Send, ZoomIn, ZoomOut, Images, BookText,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Section D — Template Editor with brand enforcement.
//
// Simplifications, documented once here rather than scattered: Image/Pack
// Shot/Logo tools open a real file picker and upload to
// /documents/:id/design/images (services/designInstanceImages.ts) — any
// number of images per document, distinct from the single reviewed
// `assets` file. Video/QR/Chart/Table still insert a labeled placeholder
// rectangle — wiring those to real video embeds, QR generation, or a
// charting lib is separate scope. Undo/redo and drag-from-claims-library
// are likewise out of scope for this
// pass. Locked zones (brand header/footer, safety/ISI/PI, disclaimer,
// unsubscribe, references, indication) render as non-selectable objects
// pre-filled from brand guidelines / placeholder boilerplate — they are not
// actually pulled live from a linked PI document.
//
// Multi-page templates use ONE Fabric canvas with every page's objects
// loaded at once, tagged with a custom `pageNumber`; switching pages toggles
// `.visible`/`.selectable` rather than swapping canvases, so canvas_data
// (saved as one flat array) round-trips simply.
// ---------------------------------------------------------------------------

interface DesignTemplate {
  id: number; name: string; subtype_code: string;
  page_width_mm: number; page_height_mm: number; page_count: number; orientation: string;
}
interface DesignZone {
  id: number; zone_name: string; zone_type: string; page_number: number;
  x: number; y: number; width: number; height: number;
  is_editable: number; is_required: number;
  constraints: { max_chars?: number; min_font_size?: number; max_font_size?: number };
  default_content: { text?: string } | null;
  help_text: string | null;
  mlr_checks: number[];
}
interface DesignInstance {
  id: number; document_id: number; template_id: number; canvas_data: FabricObjLike[]; status: string;
}
interface FabricObjLike {
  type: string; left: number; top: number; width?: number; height?: number; radius?: number;
  x1?: number; y1?: number; x2?: number; y2?: number;
  text?: string; fontSize?: number; fill?: string; fontFamily?: string; fontWeight?: string;
  fontStyle?: string; underline?: boolean; textAlign?: string;
  selectable?: boolean; evented?: boolean;
  zoneType?: string; zoneName?: string; pageNumber?: number; isRequired?: boolean;
  maxChars?: number; mlrChecks?: number[]; linkUrl?: string;
  src?: string; imageId?: number;
  /** The text-asset (module) library id this object's copy was inserted from. */
  textAssetId?: number;
  /** That module's version at the moment it was inserted (migration 094). */
  textAssetVersion?: number;
}
interface Guidelines {
  primary_color: string; secondary_color: string; text_color: string | null;
  approved_colors: string[]; primary_font: string; approved_fonts: string[];
  heading1_size: number; body_size: number; disclaimer_text: string | null; copyright_text: string | null;
  logo_position: string;
}
interface MlrEntry { id: number; item_number: number; checklist_item: string; result: { status: string } }

/**
 * The non-Fabric properties that must survive a save.
 *
 * Fabric's `toObject()` serialises its OWN properties and nothing else, so any
 * attribute this editor hangs on an object is dropped unless it is named here.
 * That is why the list is not decoration: an attribute set on the object and
 * missing from this array looks completely correct in memory — the picker
 * tags it, the canvas reads it back, the session works — and then ceases to
 * exist the moment the page is reloaded.
 *
 * `textAssetId` was exactly that bug. `onTextAssetPicked` tags every inserted
 * module with the library id it came from (see below), which is the ONLY
 * record of where approved copy on a canvas originated — module attribution is
 * what lets a withdrawal be traced back to the documents that render it. It
 * was absent from this list, so every save silently discarded it and the
 * attribution survived only until reload.
 */
const CUSTOM_PROPS = ["zoneType", "zoneName", "pageNumber", "isRequired", "maxChars", "mlrChecks", "linkUrl", "imageId", "textAssetId", "textAssetVersion"];

const LOCKED_DEFAULTS: Record<string, string> = {
  brand_header: "", brand_footer: "",
  safety_info: "[Safety information — populated from linked PI at approval]",
  isi_section: "IMPORTANT SAFETY INFORMATION\n[Populated from linked PI]",
  pi_section: "[Full Prescribing Information reference]",
  disclaimer: "", unsubscribe: "To unsubscribe from these communications, click here.",
  references: "[References auto-generated from linked claims]",
  indication_statement: "[Approved indication statement]",
};

function isTextZoneType(zoneType: string): boolean {
  return ["headline", "subheadline", "body_text", "claims_zone", "cta_zone", "indication_statement"].includes(zoneType);
}

export default function DesignEditorPage() {
  const { id } = useParams<{ id: string }>();
  const documentId = Number(id);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricRef = useRef<Canvas | null>(null);
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<FabricObject | null>(null);
  const [, forceRerender] = useState(0);
  const [rightTab, setRightTab] = useState<"properties" | "mlr" | "brand">("properties");
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [pickerTemplateId, setPickerTemplateId] = useState("");
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingImageZoneRef = useRef<{ zoneType: string; w: number; h: number } | null>(null);
  const [imageUploadError, setImageUploadError] = useState<string | null>(null);
  const [textAssetError, setTextAssetError] = useState<string | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  // Roadmap #27 — reusable text assets. `pendingTextZoneRef` mirrors
  // pendingImageZoneRef above: the palette button records which zone the
  // snippet is destined for, the picker supplies the snippet.
  const [textAssetPickerOpen, setTextAssetPickerOpen] = useState(false);
  const pendingTextZoneRef = useRef<string | null>(null);

  const instanceQ = useQuery({
    queryKey: ["design-instance", documentId],
    queryFn: async () => {
      try {
        return await apiFetch<DesignInstance>(`/api/documents/${documentId}/design`);
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    },
  });
  const guidelinesQ = useQuery({
    queryKey: ["design-guidelines", documentId],
    queryFn: () => apiFetch<Guidelines>(`/api/documents/${documentId}/design/guidelines`),
  });
  const templatesQ = useQuery({
    queryKey: ["design-templates-all"],
    queryFn: () => apiFetch<{ templates: DesignTemplate[] }>("/api/design-templates"),
    enabled: instanceQ.data === null,
  });
  const templateWithZonesQ = useQuery({
    queryKey: ["design-template-zones", instanceQ.data?.template_id],
    queryFn: () => apiFetch<{ template: DesignTemplate; zones: DesignZone[] }>(`/api/design-templates/${instanceQ.data!.template_id}`),
    enabled: !!instanceQ.data,
  });
  const mlrQ = useQuery({
    queryKey: ["mlr-checklist", documentId],
    queryFn: () => apiFetch<{ items: MlrEntry[] }>(`/api/documents/${documentId}/mlr-checklist`),
    enabled: rightTab === "mlr",
  });

  const createInstanceMut = useMutation({
    mutationFn: (templateId: number) => apiPost(`/api/documents/${documentId}/design`, { templateId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["design-instance", documentId] }),
  });
  const saveMut = useMutation({
    mutationFn: (canvasData: unknown[]) => apiPatch(`/api/documents/${documentId}/design`, { canvasData }),
  });
  const submitMut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${documentId}/design/submit`, {}),
    onSuccess: () => { setSubmitOpen(false); qc.invalidateQueries({ queryKey: ["design-instance", documentId] }); },
  });

  const template = templateWithZonesQ.data?.template;
  const zones = templateWithZonesQ.data?.zones ?? [];
  const guidelines = guidelinesQ.data;

  // ---- build the canvas once template + guidelines are known -------------
  useEffect(() => {
    if (!canvasElRef.current || !template || !guidelines || !instanceQ.data) return;
    const canvas = new Canvas(canvasElRef.current, {
      width: template.page_width_mm, height: template.page_height_mm, backgroundColor: "#ffffff",
    });
    fabricRef.current = canvas;

    canvas.on("selection:created", (e) => setSelected(e.selected?.[0] ?? null));
    canvas.on("selection:updated", (e) => setSelected(e.selected?.[0] ?? null));
    canvas.on("selection:cleared", () => setSelected(null));
    canvas.on("object:modified", () => forceRerender((n) => n + 1));

    let cancelled = false;
    (async () => {
      const existing = instanceQ.data!.canvas_data;
      if (existing && existing.length > 0) {
        // Loading is async (a saved image zone re-fetches its bytes by URL),
        // so every object must resolve before any is added — otherwise a
        // page-switch/unmount mid-load could add objects to a disposed canvas.
        const objs = await Promise.all(existing.map((o) => objFromSaved(o)));
        if (cancelled) return;
        for (const obj of objs) canvas.add(obj);
      } else {
        for (const zone of zones) canvas.add(...objsFromZone(zone, guidelines));
      }
      if (cancelled) return;
      canvas.requestRenderAll();
      setReady(true);
    })();

    return () => { cancelled = true; canvas.dispose(); fabricRef.current = null; setReady(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template?.id, guidelines != null, instanceQ.data?.id]);

  // ---- page visibility -----------------------------------------------------
  useEffect(() => {
    const canvas = fabricRef.current;
    if (!canvas) return;
    for (const obj of canvas.getObjects()) {
      const page = (obj as unknown as { pageNumber?: number }).pageNumber ?? 1;
      obj.visible = page === currentPage;
    }
    canvas.requestRenderAll();
  }, [currentPage, ready]);

  useEffect(() => {
    fabricRef.current?.setZoom(zoom);
  }, [zoom]);

  const getCanvasData = useCallback((): unknown[] => {
    const canvas = fabricRef.current;
    if (!canvas) return [];
    return canvas.getObjects().map((o) => o.toObject(CUSTOM_PROPS));
  }, []);

  function addObject(...objs: FabricObject[]) {
    const canvas = fabricRef.current;
    if (!canvas) return;
    for (const o of objs) {
      (o as unknown as { pageNumber: number }).pageNumber = currentPage;
      canvas.add(o);
    }
    canvas.requestRenderAll();
  }

  function addPaletteText(zoneType: string, label: string) {
    const t = new Textbox(label, {
      left: 60, top: 60, width: 240, fontSize: guidelines?.body_size ?? 18,
      fill: guidelines?.text_color ?? "#111827",
      selectable: true, evented: true,
    });
    (t as unknown as { zoneType: string; zoneName: string }).zoneType = zoneType;
    (t as unknown as { zoneType: string; zoneName: string }).zoneName = zoneType;
    addObject(t);
  }

  function addLockedText(zoneType: string, text: string) {
    const t = new Textbox(text, {
      left: 60, top: 60, width: 300, fontSize: 12, fill: "#6b7280",
      selectable: false, evented: false, editable: false,
    });
    (t as unknown as { zoneType: string; zoneName: string }).zoneType = zoneType;
    (t as unknown as { zoneType: string; zoneName: string }).zoneName = zoneType;
    addObject(t);
  }

  function addPlaceholderRect(zoneType: string, label: string, w = 160, h = 100) {
    const rect = new Rect({ left: 60, top: 60, width: w, height: h, fill: "#e5e7eb", stroke: "#9ca3af", strokeDashArray: [4, 4] });
    const text = new Textbox(label, { left: 70, top: 60 + h / 2 - 8, width: w - 20, fontSize: 12, fill: "#6b7280", selectable: false, evented: false });
    (rect as unknown as { zoneType: string; zoneName: string }).zoneType = zoneType;
    (rect as unknown as { zoneType: string; zoneName: string }).zoneName = zoneType;
    addObject(rect, text);
  }

  function triggerImageUpload(zoneType: string, w: number, h: number) {
    pendingImageZoneRef.current = { zoneType, w, h };
    imageInputRef.current?.click();
  }

  function openLibraryPicker(zoneType: string, w: number, h: number) {
    pendingImageZoneRef.current = { zoneType, w, h };
    setLibraryPickerOpen(true);
  }

  /** Placing a library asset on the canvas records an asset_usage link, so
   *  "where is this asset used" stays accurate for design-placed images too. */
  async function onLibraryAssetPicked(asset: PickedAsset) {
    const pending = pendingImageZoneRef.current;
    if (!pending) return;
    setImageUploadError(null);
    try {
      await fetch(`/api/dam/assets/${asset.id}/usage`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document_id: documentId, usage_type: pending.zoneType }),
      });
      const img = await FabricImage.fromURL(`/api/assets/${asset.id}/file`, { crossOrigin: "anonymous" });
      const scale = Math.min(pending.w / (img.width || pending.w), pending.h / (img.height || pending.h));
      img.set({ left: 60, top: 60, scaleX: scale, scaleY: scale, selectable: true, evented: true });
      const tagged = img as unknown as { zoneType: string; zoneName: string; libraryAssetId: number };
      tagged.zoneType = pending.zoneType;
      tagged.zoneName = pending.zoneType;
      tagged.libraryAssetId = asset.id;
      addObject(img);
    } catch (err) {
      setImageUploadError((err as Error).message);
    }
  }

  function openTextAssetPicker(zoneType: string) {
    pendingTextZoneRef.current = zoneType;
    setTextAssetPickerOpen(true);
  }

  /**
   * Roadmap #27 — placing a pre-approved snippet on the canvas records a
   * text_asset_usages row, exactly as placing a library IMAGE records an
   * asset_usage row in onLibraryAssetPicked above.
   *
   * The usage row is written FIRST and the text is only placed if that
   * succeeds. That ordering is deliberate: the server also enforces that only
   * an APPROVED snippet may be used, so a failed call is frequently a real
   * refusal (the snippet was withdrawn while this editor was open) rather than
   * a transport blip. Placing the copy anyway would put unapproved text into
   * the layout with no record that it happened — which is the one outcome this
   * feature exists to prevent.
   */
  async function onTextAssetPicked(asset: PickedTextAsset) {
    const zoneType = pendingTextZoneRef.current ?? "body_text";
    setTextAssetError(null);
    try {
      await apiPost(`/api/admin/text-assets/${asset.id}/usage`, {
        document_id: documentId,
        usage_context: zoneType,
      });
      const t = new Textbox(asset.content, {
        left: 60, top: 60, width: 300,
        fontSize: zoneType === "headline" ? (guidelines?.heading1_size ?? 28) : (guidelines?.body_size ?? 18),
        fill: guidelines?.text_color ?? "#111827",
        selectable: true, evented: true,
      });
      const tagged = t as unknown as {
        zoneType: string; zoneName: string; textAssetId: number; textAssetVersion: number;
      };
      tagged.zoneType = zoneType;
      tagged.zoneName = zoneType;
      // Both are in CUSTOM_PROPS, which is the only reason they survive a save.
      tagged.textAssetId = asset.id;
      tagged.textAssetVersion = asset.version;
      addObject(t);
      setTextAssetPickerOpen(false);
    } catch (err) {
      setTextAssetError((err as Error).message);
    }
  }

  async function onImageFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const pending = pendingImageZoneRef.current;
    e.target.value = ""; // allow re-selecting the same file later
    if (!file || !pending) return;
    setImageUploadError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/documents/${documentId}/design/images`, {
        method: "POST", credentials: "include", body: fd,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err?.error ?? `HTTP ${res.status}`);
      }
      const uploaded = (await res.json()) as { id: number };
      const url = `/api/documents/${documentId}/design/images/${uploaded.id}/file`;
      const img = await FabricImage.fromURL(url, { crossOrigin: "anonymous" });
      const scale = Math.min(pending.w / (img.width || pending.w), pending.h / (img.height || pending.h));
      img.set({ left: 60, top: 60, scaleX: scale, scaleY: scale, selectable: true, evented: true });
      (img as unknown as { zoneType: string; zoneName: string; imageId: number }).zoneType = pending.zoneType;
      (img as unknown as { zoneType: string; zoneName: string; imageId: number }).zoneName = pending.zoneType;
      (img as unknown as { zoneType: string; zoneName: string; imageId: number }).imageId = uploaded.id;
      addObject(img);
    } catch (err) {
      setImageUploadError((err as Error).message);
    }
  }

  function addShape(kind: "rect" | "line" | "circle") {
    if (kind === "rect") addObject(new Rect({ left: 60, top: 60, width: 120, height: 80, fill: "#e5e7eb" }));
    else if (kind === "circle") addObject(new Circle({ left: 60, top: 60, radius: 40, fill: "#e5e7eb" }));
    else addObject(new Line([40, 40, 200, 40], { stroke: "#111827", strokeWidth: 2 }));
  }

  function deleteSelected() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    canvas.getActiveObjects().forEach((o) => canvas.remove(o));
    canvas.discardActiveObject();
    canvas.requestRenderAll();
    setSelected(null);
  }

  async function handlePreview() {
    const res = await fetch(`/api/documents/${documentId}/design/render`, { method: "POST", credentials: "include" });
    if (!res.ok) return;
    const blob = await res.blob();
    window.open(URL.createObjectURL(blob), "_blank");
  }

  const requiredZoneNames = zones.filter((z) => z.is_required === 1).map((z) => z.zone_name);
  function computeValidation() {
    const canvas = fabricRef.current;
    if (!canvas) return { missingRequired: [] as string[], overLimit: [] as string[] };
    const byZoneName = new Map<string, FabricObject>();
    for (const o of canvas.getObjects()) {
      const zn = (o as unknown as { zoneName?: string }).zoneName;
      if (zn) byZoneName.set(zn, o);
    }
    const missingRequired = requiredZoneNames.filter((zn) => {
      const o = byZoneName.get(zn) as unknown as { text?: string } | undefined;
      return !o?.text || !o.text.trim();
    });
    const overLimit: string[] = [];
    for (const zone of zones) {
      const maxChars = zone.constraints?.max_chars;
      if (!maxChars) continue;
      const o = byZoneName.get(zone.zone_name) as unknown as { text?: string } | undefined;
      if (o?.text && o.text.length > maxChars) overLimit.push(zone.zone_name);
    }
    return { missingRequired, overLimit };
  }

  if (instanceQ.isLoading || guidelinesQ.isLoading) return <p className="p-6 text-sm text-muted-foreground">Loading editor…</p>;

  if (instanceQ.data === null) {
    return (
      <div className="max-w-lg mx-auto mt-16 space-y-4">
        <h1 className="text-lg font-semibold">Choose a template</h1>
        <Select value={pickerTemplateId} onValueChange={setPickerTemplateId}>
          <SelectTrigger><SelectValue placeholder="Select a design template" /></SelectTrigger>
          <SelectContent>
            {(templatesQ.data?.templates ?? []).map((t) => (
              <SelectItem key={t.id} value={String(t.id)}>{t.name} ({t.subtype_code})</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          onClick={() => createInstanceMut.mutate(Number(pickerTemplateId))}
          disabled={!pickerTemplateId || createInstanceMut.isPending}
        >
          Start designing
        </Button>
      </div>
    );
  }

  const validation = ready ? computeValidation() : { missingRequired: [], overLimit: [] };
  const selectedData = selected as unknown as FabricObjLike | null;

  return (
    <div className="flex flex-col h-[calc(100vh-100px)]">
      <input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" className="hidden" onChange={onImageFileSelected} />
      <LibraryPickerDialog
        open={libraryPickerOpen}
        onOpenChange={setLibraryPickerOpen}
        onPick={onLibraryAssetPicked}
        title="Insert from the asset library"
      />
      <TextAssetPickerDialog
        open={textAssetPickerOpen}
        onOpenChange={setTextAssetPickerOpen}
        onPick={onTextAssetPicked}
        zoneType={pendingTextZoneRef.current}
      />
      {imageUploadError && (
        <div className="text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded px-2 py-1 mb-2 flex items-center justify-between">
          <span>Image upload failed: {imageUploadError}</span>
          <button onClick={() => setImageUploadError(null)} className="ml-2 shrink-0">✕</button>
        </div>
      )}
      {textAssetError && (
        <div className="text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded px-2 py-1 mb-2 flex items-center justify-between"
          data-testid="text-asset-error">
          <span>Could not insert the snippet: {textAssetError}</span>
          <button onClick={() => setTextAssetError(null)} className="ml-2 shrink-0">✕</button>
        </div>
      )}
      {/* Top toolbar */}
      <div className="flex items-center gap-2 border-b pb-2 mb-2">
        <Button size="icon" variant="ghost" onClick={() => navigate(`/app/documents/${documentId}`)}><ArrowLeft className="h-4 w-4" /></Button>
        <span className="font-medium text-sm">{template?.name}</span>
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setZoom((z) => Math.max(0.25, z - 0.1))}><ZoomOut className="h-4 w-4" /></Button>
          <span className="text-xs w-10 text-center">{Math.round(zoom * 100)}%</span>
          <Button size="sm" variant="outline" onClick={() => setZoom((z) => Math.min(2, z + 0.1))}><ZoomIn className="h-4 w-4" /></Button>
          <Button size="sm" variant="outline" onClick={handlePreview}><Eye className="h-4 w-4 mr-1" /> Preview</Button>
          <Button size="sm" variant="outline" onClick={() => saveMut.mutate(getCanvasData())} disabled={saveMut.isPending}>
            <Save className="h-4 w-4 mr-1" /> {saveMut.isPending ? "Saving…" : "Save"}
          </Button>
          <Button size="sm" onClick={() => setSubmitOpen(true)}><Send className="h-4 w-4 mr-1" /> Submit for Review</Button>
        </div>
      </div>

      <div className="flex flex-1 gap-3 min-h-0">
        {/* Left palette */}
        <Card className="w-56 p-3 space-y-4 overflow-y-auto shrink-0">
          <PaletteSection title="Content">
            <PaletteButton icon={Type} label="Text Block" onClick={() => addPaletteText("body_text", "Edit this text")} />
            <PaletteButton icon={Heading} label="Headline" onClick={() => addPaletteText("headline", "Edit headline")} />
            <PaletteButton icon={MessageSquareQuote} label="Claims" onClick={() => addPaletteText("claims_zone", "Drag an approved claim here")} />
            {/* Roadmap #27: insert a pre-approved snippet. Records a
                text_asset_usages row, the same way "From Library" records an
                asset_usage row for an image. */}
            <PaletteButton icon={BookText} label="From Text Library" onClick={() => openTextAssetPicker("body_text")} />
            <PaletteButton icon={ShieldAlert} label="Safety Info" onClick={() => addLockedText("safety_info", LOCKED_DEFAULTS.safety_info)} />
          </PaletteSection>
          <PaletteSection title="Media">
            <PaletteButton icon={ImageIcon} label="Image" onClick={() => triggerImageUpload("image_zone", 200, 150)} />
            <PaletteButton icon={Images} label="From Library" onClick={() => openLibraryPicker("image_zone", 200, 150)} />
            <PaletteButton icon={Package} label="Pack Shot" onClick={() => triggerImageUpload("packshot_zone", 100, 100)} />
            <PaletteButton icon={Package} label="From Pack Shots" onClick={() => openLibraryPicker("packshot_zone", 100, 100)} />
            <PaletteButton icon={LogIn} label="Logo" onClick={() => triggerImageUpload("logo_zone", 100, 50)} />
            <PaletteButton icon={Video} label="Video" onClick={() => addPlaceholderRect("video_zone", "Video placeholder", 200, 120)} />
            <PaletteButton icon={QrCode} label="QR Code" onClick={() => addPlaceholderRect("qr_code", "QR code", 60, 60)} />
          </PaletteSection>
          <PaletteSection title="Data">
            <PaletteButton icon={BarChart3} label="Chart" onClick={() => addPlaceholderRect("chart_zone", "Chart placeholder", 220, 140)} />
            <PaletteButton icon={Table2} label="Table" onClick={() => addPlaceholderRect("table_zone", "Table placeholder", 220, 100)} />
          </PaletteSection>
          <PaletteSection title="Compliance">
            <PaletteButton icon={Stethoscope} label="ISI Section" onClick={() => addLockedText("isi_section", LOCKED_DEFAULTS.isi_section)} />
            <PaletteButton icon={FileText} label="PI Section" onClick={() => addLockedText("pi_section", LOCKED_DEFAULTS.pi_section)} />
            <PaletteButton icon={AlertTriangle} label="Disclaimer" onClick={() => addLockedText("disclaimer", guidelines?.disclaimer_text || "Disclaimer text")} />
            <PaletteButton icon={Copyright} label="Copyright" onClick={() => addLockedText("copyright", guidelines?.copyright_text || "© Company")} />
            <PaletteButton icon={Mail} label="Unsubscribe" onClick={() => addLockedText("unsubscribe", LOCKED_DEFAULTS.unsubscribe)} />
            <PaletteButton icon={Tag} label="Approval Code" onClick={() => addLockedText("approval_code", "{{approval_code}}")} />
          </PaletteSection>
          <PaletteSection title="Layout">
            <PaletteButton icon={Square} label="Rectangle" onClick={() => addShape("rect")} />
            <PaletteButton icon={Minus} label="Line" onClick={() => addShape("line")} />
            <PaletteButton icon={CircleIcon} label="Circle" onClick={() => addShape("circle")} />
          </PaletteSection>
        </Card>

        {/* Canvas */}
        <div className="flex-1 overflow-auto flex items-start justify-center bg-muted/30 rounded-md p-4">
          <canvas ref={canvasElRef} />
        </div>

        {/* Right panel */}
        <Card className="w-72 p-3 space-y-3 overflow-y-auto shrink-0">
          <div className="flex gap-1">
            {(["properties", "mlr", "brand"] as const).map((t) => (
              <Button key={t} size="sm" variant={rightTab === t ? "default" : "outline"} onClick={() => setRightTab(t)}>
                {t === "properties" ? "Properties" : t === "mlr" ? "MLR" : "Brand"}
              </Button>
            ))}
          </div>

          {rightTab === "properties" && (
            selected ? (
              <PropertiesPanel obj={selected} guidelines={guidelines!} onChange={() => forceRerender((n) => n + 1)} onDelete={deleteSelected} />
            ) : (
              <p className="text-xs text-muted-foreground">Select an object to edit its properties.</p>
            )
          )}

          {rightTab === "mlr" && (
            <div className="space-y-2">
              {!selectedData?.mlrChecks?.length && <p className="text-xs text-muted-foreground">Select an object with MLR checks (added from a template zone) to see relevant items here.</p>}
              {(mlrQ.data?.items ?? [])
                .filter((i) => selectedData?.mlrChecks?.includes(i.item_number))
                .map((i) => (
                  <div key={i.id} className="text-xs border rounded p-2 space-y-1">
                    <div className="flex items-center gap-1">
                      <Badge variant="outline">#{i.item_number}</Badge>
                      <Badge variant={i.result.status === "pass" ? "default" : i.result.status === "fail" ? "destructive" : "secondary"}>
                        {i.result.status}
                      </Badge>
                    </div>
                    <p>{i.checklist_item}</p>
                  </div>
                ))}
            </div>
          )}

          {rightTab === "brand" && guidelines && (
            <div className="space-y-3 text-xs">
              <div>
                <Label className="text-xs">Approved colors</Label>
                <div className="flex flex-wrap gap-1 mt-1">
                  {guidelines.approved_colors.map((c) => (
                    <span key={c} className="h-6 w-6 rounded border" style={{ backgroundColor: c }} title={c} />
                  ))}
                </div>
              </div>
              <div>
                <Label className="text-xs">Approved fonts</Label>
                <p>{guidelines.approved_fonts.join(", ")}</p>
              </div>
              <div>
                <Label className="text-xs">Typography</Label>
                <p>H1 {guidelines.heading1_size}px · Body {guidelines.body_size}px</p>
              </div>
              <div>
                <Label className="text-xs">Logo position</Label>
                <p>{guidelines.logo_position}</p>
              </div>
            </div>
          )}
        </Card>
      </div>

      {/* Bottom bar: page tabs */}
      {template && template.page_count > 1 && (
        <div className="flex items-center gap-1 border-t pt-2 mt-2">
          {Array.from({ length: template.page_count }, (_, i) => i + 1).map((p) => (
            <Button key={p} size="sm" variant={p === currentPage ? "default" : "outline"} onClick={() => setCurrentPage(p)}>
              Page {p}
            </Button>
          ))}
        </div>
      )}

      <Dialog open={submitOpen} onOpenChange={setSubmitOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Submit for Review</DialogTitle></DialogHeader>
          <div className="space-y-2 text-sm">
            <ValidationRow ok={validation.missingRequired.length === 0} label="Required zones filled" />
            <ValidationRow ok={validation.overLimit.length === 0} label="Character limits" />
            {validation.missingRequired.length > 0 && (
              <p className="text-xs text-destructive">Missing: {validation.missingRequired.join(", ")}</p>
            )}
            {validation.overLimit.length > 0 && (
              <p className="text-xs text-destructive">Over limit: {validation.overLimit.join(", ")}</p>
            )}
            <p className="text-xs text-muted-foreground">
              Full MLR checklist status is tracked on the document's MLR Checklist tab — check it there before submitting.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSubmitOpen(false)}>Cancel</Button>
            <Button onClick={() => { saveMut.mutate(getCanvasData()); submitMut.mutate(); }} disabled={submitMut.isPending}>
              Submit
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ValidationRow({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <Badge variant={ok ? "default" : "destructive"}>{ok ? "✓" : "✗"}</Badge>
      <span>{label}</span>
    </div>
  );
}

function PaletteSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide mb-1.5">{title}</p>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

function PaletteButton({ icon: Icon, label, onClick }: { icon: React.ComponentType<{ className?: string }>; label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-2 px-2 py-1.5 text-xs rounded-md hover:bg-muted text-left"
    >
      <Icon className="h-3.5 w-3.5 text-muted-foreground" /> {label}
    </button>
  );
}

function PropertiesPanel({
  obj, guidelines, onChange, onDelete,
}: { obj: FabricObject; guidelines: Guidelines; onChange: () => void; onDelete: () => void }) {
  const asText = obj as unknown as Textbox & FabricObjLike;
  const isText = obj.type === "textbox" || obj.type === "i-text" || obj.type === "text";
  const canvas = (obj as unknown as { canvas?: Canvas }).canvas;

  function set<K extends string>(key: K, value: unknown) {
    obj.set(key as never, value as never);
    canvas?.requestRenderAll();
    onChange();
  }

  const maxChars = asText.maxChars;
  const charCount = asText.text?.length ?? 0;

  return (
    <div className="space-y-3 text-xs">
      {asText.zoneName && <Badge variant="secondary">{asText.zoneName}</Badge>}
      {isText && (
        <>
          <div>
            <Label className="text-xs">Font</Label>
            <Select value={asText.fontFamily ?? guidelines.primary_font} onValueChange={(v) => set("fontFamily", v)}>
              <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
              <SelectContent>
                {guidelines.approved_fonts.map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">Color</Label>
            <div className="flex flex-wrap gap-1 mt-1">
              {guidelines.approved_colors.map((c) => (
                <button
                  key={c}
                  className="h-6 w-6 rounded border-2"
                  style={{ backgroundColor: c, borderColor: asText.fill === c ? "#000" : "transparent" }}
                  onClick={() => set("fill", c)}
                />
              ))}
            </div>
          </div>
          <div>
            <Label className="text-xs">Font size</Label>
            <Input type="number" className="h-8" value={asText.fontSize ?? 16} onChange={(e) => set("fontSize", Number(e.target.value))} />
          </div>
          <div className="flex gap-1">
            <Button size="sm" variant={asText.fontWeight === "bold" ? "default" : "outline"} onClick={() => set("fontWeight", asText.fontWeight === "bold" ? "normal" : "bold")}>B</Button>
            <Button size="sm" variant={asText.fontStyle === "italic" ? "default" : "outline"} onClick={() => set("fontStyle", asText.fontStyle === "italic" ? "normal" : "italic")}>I</Button>
            <Button size="sm" variant={asText.underline ? "default" : "outline"} onClick={() => set("underline", !asText.underline)}>U</Button>
          </div>
          <div className="flex gap-1">
            {(["left", "center", "right"] as const).map((a) => (
              <Button key={a} size="sm" variant={asText.textAlign === a ? "default" : "outline"} onClick={() => set("textAlign", a)}>{a}</Button>
            ))}
          </div>
    {typeof maxChars === "number" && (
            <p className={charCount > maxChars ? "text-destructive" : "text-muted-foreground"}>{charCount} / {maxChars} characters</p>
          )}
        </>
      )}
      <div>
        <Label className="text-xs">Link URL</Label>
        <Input
          type="url"
          className="h-8"
          placeholder="https://…"
          value={asText.linkUrl ?? ""}
          onChange={(e) => set("linkUrl", e.target.value || undefined)}
        />
        <p className="text-muted-foreground mt-1">Where this element should link to — a CTA button, logo, or QR code, for example. Carried through to distribution/export; not clickable on this canvas.</p>
      </div>
      <Button size="sm" variant="destructive" onClick={onDelete}>Delete</Button>
    </div>
  );
}

// ---- serialization helpers -------------------------------------------------
// `type` (and, for lines, x1/y1/x2/y2) only select which constructor to call
// and how to call it — they must not be forwarded into the options object.
// Fabric v7 defines `type` as a class-level getter with no setter, so
// spreading a saved zone's raw JSON (which always carries `type` from
// serialization) straight into `new Rect(o)`/`new Textbox(o)` throws
// "Cannot set property type ... which has only a getter".
async function objFromSaved(o: FabricObjLike): Promise<FabricObject> {
  const { type, x1, y1, x2, y2, text, src, ...opts } = o;
  // Fabric's own `toObject()` (the frontend save path — canvas.getObjects().map(o
  // => o.toObject(...))) writes its native PascalCase class name ("Rect",
  // "Textbox", "Image", ...), while zones assembled server-side (briefGenerator.ts)
  // write plain lowercase ("rect", "textbox") by convention. Compare
  // case-insensitively so a reload doesn't silently turn every
  // frontend-saved Rect/Circle/Line/Image into a plain Textbox.
  const t = (type ?? "").toLowerCase();
  if (t === "rect") return new Rect(opts as never);
  if (t === "circle") return new Circle(opts as never);
  if (t === "line") return new Line([x1 ?? 0, y1 ?? 0, x2 ?? 100, y2 ?? 100], opts as never);
  if (t === "image" && src) return FabricImage.fromURL(src, { crossOrigin: "anonymous" }, opts as never);
  return new Textbox(text ?? "", opts as never);
}

function objsFromZone(zone: DesignZone, guidelines: Guidelines): FabricObject[] {
  const base = { left: zone.x, top: zone.y };
  const tag = (o: FabricObject) => {
    (o as unknown as { zoneType: string; zoneName: string; pageNumber: number; isRequired: boolean; maxChars?: number; mlrChecks: number[] }).zoneType = zone.zone_type;
    (o as unknown as { zoneName: string }).zoneName = zone.zone_name;
    (o as unknown as { pageNumber: number }).pageNumber = zone.page_number;
    (o as unknown as { isRequired: boolean }).isRequired = zone.is_required === 1;
    (o as unknown as { maxChars?: number }).maxChars = zone.constraints?.max_chars;
    (o as unknown as { mlrChecks: number[] }).mlrChecks = zone.mlr_checks ?? [];
    return o;
  };

  if (isTextZoneType(zone.zone_type)) {
    const t = new Textbox(zone.default_content?.text ?? `[${zone.zone_name}]`, {
      ...base, width: zone.width, fontSize: zone.constraints?.min_font_size ?? guidelines.body_size,
      fill: guidelines.text_color ?? "#111827",
      selectable: zone.is_editable === 1, evented: zone.is_editable === 1, editable: zone.is_editable === 1,
    });
    return [tag(t)];
  }

  const isHeaderFooter = zone.zone_type === "brand_header" || zone.zone_type === "brand_footer";
  const rect = new Rect({
    ...base, width: zone.width, height: zone.height,
    fill: isHeaderFooter ? guidelines.primary_color : "#e5e7eb",
    stroke: "#9ca3af", strokeDashArray: zone.is_editable === 1 ? undefined : [4, 4],
    selectable: false, evented: false,
  });
  const label = LOCKED_DEFAULTS[zone.zone_type] ?? zone.zone_name.replace(/_/g, " ");
  const text = new Textbox(label, {
    left: zone.x + 8, top: zone.y + zone.height / 2 - 8, width: zone.width - 16, fontSize: 11,
    fill: isHeaderFooter ? "#ffffff" : "#6b7280", selectable: false, evented: false,
  });
  return [tag(rect), tag(text)];
}
