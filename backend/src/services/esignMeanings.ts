// Configurable e-signature meanings + intent display labels.
//
// The three intents (approve/reject/acknowledge) are FIXED workflow-semantic
// keys — routing (approve=forward, reject=send-back) and the stored esignature
// `intent` column always use the keys. Only their DISPLAY labels are
// configurable (intent_labels). Meaning statements live in
// esignature_meanings; stages may pick which meanings appear when signing
// into them (stage_esignature_meanings). Everything falls back to the
// pre-migration hardcoded defaults when a tenant/stage has nothing configured.

import type { TenantDb } from "../db/pg/tenantDb";

export const INTENT_KEYS = ["approve", "reject", "acknowledge"] as const;
export type IntentKey = (typeof INTENT_KEYS)[number];

export const DEFAULT_INTENT_LABELS: Record<IntentKey, string> = {
  approve: "Approve",
  reject: "Reject",
  acknowledge: "Acknowledge",
};

export interface DefaultMeaning {
  slug: string;
  label: string;
  statement_text: string;
  sort_order: number;
}

export const DEFAULT_MEANINGS: DefaultMeaning[] = [
  { slug: "medical_approval",    label: "Medical Approval",    statement_text: "I have reviewed and approve this content for medical accuracy", sort_order: 1 },
  { slug: "legal_approval",      label: "Legal Approval",      statement_text: "I have reviewed and approve for legal compliance",              sort_order: 2 },
  { slug: "regulatory_approval", label: "Regulatory Approval", statement_text: "I have reviewed and approve for regulatory compliance",        sort_order: 3 },
  { slug: "general",             label: "General Approval",    statement_text: "I approve this transition",                                    sort_order: 4 },
];

export interface MeaningRow {
  id: number;
  slug: string;
  label: string;
  statement_text: string;
  sort_order: number;
  active: number;
}

export interface MeaningOption {
  meaning: string;
  label: string;
  statementText: string;
}

interface StageFlags {
  id: number;
  name: string;
  is_medical_review: number;
  is_legal_review: number;
  is_regulatory_review: number;
}

// Lazy default provisioning: ensures a tenant that was created after the
// migration seeding still gets editable default rows.
export async function ensureDefaultMeaningRows(tdb: TenantDb): Promise<void> {
  for (const m of DEFAULT_MEANINGS) {
    await tdb.run(
      `INSERT INTO esignature_meanings (slug, label, statement_text, sort_order)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, slug) DO NOTHING`,
      [m.slug, m.label, m.statement_text, m.sort_order],
    );
  }
  for (const key of INTENT_KEYS) {
    await tdb.run(
      "INSERT INTO intent_labels (intent_key, display_label) VALUES (?, ?) ON CONFLICT (tenant_id, intent_key) DO NOTHING",
      [key, DEFAULT_INTENT_LABELS[key]],
    );
  }
}

export async function listMeanings(tdb: TenantDb): Promise<MeaningRow[]> {
  return tdb.all<MeaningRow>(
    `SELECT id, slug, label, statement_text, sort_order, active
       FROM esignature_meanings
      ORDER BY sort_order, id`,
  );
}

export async function getIntentLabels(tdb: TenantDb): Promise<Record<IntentKey, string>> {
  const out: Record<IntentKey, string> = { ...DEFAULT_INTENT_LABELS };
  const rows = await tdb.all<{ intent_key: string; display_label: string }>(
    "SELECT intent_key, display_label FROM intent_labels",
  );
  for (const r of rows) {
    if ((INTENT_KEYS as readonly string[]).includes(r.intent_key) && r.display_label.trim()) {
      out[r.intent_key as IntentKey] = r.display_label;
    }
  }
  return out;
}

export async function meaningOptionsForStageDb(tdb: TenantDb, stage: StageFlags): Promise<MeaningOption[]> {
  const linked = await tdb.all<MeaningRow>(
    `SELECT m.id, m.slug, m.label, m.statement_text, m.sort_order, m.active
       FROM stage_esignature_meanings sm
       JOIN esignature_meanings m ON m.id = sm.meaning_id
      WHERE sm.stage_id = ? AND m.active = 1
      ORDER BY sm.sort_order, sm.id`,
    [stage.id],
  );
  if (linked.length > 0) {
    return linked.map((m) => ({ meaning: m.slug, label: m.label, statementText: m.statement_text }));
  }

  const slugs: string[] = [];
  if (stage.is_medical_review)    slugs.push("medical_approval");
  if (stage.is_legal_review)      slugs.push("legal_approval");
  if (stage.is_regulatory_review) slugs.push("regulatory_approval");
  if (slugs.length === 0)         slugs.push("general");

  const rows = await listMeanings(tdb);
  const active = rows.filter((m) => m.active === 1);
  const bySlug = new Map(active.map((m) => [m.slug, m]));
  return slugs.map((slug) => {
    const row = bySlug.get(slug);
    if (row) return { meaning: row.slug, label: row.label, statementText: row.statement_text };
    const d = DEFAULT_MEANINGS.find((m) => m.slug === slug)!;
    return { meaning: d.slug, label: d.label, statementText: d.statement_text };
  });
}
