/**
 * Publishing channels — the configuration half of the Publishing module.
 *
 * A channel is WHERE approved material can go: a CLM package on a tablet, an
 * approved email, a social post, a print run. Migration 091 seeds twelve of
 * them per tenant; this module is the CRUD around that table.
 *
 * WHY THESE ARE ROWS AND NOT AN ENUM IN CODE
 * ------------------------------------------
 * Three things about a channel are genuinely per-tenant and change without a
 * deploy: whether it is used at all (`is_active`), what a tenant calls it
 * internally (`channel_name`), and its endpoint/credentials (`config`). An enum
 * would make every one of those a code change. The `channel_type` — the shape
 * of the thing, which decides the conversion and recall behaviour — IS a closed
 * set in code (CHANNEL_TYPES below), because publish-engine.ts and
 * recall-engine.ts switch on it and a tenant inventing a thirteenth type would
 * produce a channel nothing knows how to publish to.
 *
 * DELETE IS A SOFT DELETE, always. A channel id is referenced by every
 * publication_records row that ever went out through it, and the publication
 * log is the answer to "what was in market". Hard-deleting a channel would
 * either orphan that history or cascade it away; neither is acceptable for a
 * regulated distribution record. `DELETE /:id` therefore sets is_active=false,
 * which is also what the UI's toggle does — the endpoint exists because the
 * spec asks for it, and it is honest about being the same operation.
 */

import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { PG_MIGRATIONS_DIR } from "../../lib/appPaths.js";
import { crmFunctionsForTenant, getCrmOAuthSettings } from "../crmOAuth.js";

/**
 * The closed set of channel SHAPES. publish-engine.ts and recall-engine.ts
 * both switch on this, so a value outside it is a channel that can be created
 * but never published to — which is why creation rejects one.
 */
export const CHANNEL_TYPES = [
  "clm", "email", "website", "social", "print",
  "portal", "lms", "crm", "messaging", "file_share",
] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/**
 * The closed set of OUTPUT FORMATS publish-engine.ts can actually produce.
 * NULL means "publish the approved asset as-is", which is a real and common
 * answer (brand portal, file share) rather than a missing one.
 */
export const OUTPUT_FORMATS = ["pdf", "jpeg", "html", "html_zip", "scorm_zip"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface PublishingChannelRow {
  id: number;
  tenant_id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  description: string | null;
  config: Record<string, unknown>;
  is_active: boolean;
  requires_format_conversion: boolean;
  output_format: string | null;
  max_file_size_mb: number | null;
  supported_content_types: string[];
  icon: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export const CHANNEL_COLS = `
  id, tenant_id, channel_code, channel_name, channel_type, description,
  config, is_active, requires_format_conversion, output_format,
  max_file_size_mb, supported_content_types, icon, sort_order,
  created_at, updated_at`;

export type ChannelErrorCode =
  | "channel_not_found"
  | "code_required"
  | "name_required"
  | "duplicate_code"
  | "invalid_channel_type"
  | "invalid_output_format";

export class ChannelError extends Error {
  constructor(
    public readonly code: ChannelErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "ChannelError";
  }
}

/**
 * jsonb columns come back from `pg` already parsed, but the same rows are also
 * constructed in tests and by the seed path as strings. Normalising here means
 * every caller can treat `supported_content_types` as an array without each one
 * re-deciding what to do with a string.
 */
function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch { return []; }
  }
  return [];
}

function asObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* fall through */ }
  }
  return {};
}

