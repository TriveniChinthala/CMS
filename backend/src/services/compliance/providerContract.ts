/**
 * Provider Status Contract and Feature Availability Detection.
 *
 * Defines the standard four-state contract returned by all 12 CMS providers:
 *   - configured: data exists and meets requirements
 *   - partially_configured: fallback used (e.g. tenant default, partial sections)
 *   - not_configured: table exists but 0 records match the query
 *   - feature_unavailable: table does not exist on the deployed branch
 *
 * Detects missing tables safely via information_schema so code can run
 * across both `dev` and older deployment branches (e.g. `get_from_main`)
 * without crashing with relation errors (42P01).
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";

export type ProviderStatus =
  | "configured"
  | "partially_configured"
  | "not_configured"
  | "feature_unavailable";

export const KNOWN_PROVIDERS = [
  "document_metadata",
  "pi_document",
  "claims_library",
  "brand_design_guidelines",
  "brand_voice_guidelines",
  "terminology_rules",
  "regulatory_rules",
  "briefs_and_campaigns",
  "hcp_personas",
  "asset_rights_and_metadata",
  "publishing_channels",
  "document_lifecycle_and_re_review",
] as const;

export type ProviderName = (typeof KNOWN_PROVIDERS)[number];

export interface ProviderStatusReport {
  status: ProviderStatus;
  reason?: string;
  missing_tables?: string[];
}

export interface ProviderResult<T> {
  status: ProviderStatus;
  data: T | null;
  reason?: string;
  missing_tables?: string[];
}

export function makeConfiguredResult<T>(data: T, reason?: string): ProviderResult<T> {
  return { status: "configured", data, reason };
}

export function makePartiallyConfiguredResult<T>(data: T, reason: string): ProviderResult<T> {
  return { status: "partially_configured", data, reason };
}

export function makeNotConfiguredResult<T>(reason: string): ProviderResult<T> {
  return { status: "not_configured", data: null, reason };
}

export function makeFeatureUnavailableResult<T>(
  missingTables: string[],
  featureName: string,
): ProviderResult<T> {
  const reason = `Feature '${featureName}' is unavailable: table(s) ${missingTables.join(", ")} do not exist on deployed branch`;
  return {
    status: "feature_unavailable",
    data: null,
    reason,
    missing_tables: missingTables,
  };
}

/**
 * Checks whether one or more tables exist in PostgreSQL public schema.
 * Returns { available: boolean, missingTables: string[] }.
 * Never throws — catches DB errors and safely reports unavailable.
 */
export async function checkTablesExist(
  tdb: TenantDb,
  tables: string[] | string,
): Promise<{ available: boolean; missingTables: string[] }> {
  const tableList = Array.isArray(tables) ? tables : [tables];
  if (tableList.length === 0) return { available: true, missingTables: [] };

  try {
    // TenantDb normalizes ? placeholders into $1, $2... for PostgreSQL.
    // Query information_schema.tables to check public tables safely.
    const placeholders = tableList.map(() => "?").join(", ");
    const rows = await tdb.all<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (${placeholders})`,
      tableList,
    );

    const foundSet = new Set(rows.map((r) => r.table_name.toLowerCase()));
    const missing = tableList.filter((t) => !foundSet.has(t.toLowerCase()));

    return {
      available: missing.length === 0,
      missingTables: missing,
    };
  } catch (err) {
    logger.warn({ err, tables: tableList }, "Failed to query information_schema for table existence");
    return {
      available: false,
      missingTables: tableList,
    };
  }
}

