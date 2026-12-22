/**
 * HTTP Range header parsing for byte-serving (RFC 7233 single-range form).
 *
 * Extracted so the DAM rendition streaming endpoint and any future byte-serving
 * route share one implementation instead of each growing its own. NOTE:
 * routes/assets.ts::handleAssetFile still carries an older inline copy of this
 * logic for the ORIGINAL asset file and should be folded into this helper; it
 * was left alone here only because that file currently carries unrelated
 * uncommitted work. The two agree on the suffix-range clamp and the bounds
 * checks; they differ deliberately on unrecognised header forms, where the
 * inline copy answers 416 and this one ignores the header (see below).
 */

export type ParsedRange =
  /** No usable Range header — serve the whole entity with 200. */
  | { kind: "none" }
  /** A well-formed byte range we cannot satisfy — answer 416 with
   *  `Content-Range: bytes *‍/size`. */
  | { kind: "unsatisfiable" }
  /** Serve `[start, end]` inclusive with 206. */
  | { kind: "partial"; start: number; end: number; length: number };

export function parseRangeHeader(
  header: string | string[] | undefined,
  totalSize: number,
): ParsedRange {
  if (header == null) return { kind: "none" };
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return { kind: "none" };

  // RFC 7233 §3.1: a Range header in a unit the server doesn't understand, or a
  // form it can't handle (a multi-range request, say), is IGNORED — the server
  // answers 200 with the whole entity. Only a well-formed single byte range that
  // falls outside the entity earns a 416. Answering 416 to a probe a player
  // sends speculatively can stall playback outright, so the lenient reading is
  // also the safer one. `bytes=-` lands here too: it matches the shape but names
  // neither bound, and both captures would parse to NaN.
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw.trim());
  if (!m) return { kind: "none" };
  if (m[1] === "" && m[2] === "") return { kind: "none" };
  // A zero-length entity can satisfy no range at all.
  if (totalSize <= 0) return { kind: "unsatisfiable" };

  let start = m[1] === "" ? NaN : parseInt(m[1], 10);
  let end = m[2] === "" ? NaN : parseInt(m[2], 10);

  if (Number.isNaN(start) && !Number.isNaN(end)) {
    // Suffix form `bytes=-N` — the last N bytes, capped at the entity size.
    const suffix = Math.min(end, totalSize);
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (!Number.isNaN(start) && Number.isNaN(end)) {
    end = totalSize - 1;
  } else if (!Number.isNaN(start) && !Number.isNaN(end)) {
    // An end past the entity is clamped rather than rejected (RFC 7233 §2.1).
    end = Math.min(end, totalSize - 1);
  }

  if (
    !Number.isFinite(start) || !Number.isFinite(end) ||
    start > end || start < 0 || end >= totalSize
  ) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "partial", start, end, length: end - start + 1 };
}
