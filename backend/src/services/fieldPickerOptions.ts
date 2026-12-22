/**
 * The SINGLE server-side option resolver for dynamic document fields.
 *
 * Moved verbatim out of routes/object-types.ts (where it powers
 * GET /api/object-types/:id/schema — the create wizard, the detail page's
 * value->label display and list columns) so that services which must accept
 * the same values the wizard offers can reuse it instead of re-deriving the
 * option lists. The CSV-manifest bulk upload is the first such caller: a
 * manifest cell is valid exactly when it names an option this function would
 * have offered in the wizard.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { mergeCountryRows } from "../lib/countryCodes.js";
// Roadmap #23 — shared admin-managed picklists (see the note that used to sit
// at the top of routes/object-types.ts).
import {
  resolveVocabularyOptions,
  vocabularyIdFromConfig,
} from "./controlledVocabulary.js";
import { isProductsEnabledFor } from "./productsFeature.js";

export interface PickerOption {
  value: string | number;
  label: string;
  extra?: Record<string, unknown>;
}

export async function resolvePickerOptions(
  tenantDb: TenantDb,
  fieldType: string,
  config: Record<string, unknown>,
): Promise<PickerOption[] | null> {
  switch (fieldType) {
    case "brand_picker": {
      const rows = await tenantDb.all<{ id: number; name: string; status: string }>(
        "SELECT id, name, status FROM brands WHERE status = 'active' ORDER BY name ASC",
      );
      return rows.map((r) => ({ value: r.id, label: r.name, extra: { status: r.status } }));
    }
    case "molecule_picker": {
      const rows = await tenantDb.all<{ id: number; inn_name: string; atc_code: string | null }>(
        "SELECT id, inn_name, atc_code FROM molecules WHERE status = 'active' ORDER BY inn_name ASC",
      );
      return rows.map((r) => ({
        value: r.id,
        label: r.atc_code ? `${r.inn_name} (${r.atc_code})` : r.inn_name,
      }));
    }
    case "therapy_area_picker":
    case "therapy_area_multi_picker": {
      const rows = await tenantDb.all<{ id: number; name: string; parent_id: number | null }>(
        "SELECT id, name, parent_id FROM therapy_areas WHERE status = 'active' ORDER BY name ASC",
      );
      return rows.map((r) => ({
        value: r.id,
        label: r.name,
        extra: { parent_id: r.parent_id },
      }));
    }
    case "language_picker": {
      const rows = await tenantDb.all<{
        id: number; slug: string; name: string;
        country_association: string; countries_json: string | null;
      }>(
        `SELECT id, slug, name, country_association, countries_json
           FROM languages WHERE status = 'active' ORDER BY sort_order ASC, name ASC`,
      );
      return rows.map((r) => {
        let countries: string[] = [];
        try { countries = JSON.parse(r.countries_json ?? "[]") as string[]; } catch { /* ignore */ }
        return {
          value: r.slug,
          label: r.name,
          extra: { country_association: r.country_association, countries },
        };
      });
    }
    case "country_picker":
    case "country_multi_picker": {
      // M13 — one option per country, under the canonical code, even when the
      // tenant holds the same country under both "IN" and "IND".
      const rows = await tenantDb.all<{ country_code: string; country_name: string | null }>(
        "SELECT country_code, country_name FROM countries_in_scope ORDER BY country_name ASC, country_code ASC",
      );
      return mergeCountryRows(rows)
        .map((r) => ({ value: r.country_code, label: r.country_name ?? r.country_code }))
        .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
    }
    case "user_picker": {
      const rows = await tenantDb.all<{ id: number; name: string | null; email: string }>(
        "SELECT id, name, email FROM users WHERE status = 'active' ORDER BY COALESCE(name, email) ASC",
      );
      return rows.map((r) => ({ value: r.id, label: r.name ?? r.email }));
    }
    case "role_picker": {
      const rows = await tenantDb.all<{ id: number; name: string | null }>(
        "SELECT id, name FROM roles ORDER BY name ASC",
      );
      return rows.map((r) => ({ value: r.id, label: r.name ?? `role-${r.id}` }));
    }
    case "single_select":
    case "multi_select": {
      // Roadmap #23 — a field may opt into a shared, admin-governed vocabulary
      // by putting `vocabulary_id` in its config. When it does, the vocabulary's
      // ACTIVE values replace the inline list (see the contract comment in
      // services/controlledVocabulary.ts for why replace rather than merge).
      // A vocabulary that has been deleted resolves to null and falls through
      // to the inline options below, so a field can never become unfillable.
      const vocabId = vocabularyIdFromConfig(config);
      if (vocabId !== null) {
        const resolved = await resolveVocabularyOptions(tenantDb, vocabId);
        if (resolved !== null) return resolved;
      }
      const raw = (config as { options?: unknown }).options;
      const opts = Array.isArray(raw) ? raw : [];
      return opts
        .map((o) => {
          if (typeof o === "string" || typeof o === "number") {
            return { value: String(o), label: String(o) };
          }
          if (o && typeof o === "object") {
            const value = String((o as { value?: unknown }).value ?? "");
            const label = String((o as { label?: unknown }).label ?? (o as { value?: unknown }).value ?? "");
            return { value, label };
          }
          return { value: "", label: "" };
        })
        .filter((o) => o.value !== "");
    }
    case "audience_picker":
    case "channel_picker": {
      // Same opt-in as single_select/multi_select above. These two types keep
      // their options under a DIFFERENT key (`choices`, not `options`), which
      // is exactly the kind of per-field divergence a shared vocabulary fixes.
      const vocabId = vocabularyIdFromConfig(config);
      if (vocabId !== null) {
        const resolved = await resolveVocabularyOptions(tenantDb, vocabId);
        if (resolved !== null) return resolved;
      }
      const choices = Array.isArray((config as { choices?: unknown }).choices)
        ? (config as { choices: unknown[] }).choices
        : [];
      return choices.map((c) => ({ value: String(c), label: String(c) }));
    }
    case "sku_picker": {
      // Step 23: single-select sourced from tenant's `skus` table. Each
      // option carries `brand_id` so the form layer can filter by the
      // document's currently-selected brand (UI-side dynamic filter; the
      // schema endpoint stays stateless and returns the full tenant catalog).
      const rows = await tenantDb.all<{
        id: number; code: string; label: string; brand_id: number;
        strength: string | null; pack_size: string | null;
        code_mode: string; product_id: number | null; product_name: string | null; product_code: string | null; sku_variant: string | null;
      }>(
        `SELECT s.id, s.code, s.label, s.brand_id, s.strength, s.pack_size, s.code_mode, s.product_id,
                (SELECT p.name FROM products p WHERE p.id = s.product_id) AS product_name,
                (SELECT p.code FROM products p WHERE p.id = s.product_id) AS product_code,
                s.sku_variant
           FROM skus s
          WHERE s.is_active = 1
          ORDER BY s.brand_id ASC, s.code ASC`,
      );
      // Step 26b: append pack_size to the label so SKUs sharing brand+strength
      // (e.g. EMP-10-10S vs EMP-10-30S both labelled "Empazox-L 10 mg") are
      // visually distinguishable in the multi-select checklist and chip
      // rendering — the code prefix alone proved insufficient at a glance.
      return rows.map((r) => ({
        value: r.id,
        label: r.pack_size ? `${r.label} • ${r.pack_size}` : r.label,
        extra: {
          brand_id: r.brand_id, code: r.code, strength: r.strength, pack_size: r.pack_size,
          // System / Custom badge, and the product the SKU belongs to (the document form filters SKUs by product name).
          code_mode: r.code_mode, product_id: r.product_id, product_name: r.product_name, product_code: r.product_code,
          sku_variant: r.sku_variant,
        },
      }));
    }
    case "product_picker": {
      if (!(await isProductsEnabledFor(tenantDb))) return [];
      // One option per product ROW (product code), active and inactive (an older document may hold one that was
      // deactivated since; the form offers active ones only). Each carries its brand, name, variant, molecule and therapy
      // area, so the form can filter by brand, group the variants of a name, and fill therapy area and molecule.
      const rows = await tenantDb.all<{
        id: number; brand_id: number; name: string; code: string; sku_variant: string | null; product_type: string | null;
        status: string; molecule_id: number; therapy_area_id: number;
      }>(
        `SELECT id, brand_id, name, code, sku_variant, product_type, status, molecule_id, therapy_area_id
           FROM products
          ORDER BY lower(name) ASC, lower(COALESCE(sku_variant, '')) ASC, code ASC`,
      );
      return rows.map((r) => ({
        value: Number(r.id),
        label: r.sku_variant ? `${r.name} - ${r.sku_variant} (${r.code})` : `${r.name} (${r.code})`,
        extra: {
          brand_id: Number(r.brand_id), name: r.name, code: r.code, sku_variant: r.sku_variant, product_type: r.product_type,
          status: r.status, molecule_id: Number(r.molecule_id), therapy_area_id: Number(r.therapy_area_id),
        },
      }));
    }
    case "indication_picker": {
      // Step 20: multi-select sourced from tenant's `indications` table.
      // Each option carries `molecule_id` so the form layer can filter by the
      // document's currently-selected molecule (UI-side dynamic filter; the
      // schema endpoint stays stateless and returns the full tenant catalog).
      const rows = await tenantDb.all<{
        code: string; label: string; molecule_id: number;
        molecule_name: string | null;
      }>(
        `SELECT i.code, i.label, i.molecule_id,
                (SELECT m.inn_name FROM molecules m WHERE m.id = i.molecule_id) AS molecule_name
           FROM indications i
          WHERE i.is_active = 1
          ORDER BY i.molecule_id ASC, i.display_order ASC, i.id ASC`,
      );
      return rows.map((r) => ({
        value: r.code,
        label: r.label,
        extra: { molecule_id: r.molecule_id, molecule_name: r.molecule_name },
      }));
    }
    default:
      // text, long_text, number, date → no options needed
      // claim_reference, pi_section_picker, file_upload, lookup → not yet supported in create
      return null;
  }
}
