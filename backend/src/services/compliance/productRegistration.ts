/**
 * Product registration gate (Roadmap #85).
 *
 * "Validate products registered in target country. Block distribution to
 *  unregistered markets."
 *
 * Structured deliberately as a sibling of services/isiPiLinkage.ts — which is
 * itself a sibling of services/fairBalance.ts — so this is the THIRD instance
 * of one pattern rather than a third pattern:
 *
 *   * same file shape;
 *   * same "gather every violation, throw one typed error carrying all of
 *     them" contract, so a blocked transition reports every unregistered
 *     market at once instead of making the author discover the second one
 *     after fixing the first;
 *   * called from the same place in services/document.ts's performTransitionTx,
 *     INSIDE the existing transaction, BEFORE the stage UPDATE — so throwing
 *     rolls the whole transition back and a blocked move never leaves partial
 *     state;
 *   * scoped by its own per-stage flag, stages.requires_product_registration
 *     (migration 081), which defaults to 0.
 *
 *
 * WHAT "DISTRIBUTION" MEANS HERE
 * -----------------------------
 * Concretely: entry into a stage the tenant has flagged as
 * requires_product_registration. Nothing else.
 *
 * The alternative considered was gating the document DOWNLOAD (and the CRM
 * push in services/crmDistribution.ts, which is the literal act of shipping
 * material to a market). It was rejected, for three reasons:
 *
 *   1. The brief for this work says to mirror the ISI/PI gate's trigger point
 *      rather than invent a third, and that gate is a transition gate.
 *
 *   2. A transition gate is the one that can actually be SATISFIED. Blocking a
 *      download tells someone holding an approved document that they may not
 *      have it, at a point where the only remedy is to unwind an approval.
 *      Blocking entry into the distribution-eligible stage puts the check where
 *      the document is still being worked on and the registration can be
 *      recorded, or the market removed from the piece.
 *
 *   3. Every download path in this codebase — the asset file route, the bulk
 *      ZIP, the agency portal, the CRM push — would have needed the same check
 *      threaded through it, and each is its own authorization story. Four
 *      partial gates is worse than one that holds, and material cannot reach
 *      the CRM push without first passing through the approval stage this
 *      gates.
 *
 * A tenant that wants the check at the literal moment of release configures it
 * on their release stage; a tenant that wants it earlier configures it on
 * regulatory review. That is what the per-stage flag is for.
 *
 *
 * WHICH COUNTRIES ARE CHECKED
 * ---------------------------
 * Every country the document names — documents.target_country AND every entry
 * in documents.countries_json — via documentCountries(), the same helper the
 * risk scorer and the regulatory rules engine use. A multi-market piece that
 * is registered in its primary market and not in a secondary one is exactly
 * the case this gate exists to catch, and checking only target_country would
 * have missed it.
 *
 * Codes are compared through normalizeCountry() on BOTH sides, because this
 * codebase genuinely stores both conventions: countries_in_scope uses ALPHA-2
 * ('IN'), the seeded brands.registered_countries annotation this table was
 * backfilled from uses alpha-3 ('IND'), and documents carry whichever the
 * tenant picked. Comparing raw strings would silently pass — or silently fail
 * — on that mismatch.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { normalizeCountry, documentCountries } from "../analytics/risk-scorer.js";

export interface UnregisteredMarket {
  country_code: string;
  /** True when a row exists and says NOT registered; false when none exists. */
  explicitly_unregistered: boolean;
}

export interface ProductRegistrationViolation {
  /** The document carries no brand, so there is no product to check. */
  missing_brand: boolean;
  brand_name: string | null;
  /** Markets on the document with no active registration for its brand. */
  unregistered_markets: UnregisteredMarket[];
}

export class ProductRegistrationError extends Error {
  readonly violation: ProductRegistrationViolation;
  constructor(violation: ProductRegistrationViolation) {
    super(
      violation.missing_brand
        ? "This document must name a brand before it can enter a stage that checks product registration."
        : `${violation.brand_name ?? "This product"} is not registered in ` +
          `${violation.unregistered_markets.map((m) => m.country_code).join(", ")}. ` +
          "Material cannot be distributed to a market where the product is not registered.",
    );
    this.name = "ProductRegistrationError";
    this.violation = violation;
  }
}

export interface ProductRegistrationRow {
  id: number;
  brand_id: number;
  country_code: string;
  is_registered: number;
  registration_number: string | null;
  effective_date: string | null;
  created_at: string;
}

