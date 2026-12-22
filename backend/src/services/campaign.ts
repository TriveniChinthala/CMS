/**
 * Campaigns (F4) — the unit marketing actually plans in.
 *
 * A campaign is one objective and one audience delivered through several pieces
 * of material across several channels. Before this the system had no object for
 * it, so "is the Q3 launch ready?" was answered by filtering the documents list
 * by hand.
 *
 * TWO LINKS, WRITTEN TOGETHER
 * ---------------------------
 * `documents.campaign_id` and `campaign_documents` are both maintained here, and
 * only here. The column is the cheap answer to "which campaign is this
 * document in?" for a row already being read; the join table carries the
 * per-membership facts (channel, content type) that have nowhere to live on the
 * document. Keeping both writes in one module is what stops them diverging.
 *
 * VISIBILITY
 * ----------
 * Adding a document to a campaign is not a grant — the same rule binders and
 * review-meeting agendas follow. `listCampaignDocuments` filters through the
 * existing canRead, and `addDocument` refuses a document the caller cannot read,
 * so a campaign can neither leak material nor be used to enumerate ids.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { resolveEffectiveRoles } from "./delegation.js";
import { canRead, type DocumentRow } from "./document.js";

export const CAMPAIGN_STATUSES = [
  "planning", "in_development", "in_review", "active", "completed", "cancelled",
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const MAX_CAMPAIGN_NAME = 200;

export type CampaignErrorCode =
  | "name_required"
  | "name_too_long"
  | "invalid_status"
  | "invalid_date"
  | "campaign_not_found"
  | "document_not_found"
  | "document_not_readable"
  | "already_in_campaign";

export class CampaignError extends Error {
  constructor(public readonly code: CampaignErrorCode, message?: string) {
    super(message ?? code);
    this.name = "CampaignError";
  }
}

export interface CampaignRow {
  id: number;
  name: string;
  description: string | null;
  brand_id: number | null;
  brand_name?: string | null;
  therapy_id: number | null;
  objective: string | null;
  target_audience: string | null;
  start_date: string | null;
  end_date: string | null;
  status: string;
  created_by: number;
  created_at: string;
  updated_at: string;
  /** Rollup, present on list + detail. */
  document_count?: number;
  approved_count?: number;
}

export interface CampaignDocumentRow {
  id: number;
  document_id: number;
  document_number: string;
  title: string;
  content_type: string | null;
  channel: string | null;
  added_at: string;
  current_stage_id: number;
  current_stage_name: string | null;
  /** True when the document sits at a stage that issues an approval code. */
  is_approved: boolean;
  ai_generated: boolean;
}

const CAMPAIGN_COLUMNS = `c.id, c.name, c.description, c.brand_id, c.therapy_id,
        c.objective, c.target_audience, c.start_date, c.end_date, c.status,
        c.created_by, c.created_at, c.updated_at,
        (SELECT b.name FROM brands b WHERE b.id = c.brand_id) AS brand_name`;

/**
 * "2 of 4 materials approved" — computed from stages.issues_approval_code
 * rather than a stage NAME, so it stays correct for a tenant that renamed its
 * approval stage. Same definition services/amendment.ts uses.
 */
const ROLLUP_COLUMNS = `
        (SELECT COUNT(*) FROM campaign_documents cd WHERE cd.campaign_id = c.id) AS document_count,
        (SELECT COUNT(*) FROM campaign_documents cd
           JOIN documents d ON d.id = cd.document_id
           JOIN stages s ON s.id = d.current_stage_id
          WHERE cd.campaign_id = c.id AND s.issues_approval_code = 1) AS approved_count`;

function normaliseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new CampaignError("name_required");
  if (name.length > MAX_CAMPAIGN_NAME) throw new CampaignError("name_too_long");
  return name;
}

function normaliseStatus(raw: unknown, fallback: CampaignStatus = "planning"): CampaignStatus {
  if (raw == null || raw === "") return fallback;
  const s = String(raw).trim();
  if (!(CAMPAIGN_STATUSES as readonly string[]).includes(s)) {
    throw new CampaignError("invalid_status", `status must be one of: ${CAMPAIGN_STATUSES.join(", ")}`);
  }
  return s as CampaignStatus;
}

