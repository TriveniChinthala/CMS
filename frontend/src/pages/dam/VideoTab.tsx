import { useCallback, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2, Download, Image as ImageIcon, Loader2, RefreshCw, Star, Trash2, Upload, XCircle,
} from "lucide-react";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/hooks/use-toast";
import {
  humanBytes, humanDuration, type DamAssetDetail, type DamRendition,
} from "./types";

export interface CaptionTrack {
  id: number;
  language_code: string;
  language_label: string;
  caption_format: string;
  is_default: boolean;
}

/** How long to keep watching for background transcoding before giving up. */
const RENDITION_POLL_MS = 3000;
const RENDITION_POLL_WINDOW_MS = 2 * 60 * 1000;

/**
 * Renditions for one asset. While a freshly uploaded video is still being
 * transcoded the list is empty, so this polls until something lands — then
 * stops. It also stops once the window below has elapsed, so a server without
 * ffmpeg is not polled forever; the UI says so instead.
 *
 * The window is a deadline rather than an attempt count: a count accumulates
 * over the cached query's whole lifetime, so an asset that had already burned
 * its attempts would never poll again after "Regenerate renditions". Call
 * `restartPolling()` to open a fresh window.
 */
export function useRenditions(assetId: number, enabled = true) {
  const [pollUntil, setPollUntil] = useState(() => Date.now() + RENDITION_POLL_WINDOW_MS);
  const query = useQuery({
    queryKey: ["dam-asset", assetId, "renditions"],
    queryFn: () => apiFetch<{ renditions: DamRendition[] }>(`/api/dam/assets/${assetId}/renditions`),
    enabled,
    refetchInterval: (q) => {
      if (q.state.status === "error") return false;
      const rows = q.state.data?.renditions ?? [];
      if (rows.length > 0) return false;
      return Date.now() < pollUntil ? RENDITION_POLL_MS : false;
    },
  });
  const restartPolling = useCallback(
    () => setPollUntil(Date.now() + RENDITION_POLL_WINDOW_MS),
    [],
  );
  return {
    ...query,
    restartPolling,
    /** True once we have stopped waiting for background work to appear. */
    pollWindowElapsed: Date.now() >= pollUntil,
  };
}

function MetaRow({ label, value }: { label: string; value: React.ReactNode }) {
  if (value == null || value === "") return null;
  return (
    <div className="flex justify-between gap-3 py-1 text-sm border-b border-border/50 last:border-0">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="text-right break-words">{value}</span>
    </div>
  );
}

/**
 * Video tab: HTML5 player with a poster frame and a quality selector over the
 * transcoded ladder, the source's own media metadata, and rendition management
 * (download, delete, regenerate, re-grab the poster at a chosen timestamp).
 */