export function normaliseChannel(row: Record<string, unknown>): PublishingChannelRow {
  return {
    ...(row as unknown as PublishingChannelRow),
    config: asObject(row.config),
    supported_content_types: asArray(row.supported_content_types),
    is_active: row.is_active === true || row.is_active === 1 || row.is_active === "t",
    requires_format_conversion:
      row.requires_format_conversion === true
      || row.requires_format_conversion === 1
      || row.requires_format_conversion === "t",
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listChannels(
  tdb: TenantDb,
  opts: { activeOnly?: boolean } = {},
): Promise<PublishingChannelRow[]> {
  const rows = await tdb.all<Record<string, unknown>>(
    `SELECT ${CHANNEL_COLS} FROM publishing_channels
      ${opts.activeOnly ? "WHERE is_active = true" : ""}
      ORDER BY sort_order, id`,
  );
  return rows.map(normaliseChannel);
}

/**
 * The channels as a tenant may see them: the CRM ones only with CRM Distribution on, rep-sent Approved Email only
 * with Approved Email on (migration 199). The Head Office mass email channel ("email") is always there; a tenant
 * still on its old default label "Approved Email" sees plain "Email" without the Approved Email function.
 */
export async function listVisibleChannels(
  tdb: TenantDb,
  opts: { activeOnly?: boolean } = {},
): Promise<PublishingChannelRow[]> {
  const crm = crmFunctionsForTenant(await getCrmOAuthSettings(tdb));
  return (await listChannels(tdb, opts))
    .filter((c) => crm.distribution || !["clm", "crm"].includes(c.channel_code))
    .filter((c) => crm.email_template || c.channel_code !== "approved_email")
    .map((c) => (!crm.email_template && c.channel_name === "Approved Email" ? { ...c, channel_name: "Email" } : c));
}

export async function getChannel(
  tdb: TenantDb,
  id: number,
): Promise<PublishingChannelRow | null> {
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${CHANNEL_COLS} FROM publishing_channels WHERE id = ?`, [id],
  );
  return row ? normaliseChannel(row) : null;
}

export async function getChannelByCode(
  tdb: TenantDb,
  code: string,
): Promise<PublishingChannelRow | null> {
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${CHANNEL_COLS} FROM publishing_channels WHERE channel_code = ?`, [code],
  );
  return row ? normaliseChannel(row) : null;
}

/**
 * Does this channel accept this content type?
 *
 * An EMPTY supported_content_types means "no restriction", not "nothing is
 * supported". That is how the brand portal and file share are seeded — they
 * take whatever is approved — and reading it the other way would make those
 * two channels permanently unusable.
 */
export function channelSupportsContentType(
  channel: Pick<PublishingChannelRow, "supported_content_types">,
  contentTypeCode: string | null,
): boolean {
  if (channel.supported_content_types.length === 0) return true;
  if (!contentTypeCode) return false;
  return channel.supported_content_types.includes(contentTypeCode);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface ChannelInput {
  channel_code?: unknown;
  channel_name?: unknown;
  channel_type?: unknown;
  description?: unknown;
  config?: unknown;
  is_active?: unknown;
  requires_format_conversion?: unknown;
  output_format?: unknown;
  max_file_size_mb?: unknown;
  supported_content_types?: unknown;
  icon?: unknown;
  sort_order?: unknown;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function int(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return fallback;
}

function validateType(v: unknown): ChannelType {
  const s = str(v);
  if (!s || !(CHANNEL_TYPES as readonly string[]).includes(s)) {
    throw new ChannelError(
      "invalid_channel_type",
      `channel_type must be one of: ${CHANNEL_TYPES.join(", ")}.`,
      { allowed: CHANNEL_TYPES },
    );
  }
  return s as ChannelType;
}

function validateFormat(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = str(v);
  if (!s || !(OUTPUT_FORMATS as readonly string[]).includes(s)) {
    throw new ChannelError(
      "invalid_output_format",
      `output_format must be null or one of: ${OUTPUT_FORMATS.join(", ")}.`,
      { allowed: OUTPUT_FORMATS },
    );
  }
  return s;
}

export async function createChannel(
  tdb: TenantDb,
  input: ChannelInput,
): Promise<PublishingChannelRow> {
  const code = str(input.channel_code);
  if (!code) throw new ChannelError("code_required", "channel_code is required.");
  const name = str(input.channel_name);
  if (!name) throw new ChannelError("name_required", "channel_name is required.");
  const type = validateType(input.channel_type);
  const format = validateFormat(input.output_format);

  if (await getChannelByCode(tdb, code)) {
    throw new ChannelError("duplicate_code", `A channel with code '${code}' already exists.`);
  }

  const row = await tdb.get<Record<string, unknown>>(
    `INSERT INTO publishing_channels
       (channel_code, channel_name, channel_type, description, config,
        is_active, requires_format_conversion, output_format, max_file_size_mb,
        supported_content_types, icon, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${CHANNEL_COLS}`,
    [
      code, name, type, str(input.description),
      JSON.stringify(asObject(input.config)),
      bool(input.is_active, true),
      bool(input.requires_format_conversion, false),
      format,
      int(input.max_file_size_mb),
      JSON.stringify(asArray(input.supported_content_types)),
      str(input.icon),
      int(input.sort_order) ?? 0,
    ],
  );
  return normaliseChannel(row!);
}

/**
 * Patch semantics: only keys PRESENT in the body are touched. `channel_code` is
 * deliberately not patchable — it is the stable identifier the seed, the
 * publish engine's per-type behaviour and any external integration key off, and
 * renaming it would silently repoint them. `channel_name` is the field a tenant
 * actually wants to change.
 */
export async function updateChannel(
  tdb: TenantDb,
  id: number,
  input: ChannelInput,
): Promise<PublishingChannelRow> {
  const existing = await getChannel(tdb, id);
  if (!existing) throw new ChannelError("channel_not_found");

  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, value: unknown): void => {
    sets.push(`${col} = ?`);
    params.push(value);
  };

  if ("channel_name" in input) {
    const name = str(input.channel_name);
    if (!name) throw new ChannelError("name_required", "channel_name cannot be blank.");
    push("channel_name", name);
  }
  if ("channel_type" in input) push("channel_type", validateType(input.channel_type));
  if ("description" in input) push("description", str(input.description));
  if ("config" in input) {
    sets.push("config = ?");
    params.push(JSON.stringify(asObject(input.config)));
  }
  if ("is_active" in input) push("is_active", bool(input.is_active, existing.is_active));
  if ("requires_format_conversion" in input) {
    push("requires_format_conversion",
      bool(input.requires_format_conversion, existing.requires_format_conversion));
  }
  if ("output_format" in input) push("output_format", validateFormat(input.output_format));
  if ("max_file_size_mb" in input) push("max_file_size_mb", int(input.max_file_size_mb));
  if ("supported_content_types" in input) {
    sets.push("supported_content_types = ?");
    params.push(JSON.stringify(asArray(input.supported_content_types)));
  }
  if ("icon" in input) push("icon", str(input.icon));
  if ("sort_order" in input) push("sort_order", int(input.sort_order) ?? existing.sort_order);

  if (sets.length === 0) return existing;
  sets.push("updated_at = NOW()");
  params.push(id);

  const row = await tdb.get<Record<string, unknown>>(
    `UPDATE publishing_channels SET ${sets.join(", ")} WHERE id = ? RETURNING ${CHANNEL_COLS}`,
    params,
  );
  return normaliseChannel(row!);
}

// ---------------------------------------------------------------------------
// Baseline seed backfill
// ---------------------------------------------------------------------------

/**
 * Give tenants created AFTER migration 091 ran the same twelve channels.
 *
 * Migration 091 seeds by CROSS JOIN over the tenants that existed at migration
 * time, so a tenant onboarded later would otherwise start with NO channels —
 * and a publishing module with no channels is not a degraded feature, it is an
 * absent one: every publish attempt would fail with "channel not found" and the
 * admin page would be empty with nothing explaining why.
 *
 * Called at boot from index.ts, the same pattern ensureRenditionProfiles(),
 * ensureRiskScoreConfig(), ensureBaselineRegulatoryRules() and
 * ensureBaselineTerminologyRules() already use, and likewise implemented by
 * re-running the migration file — whose seed is ON CONFLICT DO NOTHING and
 * therefore idempotent, so an admin's own edits to a seeded channel are never
 * clobbered and a disabled channel is never silently re-enabled.
 */
export async function ensurePublishingChannels(db: Db): Promise<void> {
  const fs = await import("node:fs");
  const path = await import("node:path");

  // PG_MIGRATIONS_DIR is right both under tsx and from the bundle (L3): the
  // old relative guesses missed backend/pg-migrations from dist/index.mjs.
  const file = path.join(PG_MIGRATIONS_DIR, "091_publishing_channels.sql");
  if (!fs.existsSync(file)) {
    logger.warn({ file }, "publishing: migration 091 not found; skipping channel seed backfill");
    return;
  }
  try {
    await db.exec(fs.readFileSync(file, "utf8"));
  } catch (e) {
    logger.error({ err: (e as Error).message }, "publishing: channel seed backfill failed");
  }
  // Migration 199: Approved Email (rep-sent via CRM) apart from Head Office mass email. Idempotent, like 091: a new
  // tenant gets the channel and the mass-email label; a channel an admin renamed is left alone.
  const split = path.join(PG_MIGRATIONS_DIR, "199_approved_email_vs_mass_email_channels.sql");
  if (fs.existsSync(split)) {
    try {
      await db.exec(fs.readFileSync(split, "utf8"));
    } catch (e) {
      logger.error({ err: (e as Error).message }, "publishing: approved email channel backfill failed");
    }
  }
}

/** Soft delete — see the module header for why a hard delete is not offered. */
export async function deactivateChannel(
  tdb: TenantDb,
  id: number,
): Promise<PublishingChannelRow> {
  const existing = await getChannel(tdb, id);
  if (!existing) throw new ChannelError("channel_not_found");
  const row = await tdb.get<Record<string, unknown>>(
    `UPDATE publishing_channels SET is_active = false, updated_at = NOW()
      WHERE id = ? RETURNING ${CHANNEL_COLS}`,
    [id],
  );
  return normaliseChannel(row!);
}
