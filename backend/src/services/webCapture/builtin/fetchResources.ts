/**
 * Builtin capture engine: fetch files the MHTML snapshot lacks (video/audio, a 3D scene's run-time files) through
 * Chrome's own network stack, so every request still goes through the egress proxy. One at a time, as data: URIs.
 */
import { MAX_RESOURCE_MB, type SaverContext } from "../chromeCapture.js";
import type { LoadedPage } from "./loadPage.js";

export const MAX_RUNTIME_TOTAL_MB = 150;
/** Default total for one fetchResources call (page media). As base64 more would pass MAX_SAVED_CHARS and be refused anyway. */
export const MAX_MEDIA_TOTAL_MB = 100;
/** One file gets this long (request and reading). loadNetworkResource only answers once Chrome has the whole body. */
const RESOURCE_FETCH_TIMEOUT_MS = 30_000;
/** No new file is started once one fetchResources call has run this long. */
const FETCH_PHASE_MAX_MS = 60_000;
/** Bytes asked of IO.read per call; the cap is checked after each. */
const CHUNK_BYTES = 512 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac", aac: "audio/aac",
  glb: "model/gltf-binary", gltf: "model/gltf+json", wasm: "application/wasm", bin: "application/octet-stream", hdr: "application/octet-stream",
};

function mimeOf(url: URL, headers: Record<string, string> | undefined): string {
  const ext = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? "";
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const header = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1];
  // The server picks this value: a plain media type only, and nothing a viewer would run or parse as a document.
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  const scriptable = /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/xml|application\/xml)$|\+xml$|\/(x-)?(java|ecma)script$/;
  return /^[a-z0-9][\w.+-]*\/[\w.+-]+$/.test(type) && !scriptable.test(type) ? type : "application/octet-stream";
}

/** The file's bytes, or null when it does not load (not HTTP 2xx, network error, blocked) or passes `limit` bytes (stream closed at once). */
async function fetchOne(ctx: SaverContext, page: LoadedPage, url: URL, limit: number, state: { abandoned: boolean }): Promise<{ bytes: Buffer; mime: string } | null> {
  const { browser, signal } = ctx;
  const { resource } = await browser.send<{ resource: { success: boolean; httpStatusCode?: number; stream?: string; headers?: Record<string, string> } }>(
    "Network.loadNetworkResource",
    { frameId: page.frameId, url: url.href, options: { disableCache: false, includeCredentials: false } },
    page.sessionId,
  );
  const handle = resource.stream;
  if (!handle) return null;
  try {
    if (state.abandoned || !resource.success || !((resource.httpStatusCode ?? 0) >= 200 && (resource.httpStatusCode ?? 0) < 300)) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      if (state.abandoned) return null; // timed out meanwhile: stop reading, close the stream
      const r = await browser.send<{ data: string; base64Encoded?: boolean; eof: boolean }>("IO.read", { handle, size: CHUNK_BYTES }, page.sessionId);
      const chunk = Buffer.from(r.data, r.base64Encoded ? "base64" : "utf8");
      if ((size += chunk.length) > limit) return null;
      chunks.push(chunk);
      if (r.eof) return { bytes: Buffer.concat(chunks), mime: mimeOf(url, resource.headers) };
    }
  } finally {
    await browser.send("IO.close", { handle }, page.sessionId).catch(() => undefined);
  }
}

const TIMED_OUT = Symbol("timed out");

/** p's result, TIMED_OUT after `ms`, or its rejection / the abort. p keeps running if it times out; its late result or failure is dropped. */
function raceTimeout<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), ms);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    // then(resolve, reject) also handles p's rejection, so a late one is never unhandled.
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/**
 * url -> data: URI for each file that loads with HTTP 2xx and is at most maxBytes, stopping once maxTotalBytes
 * (default MAX_MEDIA_TOTAL_MB) is used up; the rest are absent. Used for page media and 3D run-time files.
 * A failed or timed-out file is absent, never an error; only an abort of ctx.signal throws.
 */
export async function fetchResources(
  ctx: SaverContext,
  page: LoadedPage,
  urls: string[],
  limits: { maxBytes?: number; maxTotalBytes?: number; perFileTimeoutMs?: number; totalTimeMs?: number } = {},
): Promise<Map<string, string>> {
  const maxBytes = limits.maxBytes ?? MAX_RESOURCE_MB * 1024 * 1024;
  const maxTotal = limits.maxTotalBytes ?? MAX_MEDIA_TOTAL_MB * 1024 * 1024;
  const out = new Map<string, string>();
  const perFileMs = limits.perFileTimeoutMs ?? RESOURCE_FETCH_TIMEOUT_MS;
  const totalMs = limits.totalTimeMs ?? FETCH_PHASE_MAX_MS;
  const started = Date.now();
  let used = 0;
  for (const raw of urls) {
    ctx.signal.throwIfAborted();
    if (used >= maxTotal || Date.now() - started >= totalMs) break;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    let file: Awaited<ReturnType<typeof fetchOne>> = null;
    try {
      const state = { abandoned: false };
      const r = await raceTimeout(fetchOne(ctx, page, url, Math.min(maxBytes, maxTotal - used), state), perFileMs, ctx.signal);
      if (r === TIMED_OUT) state.abandoned = true;
      else file = r;
    } catch {
      ctx.signal.throwIfAborted(); // an abort propagates; one bad file does not
    }
    if (!file) continue;
    used += file.bytes.length;
    out.set(url.href, `data:${file.mime};base64,${file.bytes.toString("base64")}`);
  }
  return out;
}
