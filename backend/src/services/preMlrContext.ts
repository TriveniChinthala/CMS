// ---------------------------------------------------------------------------
// Pre-MLR product context: everything the customer has authored about one
// product (brand), in the single payload the Pre-MLR agents verify the 484
// checklist items against, alongside their IKM source documents.
//
// The seven sections do not relate to a brand in the same way:
//
//   briefs            briefs.brand_id
//   terminology       terminology_rules.scope_brand_id; NULL = whole tenant
//   hcp_personas      NO brand link: tenant-wide, so every active persona
//   brand_guidelines  brand_voice_guidelines.brand_id, and
//                     brand_design_guidelines.brand_id; NULL = tenant default
//   digital_assets    assets.brand_id, library assets only
//   claims_library    claims.brand_id; NULL = global, narrowed by molecule
//   pi_documents      pi_documents.brand_id
//
// This is ground truth, so a row only appears if a reviewer could rely on it
// today: no draft briefs, unapproved or expired claims, superseded PI, or
// retired assets. Country is deliberately NOT filtered: rows carry their own
// country fields and the agents pick the market they are checking.
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb.js";
import { listPersonas } from "./ai/personas.js";
import { getBrandGuidelines } from "./brandDesignGuidelines.js";

export const PRE_MLR_CONTEXT_SCHEMA_VERSION = 1;

/** Columns stored as JSON text rather than jsonb arrive as strings. */
export function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** NULL means "never expires". An unparseable date is kept, not silently dropped. */
export function isUnexpired(expiresAt: unknown, now: Date): boolean {
  if (expiresAt == null || expiresAt === "") return true;
  const time = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(String(expiresAt));
  return Number.isNaN(time) || time > now.getTime();
}

/** Drop any PI that a live PI in the same result set declares it replaces. */
export function excludeSupersededPi<T extends { id: number; supersedes_pi_id: number | null }>(rows: T[]): T[] {
  const superseded = new Set(rows.map((r) => r.supersedes_pi_id).filter((id) => id != null));
  return rows.filter((r) => !superseded.has(r.id));
}

function groupBy<T>(rows: T[], key: (row: T) => number): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    const k = key(row);
    const bucket = map.get(k);
    if (bucket) bucket.push(row);
    else map.set(k, [row]);
  }
  return map;
}

const placeholders = (ids: number[]): string => ids.map(() => "?").join(",");

// A Postgres DATE reaches node-pg as a JS Date at local midnight, which
// serialises as the previous day in UTC east of Greenwich (2026-01-01 in IST
// becomes "2025-12-31T18:30:00.000Z"). Date-only columns go out as the plain
// "YYYY-MM-DD" the user entered.
const DATE_ONLY = (column: string): string => `to_char(${column}, 'YYYY-MM-DD')`;

interface BrandRow {
  id: number;
  name: string;
  launch_year: number | null;
  registered_countries: string;
  molecule_id: number | null;
}

async function loadProduct(tdb: TenantDb, brand: BrandRow) {
  const molecule = brand.molecule_id != null
    ? await tdb.get<{
        id: number; inn_name: string; atc_code: string | null; therapeutic_class: string | null;
        route_of_administration: string | null; strengths: string; therapy_area_id: number | null;
      }>(
        `SELECT id, inn_name, atc_code, therapeutic_class, route_of_administration, strengths, therapy_area_id
           FROM molecules WHERE id = ?`,
        [brand.molecule_id],
      )
    : undefined;
  const therapyArea = molecule?.therapy_area_id != null
    ? await tdb.get<{ id: number; name: string }>(
        "SELECT id, name FROM therapy_areas WHERE id = ?", [molecule.therapy_area_id],
      )
    : undefined;
  const skus = await tdb.all(
    `SELECT id, code, label, strength, dosage_form, pack_size
       FROM skus WHERE brand_id = ? AND is_active = 1 ORDER BY id`,
    [brand.id],
  );
  const indications = brand.molecule_id != null
    ? await tdb.all(
        `SELECT id, code, label FROM indications
          WHERE molecule_id = ? AND is_active = 1 ORDER BY display_order, id`,
        [brand.molecule_id],
      )
    : [];

  return {
    brand_id: brand.id,
    brand_name: brand.name,
    launch_year: brand.launch_year,
    registered_countries: parseJsonArray(brand.registered_countries),
    molecule: molecule
      ? {
          id: molecule.id,
          inn_name: molecule.inn_name,
          atc_code: molecule.atc_code,
          therapeutic_class: molecule.therapeutic_class,
          route_of_administration: molecule.route_of_administration,
          strengths: parseJsonArray(molecule.strengths),
        }
      : null,
    therapy_area: therapyArea ?? null,
    skus,
    indications,
  };
}

