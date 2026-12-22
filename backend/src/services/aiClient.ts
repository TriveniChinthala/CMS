// Shared Anthropic client for every AI-assisted feature (content generation,
// compliance scoring, localization, repurposing — Phases 2-3, 6-7).
//
// Graceful degradation is load-bearing here, not a nicety: config.anthropicApiKey
// is optional (see config/env.ts), so every caller MUST check isAiAvailable()
// (or handle a thrown AiUnavailableError) and return a clear "AI unavailable"
// response — never let a missing key surface as a 500.
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { requestTenantId } from "./audit.js";
import { decryptAnthropicApiKey, getTenantAnthropicSettings } from "./tenantAnthropic.js";

export class AiUnavailableError extends Error {
  constructor(message = "ANTHROPIC_API_KEY is not configured — AI features are unavailable.") {
    super(message);
  }
}

/** The client-safe text for a provider failure (quota, 429, 5xx, bad key,
 *  network). The provider's own message and request id stay in the server log. */
export const AI_PROVIDER_UNAVAILABLE_MESSAGE =
  "The AI service is temporarily unavailable. Please try again later.";

let fallbackClient: Anthropic | null | undefined;
const tenantClients = new Map<number, { fingerprint: string; client: Anthropic; model: string }>();
type TenantSettings = NonNullable<Awaited<ReturnType<typeof getTenantAnthropicSettings>>>;

/**
 * Models that Anthropic has removed from the Claude API. Keep this mapping so
 * an old deployment environment variable or a saved tenant configuration does
 * not take every AI feature offline after a provider retirement.
 */
const RETIRED_MODEL_REPLACEMENTS: Record<string, string> = {
  "claude-sonnet-4-5-20250929": "claude-sonnet-5-5",
  "claude-sonnet-4-5": "claude-sonnet-5-5",
};

function supportedModel(model: string): string {
  const replacement = RETIRED_MODEL_REPLACEMENTS[model];
  if (replacement) {
    logger.warn({ configuredModel: model, replacement }, "retired Anthropic model replaced automatically");
    return replacement;
  }
  return model;
}

async function getClient(): Promise<{ client: Anthropic; model: string } | null> {
  const tenantId = requestTenantId();
  if (tenantId) {
    const row = await getTenantAnthropicSettings(tenantId);
    // A tenant row is authoritative: disabling it must not silently consume the
    // platform fallback key. No row retains the development/migration fallback.
    if (row) return tenantClient(tenantId, row);
  }
  if (fallbackClient === undefined) fallbackClient = config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey }) : null;
  return fallbackClient ? { client: fallbackClient, model: AI_MODEL } : null;
}

function tenantClient(tenantId: number, row: TenantSettings) {
  if (row.tenant_id !== tenantId || row.enabled !== 1 || !row.api_key_enc) return null;
  const fingerprint = `${row.updated_at ?? ""}:${row.api_key_enc}`;
  const cached = tenantClients.get(tenantId);
  if (cached?.fingerprint === fingerprint) return cached;
  const value = {
    fingerprint,
    client: new Anthropic({ apiKey: decryptAnthropicApiKey(row.api_key_enc) }),
    model: effectiveTenantAnthropicModel(row.model),
  };
  tenantClients.set(tenantId, value);
  return value;
}

/** CMS-internal resolver for a service job whose tenant has already been authenticated. */
export async function requireTenantAnthropicClient(tenantId: number): Promise<Anthropic> {
  const row = await getTenantAnthropicSettings(tenantId);
  const resolved = row && tenantClient(tenantId, row);
  if (!resolved) throw new AiUnavailableError("An enabled tenant Anthropic integration is required.");
  return resolved.client;
}

export function isAiAvailable(): boolean {
  // Tenant configuration is resolved asynchronously at completion time. A
  // tenant request is therefore allowed through to return the proper 503 if
  // its integration is disabled or incomplete.
  return Boolean(config.anthropicApiKey) || requestTenantId() !== null;
}