/** DATE column, so a date-only string. Anything unparseable is refused rather
 *  than silently stored as null, which would lose the user's intent. */
function normaliseDate(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim();
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new CampaignError("invalid_date");
  return d.toISOString().slice(0, 10);
}

function numOrNull(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function textOrNull(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s || null;
}

export async function listCampaigns(
  tdb: TenantDb, opts: { status?: string; brandId?: number } = {},
): Promise<CampaignRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) { where.push("c.status = ?"); params.push(opts.status); }
  if (opts.brandId != null) { where.push("c.brand_id = ?"); params.push(opts.brandId); }
  return tdb.all<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}, ${ROLLUP_COLUMNS}
       FROM campaigns c
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.updated_at DESC, c.id DESC`,
    params,
  );
}

export async function getCampaign(tdb: TenantDb, id: number): Promise<CampaignRow | null> {
  const row = await tdb.get<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}, ${ROLLUP_COLUMNS} FROM campaigns c WHERE c.id = ?`, [id],
  );
  return row ?? null;
}

export interface CampaignInput {
  name?: unknown;
  description?: unknown;
  brand_id?: unknown;
  therapy_id?: unknown;
  objective?: unknown;
  target_audience?: unknown;
  start_date?: unknown;
  end_date?: unknown;
  status?: unknown;
}

