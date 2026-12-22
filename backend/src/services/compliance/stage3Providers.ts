/** Live CMS providers for the remaining mapped Pre-MLR features. */
import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  checkTablesExist,
  makeConfiguredResult,
  makeFeatureUnavailableResult,
  makeNotConfiguredResult,
  type ProviderResult,
} from "./providerContract.js";

type Json = Record<string, unknown>;
const json = (value: unknown, fallback: unknown = {}): unknown => {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return fallback; }
};

async function available<T>(tdb: TenantDb, tables: string[], feature: string, load: () => Promise<T | null>): Promise<ProviderResult<T>> {
  const check = await checkTablesExist(tdb, tables);
  if (!check.available) return makeFeatureUnavailableResult<T>(check.missingTables, feature);
  const data = await load();
  return data == null ? makeNotConfiguredResult<T>(`No CMS configuration found for ${feature}`) : makeConfiguredResult(data);
}

export function fetchDocumentMetadata(tdb: TenantDb, documentId: number) {
  return available<Json>(tdb, ["documents", "content_taxonomy", "stages"], "document_metadata", async () => {
    const row = await tdb.get<Json>(`SELECT d.id, COALESCE(d.document_number, 'DOC-' || d.id) AS document_number,
      COALESCE(d.title, 'Document #' || d.id) AS title, d.brand_id, d.target_country, d.languages_json, d.pi_document_id,
      d.needs_re_review, d.needs_pi_rereview_since, ct.type_code AS document_type_code, s.name AS stage
      FROM documents d LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
      LEFT JOIN stages s ON s.id = d.current_stage_id WHERE d.id = ?`, [documentId]);
    return row ? { ...row, languages: json(row.languages_json, []) } : null;
  });
}

export function fetchBrandVoice(tdb: TenantDb, brandId: number | null) {
  return available<Json>(tdb, ["brand_voice_guidelines"], "brand_voice_guidelines", async () => {
    if (!brandId) return null;
    const row = await tdb.get<Json>("SELECT brand_id, tone, sample_text, preferred_terms, prohibited_terms FROM brand_voice_guidelines WHERE brand_id = ?", [brandId]);
    return row ? { ...row, preferred_terms: json(row.preferred_terms, []), prohibited_terms: json(row.prohibited_terms, []) } : null;
  });
}

export function fetchTerminology(tdb: TenantDb, brandId: number | null, country: string | null) {
  return available<Json>(tdb, ["terminology_rules"], "terminology_rules", async () => {
    const rules = await tdb.all<Json>(`SELECT id, term, term_type, preferred_alternative, category, severity, reason
      FROM terminology_rules WHERE is_active = true
      AND (scope_brand_id IS NULL OR scope_brand_id = ?) AND (scope_country_code IS NULL OR scope_country_code = ?)
      ORDER BY id`, [brandId, country]);
    if (!rules.length) return null;
    const prohibited_terms = rules.filter(r => (r as any).term_type === "prohibited" || (r as any).term_type === "deprecated").map(r => (r as any).term);
    const preferred_map = Object.fromEntries(rules.filter(r => (r as any).term_type === "preferred" && typeof (r as any).preferred_alternative === "string").map(r => [String((r as any).term), (r as any).preferred_alternative]));
    return { rules, prohibited_terms, preferred_map };
  });
}

export function fetchRegulatory(tdb: TenantDb, documentId: number, country: string | null) {
  return available<Json>(tdb, ["regulatory_rules", "document_regulatory_checks"], "regulatory_rules", async () => {
    const rules = await tdb.all<Json>(`SELECT r.id, r.rule_key, r.rule_code, r.rule_name, r.rule_text, r.rule_type, r.check_method,
      r.severity, r.automated_check_config, c.status, c.auto_check_result
      FROM regulatory_rules r LEFT JOIN document_regulatory_checks c ON c.rule_id = r.id AND c.document_id = ?
      WHERE r.country_code = ? AND r.is_active = 1 ORDER BY r.sort_order, r.id`, [documentId, country]);
    if (!rules.length) return null;
    const normalized = rules.map(r => ({ ...r, automated_check_config: json((r as any).automated_check_config, {}), auto_check_result: json((r as any).auto_check_result, null) }));
    const automatic = normalized.filter(r => (r as any).check_method !== "manual");
    const failures = automatic.filter(r => (r as any).severity === "must" && (r as any).status === "fail").map(r => String((r as any).rule_key));
    const status = automatic.length === 0 ? "needs_review" : failures.length ? "fail" : automatic.every(r => (r as any).status === "pass") ? "pass" : "needs_review";
    return { country_code: country ?? "", rules: normalized, summary: { total: rules.length, passed: automatic.filter(r => (r as any).status === "pass").length, failed: failures.length, required_failures: failures.length, completion_pct: automatic.length ? automatic.filter(r => (r as any).status === "pass" || (r as any).status === "fail").length / automatic.length * 100 : 0 }, validators: { regulatory_checks_international: { status, failed_rules: failures }, regulatory_checks_national: { status, failed_rules: failures } } };
  });
}

