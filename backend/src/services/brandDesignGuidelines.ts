// Section B — Brand Guidelines Engine. One row per brand plus a tenant-wide
// default (brand_id IS NULL, enforced unique by a partial index — see
// migration 037). The default is always present (seeded at migration time
// for existing tenants) and can never be deleted, only edited.
import type { TenantDb } from "../db/pg/tenantDb.js";

export interface BrandDesignGuidelinesRow {
  id: number;
  tenant_id: number;
  brand_id: number | null;
  primary_color: string;
  secondary_color: string;
  accent_color: string | null;
  background_color: string | null;
  text_color: string | null;
  approved_colors: string[];
  primary_font: string;
  secondary_font: string | null;
  approved_fonts: string[];
  heading1_size: number;
  heading2_size: number;
  heading3_size: number;
  body_size: number;
  caption_size: number;
  footnote_size: number;
  logo_path: string | null;
  logo_width_mm: number;
  logo_position: "top-left" | "top-right" | "top-center";
  header_height_mm: number;
  footer_height_mm: number;
  safety_section_min_pct: number;
  approval_code_position: string;
  disclaimer_text: string | null;
  copyright_text: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, tenant_id, brand_id, primary_color, secondary_color, accent_color,
  background_color, text_color, approved_colors, primary_font, secondary_font,
  approved_fonts, heading1_size, heading2_size, heading3_size, body_size,
  caption_size, footnote_size, logo_path, logo_width_mm, logo_position,
  header_height_mm, footer_height_mm, safety_section_min_pct,
  approval_code_position, disclaimer_text, copyright_text, created_at, updated_at`;

export async function listBrandGuidelines(tdb: TenantDb): Promise<BrandDesignGuidelinesRow[]> {
  return tdb.all<BrandDesignGuidelinesRow>(
    `SELECT ${COLUMNS} FROM brand_design_guidelines ORDER BY brand_id NULLS FIRST`,
  );
}

// brandId null/0 means the tenant-wide default.
export async function getBrandGuidelines(tdb: TenantDb, brandId: number | null): Promise<BrandDesignGuidelinesRow | undefined> {
  if (brandId) {
    return tdb.get<BrandDesignGuidelinesRow>(`SELECT ${COLUMNS} FROM brand_design_guidelines WHERE brand_id = ?`, [brandId]);
  }
  return tdb.get<BrandDesignGuidelinesRow>(`SELECT ${COLUMNS} FROM brand_design_guidelines WHERE brand_id IS NULL`);
}

export interface GuidelinesPatch {
  primaryColor?: string;
  secondaryColor?: string;
  accentColor?: string;
  backgroundColor?: string;
  textColor?: string;
  approvedColors?: string[];
  primaryFont?: string;
  secondaryFont?: string;
  approvedFonts?: string[];
  heading1Size?: number;
  heading2Size?: number;
  heading3Size?: number;
  bodySize?: number;
  captionSize?: number;
  footnoteSize?: number;
  logoPath?: string | null;
  logoWidthMm?: number;
  logoPosition?: "top-left" | "top-right" | "top-center";
  headerHeightMm?: number;
  footerHeightMm?: number;
  safetySectionMinPct?: number;
  approvalCodePosition?: string;
  disclaimerText?: string | null;
  copyrightText?: string | null;
}

export async function createBrandGuidelines(
  tdb: TenantDb,
  brandId: number,
  patch: GuidelinesPatch,
): Promise<BrandDesignGuidelinesRow> {
  const existing = await getBrandGuidelines(tdb, brandId);
  if (existing) throw new Error("guidelines_already_exist");
  const defaults = await getBrandGuidelines(tdb, null);
  return applyPatch(tdb, brandId, { ...toPatch(defaults), ...patch }, true);
}

export async function updateBrandGuidelines(
  tdb: TenantDb,
  brandId: number | null,
  patch: GuidelinesPatch,
): Promise<BrandDesignGuidelinesRow | undefined> {
  return applyPatch(tdb, brandId, patch, false);
}

export async function deleteBrandGuidelines(tdb: TenantDb, brandId: number): Promise<boolean> {
  if (!brandId) throw new Error("cannot_delete_default");
  const result = await tdb.run("DELETE FROM brand_design_guidelines WHERE brand_id = ?", [brandId]);
  return (result.changes ?? 0) > 0;
}

function toPatch(row: BrandDesignGuidelinesRow | undefined): GuidelinesPatch {
  if (!row) return {};
  return {
    primaryColor: row.primary_color, secondaryColor: row.secondary_color,
    accentColor: row.accent_color ?? undefined, backgroundColor: row.background_color ?? undefined,
    textColor: row.text_color ?? undefined, approvedColors: row.approved_colors,
    primaryFont: row.primary_font, secondaryFont: row.secondary_font ?? undefined,
    approvedFonts: row.approved_fonts,
    heading1Size: row.heading1_size, heading2Size: row.heading2_size, heading3Size: row.heading3_size,
    bodySize: row.body_size, captionSize: row.caption_size, footnoteSize: row.footnote_size,
    logoWidthMm: row.logo_width_mm, logoPosition: row.logo_position,
    headerHeightMm: row.header_height_mm, footerHeightMm: row.footer_height_mm,
    safetySectionMinPct: row.safety_section_min_pct, approvalCodePosition: row.approval_code_position,
  };
}

async function applyPatch(
  tdb: TenantDb,
  brandId: number | null,
  p: GuidelinesPatch,
  insert: boolean,
): Promise<BrandDesignGuidelinesRow> {
  if (insert) {
    return (await tdb.get<BrandDesignGuidelinesRow>(
      `INSERT INTO brand_design_guidelines (
         brand_id, primary_color, secondary_color, accent_color, background_color, text_color,
         approved_colors, primary_font, secondary_font, approved_fonts,
         heading1_size, heading2_size, heading3_size, body_size, caption_size, footnote_size,
         logo_path, logo_width_mm, logo_position, header_height_mm, footer_height_mm,
         safety_section_min_pct, approval_code_position, disclaimer_text, copyright_text
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING ${COLUMNS}`,
      [
        brandId, p.primaryColor ?? "#0B2545", p.secondaryColor ?? "#13A89E", p.accentColor ?? null,
        p.backgroundColor ?? null, p.textColor ?? null, JSON.stringify(p.approvedColors ?? []),
        p.primaryFont ?? "Arial", p.secondaryFont ?? null, JSON.stringify(p.approvedFonts ?? []),
        p.heading1Size ?? 36, p.heading2Size ?? 26, p.heading3Size ?? 22, p.bodySize ?? 18,
        p.captionSize ?? 14, p.footnoteSize ?? 12, p.logoPath ?? null, p.logoWidthMm ?? 30,
        p.logoPosition ?? "top-left", p.headerHeightMm ?? 20, p.footerHeightMm ?? 15,
        p.safetySectionMinPct ?? 20, p.approvalCodePosition ?? "footer-right",
        p.disclaimerText ?? null, p.copyrightText ?? null,
      ],
    )) as BrandDesignGuidelinesRow;
  }

  const where = brandId ? "brand_id = ?" : "brand_id IS NULL";
  const params = brandId ? [brandId] : [];
  return (await tdb.get<BrandDesignGuidelinesRow>(
    `UPDATE brand_design_guidelines SET
       primary_color = COALESCE(?, primary_color),
       secondary_color = COALESCE(?, secondary_color),
       accent_color = COALESCE(?, accent_color),
       background_color = COALESCE(?, background_color),
       text_color = COALESCE(?, text_color),
       approved_colors = COALESCE(?, approved_colors),
       primary_font = COALESCE(?, primary_font),
       secondary_font = COALESCE(?, secondary_font),
       approved_fonts = COALESCE(?, approved_fonts),
       heading1_size = COALESCE(?, heading1_size),
       heading2_size = COALESCE(?, heading2_size),
       heading3_size = COALESCE(?, heading3_size),
       body_size = COALESCE(?, body_size),
       caption_size = COALESCE(?, caption_size),
       footnote_size = COALESCE(?, footnote_size),
       logo_path = COALESCE(?, logo_path),
       logo_width_mm = COALESCE(?, logo_width_mm),
       logo_position = COALESCE(?, logo_position),
       header_height_mm = COALESCE(?, header_height_mm),
       footer_height_mm = COALESCE(?, footer_height_mm),
       safety_section_min_pct = COALESCE(?, safety_section_min_pct),
       approval_code_position = COALESCE(?, approval_code_position),
       disclaimer_text = COALESCE(?, disclaimer_text),
       copyright_text = COALESCE(?, copyright_text),
       updated_at = now()
     WHERE ${where}
     RETURNING ${COLUMNS}`,
    [
      p.primaryColor ?? null, p.secondaryColor ?? null, p.accentColor ?? null, p.backgroundColor ?? null,
      p.textColor ?? null, p.approvedColors ? JSON.stringify(p.approvedColors) : null,
      p.primaryFont ?? null, p.secondaryFont ?? null, p.approvedFonts ? JSON.stringify(p.approvedFonts) : null,
      p.heading1Size ?? null, p.heading2Size ?? null, p.heading3Size ?? null, p.bodySize ?? null,
      p.captionSize ?? null, p.footnoteSize ?? null, p.logoPath ?? null, p.logoWidthMm ?? null,
      p.logoPosition ?? null, p.headerHeightMm ?? null, p.footerHeightMm ?? null,
      p.safetySectionMinPct ?? null, p.approvalCodePosition ?? null,
      p.disclaimerText ?? null, p.copyrightText ?? null,
      ...params,
    ],
  )) as BrandDesignGuidelinesRow;
}
