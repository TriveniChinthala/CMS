// Step 16: tenant branding helpers — read/update tenants table branding
// columns, and resolve the on-disk logo file path. `tenants` is a platform
// table (NOT in TENANT_SCOPED_TABLES), so we operate on the raw db handle.

import path from "node:path";
import type { Db } from "../db/pg/index";
import { UPLOADS_ROOT } from "../lib/appPaths";

export const BRANDING_UPLOAD_DIR = path.join(UPLOADS_ROOT, "tenant-branding");

export interface TenantBrandingRow {
  id: number;
  name: string;
  slug: string;
  logo_path: string | null;
  logo_display_name: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  tagline: string | null;
}

export const DEFAULT_PRIMARY = "#030460";

export async function getTenantBranding(
  db: Db,
  tenantId: number,
): Promise<TenantBrandingRow | null> {
  const row = (await db.get(
    `SELECT id, name, slug,
            logo_path, logo_display_name,
            primary_color, secondary_color, tagline
       FROM tenants
      WHERE id = ?`,
    [tenantId],
  )) as TenantBrandingRow | undefined;
  return row ?? null;
}

export interface BrandingUpdate {
  logo_path?: string | null;
  logo_display_name?: string | null;
  primary_color?: string | null;
  secondary_color?: string | null;
  tagline?: string | null;
}

export async function updateTenantBranding(
  db: Db,
  tenantId: number,
  patch: BrandingUpdate,
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    params.push(v);
  }
  if (sets.length === 0) return;
  params.push(tenantId);
  await db.run(`UPDATE tenants SET ${sets.join(", ")} WHERE id = ?`, params);
}

export function brandingLogoAbsolutePath(filename: string): string {
  // filename must already be a sanitized leaf name (e.g. "1-logo.png").
  return path.join(BRANDING_UPLOAD_DIR, filename);
}