export function fetchBriefsAndCampaigns(tdb: TenantDb, documentId: number) {
  return available<Json>(tdb, ["briefs", "campaigns", "documents"], "briefs_and_campaigns", async () => {
    const brief = await tdb.get<Json>("SELECT id, status, audience, key_messages, specs, creative_direction FROM briefs WHERE resulting_document_id = ? ORDER BY updated_at DESC LIMIT 1", [documentId]);
    const campaign = await tdb.get<Json>(`SELECT c.id, c.name, c.objective, c.description, c.target_audience FROM campaigns c JOIN documents d ON d.campaign_id = c.id WHERE d.id = ?`, [documentId]);
    if (!brief && !campaign) return null;
    return { brief: brief && { ...brief, audience: json(brief.audience), key_messages: json(brief.key_messages), specs: json(brief.specs) }, campaign };
  });
}

export function fetchPersonas(tdb: TenantDb) {
  return available<Json>(tdb, ["hcp_personas"], "hcp_personas", async () => {
    const items = await tdb.all<Json>("SELECT id, persona_code, persona_name, specialty, sub_specialty, clinical_depth, preferred_tone, terminology_level, content_preferences FROM hcp_personas WHERE is_active = true ORDER BY persona_code", []);
    return items.length ? { items: items.map(p => ({ ...p, content_preferences: json(p.content_preferences) })), matched_persona: null } : null;
  });
}

export function fetchAssets(tdb: TenantDb, documentId: number) {
  return available<Json>(tdb, ["assets", "asset_rights", "asset_captions", "document_versions", "asset_usage"], "asset_rights_and_metadata", async () => {
    const rows = await tdb.all<Json>(`SELECT DISTINCT a.id, a.file_name, a.mime_type, a.width_px, a.height_px, a.resolution_dpi,
      a.alt_text, ar.license_type, ar.license_expiry_date, ar.is_active,
      (ar.license_expiry_date IS NOT NULL AND ar.license_expiry_date <= CURRENT_DATE) AS is_expired
      FROM assets a LEFT JOIN asset_rights ar ON ar.asset_id = a.id
      LEFT JOIN asset_usage au ON au.asset_id = a.id AND au.is_active = true
      LEFT JOIN document_versions dv ON dv.id = a.document_version_id
      WHERE a.document_id = ? OR au.document_id = ? OR dv.document_id = ?`, [documentId, documentId, documentId]);
    if (!rows.length) return null;
    const items = await Promise.all(rows.map(async r => ({ ...r, captions: (await tdb.all<{ caption_text: string }>("SELECT caption_text FROM asset_captions WHERE asset_id = ?", [r.id])).map(c => c.caption_text), rights: r.license_type == null ? null : { license_type: r.license_type, license_expiry_date: r.license_expiry_date, is_active: r.is_active, is_expired: Boolean(r.is_expired) } })));
    const invalid = items.some(i => !i.rights || i.rights.is_expired || !i.rights.is_active);
    return { items, validators: { asset_rights: { status: invalid ? "fail" : "pass", message: invalid ? "One or more attached assets lack active rights" : "All attached assets have active rights", detail: "Resolved through documents, document_versions, assets, and active asset_usage" } } };
  });
}

export function fetchPublishingChannels(tdb: TenantDb) {
  return available<Json>(tdb, ["publishing_channels"], "publishing_channels", async () => {
    const channels = await tdb.all<Json>("SELECT id, channel_code, channel_name, channel_type, is_active, output_format, max_file_size_mb, supported_content_types FROM publishing_channels ORDER BY sort_order, id", []);
    return channels.length ? { channels: channels.map(c => ({ ...c, supported_content_types: json(c.supported_content_types, []), is_public_channel: c.channel_type === "website" || c.channel_type === "social" })) } : null;
  });
}

export function fetchLifecycle(tdb: TenantDb, documentId: number) {
  return available<Json>(tdb, ["documents", "document_translations"], "document_lifecycle_and_re_review", async () => {
    const doc = await tdb.get<Json>("SELECT needs_re_review, needs_pi_rereview_since FROM documents WHERE id = ?", [documentId]);
    if (!doc) return null;
    const translations = await tdb.all<Json>("SELECT target_country_code, target_language_code, target_language_label, translation_status, requires_update FROM document_translations WHERE source_document_id = ?", [documentId]);
    const invalid = translations.some(t => t.requires_update || t.translation_status === "rejected");
    return { needs_re_review: Boolean(doc.needs_re_review), needs_pi_rereview_since: doc.needs_pi_rereview_since, translations, validators: { translation: { status: invalid ? "fail" : translations.length ? "pass" : "warning", message: invalid ? "A translation requires update or was rejected" : "Translation status loaded", detail: "Live document translation records" } } };
  });
}
