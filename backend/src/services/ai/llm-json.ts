// ---------------------------------------------------------------------------
// Defensive JSON extraction for the pre-review agents' model calls.
//
// Same contract the existing AI services already follow (see
// aiLocalization.tryParseJsonObject): a model can and does wrap JSON in prose
// or markdown fences despite being told not to. The difference here is that a
// pre-review run must NEVER crash a reviewer's page — a document with an
// unparseable response gets an empty finding list and a logged warning, not a
// 500. One stricter retry is attempted first, because in practice that fixes
// almost every case and costs one short call.
// ---------------------------------------------------------------------------

import { completeText, AI_MODEL } from "../aiClient.js";
import { logger } from "../../lib/logger.js";

/** Strip ```json fences and any prose around the outermost JSON value. */
export function stripFences(text: string): string {
  let t = text.trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) t = fence[1]!.trim();
  return t;
}

export function tryParseJsonArray(text: string): Record<string, unknown>[] | null {
  const stripped = stripFences(text);
  const candidates = [stripped];
  const match = stripped.match(/\[[\s\S]*\]/);
  if (match) candidates.push(match[0]);
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v),
        );
      }
    } catch { /* try the next candidate */ }
  }
  return null;
}

export function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const stripped = stripFences(text);
  const candidates = [stripped];
  const match = stripped.match(/\{[\s\S]*\}/);
  if (match) candidates.push(match[0]);
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* try the next candidate */ }
  }
  return null;
}

const RETRY_SUFFIX =
  "\n\nYour previous reply could not be parsed. Reply with ONLY the raw JSON value — " +
  "no prose, no explanation, no markdown code fences, nothing before the opening bracket " +
  "or after the closing one.";

export interface LlmCallResult<T> {
  value: T;
  raw: string;
  model: string;
  /** How many model calls were actually made (1, or 2 when the retry fired). */
  attempts: number;
  parsed: boolean;
}

/**
 * Call the shared aiClient and parse the reply with `parse`. Retries once with
 * a stricter instruction, then gives up and returns `fallback`.
 *
 * Throws only what aiClient throws (AiUnavailableError when there is no API
 * key, or a transport error) — parse failure is a returned state, not an
 * exception, so a caller can still write a completed run with zero findings.
 */
export async function completeJson<T>(opts: {
  system: string;
  prompt: string;
  maxTokens?: number;
  parse: (text: string) => T | null;
  fallback: T;
  label: string;
}): Promise<LlmCallResult<T>> {
  const raw = await completeText({ system: opts.system, prompt: opts.prompt, maxTokens: opts.maxTokens ?? 4096 });
  const first = opts.parse(raw);
  if (first !== null) {
    return { value: first, raw, model: AI_MODEL, attempts: 1, parsed: true };
  }

  logger.warn({ label: opts.label, preview: raw.slice(0, 200) }, "ai precheck: unparseable model reply, retrying strictly");
  const retryRaw = await completeText({
    system: opts.system + RETRY_SUFFIX,
    prompt: opts.prompt,
    maxTokens: opts.maxTokens ?? 4096,
  });
  const second = opts.parse(retryRaw);
  if (second !== null) {
    return { value: second, raw: retryRaw, model: AI_MODEL, attempts: 2, parsed: true };
  }

  logger.error(
    { label: opts.label, preview: retryRaw.slice(0, 200) },
    "ai precheck: model reply still unparseable after a strict retry — returning empty result",
  );
  return { value: opts.fallback, raw: retryRaw, model: AI_MODEL, attempts: 2, parsed: false };
}

/** Coerce an unknown field to a trimmed string, or null. */
export function asString(v: unknown, max = 4000): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

/** Coerce an unknown field to an integer within [min, max], or null. */
export function asScore(v: unknown, min = 0, max = 100): number | null {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** Coerce an unknown field to one of the allowed severities. */
export function asSeverity(v: unknown, fallback: "error" | "warning" | "info" = "warning"): "error" | "warning" | "info" {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "error" || s === "warning" || s === "info") return s;
  // Models reach for these synonyms often enough to be worth mapping rather
  // than silently downgrading everything to the fallback.
  if (s === "critical" || s === "high" || s === "must") return "error";
  if (s === "medium" || s === "moderate" || s === "should") return "warning";
  if (s === "low" || s === "minor" || s === "advisory") return "info";
  return fallback;
}

/** Coerce an unknown field to a list of trimmed strings. */
export function asStringArray(v: unknown, maxItems = 25, maxLen = 1000): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const s = typeof item === "string" ? item.trim() : typeof item === "object" && item !== null
      ? String((item as Record<string, unknown>).text ?? (item as Record<string, unknown>).value ?? "").trim()
      : "";
    if (s) out.push(s.slice(0, maxLen));
    if (out.length >= maxItems) break;
  }
  return out;
}