function loadBriefs(tdb: TenantDb, brandId: number) {
  return tdb.all(
    `SELECT b.id, b.country_code, b.document_type_id,
            (SELECT ct.type_label FROM content_taxonomy ct WHERE ct.id = b.document_type_id) AS document_type_label,
            b.audience, b.key_messages, b.claim_ids, b.creative_direction, b.specs,
            b.resulting_document_id, b.submitted_at
       FROM briefs b
      WHERE b.brand_id = ? AND b.status = 'submitted'
      ORDER BY b.submitted_at DESC, b.id DESC`,
    [brandId],
  );
}

function loadTerminology(tdb: TenantDb, brandId: number) {
  return tdb.all(
    `SELECT id, term, term_type, preferred_alternative, category, scope_brand_id,
            scope_country_code, scope_language, reason, severity
       FROM terminology_rules
      WHERE is_active = true AND (scope_brand_id IS NULL OR scope_brand_id = ?)
      ORDER BY id`,
    [brandId],
  );
}

async function loadBrandGuidelines(tdb: TenantDb, brandId: number) {
  const voice = await tdb.get(
    `SELECT tone, preferred_terms, prohibited_terms, sample_text, updated_at
       FROM brand_voice_guidelines WHERE brand_id = ?`,
    [brandId],
  );
  const brandDesign = await getBrandGuidelines(tdb, brandId);
  const design = brandDesign ?? (await getBrandGuidelines(tdb, null));
  // logo_path is an internal storage path, like the file_path withheld from
  // assets, and the logo cannot be fetched with an API key anyway.
  const { logo_path: _logoPath, ...designOut } = design ?? {};
  return {
    voice: voice ?? null,
    design: design ? designOut : null,
    design_source: brandDesign ? "brand" : design ? "tenant_default" : null,
  };
}

interface AssetRow {
  id: number;
  file_name: string;
  mime_type: string;
  file_size: number;
  expiry_date: unknown;
  [column: string]: unknown;
}

async function loadDigitalAssets(tdb: TenantDb, brandId: number, now: Date) {
  // Library assets only. A document-owned asset is a piece of material going
  // through review, which is what gets checked, not what it is checked against.
  //
  // asset_status is returned rather than filtered to 'approved': library
  // uploads start as 'draft' and only pack-shot approval ever promotes one, so
  // an approved-only filter would discard nearly the whole library.
  const rows = await tdb.all<AssetRow>(
    `SELECT a.id, a.file_name, a.mime_type, a.file_size, a.asset_type, a.asset_status,
            a.description, a.alt_text, a.ai_description, a.tags, a.ai_tags,
            a.width_px, a.height_px, a.duration_seconds,
            a.approval_code, a.approved_at, ${DATE_ONLY("a.expiry_date")} AS expiry_date,
            a.approved_countries, a.approved_channels, a.approved_audiences,
            a.regulatory_classification, a.fair_balance_status,
            a.linked_claim_ids, a.pi_version_referenced
       FROM assets a
      WHERE a.document_id IS NULL AND a.brand_id = ?
        AND a.deleted_at IS NULL AND a.withdrawn_at IS NULL AND a.archived_at IS NULL
        AND a.scan_status <> 'infected'
        AND COALESCE(a.asset_status, 'draft') NOT IN ('withdrawn', 'expired', 'archived')
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
           WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
      ORDER BY a.id`,
    [brandId],
  );
  const live = rows.filter((a) => isUnexpired(a.expiry_date, now));
  if (live.length === 0) return [];

  const ids = live.map((a) => a.id);
  const rights = groupBy(
    await tdb.all<{ asset_id: number }>(
      `SELECT asset_id, source_type, source_name, license_type,
              ${DATE_ONLY("license_start_date")} AS license_start_date,
              ${DATE_ONLY("license_expiry_date")} AS license_expiry_date,
              geographic_restrictions, channel_restrictions, exclusivity
         FROM asset_rights WHERE is_active = true AND asset_id IN (${placeholders(ids)})`,
      ids,
    ),
    (r) => r.asset_id,
  );

  return live.map((a) => ({
    ...a,
    download_path: `/api/dam/assets/${a.id}/download`,
    rights: (rights.get(a.id) ?? []).map(({ asset_id: _assetId, ...r }) => r),
  }));
}

