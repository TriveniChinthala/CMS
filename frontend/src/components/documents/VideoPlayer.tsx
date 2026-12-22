import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Play, Pause, MessageSquarePlus, MapPin } from "lucide-react";
import { cn } from "@/lib/utils";

export interface VideoAnnotation {
  id: number;
  timestamp_seconds: number | null;
  time_range_end_seconds: number | null;
  comment: string;
  status: "open" | "resolved" | "wont_fix";
  author_name: string | null;
  x: number;
  y: number;
}

export function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "00:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

// Pin visibility window when time_range_end_seconds isn't set.
const DEFAULT_PIN_WINDOW_SECONDS = 2.0;

const STATUS_PIN_BG: Record<VideoAnnotation["status"], string> = {
  open: "bg-amber-500 ring-amber-200",
  resolved: "bg-emerald-500 ring-emerald-200",
  wont_fix: "bg-slate-400 ring-slate-200",
};

interface Props {
  src: string;
  annotations: VideoAnnotation[];
  canAnnotate: boolean;
  highlightId: number | null;
  seekRequest: { id: number; ts: number } | null;
  onCreate: (payload: { timestamp_seconds: number; x: number; y: number; comment: string }) => Promise<void> | void;
  onSeekHandled?: () => void;
  isCreating?: boolean;
}

