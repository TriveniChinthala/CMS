import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Canvas, Textbox, Rect } from "fabric";
import { apiFetch, apiPut } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ArrowLeft, Type, Square, Save, FileDown, Trash2 } from "lucide-react";

interface TemplateRow {
  id: number;
  name: string;
  canvas_width: number;
  canvas_height: number;
  canvas_json: Record<string, unknown>;
}

// Phase 4 — Fabric.js template editor. Text and rectangle objects only (see
// services/contentTemplates.ts's header comment for why images/groups are
// out of scope for PDF export); text objects support {{merge_field}} tokens
// substituted at render time.
export default function TemplateEditorPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricRef = useRef<Canvas | null>(null);
  const [name, setName] = useState("");
  const [ready, setReady] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saved" | "error">("idle");

  const q = useQuery({
    queryKey: ["content-template", id],
    queryFn: () => apiFetch<TemplateRow>(`/api/templates/${id}`),
    enabled: !!id,
  });

  useEffect(() => {
    if (!canvasElRef.current || !q.data) return;
    const canvas = new Canvas(canvasElRef.current, {
      width: q.data.canvas_width,
      height: q.data.canvas_height,
      backgroundColor: "#ffffff",
    });
    fabricRef.current = canvas;
    setName(q.data.name);
    const json = q.data.canvas_json;
    if (json && Object.keys(json).length > 0) {
      canvas.loadFromJSON(json).then(() => {
        canvas.requestRenderAll();
        setReady(true);
      });
    } else {
      setReady(true);
    }
    return () => {
      canvas.dispose();
      fabricRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data?.id]);

  const saveMut = useMutation({
    mutationFn: () => {
      const json = fabricRef.current?.toJSON() ?? {};
      return apiPut(`/api/templates/${id}`, { name, canvasJson: json });
    },
    onSuccess: () => { setSaveState("saved"); setTimeout(() => setSaveState("idle"), 2000); },
    onError: () => setSaveState("error"),
  });

  async function downloadPdf() {
    const res = await fetch(`/api/templates/${id}/render-pdf`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fieldValues: {} }),
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name || "template"}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function addText() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    const text = new Textbox("Edit this text", {
      left: 40, top: 40, width: 240, fontSize: 24, fill: "#111827",
    });
    canvas.add(text);
    canvas.setActiveObject(text);
    canvas.requestRenderAll();
  }

  function addRect() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    const rect = new Rect({ left: 40, top: 40, width: 160, height: 90, fill: "#e5e7eb" });
    canvas.add(rect);
    canvas.setActiveObject(rect);
    canvas.requestRenderAll();
  }

  function deleteSelected() {
    const canvas = fabricRef.current;
    if (!canvas) return;
    const active = canvas.getActiveObjects();
    active.forEach((obj) => canvas.remove(obj));
    canvas.discardActiveObject();
    canvas.requestRenderAll();
  }

  return (
    <div className="p-8 space-y-8">
      <div className="flex items-center gap-3">
        <Button size="icon" variant="ghost" onClick={() => navigate("/app/templates")}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="max-w-xs font-medium"
          placeholder="Template name"
        />
        <div className="ml-auto flex gap-2">
          <Button variant="outline" onClick={addText}><Type className="h-4 w-4 mr-1" /> Text</Button>
          <Button variant="outline" onClick={addRect}><Square className="h-4 w-4 mr-1" /> Rectangle</Button>
          <Button variant="outline" onClick={deleteSelected}><Trash2 className="h-4 w-4 mr-1" /> Delete</Button>
          <Button variant="outline" onClick={downloadPdf}><FileDown className="h-4 w-4 mr-1" /> Export PDF</Button>
          <Button onClick={() => saveMut.mutate()} disabled={!ready || saveMut.isPending}>
            <Save className="h-4 w-4 mr-1" /> {saveState === "saved" ? "Saved" : "Save"}
          </Button>
        </div>
      </div>
      {saveState === "error" && <p className="text-sm text-destructive">Save failed — try again.</p>}
      <p className="text-xs text-muted-foreground">
        Text can include merge fields like <code>{"{{brand_name}}"}</code>, substituted when a PDF is generated
        elsewhere (e.g. from a document's export flow). Exporting directly here leaves those tokens as-is.
      </p>
      <Card className="p-4 inline-block overflow-auto">
        <canvas ref={canvasElRef} />
      </Card>
    </div>
  );
}
