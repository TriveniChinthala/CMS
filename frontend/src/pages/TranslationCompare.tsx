import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Document, Page, pdfjs } from "react-pdf";
import { apiFetch, apiPatch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { AssetRow } from "@/components/documents/AssetsTab";
import { ArrowLeft, ShieldCheck, ShieldAlert, ShieldQuestion, Check, RotateCcw, ChevronLeft, ChevronRight, ExternalLink, FileText, Loader2, ZoomIn, ZoomOut } from "lucide-react";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

const OFFICE_MIME = /officedocument|msword|ms-excel|ms-powerpoint/;

interface CompareDoc {
  id: number; document_number: string; title: string; target_country: string | null;
  content: string | null; claims: { id: number; claim_text: string; claim_type: string }[];
}
interface ClaimMappingEntry {
  source_claim_id: number; source_claim_text: string;
  target_claim_id: number | null; target_claim_text: string | null;
  mapping_status: "mapped" | "different_wording" | "not_approved";
}
interface RegulatoryDifference {
  rule_type: "added" | "removed" | "different"; source_rule: string | null; target_rule: string | null; action_needed: string;
}
interface CompareResult {
  translation_id: number;
  source: CompareDoc; translation: CompareDoc;
  claims_mapping: ClaimMappingEntry[]; regulatory_differences: RegulatoryDifference[];
  safety_comparison: { source_safety_count: number; translation_safety_count: number; status: "complete" | "incomplete" | "unknown" };
}
interface TranslationComment {
  id: number;
  comment_text: string;
  comment_type: string;
  created_at: string;
  user_name: string | null;
}

const MAPPING_LABEL: Record<string, string> = { mapped: "✅ Mapped", different_wording: "⚠️ Different wording", not_approved: "❌ Not approved" };
const MAPPING_STYLE: Record<string, string> = {
  mapped: "bg-emerald-50 text-emerald-700 border-emerald-200",
  different_wording: "bg-amber-50 text-amber-700 border-amber-200",
  not_approved: "bg-red-50 text-red-700 border-red-200",
};

export default function TranslationComparePage() {
  const { id } = useParams<{ id: string }>();
  const documentId = Number(id);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [comment, setComment] = useState("");
  const [sourceAssetId, setSourceAssetId] = useState("");
  const [translationAssetId, setTranslationAssetId] = useState("");

  const q = useQuery({
    queryKey: ["translation-compare", documentId],
    queryFn: () => apiFetch<CompareResult>(`/api/documents/${documentId}/translation-compare`),
  });
  const commentsQ = useQuery({
    queryKey: ["translation-comments", documentId, q.data?.translation_id],
    enabled: !!q.data,
    queryFn: () => apiFetch<TranslationComment[]>(
      `/api/documents/${q.data!.source.id}/translations/${q.data!.translation_id}/comments`,
    ),
  });
  const sourceAssetsQ = useQuery({
    queryKey: ["document", q.data?.source.id, "assets"],
    enabled: !!q.data,
    queryFn: () => apiFetch<AssetRow[]>(`/api/documents/${q.data!.source.id}/assets`),
  });
  const translationAssetsQ = useQuery({
    queryKey: ["document", q.data?.translation.id, "assets"],
    enabled: !!q.data,
    queryFn: () => apiFetch<AssetRow[]>(`/api/documents/${q.data!.translation.id}/assets`),
  });

  const setStatusMut = useMutation({
    mutationFn: (status: "approved" | "under_review") =>
      apiPatch(`/api/documents/${q.data!.source.id}/translations/${q.data!.translation_id}`, { translation_status: status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["translation-compare", documentId] }),
  });
  const addCommentMut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${q.data!.source.id}/translations/${q.data!.translation_id}/comments`, { comment_text: comment.trim() }),
    onSuccess: () => {
      setComment("");
      qc.invalidateQueries({ queryKey: ["translation-comments", documentId, q.data?.translation_id] });
    },
  });

  if (q.isLoading) return <p className="text-sm text-muted-foreground p-6">Loading…</p>;
  if (q.isError || !q.data) return <p className="text-sm text-destructive p-6">This document isn't a translation of anything.</p>;
  const { source, translation, claims_mapping, regulatory_differences, safety_comparison } = q.data;
  const sourceAssets = sourceAssetsQ.data ?? [];
  const translationAssets = translationAssetsQ.data ?? [];
  const selectedSourceAsset = sourceAssets.find((asset) => asset.id === Number(sourceAssetId)) ?? sourceAssets[0];
  const selectedTranslationAsset = translationAssets.find((asset) => asset.id === Number(translationAssetId)) ?? translationAssets[0];

  const SafetyIcon = safety_comparison.status === "complete" ? ShieldCheck : safety_comparison.status === "incomplete" ? ShieldAlert : ShieldQuestion;

  return (
    <div className="space-y-4 p-8">
      <div className="flex items-center gap-2">
        <Button size="icon" variant="ghost" onClick={() => navigate(`/app/documents/${documentId}`)}><ArrowLeft className="h-4 w-4" /></Button>
        <h1 className="text-lg font-semibold">Compare with Source</h1>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="p-4 space-y-3">
          <div>
            <p className="text-xs text-muted-foreground uppercase tracking-wide">Source · {source.target_country ?? "—"}</p>
            <Link to={`/app/documents/${source.id}`} className="font-medium hover:underline">{source.document_number} — {source.title}</Link>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Claims</p>
            {source.claims.map((c) => (
              <div key={c.id} className="text-sm pl-2 border-l-2"><Badge variant="outline" className="mr-1 text-[10px]">{c.claim_type}</Badge>{c.claim_text}</div>
            ))}
          </div>
        </Card>
        <Card className="p-4 space-y-3">
          <div>
            <p className="text-xs text-muted-foreground uppercase tracking-wide">Translation · {translation.target_country ?? "—"}</p>
            <Link to={`/app/documents/${translation.id}`} className="font-medium hover:underline">{translation.document_number} — {translation.title}</Link>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Claims</p>
            {translation.claims.map((c) => (
              <div key={c.id} className="text-sm pl-2 border-l-2"><Badge variant="outline" className="mr-1 text-[10px]">{c.claim_type}</Badge>{c.claim_text}</div>
            ))}
            {translation.claims.length === 0 && <p className="text-sm text-muted-foreground">No claims linked yet.</p>}
          </div>
        </Card>
      </div>

      <Card className="p-4 space-y-4 d-none">
        <div>
          <h2 className="text-sm font-semibold">Document asset comparison</h2>
          <p className="mt-1 text-xs text-muted-foreground">Select the matching source and translated files to review them side by side.</p>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <AssetComparisonPanel
            label="Source asset"
            assets={sourceAssets}
            selectedAsset={selectedSourceAsset}
            selectedId={sourceAssetId}
            onSelect={setSourceAssetId}
            document={{ document_id: source.id, document_number: source.document_number, title: source.title }}
            loading={sourceAssetsQ.isLoading}
            error={sourceAssetsQ.isError}
          />
          <AssetComparisonPanel
            label="Translation asset"
            assets={translationAssets}
            selectedAsset={selectedTranslationAsset}
            selectedId={translationAssetId}
            onSelect={setTranslationAssetId}
            document={{ document_id: translation.id, document_number: translation.document_number, title: translation.title }}
            loading={translationAssetsQ.isLoading}
            error={translationAssetsQ.isError}
          />
        </div>
      </Card>

      <Card className="p-4 space-y-4">
        <h2 className="text-sm font-semibold">Translation Notes</h2>

        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Claims mapping</p>
          <div className="border rounded-md overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr><th className="text-left px-3 py-2 font-medium">Source Claim</th><th className="text-left px-3 py-2 font-medium">Target Claim</th><th className="text-left px-3 py-2 font-medium">Status</th></tr>
              </thead>
              <tbody>
                {claims_mapping.map((m) => (
                  <tr key={m.source_claim_id} className="border-t">
                    <td className="px-3 py-2">{m.source_claim_text}</td>
                    <td className="px-3 py-2 text-muted-foreground">{m.target_claim_text ?? "—"}</td>
                    <td className="px-3 py-2"><Badge variant="outline" className={MAPPING_STYLE[m.mapping_status]}>{MAPPING_LABEL[m.mapping_status]}</Badge></td>
                  </tr>
                ))}
                {claims_mapping.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-muted-foreground">No claims to map.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        {regulatory_differences.length > 0 && (
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">Regulatory differences</p>
            <ul className="text-sm space-y-1">
              {regulatory_differences.map((d, i) => (
                <li key={i} className="flex items-start gap-2">
                  <span className="font-mono text-xs mt-0.5">{d.rule_type === "added" ? "+" : d.rule_type === "removed" ? "−" : "~"}</span>
                  <span>{d.action_needed}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-center gap-2 text-sm border-t pt-3">
          <SafetyIcon className={`h-4 w-4 ${safety_comparison.status === "complete" ? "text-emerald-600" : safety_comparison.status === "incomplete" ? "text-amber-600" : "text-muted-foreground"}`} />
          Safety information: {safety_comparison.translation_safety_count} of {safety_comparison.source_safety_count} source safety claims present
          {safety_comparison.status === "incomplete" && " — incomplete"}
        </div>

        <div className="flex gap-2 border-t pt-3">
          <Button size="sm" onClick={() => setStatusMut.mutate("approved")} disabled={setStatusMut.isPending}>
            <Check className="h-4 w-4 mr-1" /> Approve Translation
          </Button>
          <Button size="sm" variant="outline" onClick={() => setStatusMut.mutate("under_review")} disabled={setStatusMut.isPending}>
            <RotateCcw className="h-4 w-4 mr-1" /> Request Revision
          </Button>
        </div>

        <div className="space-y-2 border-t pt-3">
          <p className="text-xs font-medium text-muted-foreground">Add a comment</p>
          <div className="flex gap-2">
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2} placeholder="Note for the translator or reviewer…" />
            <Button size="sm" onClick={() => addCommentMut.mutate()} disabled={!comment.trim() || addCommentMut.isPending}>
              {addCommentMut.isPending ? "Posting…" : "Post"}
            </Button>
          </div>
          {addCommentMut.isError && <p className="text-xs text-destructive">{(addCommentMut.error as Error).message}</p>}
        </div>

        <div className="space-y-2 border-t pt-3">
          <p className="text-xs font-medium text-muted-foreground">
            Translation comments{commentsQ.data?.length ? ` (${commentsQ.data.length})` : ""}
          </p>
          {commentsQ.isLoading && <p className="text-sm text-muted-foreground">Loading comments…</p>}
          {commentsQ.isError && <p className="text-sm text-destructive">Unable to load translation comments.</p>}
          {commentsQ.data?.length === 0 && <p className="text-sm text-muted-foreground">No comments yet.</p>}
          {commentsQ.data?.map((entry) => (
            <div key={entry.id} className="rounded-md border bg-muted/20 px-3 py-2">
              <div className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{entry.user_name ?? "Unknown user"}</span>
                {" · "}{new Date(entry.created_at).toLocaleString()}
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm">{entry.comment_text}</p>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

function AssetComparisonPanel({
  label, assets, selectedAsset, selectedId, onSelect, document, loading, error,
}: {
  label: string;
  assets: AssetRow[];
  selectedAsset: AssetRow | undefined;
  selectedId: string;
  onSelect: (id: string) => void;
  document: { document_id: number; document_number: string; title: string };
  loading: boolean;
  error: boolean;
}) {
  if (loading) return <div className="rounded-md border p-4 text-sm text-muted-foreground">Loading {label.toLowerCase()}s…</div>;
  if (error) return <div className="rounded-md border p-4 text-sm text-destructive">Unable to load {label.toLowerCase()}s.</div>;
  if (assets.length === 0) return <div className="rounded-md border p-4 text-sm text-muted-foreground">No {label.toLowerCase()} has been uploaded.</div>;

  return (
    <div className="space-y-2 min-w-0">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <Select value={selectedId || String(selectedAsset?.id ?? "")} onValueChange={onSelect}>
        <SelectTrigger aria-label={label}><SelectValue placeholder="Choose an asset" /></SelectTrigger>
        <SelectContent>
          {assets.map((asset) => <SelectItem key={asset.id} value={String(asset.id)}>{asset.file_name}</SelectItem>)}
        </SelectContent>
      </Select>
      <AssetComparisonPreview asset={selectedAsset} document={document} label={label} />
    </div>
  );
}

function AssetComparisonPreview({
  asset, document, label,
}: {
  asset: AssetRow | undefined;
  document: { document_id: number; document_number: string; title: string };
  label: string;
}) {
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  const canvasAreaRef = useRef<HTMLDivElement>(null);
  const [canvasArea, setCanvasArea] = useState({ width: 0, height: 0 });

  const assetId = asset?.id;
  const mime = asset?.mime_type ?? "";
  const isPdf = mime === "application/pdf" || OFFICE_MIME.test(mime);
  const isImage = mime.startsWith("image/");
  const fileUrl = assetId ? `/api/assets/${assetId}/file` : "";

  useEffect(() => {
    setPageNumber(1);
    setPageCount(0);
    setFailed(false);
    setPageSize(null);
    setZoom(100);
  }, [assetId]);

  useEffect(() => {
    const element = canvasAreaRef.current;
    if (!element) return;
    const updateSize = () => setCanvasArea({ width: element.clientWidth, height: element.clientHeight });
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fittedWidth = pageSize && canvasArea.width > 0 && canvasArea.height > 0
    ? Math.floor(pageSize.width * Math.min(
      (canvasArea.width - 24) / pageSize.width,
      (canvasArea.height - 24) / pageSize.height,
    ))
    : undefined;
  const pageWidth = fittedWidth ? Math.floor(fittedWidth * (zoom / 100)) : undefined;
  const canZoom = (isPdf || isImage) && !failed;

  return (
    <div className="overflow-hidden rounded-md border bg-muted/20">
      <div className="flex min-w-0 items-center gap-2 border-b bg-background px-3 py-2">
        <span className="font-mono text-xs text-muted-foreground d-none">{document.document_number}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium d-none" title={document.title}>{document.title}</span>
        {isPdf && !failed && (
          <div className="flex shrink-0 items-center gap-1" aria-label={`${label} page navigation`}>
            <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Previous page" title="Previous page"
              onClick={() => setPageNumber((page) => Math.max(1, page - 1))} disabled={pageNumber <= 1}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="min-w-14 text-center font-mono text-xs text-muted-foreground">
              {pageCount ? `${pageNumber} / ${pageCount}` : "Loading…"}
            </span>
            <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Next page" title="Next page"
              onClick={() => setPageNumber((page) => Math.min(pageCount, page + 1))} disabled={!pageCount || pageNumber >= pageCount}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        )}
        {canZoom && (
          <div className="flex shrink-0 items-center gap-1 border-l pl-2" aria-label={`${label} zoom controls`}>
            <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Zoom out" title="Zoom out"
              onClick={() => setZoom((value) => Math.max(100, value - 25))} disabled={zoom <= 100}>
              <ZoomOut className="h-4 w-4" />
            </Button>
            <span className="min-w-10 text-center font-mono text-xs text-muted-foreground">{zoom}%</span>
            <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Zoom in" title="Zoom in"
              onClick={() => setZoom((value) => Math.min(125, value + 25))} disabled={zoom >= 125}>
              <ZoomIn className="h-4 w-4" />
            </Button>
          </div>
        )}
        <Link to={`/app/documents/${document.document_id}`} className="inline-flex d-none shrink-0 items-center gap-1 text-xs underline">
          Open document <ExternalLink className="h-3 w-3" />
        </Link>
      </div>
      <div ref={canvasAreaRef} className="flex h-[min(60vh,42rem)] min-h-[40rem] items-center justify-center overflow-auto bg-slate-100 p-3">
        {!asset ? (
          <PreviewFallback text="Choose an asset to preview." />
        ) : failed ? (
          <PreviewFallback text="This file cannot be previewed inline. Open the document to view it." />
        ) : isPdf ? (
          <Document file={fileUrl} onLoadSuccess={({ numPages }) => { setPageCount(numPages); setPageNumber(1); }} onLoadError={() => setFailed(true)}
            loading={<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />} error={null}>
            <Page pageNumber={pageNumber} width={pageWidth} renderTextLayer={false} renderAnnotationLayer={false}
              onLoadSuccess={(page) => setPageSize({ width: page.originalWidth, height: page.originalHeight })} />
          </Document>
        ) : isImage ? (
          <img src={fileUrl} alt={asset.file_name} className="max-h-full max-w-full object-contain" style={{ maxWidth: `${zoom}%`, maxHeight: `${zoom}%` }} onError={() => setFailed(true)} />
        ) : (
          <PreviewFallback text={`${asset.file_name} cannot be previewed inline.`} />
        )}
      </div>
    </div>
  );
}

function PreviewFallback({ text }: { text: string }) {
  return <div className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground"><FileText className="h-8 w-8 opacity-40" />{text}</div>;
}