export function VideoPlayer({
  src,
  annotations,
  canAnnotate,
  highlightId,
  seekRequest,
  onCreate,
  onSeekHandled,
  isCreating,
}: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // Placing mode: user clicked "Annotate at" - next frame click captures x/y.
  const [placingPin, setPlacingPin] = useState(false);
  // Pending pin: captured x/y + frozen timestamp, awaiting comment + save.
  const [pendingPin, setPendingPin] = useState<{ x: number; y: number; ts: number } | null>(null);
  const [pendingComment, setPendingComment] = useState("");
  const lastOverlayTrigger = useRef<number | null>(null);

  // Time-coded annotations only.
  const timed = useMemo(
    () => annotations.filter((a) => a.timestamp_seconds !== null).sort(
      (a, b) => (a.timestamp_seconds ?? 0) - (b.timestamp_seconds ?? 0),
    ),
    [annotations],
  );

  // Pins visible at currentTime: ts <= currentTime <= (end ?? ts + 2.0). Inclusive of upper
  // bound so a pin at ts=13 with default 2s window shows through 15.0 exactly, not 14.999.
  const visiblePins = useMemo(
    () => timed.filter((a) => {
      const ts = a.timestamp_seconds!;
      const end = a.time_range_end_seconds ?? ts + DEFAULT_PIN_WINDOW_SECONDS;
      return currentTime >= ts && currentTime <= end;
    }),
    [timed, currentTime],
  );

  // ESC-to-cancel + outside-click-to-cancel while in placing mode.
  useEffect(() => {
    if (!placingPin) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setPlacingPin(false);
    }
    function onMouseDown(e: MouseEvent) {
      const root = wrapperRef.current;
      if (!root) return;
      if (!root.contains(e.target as Node)) setPlacingPin(false);
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [placingPin]);

  // ESC also cancels a pending pin (form open but not yet saved).
  useEffect(() => {
    if (!pendingPin) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") { setPendingPin(null); setPendingComment(""); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingPin]);

  // External seek requests (from clicking annotation list)
  useEffect(() => {
    if (!seekRequest || !videoRef.current) return;
    videoRef.current.currentTime = seekRequest.ts;
    videoRef.current.pause();
    setPlaying(false);
    lastOverlayTrigger.current = null;
    onSeekHandled?.();
  }, [seekRequest, onSeekHandled]);

  // Auto-pause when crossing a marker during playback (one-shot per marker).
  useEffect(() => {
    if (!playing) return;
    const hit = timed.find((a) => {
      const ts = a.timestamp_seconds!;
      const end = a.time_range_end_seconds ?? ts + DEFAULT_PIN_WINDOW_SECONDS;
      return currentTime >= ts && currentTime <= end && lastOverlayTrigger.current !== a.id;
    });
    if (hit) {
      lastOverlayTrigger.current = hit.id;
      videoRef.current?.pause();
      setPlaying(false);
    }
  }, [currentTime, playing, timed]);

  // Reset one-shot memo if user seeks backwards past it.
  useEffect(() => {
    if (lastOverlayTrigger.current === null) return;
    const last = timed.find((a) => a.id === lastOverlayTrigger.current);
    if (last && currentTime + 0.3 < (last.timestamp_seconds ?? 0)) {
      lastOverlayTrigger.current = null;
    }
  }, [currentTime, timed]);

  function togglePlay() {
    const v = videoRef.current; if (!v) return;
    if (v.paused) {
      // Starting playback while placing a pin is incoherent - cancel placing.
      setPlacingPin(false);
      v.play().catch(() => {}); setPlaying(true);
    } else {
      v.pause(); setPlaying(false);
    }
  }

  function onTimeUpdate() {
    if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
  }
  function onLoadedMetadata() {
    if (videoRef.current) setDuration(videoRef.current.duration || 0);
  }

  function seek(ts: number) {
    const v = videoRef.current; if (!v) return;
    v.currentTime = ts;
    setCurrentTime(ts);
    lastOverlayTrigger.current = null;
  }

  function onScrubberClick(e: React.MouseEvent<HTMLDivElement>) {
    if (!duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = (e.clientX - rect.left) / rect.width;
    seek(Math.max(0, Math.min(duration, pct * duration)));
  }

  function onVideoClick(e: React.MouseEvent<HTMLVideoElement>) {
    // Click-to-pin: only when placing mode is active. Otherwise toggle play (existing behavior).
    if (!placingPin) { togglePlay(); return; }
    const v = videoRef.current; if (!v) return;
    // Normalize against the VIDEO element's bounding rect (not the wrapping container) -
    // critical because the wrapper may include borders/chrome and the video element itself
    // is what user sees. If we ever switch to object-fit:contain with letterbox, this becomes
    // wrong and we'd need to inset against the actual frame rect; for now block-level rendering
    // means video rect == frame rect.
    const rect = v.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    const cx = Math.max(0, Math.min(1, x));
    const cy = Math.max(0, Math.min(1, y));
    setPendingPin({ x: cx, y: cy, ts: currentTime });
    setPendingComment("");
    setPlacingPin(false);
  }

  async function saveAnnotation() {
    if (!pendingPin || !pendingComment.trim()) return;
    await onCreate({
      timestamp_seconds: pendingPin.ts,
      x: pendingPin.x,
      y: pendingPin.y,
      comment: pendingComment.trim(),
    });
    setPendingPin(null);
    setPendingComment("");
  }

  function cancelPending() {
    setPendingPin(null);
    setPendingComment("");
    setPlacingPin(false);
  }

  const isPaused = !playing;
  const canPlacePin = canAnnotate && isPaused && pendingPin === null && !placingPin;

  return (
    <div className="relative inline-block w-full max-w-[1000px] mx-auto" data-testid="video-player">
      <div ref={wrapperRef} className="relative bg-black rounded shadow overflow-hidden">
        <video
          ref={videoRef}
          src={src}
          preload="metadata"
          className={cn(
            "w-full max-h-[60vh] block",
            placingPin && "cursor-crosshair",
          )}
          onTimeUpdate={onTimeUpdate}
          onLoadedMetadata={onLoadedMetadata}
          onClick={onVideoClick}
          onEnded={() => setPlaying(false)}
          data-testid="preview-video"
        >
          Your browser does not support HTML5 video.
        </video>

        {/* Pin overlay layer - pointer-events: none on the wrapper, dots opt back in. */}
        <div className="absolute inset-0 pointer-events-none">
          {/* Saved pins visible at this timestamp */}
          {visiblePins.map((a, i) => {
            const isHi = highlightId === a.id;
            const xPct = a.x * 100;
            const yPct = a.y * 100;
            const flipRight = a.x > 0.65;
            const flipDown = a.y < 0.35;
            return (
              <div
                key={a.id}
                className="absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: `${xPct}%`, top: `${yPct}%` }}
                data-testid={`video-pin-${a.id}`}
              >
                {/* Dot */}
                <div
                  className={cn(
                    "h-6 w-6 rounded-full text-[11px] font-semibold text-white flex items-center justify-center ring-2 shadow pointer-events-auto",
                    STATUS_PIN_BG[a.status],
                    isHi && "scale-125 transition-transform",
                  )}
                  title={`${a.author_name ?? "?"}: ${a.comment.slice(0, 60)}${a.comment.length > 60 ? "…" : ""}`}
                >
                  {visiblePins.findIndex((p) => p.id === a.id) === i ? i + 1 : i + 1}
                </div>
                {/* Comment callout - flips to opposite side near edges (collision detection). */}
                <div
                  className={cn(
                    "absolute bg-white border border-slate-200 rounded shadow-lg p-2 w-56 z-10",
                    flipRight ? "right-4" : "left-4",
                    flipDown ? "top-4" : "bottom-4",
                  )}
                >
                  <div className="flex items-center gap-1.5 mb-1">
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                      {formatTime(a.timestamp_seconds ?? 0)}
                    </span>
                    <span className="text-[10px] text-muted-foreground truncate">{a.author_name ?? "?"}</span>
                  </div>
                  <p className="text-[11px] text-slate-800 leading-snug">{a.comment}</p>
                </div>
              </div>
            );
          })}

          {/* Temp pin while placing (indigo ring, different shape) */}
          {pendingPin && (
            <div
              className="absolute -translate-x-1/2 -translate-y-1/2"
              style={{ left: `${pendingPin.x * 100}%`, top: `${pendingPin.y * 100}%` }}
              data-testid="video-pin-pending"
            >
              <div className="h-7 w-7 rounded-full border-[3px] border-indigo-500 bg-indigo-100/80 flex items-center justify-center shadow-lg animate-pulse">
                <MapPin className="h-3.5 w-3.5 text-indigo-700" />
              </div>
              {/* Pending-comment callout next to the pin */}
              <div
                className={cn(
                  "absolute bg-white border-2 border-amber-400 rounded shadow-2xl p-3 w-72 z-20 pointer-events-auto",
                  pendingPin.x > 0.65 ? "right-5" : "left-5",
                  pendingPin.y < 0.35 ? "top-5" : "bottom-5",
                )}
                data-testid="pending-video-annotation"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className="font-mono text-xs px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300">
                    At {formatTime(pendingPin.ts)}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    pin {(pendingPin.x * 100).toFixed(0)}%, {(pendingPin.y * 100).toFixed(0)}%
                  </span>
                </div>
                <Textarea
                  value={pendingComment}
                  onChange={(e) => setPendingComment(e.target.value)}
                  placeholder="Comment for this pin…"
                  rows={3}
                  maxLength={1000}
                  autoFocus
                  data-testid="input-video-annotation-comment"
                />
                <div className="flex justify-end gap-2 mt-2">
                  <Button size="sm" variant="ghost" onClick={cancelPending}>Cancel</Button>
                  <Button
                    size="sm"
                    onClick={saveAnnotation}
                    disabled={!pendingComment.trim() || !!isCreating}
                    data-testid="button-save-video-annotation"
                  >
                    {isCreating ? "Saving…" : "Save"}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Placing-mode hint */}
        {placingPin && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 bg-indigo-600 text-white text-xs font-medium px-3 py-1.5 rounded shadow z-20 pointer-events-none" data-testid="placing-hint">
            Click on the video frame to place pin  |  ESC to cancel
          </div>
        )}
      </div>

      {/* Custom controls */}
      <div className="bg-white border rounded-b px-3 py-2 flex items-center gap-3">
        <Button size="sm" variant="ghost" onClick={togglePlay} data-testid="button-play-pause">
          {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </Button>
        <span className="font-mono text-xs tabular-nums w-16">
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>

        {/* Scrubber w/ markers */}
        <div
          className="flex-1 relative h-6 cursor-pointer group"
          onClick={onScrubberClick}
          data-testid="video-scrubber"
        >
          <div className="absolute inset-y-2 left-0 right-0 bg-slate-200 rounded-full" />
          <div
            className="absolute inset-y-2 left-0 bg-indigo-500 rounded-full"
            style={{ width: `${duration ? (currentTime / duration) * 100 : 0}%` }}
          />
          {timed.map((a) => {
            const ts = a.timestamp_seconds ?? 0;
            const pct = duration ? (ts / duration) * 100 : 0;
            const isHi = highlightId === a.id;
            return (
              <div
                key={a.id}
                className="absolute top-0 -translate-x-1/2"
                style={{ left: `${pct}%` }}
                title={`${formatTime(ts)} - ${a.comment.slice(0, 60)}${a.comment.length > 60 ? "…" : ""}`}
                onClick={(e) => { e.stopPropagation(); seek(ts); }}
                data-testid={`marker-${a.id}`}
              >
                <div className={cn(
                  "h-6 w-[3px] bg-amber-500 rounded shadow",
                  isHi && "bg-indigo-600 scale-y-110",
                  a.status === "resolved" && "bg-emerald-500",
                  a.status === "wont_fix" && "bg-slate-400",
                )} />
              </div>
            );
          })}
        </div>

        {canPlacePin && (
          <Button size="sm" variant="outline" onClick={() => setPlacingPin(true)} data-testid="button-annotate-at">
            <MessageSquarePlus className="h-3.5 w-3.5 mr-1.5" />
            Annotate at {formatTime(currentTime)}
          </Button>
        )}
        {placingPin && (
          <Button size="sm" variant="ghost" onClick={() => setPlacingPin(false)} data-testid="button-cancel-placing">
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