export function VideoTab({ asset }: { asset: DamAssetDetail }) {
  const assetId = asset.id;
  const qc = useQueryClient();
  const [quality, setQuality] = useState<string>("auto");
  const [posterTimestamp, setPosterTimestamp] = useState("1");

  const renditions = useRenditions(assetId);
  const captions = useCaptions(assetId, true);
  const rows = renditions.data?.renditions ?? [];

  // Tallest first, so "auto" lands on the best available rung.
  const ladder = useMemo(
    () => rows
      .filter((r) => r.rendition_type === "video" && r.stream_url)
      .sort((a, b) => (b.height_px ?? 0) - (a.height_px ?? 0)),
    [rows],
  );
  const poster = rows.find((r) => r.profile_code === "video_poster");
  const stillCount = rows.filter((r) => r.rendition_type === "poster").length;

  const selected = quality === "auto"
    ? ladder[0]
    : ladder.find((r) => r.profile_code === quality) ?? ladder[0];
  // An unapproved asset may only ever be shown watermarked, and the video
  // pipeline produces no watermarked rung — so a draft gets no source-file
  // fallback, only whatever the server is willing to stream. (The rendition
  // stream endpoint enforces this too; this just keeps the UI from asking.)
  const approved = asset.asset_status === "approved" || asset.asset_status === "active";
  // With no ladder, fall back to the stored source so the clip is still
  // watchable — that endpoint already supports Range requests.
  const fallbackSrc = approved ? `/api/assets/${assetId}/file` : null;
  const src = selected?.stream_url ?? fallbackSrc;

  const meta = (asset.extracted_metadata ?? {}) as Record<string, unknown>;
  const str = (key: string): string | null => {
    const value = meta[key];
    return value == null || value === "" ? null : String(value);
  };

  const regenerate = useMutation({
    mutationFn: () => apiPost(`/api/dam/assets/${assetId}/renditions/regenerate`, {}),
    onSuccess: () => {
      // Open a fresh poll window: the work happens in the background, and
      // without this the list would never pick up the rebuilt files on an asset
      // whose previous window had already closed.
      renditions.restartPolling();
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "renditions"] });
      toast({
        title: "Regenerating renditions",
        description: "Transcoding runs in the background; the list refreshes as files appear.",
      });
    },
    onError: (e: Error) => toast({ title: "Could not regenerate", description: e.message, variant: "destructive" }),
  });

  const changePoster = useMutation({
    mutationFn: () =>
      apiPost(`/api/dam/assets/${assetId}/poster-frame`, {
        timestamp_seconds: Number(posterTimestamp),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "renditions"] });
      toast({ title: "Poster frame updated" });
    },
    onError: (e: Error) => toast({ title: "Poster frame unchanged", description: e.message, variant: "destructive" }),
  });

  const removeRendition = useMutation({
    mutationFn: (renditionId: number) =>
      apiDelete(`/api/dam/assets/${assetId}/renditions/${renditionId}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "renditions"] }),
    onError: (e: Error) => toast({ title: "Delete failed", description: e.message, variant: "destructive" }),
  });

  // Driven by the poll deadline, not by a momentary `isFetching` gap — the
  // latter flickers false between ticks and would strobe the amber banner on
  // and off for the whole polling window.
  const stillProcessing = rows.length === 0 && !renditions.pollWindowElapsed;
  const nothingGenerated =
    rows.length === 0 && renditions.pollWindowElapsed && !renditions.isLoading;

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        {src ? (
          <video
            // Remounting on source change is what makes the quality swap
            // actually reload rather than keep the old buffered stream.
            key={src}
            src={src}
            controls
            preload="metadata"
            crossOrigin="use-credentials"
            poster={poster ? `${poster.download_url}?inline=1` : undefined}
            className="w-full rounded border bg-black"
          >
            {(captions.data?.captions ?? []).map((c) => (
              <track
                key={c.id}
                kind="subtitles"
                src={`/api/dam/assets/${assetId}/captions/${c.id}/file`}
                srcLang={c.language_code}
                label={c.language_label}
                default={c.is_default}
              />
            ))}
          </video>
        ) : (
          <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-6 text-center text-sm text-amber-900">
            This video is still <strong>{asset.asset_status ?? "draft"}</strong> and has no
            approved rendition to play. Unapproved assets are only ever served watermarked, and
            the video pipeline produces no watermarked rung.
          </div>
        )}

        <div className="flex items-center gap-2">
          <Label htmlFor="video-quality" className="text-xs shrink-0">Quality</Label>
          <select
            id="video-quality"
            className="h-8 flex-1 rounded-md border bg-background px-2 text-sm"
            value={quality}
            onChange={(e) => setQuality(e.target.value)}
            disabled={ladder.length === 0}
          >
            {ladder.length === 0 ? (
              <option value="auto">{approved ? "Original source" : "Unavailable"}</option>
            ) : (
              <>
                <option value="auto">Auto ({ladder[0].height_px}p)</option>
                {ladder.map((r) => (
                  <option key={r.id} value={r.profile_code}>
                    {r.height_px}p · {humanBytes(r.file_size)}
                  </option>
                ))}
              </>
            )}
          </select>
        </div>
      </div>

      {stillProcessing && (
        <div className="rounded border bg-muted/40 px-2.5 py-2 text-sm flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          Transcoding in the background — renditions will appear here as they finish.
        </div>
      )}
      {nothingGenerated && (
        <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
          No renditions were generated for this video. Playback falls back to the uploaded
          source. This usually means video tooling (ffmpeg) is not installed on the server.
        </div>
      )}

      <div>
        <h3 className="text-xs font-semibold uppercase text-muted-foreground mb-1">Source media</h3>
        <MetaRow label="Duration" value={humanDuration(asset.duration_seconds)} />
        <MetaRow
          label="Resolution"
          value={asset.width_px && asset.height_px ? `${asset.width_px} × ${asset.height_px}` : null}
        />
        <MetaRow label="Video codec" value={str("video_codec")} />
        <MetaRow label="Frame rate" value={str("frame_rate") ? `${str("frame_rate")} fps` : null} />
        <MetaRow label="Audio" value={
          str("audio_codec")
            ? `${str("audio_codec")}${str("audio_channels") ? ` · ${str("audio_channels")} ch` : ""}`
            : null
        } />
        <MetaRow label="Bitrate" value={str("bit_rate_kbps") ? `${str("bit_rate_kbps")} kbps` : null} />
        <MetaRow label="Container" value={str("container") ?? asset.format} />
        <MetaRow label="File size" value={humanBytes(asset.file_size)} />
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">
          Renditions{rows.length > 0 ? ` (${rows.length})` : ""}
        </h3>
        {rows.map((r) => (
          <div key={r.id} className="flex items-center gap-2 border rounded px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium truncate">{r.profile_name}</div>
              <div className="text-xs text-muted-foreground">
                {r.width_px && r.height_px ? `${r.width_px}×${r.height_px} · ` : ""}
                {r.format.toUpperCase()} · {humanBytes(r.file_size)}
                {r.duration_seconds ? ` · ${humanDuration(r.duration_seconds)}` : ""}
                {r.bitrate_kbps ? ` · ${r.bitrate_kbps} kbps` : ""}
              </div>
            </div>
            <Badge variant="secondary" className="text-[10px] shrink-0">{r.rendition_type}</Badge>
            <Button asChild size="icon" variant="ghost" className="h-7 w-7" aria-label={`Download ${r.profile_name}`}>
              <a href={r.download_url} download><Download className="h-3.5 w-3.5" /></a>
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={`Delete ${r.profile_name}`}
              onClick={() => removeRendition.mutate(r.id)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
        {rows.length === 0 && !stillProcessing && (
          <p className="text-sm text-muted-foreground">No renditions yet.</p>
        )}
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          onClick={() => regenerate.mutate()}
          disabled={regenerate.isPending}
        >
          <RefreshCw className="h-3.5 w-3.5 mr-1" /> Regenerate renditions
        </Button>
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
          <ImageIcon className="h-3.5 w-3.5" /> Poster frame
        </h3>
        {poster ? (
          <img
            src={`${poster.download_url}?inline=1`}
            alt="Current poster frame"
            className="w-full rounded border bg-white object-contain max-h-40"
          />
        ) : (
          <p className="text-sm text-muted-foreground">No poster frame has been extracted.</p>
        )}
        <div>
          <Label htmlFor="poster-ts" className="text-xs">Grab frame at (seconds)</Label>
          <Input
            id="poster-ts"
            type="number"
            min={0}
            step="0.5"
            max={asset.duration_seconds ?? undefined}
            value={posterTimestamp}
            onChange={(e) => setPosterTimestamp(e.target.value)}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          disabled={changePoster.isPending || !Number.isFinite(Number(posterTimestamp))}
          onClick={() => changePoster.mutate()}
        >
          {changePoster.isPending && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
          Change poster frame
          {stillCount > 0 ? ` (replaces ${stillCount})` : ""}
        </Button>
      </div>
    </div>
  );
}

interface IsiResult {
  wordCount: number;
  scrollDurationSeconds: number;
  wordsPerMinute: number;
  fdaThreshold: number;
  status: "pass" | "fail";
  recommendedMinDuration: number;
  message: string;
}

export function useCaptions(assetId: number, enabled: boolean) {
  return useQuery({
    queryKey: ["dam-asset", assetId, "captions"],
    queryFn: () => apiFetch<{ captions: CaptionTrack[] }>(`/api/dam/assets/${assetId}/captions`),
    enabled,
  });
}

export function CaptionsTab({ assetId }: { assetId: number }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [languageCode, setLanguageCode] = useState("en");
  const [languageLabel, setLanguageLabel] = useState("English");
  const [isiText, setIsiText] = useState("");
  const [isiDuration, setIsiDuration] = useState("");
  const [isiResult, setIsiResult] = useState<IsiResult | null>(null);

  const captions = useCaptions(assetId, true);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append("file", file);
      form.append("language_code", languageCode);
      form.append("language_label", languageLabel);
      const res = await fetch(`/api/dam/assets/${assetId}/captions`, {
        method: "POST", credentials: "include", body: form,
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "upload_failed");
      return res.json();
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "captions"] });
      toast({ title: "Caption track uploaded" });
    },
    onError: (e: Error) => toast({ title: "Upload failed", description: e.message, variant: "destructive" }),
  });

  const makeDefault = useMutation({
    mutationFn: (captionId: number) => apiPatch(`/api/dam/assets/${assetId}/captions/${captionId}`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "captions"] }),
  });

  const remove = useMutation({
    mutationFn: (captionId: number) => apiDelete(`/api/dam/assets/${assetId}/captions/${captionId}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["dam-asset", assetId, "captions"] }),
  });

  const checkIsi = useMutation({
    mutationFn: () =>
      apiPost<IsiResult>(`/api/dam/assets/${assetId}/isi-scroll-check`, {
        isi_text: isiText,
        scroll_duration_seconds: Number(isiDuration),
      }),
    onSuccess: (data) => setIsiResult(data),
    onError: (e: Error) => toast({ title: "Check failed", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">Caption tracks</h3>
        {captions.data?.captions.map((c) => (
          <div key={c.id} className="flex items-center gap-2 border rounded px-2.5 py-1.5">
            <span className="text-sm flex-1 truncate">{c.language_label}</span>
            <Badge variant="secondary" className="text-[10px]">{c.caption_format}</Badge>
            {c.is_default ? (
              <Badge variant="outline" className="text-[10px]">default</Badge>
            ) : (
              <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => makeDefault.mutate(c.id)} aria-label="Set default">
                <Star className="h-3 w-3" />
              </Button>
            )}
            <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => remove.mutate(c.id)} aria-label="Delete track">
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
        ))}
        {captions.data?.captions.length === 0 && (
          <p className="text-sm text-muted-foreground">No caption tracks yet.</p>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Input placeholder="en" value={languageCode} onChange={(e) => setLanguageCode(e.target.value)} />
          <Input placeholder="English" value={languageLabel} onChange={(e) => setLanguageLabel(e.target.value)} />
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".vtt,.srt"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload.mutate(file);
            e.target.value = "";
          }}
        />
        <Button size="sm" variant="outline" className="w-full" onClick={() => fileInput.current?.click()}>
          <Upload className="h-3.5 w-3.5 mr-1" /> Upload SRT / VTT
        </Button>
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase text-muted-foreground">ISI scroll check</h3>
        <Textarea
          placeholder="Paste the Important Safety Information text…"
          value={isiText}
          onChange={(e) => setIsiText(e.target.value)}
          rows={5}
        />
        <div>
          <Label htmlFor="isi-duration" className="text-xs">On-screen scroll duration (seconds)</Label>
          <Input id="isi-duration" type="number" min={1} value={isiDuration} onChange={(e) => setIsiDuration(e.target.value)} />
        </div>
        <Button
          size="sm"
          className="w-full"
          disabled={!isiText.trim() || !Number(isiDuration)}
          onClick={() => checkIsi.mutate()}
        >
          Check scroll speed
        </Button>
        {isiResult && (
          <div
            className={`rounded border px-2.5 py-2 text-sm ${
              isiResult.status === "pass"
                ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                : "bg-red-50 border-red-200 text-red-900"
            }`}
          >
            <div className="flex items-center gap-1.5 font-medium">
              {isiResult.status === "pass" ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
              {isiResult.wordsPerMinute} wpm (limit {isiResult.fdaThreshold})
            </div>
            <p className="text-xs mt-1">{isiResult.message}</p>
            <p className="text-xs mt-1 opacity-80">
              {isiResult.wordCount} words · minimum {isiResult.recommendedMinDuration}s
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
