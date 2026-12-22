import type { Db } from "../db/pg/index";
import { logger } from "../lib/logger";

// Default Document States seeded for every tenant (Feature: Document States
// master data). Idempotent — insert-if-missing by (tenant_id, slug).
const DEFAULT_STATES = [
  { name: "Draft", slug: "draft", color: "#64748B", description: "Content is being authored and has not entered review." },
  { name: "In Review", slug: "in-review", color: "#F59E0B", description: "Content is progressing through the review workflow." },
  { name: "Approved", slug: "approved", color: "#16A34A", description: "Content is approved for use." },
  { name: "Rejected for Distribution", slug: "rejected-for-distribution", color: "#DC2626", description: "Content has been rejected and must not be distributed." },
  { name: "Withdrawn", slug: "withdrawn", color: "#7C2D12", description: "Content has been withdrawn and is locked from further changes." },
] as const;

/**
 * Idempotent boot backfill:
 * 1. Ensure every tenant has the 4 default document states.
 * 2. Map any stage with a NULL document_state_id to a state using a
 *    name/flag heuristic (approval-code stages → Approved, reject-ish names →
 *    Rejected, first stage / draft-ish names → Draft, everything else →
 *    In Review). Admins can re-map per stage afterwards.
 */
export async function backfillDocumentStates(db: Db): Promise<void> {
  const tenants = (await db.all("SELECT id FROM tenants")) as Array<{ id: number }>;
  const insertSql = `
    INSERT INTO document_states (tenant_id, name, slug, description, color, sort_order, status)
    SELECT ?, ?, ?, ?, ?, ?, 'active'
    WHERE NOT EXISTS (SELECT 1 FROM document_states WHERE tenant_id = ? AND slug = ?)
  `;
  for (const t of tenants) {
    for (let i = 0; i < DEFAULT_STATES.length; i++) {
      const s = DEFAULT_STATES[i];
      await db.run(insertSql, [t.id, s.name, s.slug, s.description, s.color, i, t.id, s.slug]);
    }
  }

  const mapped = await db.run(`
    UPDATE stages SET document_state_id = (
      SELECT ds.id FROM document_states ds
      WHERE ds.tenant_id = stages.tenant_id
        AND ds.slug = CASE
          WHEN LOWER(stages.name) LIKE '%withdraw%' THEN 'withdrawn'
          WHEN LOWER(stages.name) LIKE '%reject%' THEN 'rejected-for-distribution'
          WHEN stages.issues_approval_code = 1 OR LOWER(stages.name) LIKE '%approved%' THEN 'approved'
          WHEN stages.order_index = 0 OR LOWER(stages.name) LIKE '%draft%' THEN 'draft'
          ELSE 'in-review'
        END
    )
    WHERE document_state_id IS NULL
  `);
  if (mapped.changes > 0) {
    logger.info({ stagesMapped: mapped.changes }, "document-states: backfilled stage mappings");
  }
}