export const PRODUCT_REGISTRATION_COLS =
  "id, brand_id, country_code, is_registered, registration_number, effective_date, created_at";

/** Every recorded registration for a brand. */
export async function listRegistrationsForBrand(
  tdb: TenantDb,
  brandId: number,
): Promise<ProductRegistrationRow[]> {
  return tdb.all<ProductRegistrationRow>(
    `SELECT ${PRODUCT_REGISTRATION_COLS} FROM product_registrations
      WHERE brand_id = ? ORDER BY country_code`,
    [brandId],
  );
}

/**
 * Is this brand registered in this country, as of `asOf`?
 *
 * Three ways to be NOT registered, all treated the same by the gate and
 * distinguished only in the message: no row at all, a row with
 * is_registered = 0, or a row whose effective_date has not arrived yet.
 *
 * The effective-date rule is fail-closed on purpose. A registration that
 * commences next month does not authorise material going out this month, and
 * an authorisation's start date is precisely the kind of detail that gets
 * entered ahead of time. A NULL effective_date means "no commencement date
 * recorded" and is treated as already in force — the backfill from
 * brands.registered_countries produces exactly those rows, and treating them
 * as not-yet-effective would have blocked every tenant that had used the old
 * annotation.
 */
export async function isBrandRegisteredIn(
  tdb: TenantDb,
  brandId: number,
  countryCode: string,
  asOf: Date = new Date(),
): Promise<{ registered: boolean; row: ProductRegistrationRow | undefined }> {
  const target = normalizeCountry(countryCode);
  if (!target) return { registered: false, row: undefined };

  // Normalization happens in TypeScript, not SQL: the stored codes may be
  // alpha-2 or alpha-3 (see the module header) and the mapping lives in
  // lib/countryCodes.ts. Reading the brand's rows and matching in memory keeps ONE
  // definition of "these two codes mean the same country"; a SQL-side
  // comparison would need a second, and the two would drift.
  const rows = await listRegistrationsForBrand(tdb, brandId);
  const row = rows.find((r) => normalizeCountry(r.country_code) === target);
  if (!row) return { registered: false, row: undefined };
  if (row.is_registered !== 1) return { registered: false, row };
  if (row.effective_date) {
    const eff = new Date(row.effective_date);
    if (!Number.isNaN(eff.getTime()) && eff.getTime() > asOf.getTime()) {
      return { registered: false, row };
    }
  }
  return { registered: true, row };
}

/**
 * The gate.
 *
 * Called only when the destination stage opts in. Throws
 * ProductRegistrationError listing EVERY unregistered market, so the author
 * sees the whole problem at once.
 *
 * A document with no brand fails the gate rather than passing it. That is the
 * fail-closed reading and the deliberate one: a stage whose configuration says
 * "check that this product is registered here" cannot be satisfied by material
 * that names no product, and silently passing it would make the gate trivially
 * bypassable by clearing a field. A tenant whose pieces legitimately carry no
 * brand — corporate or unbranded disease-awareness material — should not turn
 * this flag on for the stage those pieces pass through, which is exactly what
 * per-stage configuration is for.
 *
 * A document that names no country at all passes: there is no market to check,
 * and that is a different problem from an unregistered one.
 */
export async function validateProductRegistration(
  tdb: TenantDb,
  documentId: number,
  asOf: Date = new Date(),
): Promise<void> {
  const doc = await tdb.get<{
    id: number; brand_id: number | null;
    target_country: string | null; countries_json: string | null;
  }>(
    "SELECT id, brand_id, target_country, countries_json FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) return; // performTransition already established the document exists

  if (doc.brand_id == null) {
    throw new ProductRegistrationError({
      missing_brand: true, brand_name: null, unregistered_markets: [],
    });
  }

  const countries = documentCountries(doc);
  if (countries.length === 0) return;

  const brand = await tdb.get<{ name: string }>(
    "SELECT name FROM brands WHERE id = ?", [doc.brand_id],
  );

  const unregistered: UnregisteredMarket[] = [];
  for (const country of countries) {
    const { registered, row } = await isBrandRegisteredIn(tdb, doc.brand_id, country, asOf);
    if (!registered) {
      unregistered.push({ country_code: country, explicitly_unregistered: row !== undefined });
    }
  }

  if (unregistered.length > 0) {
    throw new ProductRegistrationError({
      missing_brand: false,
      brand_name: brand?.name ?? null,
      unregistered_markets: unregistered,
    });
  }
}