export async function isAiAvailableForTenant(tenantId: number): Promise<boolean> {
  const row = await getTenantAnthropicSettings(tenantId);
  return row ? row.enabled === 1 && Boolean(row.api_key_enc) : Boolean(config.anthropicApiKey);
}

/**
 * F15 — the model every AI surface here uses.
 *
 * AI_MODEL makes the platform model overridable for controlled operator
 * rollouts. The default is Anthropic's current replacement for the retired
 * Claude Sonnet 4.5 model.
 */
export const AI_MODEL: string = supportedModel(process.env.AI_MODEL || "claude-sonnet-5-5");

export function effectiveTenantAnthropicModel(model: string | null): string {
  return model ? supportedModel(model) : AI_MODEL;
}

/**
 * Token usage and timing for one completion, for the AI audit trail (F13/F15).
 *
 * NOTE ON TEMPERATURE: no call site in this codebase passes one, so the SDK's
 * own default applies and this system has no configured value to report. The
 * audit row therefore records NULL rather than a plausible-looking number — a
 * fabricated parameter in an audit trail is worse than an absent one.
 */
export interface CompletionUsage {
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  responseTimeMs: number;
  stopReason: string | null;
}

export type VisionMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** Media types the vision API accepts. Anything else must be converted first. */
export function visionMediaTypeFor(mimeType: string): VisionMediaType | null {
  switch (mimeType) {
    case "image/jpeg":
    case "image/png":
    case "image/gif":
    case "image/webp":
      return mimeType;
    default:
      return null;
  }
}

// Single-turn image + text completion, same graceful-degradation contract as
// completeText. Used by the DAM auto-tagger.
export async function completeVision(opts: {
  system?: string;
  prompt: string;
  image: Buffer;
  mediaType: VisionMediaType;
  maxTokens?: number;
}): Promise<string> {
  const configured = await getClient();
  if (!configured) throw new AiUnavailableError();
  try {
    const response = await configured.client.messages.create({
      model: configured.model,
      max_tokens: opts.maxTokens ?? 1024,
      ...(opts.system ? { system: opts.system } : {}),
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: opts.mediaType,
                data: opts.image.toString("base64"),
              },
            },
            { type: "text", text: opts.prompt },
          ],
        },
      ],
    });
    return response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
  } catch (err) {
    logger.error({ err }, "anthropic vision completion failed");
    throw err;
  }
}

// Single-turn text completion. Returns the concatenated text blocks of the
// reply. Throws AiUnavailableError (never a raw SDK error) when unconfigured.
export async function completeText(opts: {
  system: string;
  prompt: string;
  maxTokens?: number;
}): Promise<string> {
  return (await completeTextWithUsage(opts)).text;
}

/**
 * Same call as completeText, returning the usage the audit trail records.
 *
 * completeText stays as the thin wrapper so the dozen existing call sites that
 * only want the string are untouched; surfaces that write an ai_audit_trail row
 * use this one.
 */
export async function completeTextWithUsage(opts: {
  system: string;
  prompt: string;
  maxTokens?: number;
}): Promise<CompletionUsage> {
  const configured = await getClient();
  if (!configured) throw new AiUnavailableError();
  const startedAt = Date.now();
  try {
    const response = await configured.client.messages.create({
      model: configured.model,
      max_tokens: opts.maxTokens ?? 1024,
      system: opts.system,
      messages: [{ role: "user", content: opts.prompt }],
    });
    return {
      text: response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim(),
      model: response.model ?? configured.model,
      inputTokens: response.usage?.input_tokens ?? null,
      outputTokens: response.usage?.output_tokens ?? null,
      responseTimeMs: Date.now() - startedAt,
      stopReason: response.stop_reason ?? null,
    };
  } catch (err) {
    logger.error({ err }, "anthropic completion failed");
    throw err;
  }
}
