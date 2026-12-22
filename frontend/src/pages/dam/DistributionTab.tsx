import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Globe, Mail, Printer } from "lucide-react";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { toast } from "@/hooks/use-toast";
import { ExportProgressDialog } from "./ExportJobs";

interface CdnUrl {
  id: number;
  cdn_url: string;
  profile_code: string | null;
}

interface EmailAsset {
  id: number;
  url: string;
  state: "active" | "retired" | "recalled";
  ext: string;
  byte_size: number;
  width_px: number | null;
  height_px: number | null;
  published_at: string;
}

const MM_PER_INCH = 25.4;

/** Mirrors the server's bleed maths so the preview cannot drift from the file. */
function bleedPx(bleedMm: number, dpi: number): number {
  if (!Number.isFinite(bleedMm) || !Number.isFinite(dpi) || bleedMm < 0 || dpi <= 0) return 0;
  return Math.max(0, Math.round((bleedMm / MM_PER_INCH) * dpi));
}

export function DistributionTab({
  assetId,
  fileName,
  widthPx,
  heightPx,
}: {
  assetId: number;
  fileName: string;
  widthPx: number | null;
  heightPx: number | null;
}) {
  const qc = useQueryClient();
  const [copied, setCopied] = useState<number | null>(null);
  const [bleed, setBleed] = useState("3");
  const [cropMarks, setCropMarks] = useState(true);
  const [cmyk, setCmyk] = useState(true);
  const [dpi, setDpi] = useState("300");
  const [outputFormat, setOutputFormat] = useState<"tiff" | "png" | "pdf">("tiff");
  const [printJobId, setPrintJobId] = useState<number | null>(null);

  const urls = useQuery({
    queryKey: ["dam-asset", assetId, "cdn"],
    queryFn: () => apiFetch<{ urls: CdnUrl[] }>(`/api/dam/assets/${assetId}/cdn-urls`),
  });

  const publish = useMutation({
    mutationFn: () => apiPost(`/api/dam/assets/${assetId}/publish-cdn`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "cdn"] });
      toast({ title: "Published to CDN" });
    },
    onError: (e: Error) =>
      toast({ title: "Publish failed", description: e.message, variant: "destructive" }),
  });

  const unpublish = useMutation({
    mutationFn: () => apiDelete(`/api/dam/assets/${assetId}/unpublish-cdn`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "cdn"] });
      toast({ title: "CDN URLs invalidated" });
    },
  });

  // Email-ready copies (migration 167): fixed public bytes on the CMS address, for approved emails.
  const emailOn = useCrmFunctions().email_template;
  const emailAssets = useQuery({
    queryKey: ["dam-asset", assetId, "email-assets"],
    queryFn: () => apiFetch<{ assets: EmailAsset[]; url_problem: string | null }>(`/api/dam/assets/${assetId}/email-assets`),
  });
  const publishEmail = useMutation({
    mutationFn: () => apiPost(`/api/dam/assets/${assetId}/email-publish`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "email-assets"] });
      toast({ title: "Published for email" });
    },
    onError: (e: Error) =>
      toast({ title: "Email publish refused", description: e.message, variant: "destructive" }),
  });
  const recallEmail = useMutation({
    mutationFn: (copyId: number) =>
      apiPost(`/api/dam/assets/${assetId}/email-assets/${copyId}/recall`, { reason: "Recalled from the asset panel" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "email-assets"] });
      toast({ title: "Email copy recalled", description: "The URL answers 404 from now on. Mail apps may hold cached copies for up to a day." });
    },
    onError: (e: Error) => toast({ title: "Recall refused", description: e.message, variant: "destructive" }),
  });

  // Async now: the server queues an export_jobs row and the dialog polls it,
  // instead of the request blocking while Sharp works.
  const exportPrintReady = useMutation({
    mutationFn: () =>
      apiPost<{ job_id: number }>("/api/dam/export/print-ready", {
        asset_id: assetId,
        bleed_mm: Number(bleed) || 0,
        include_crop_marks: cropMarks,
        color_mode: cmyk ? "cmyk" : "rgb",
        target_dpi: Number(dpi) || 300,
        output_format: outputFormat,
      }),
    onSuccess: (data) => {
      setPrintJobId(data.job_id);
      void qc.invalidateQueries({ queryKey: ["dam-export-history"] });
    },
    onError: (e: Error) =>
      toast({ title: "Export failed", description: e.message, variant: "destructive" }),
  });

  const margin = bleedPx(Number(bleed), Number(dpi));
  const outWidth = widthPx == null ? null : widthPx + 2 * margin;
  const outHeight = heightPx == null ? null : heightPx + 2 * margin;

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
          <Globe className="h-3.5 w-3.5" /> CDN delivery
        </h3>
        {urls.data?.urls.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Not published. Only approved or active assets can be published.
          </p>
        )}
        {urls.data?.urls.map((u) => (
          <div key={u.id} className="flex items-center gap-1.5 border rounded px-2 py-1.5">
            <span className="text-xs font-medium w-24 shrink-0 truncate">{u.profile_code ?? "—"}</span>
            <span className="text-xs truncate flex-1 text-muted-foreground">{u.cdn_url}</span>
            <Button
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              onClick={() => {
                const absolute = u.cdn_url.startsWith("http")
                  ? u.cdn_url
                  : `${window.location.origin}${u.cdn_url}`;
                void navigator.clipboard.writeText(absolute);
                setCopied(u.id);
                setTimeout(() => setCopied(null), 1500);
              }}
              aria-label="Copy URL"
            >
              {copied === u.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            </Button>
          </div>
        ))}
        <div className="flex gap-2">
          <Button size="sm" variant="outline" className="flex-1" onClick={() => publish.mutate()}>
            Publish
          </Button>
          <Button size="sm" variant="outline" className="flex-1" onClick={() => unpublish.mutate()}>
            Unpublish
          </Button>
        </div>
      </div>

      {emailOn && (
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
          <Mail className="h-3.5 w-3.5" /> Email use
        </h3>
        <p className="text-xs text-muted-foreground">
          A fixed public copy on the CMS address, for approved emails. Its bytes never change; a new
          image version gets a new URL, and a recall closes the URL.
        </p>
        {emailAssets.data?.url_problem && (
          <p className="text-xs text-amber-800 border border-amber-200 bg-amber-50 rounded px-2 py-1.5">
            {emailAssets.data.url_problem} Doctors cannot open this address; it works for local testing only.
          </p>
        )}
        {emailAssets.data?.assets.map((a) => (
          <div key={a.id} className="flex items-center gap-1.5 border rounded px-2 py-1.5">
            <span
              className={`text-[10px] font-medium w-14 shrink-0 uppercase ${
                a.state === "active" ? "text-emerald-700" : "text-red-700"
              }`}
            >
              {a.state}
            </span>
            <span className="text-xs truncate flex-1 text-muted-foreground">{a.url}</span>
            <Button
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              onClick={() => {
                void navigator.clipboard.writeText(a.url);
                setCopied(-a.id);
                setTimeout(() => setCopied(null), 1500);
              }}
              aria-label="Copy email image URL"
            >
              {copied === -a.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            </Button>
            {a.state === "active" && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 text-xs text-red-700"
                onClick={() => recallEmail.mutate(a.id)}
                disabled={recallEmail.isPending}
              >
                Recall
              </Button>
            )}
          </div>
        ))}
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          onClick={() => publishEmail.mutate()}
          disabled={publishEmail.isPending}
        >
          Publish for email
        </Button>
      </div>
      )}

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
          <Printer className="h-3.5 w-3.5" /> Print-ready export
        </h3>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <Label htmlFor="bleed" className="text-xs">Bleed (mm)</Label>
            <Input id="bleed" type="number" min={0} max={20} value={bleed} onChange={(e) => setBleed(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="print-dpi" className="text-xs">Target DPI</Label>
            <Input id="print-dpi" type="number" min={72} max={1200} step={1} value={dpi} onChange={(e) => setDpi(e.target.value)} />
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={cropMarks} onCheckedChange={(v) => setCropMarks(v === true)} /> Crop marks
        </label>

        <fieldset className="space-y-1.5">
          <legend className="text-xs text-muted-foreground">Colour</legend>
          <RadioGroup
            value={cmyk ? "cmyk" : "rgb"}
            onValueChange={(v) => setCmyk(v === "cmyk")}
            className="flex gap-4"
          >
            <label className="flex items-center gap-1.5 text-sm">
              <RadioGroupItem value="cmyk" id="colour-cmyk" /> CMYK
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <RadioGroupItem value="rgb" id="colour-rgb" /> RGB
            </label>
          </RadioGroup>
        </fieldset>

        <fieldset className="space-y-1.5">
          <legend className="text-xs text-muted-foreground">Output format</legend>
          <RadioGroup
            value={outputFormat}
            onValueChange={(v) => setOutputFormat(v as "tiff" | "png" | "pdf")}
            className="flex gap-4"
          >
            <label className="flex items-center gap-1.5 text-sm">
              <RadioGroupItem value="tiff" id="format-tiff" /> TIFF
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <RadioGroupItem value="png" id="format-png" /> PNG
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <RadioGroupItem value="pdf" id="format-pdf" /> PDF
            </label>
          </RadioGroup>
        </fieldset>

        <div className="rounded border bg-muted/40 px-2.5 py-2 text-xs space-y-0.5">
          <div>
            Output:{" "}
            {outWidth != null && outHeight != null
              ? `${outWidth} × ${outHeight} px`
              : "dimensions unknown until the source is measured"}
            {" "}at {Number(dpi) || 300} dpi
          </div>
          <div className="text-muted-foreground">
            {margin} px bleed per side{cropMarks && margin > 0 ? ", crop marks in the margin" : ""}
          </div>
          {cmyk && outputFormat !== "tiff" && (
            <div className="text-amber-800">
              {outputFormat.toUpperCase()} cannot carry a CMYK separation — the file will be sRGB.
            </div>
          )}
          {cropMarks && margin === 0 && (
            <div className="text-amber-800">Crop marks need a bleed margin to sit in.</div>
          )}
        </div>

        <Button
          size="sm"
          className="w-full"
          onClick={() => exportPrintReady.mutate()}
          disabled={exportPrintReady.isPending}
        >
          Export print-ready
        </Button>
      </div>

      <ExportProgressDialog
        jobId={printJobId}
        title={`Print-ready export · ${fileName}`}
        onOpenChange={(open) => { if (!open) setPrintJobId(null); }}
      />
    </div>
  );
}