interface ClaimRow {
  id: number;
  expires_at: unknown;
  [column: string]: unknown;
}

async function loadClaimsLibrary(tdb: TenantDb, brandId: number, moleculeId: number | null, now: Date) {
  // A claim with no brand is global, but one pinned to a different molecule
  // belongs to another product and would ground the check on the wrong drug.
  const rows = await tdb.all<ClaimRow>(
    `SELECT c.id, c.name, c.claim_text, c.claim_type, c.brand_id, c.molecule_id, c.indication_id,
            (SELECT i.label FROM indications i WHERE i.id = c.indication_id) AS indication_label,
            c.version, c.approved_at, c.expires_at
       FROM claims c
      WHERE c.approval_status = 'approved'
        AND c.withdrawn_at IS NULL
        AND c.superseded_by_claim_id IS NULL
        AND (c.brand_id = ? OR (c.brand_id IS NULL AND (c.molecule_id IS NULL OR c.molecule_id = ?)))
      ORDER BY c.id`,
    [brandId, moleculeId],
  );
  const claims = rows.filter((c) => isUnexpired(c.expires_at, now));
  if (claims.length === 0) return [];

  const ids = claims.map((c) => c.id);
  const inList = placeholders(ids);
  const piLinks = groupBy(
    await tdb.all<{ claim_id: number }>(
      // document_id IS NULL: the library-level link, not a per-document override.
      `SELECT cps.claim_id, cps.page_reference, s.id AS pi_section_id, s.pi_document_id,
              s.section_name, s.section_code
         FROM claim_pi_sections cps
         JOIN pi_sections s ON s.id = cps.pi_section_id
        WHERE cps.document_id IS NULL AND cps.claim_id IN (${inList})
        ORDER BY cps.id`,
      ids,
    ),
    (r) => r.claim_id,
  );
  const references = groupBy(
    await tdb.all<{ claim_id: number }>(
      `SELECT cr.claim_id, cr.ref_type, cr.ref_document_id, cr.ref_pi_section_id, cr.version_label,
              (SELECT d.title FROM documents d WHERE d.id = cr.ref_document_id) AS ref_document_title
         FROM claim_references cr
        WHERE cr.claim_id IN (${inList})
        ORDER BY cr.sort_order, cr.id`,
      ids,
    ),
    (r) => r.claim_id,
  );
  const variations = groupBy(
    await tdb.all<{ claim_id: number; variant_text: string }>(
      `SELECT claim_id, variant_text FROM claim_text_variations
        WHERE claim_id IN (${inList}) ORDER BY order_index`,
      ids,
    ),
    (r) => r.claim_id,
  );
  const localizations = groupBy(
    await tdb.all<{ claim_id: number }>(
      `SELECT claim_id, target_language_code, target_country_code, localized_text, requires_update
         FROM claim_localizations
        WHERE approval_status = 'approved' AND claim_id IN (${inList})
        ORDER BY id`,
      ids,
    ),
    (r) => r.claim_id,
  );
  const pairings = await tdb.all<{ efficacy_claim_id: number; safety_claim_id: number; pairing_reason: string | null }>(
    `SELECT efficacy_claim_id, safety_claim_id, pairing_reason FROM claim_pairings
      WHERE efficacy_claim_id IN (${inList}) OR safety_claim_id IN (${inList})
      ORDER BY id`,
    [...ids, ...ids],
  );

  const withoutClaimId = <T extends { claim_id: number }>(list: T[] | undefined) =>
    (list ?? []).map(({ claim_id: _claimId, ...rest }) => rest);

  return claims.map((c) => ({
    ...c,
    pi_sections: withoutClaimId(piLinks.get(c.id)),
    references: withoutClaimId(references.get(c.id)),
    text_variations: (variations.get(c.id) ?? []).map((v) => v.variant_text),
    localizations: withoutClaimId(localizations.get(c.id)),
    pairings: pairings.filter((p) => p.efficacy_claim_id === c.id || p.safety_claim_id === c.id),
  }));
}