export async function createCampaign(
  tdb: TenantDb, input: CampaignInput, createdBy: number,
): Promise<CampaignRow> {
  const name = normaliseName(input.name);
  const res = await tdb.run(
    `INSERT INTO campaigns
       (name, description, brand_id, therapy_id, objective, target_audience,
        start_date, end_date, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      name,
      textOrNull(input.description),
      numOrNull(input.brand_id),
      numOrNull(input.therapy_id),
      textOrNull(input.objective),
      textOrNull(input.target_audience),
      normaliseDate(input.start_date),
      normaliseDate(input.end_date),
      normaliseStatus(input.status),
      createdBy,
    ],
  );
  return (await getCampaign(tdb, Number(res.lastInsertRowid)))!;
}

/** Undefined fields are left alone, so a status-only save cannot blank the name. */
export async function updateCampaign(
  tdb: TenantDb, id: number, patch: CampaignInput,
): Promise<CampaignRow> {
  const existing = await getCampaign(tdb, id);
  if (!existing) throw new CampaignError("campaign_not_found");

  await tdb.run(
    `UPDATE campaigns
        SET name = ?, description = ?, brand_id = ?, therapy_id = ?, objective = ?,
            target_audience = ?, start_date = ?, end_date = ?, status = ?, updated_at = now()
      WHERE id = ?`,
    [
      patch.name !== undefined ? normaliseName(patch.name) : existing.name,
      patch.description !== undefined ? textOrNull(patch.description) : existing.description,
      patch.brand_id !== undefined ? numOrNull(patch.brand_id) : existing.brand_id,
      patch.therapy_id !== undefined ? numOrNull(patch.therapy_id) : existing.therapy_id,
      patch.objective !== undefined ? textOrNull(patch.objective) : existing.objective,
      patch.target_audience !== undefined ? textOrNull(patch.target_audience) : existing.target_audience,
      patch.start_date !== undefined ? normaliseDate(patch.start_date) : existing.start_date,
      patch.end_date !== undefined ? normaliseDate(patch.end_date) : existing.end_date,
      patch.status !== undefined
        ? normaliseStatus(patch.status, existing.status as CampaignStatus)
        : existing.status,
      id,
    ],
  );
  return (await getCampaign(tdb, id))!;
}

/**
 * Deleting a campaign releases its documents rather than taking them with it.
 * A campaign is a PLAN; the material it planned is real, approved work that
 * outlives the plan. The FK on campaign_documents cascades, and documents.
 * campaign_id is cleared explicitly here.
 */
export async function deleteCampaign(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getCampaign(tdb, id);
  if (!existing) throw new CampaignError("campaign_not_found");
  await tdb.run("UPDATE documents SET campaign_id = NULL WHERE campaign_id = ?", [id]);
  await tdb.run("DELETE FROM campaign_documents WHERE campaign_id = ?", [id]);
  await tdb.run("DELETE FROM campaigns WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

export async function listCampaignDocuments(
  tdb: TenantDb, campaignId: number, userId: number,
): Promise<CampaignDocumentRow[]> {
  const campaign = await getCampaign(tdb, campaignId);
  if (!campaign) throw new CampaignError("campaign_not_found");

  const rows = await tdb.all<CampaignDocumentRow & { issues_approval_code: number }>(
    `SELECT cd.id, cd.document_id, cd.content_type, cd.channel, cd.added_at,
            d.document_number, d.title, d.current_stage_id, d.ai_generated,
            s.name AS current_stage_name, s.issues_approval_code
       FROM campaign_documents cd
       JOIN documents d ON d.id = cd.document_id
       LEFT JOIN stages s ON s.id = d.current_stage_id
      WHERE cd.campaign_id = ?
      ORDER BY cd.added_at ASC, cd.id ASC`,
    [campaignId],
  );
  if (rows.length === 0) return [];

  // Same filter the review-meeting agenda applies, and for the same reason:
  // membership of a campaign must not make a document readable.
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const visible: CampaignDocumentRow[] = [];
  for (const row of rows) {
    const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [row.document_id]);
    if (!doc || !(await canRead(tdb, effectiveRoleIds, doc, userId))) continue;
    visible.push({ ...row, is_approved: row.issues_approval_code === 1, ai_generated: !!row.ai_generated });
  }
  return visible;
}

export async function addDocumentToCampaign(
  tdb: TenantDb,
  campaignId: number,
  documentId: number,
  userId: number,
  opts: { channel?: unknown; contentType?: unknown } = {},
): Promise<void> {
  const campaign = await getCampaign(tdb, campaignId);
  if (!campaign) throw new CampaignError("campaign_not_found");

  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new CampaignError("document_not_found");
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new CampaignError("document_not_readable");
  }

  await tdb.run(
    `INSERT INTO campaign_documents (campaign_id, document_id, content_type, channel, added_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (campaign_id, document_id) DO NOTHING`,
    [campaignId, documentId, textOrNull(opts.contentType), textOrNull(opts.channel), userId],
  );
  // The document's own pointer, kept in step with the membership row. Only set
  // when the document is not already in another campaign, so adding a piece to
  // a second campaign's plan does not silently re-home it.
  await tdb.run(
    "UPDATE documents SET campaign_id = ? WHERE id = ? AND campaign_id IS NULL",
    [campaignId, documentId],
  );
  await tdb.run("UPDATE campaigns SET updated_at = now() WHERE id = ?", [campaignId]);
}

export async function removeDocumentFromCampaign(
  tdb: TenantDb, campaignId: number, documentId: number, userId: number,
): Promise<void> {
  const campaign = await getCampaign(tdb, campaignId);
  if (!campaign) throw new CampaignError("campaign_not_found");
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new CampaignError("document_not_found");
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new CampaignError("document_not_readable");
  }

  await tdb.run(
    "DELETE FROM campaign_documents WHERE campaign_id = ? AND document_id = ?",
    [campaignId, documentId],
  );
  await tdb.run(
    "UPDATE documents SET campaign_id = NULL WHERE id = ? AND campaign_id = ?",
    [documentId, campaignId],
  );
  await tdb.run("UPDATE campaigns SET updated_at = now() WHERE id = ?", [campaignId]);
}

/**
 * Create the campaign a brief's variant set belongs to (F1).
 *
 * A variant set IS a campaign — one brief, one message, several channels — so
 * rather than inventing a second grouping concept the multi-variant generator
 * either uses the campaign the brief is already tied to, or makes one.
 */
export async function ensureCampaignForBrief(
  rawDb: Db,
  tenantId: number,
  userId: number,
  brief: { id: number; brand_id: number | null; country_code: string | null },
  briefTitle: string,
  explicitCampaignId?: number | null,
): Promise<CampaignRow> {
  const tdb = getTenantDb(rawDb, tenantId);
  if (explicitCampaignId != null) {
    const existing = await getCampaign(tdb, explicitCampaignId);
    if (existing) return existing;
  }
  return createCampaign(tdb, {
    name: briefTitle.slice(0, MAX_CAMPAIGN_NAME),
    description: `Auto-created for the variant set generated from brief #${brief.id}.`,
    brand_id: brief.brand_id,
    status: "in_development",
  }, userId);
}