async function loadPiDocuments(tdb: TenantDb, brandId: number) {
  const rows = excludeSupersededPi(
    await tdb.all<{
      id: number; country_code: string | null; version: string; effective_date: string | null;
      source_url: string | null; supersedes_pi_id: number | null; file_name: string | null; file_size: number | null;
    }>(
      `SELECT id, country_code, version, effective_date, source_url, supersedes_pi_id, file_name, file_size
         FROM pi_documents WHERE brand_id = ? AND status = 'active' ORDER BY id`,
      [brandId],
    ),
  );
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  const sections = groupBy(
    await tdb.all<{ pi_document_id: number }>(
      `SELECT pi_document_id, id, section_name, section_code, content, ordinal
         FROM pi_sections WHERE pi_document_id IN (${placeholders(ids)})
        ORDER BY ordinal, id`,
      ids,
    ),
    (s) => s.pi_document_id,
  );

  return rows.map(({ file_name, file_size, ...pi }) => ({
    ...pi,
    file: file_name
      ? { file_name, file_size, download_path: `/api/admin/reference/pi-documents/${pi.id}/file` }
      : null,
    sections: (sections.get(pi.id) ?? []).map(({ pi_document_id: _piId, ...s }) => s),
  }));
}

/**
 * Build the payload for one brand, or null if it is missing or inactive.
 *
 * Takes no user on purpose. Authorization belongs to the caller: the HTTP route
 * gates it, and an in-process agent run may call this directly.
 */
export async function buildPreMlrContext(tdb: TenantDb, brandId: number, now: Date = new Date()) {
  const brand = await tdb.get<BrandRow>(
    `SELECT id, name, launch_year, registered_countries, molecule_id
       FROM brands WHERE id = ? AND status = 'active'`,
    [brandId],
  );
  if (!brand) return null;

  const product = await loadProduct(tdb, brand);
  const briefs = await loadBriefs(tdb, brandId);
  const terminology = await loadTerminology(tdb, brandId);
  const hcpPersonas = await listPersonas(tdb, { activeOnly: true });
  const brandGuidelines = await loadBrandGuidelines(tdb, brandId);
  const digitalAssets = await loadDigitalAssets(tdb, brandId, now);
  const claimsLibrary = await loadClaimsLibrary(tdb, brandId, brand.molecule_id, now);
  const piDocuments = await loadPiDocuments(tdb, brandId);

  return {
    schema_version: PRE_MLR_CONTEXT_SCHEMA_VERSION,
    generated_at: now.toISOString(),
    product,
    briefs,
    terminology,
    hcp_personas: hcpPersonas,
    brand_guidelines: brandGuidelines,
    digital_assets: digitalAssets,
    claims_library: claimsLibrary,
    pi_documents: piDocuments,
    counts: {
      briefs: briefs.length,
      terminology: terminology.length,
      hcp_personas: hcpPersonas.length,
      digital_assets: digitalAssets.length,
      claims_library: claimsLibrary.length,
      pi_documents: piDocuments.length,
    },
  };
}
