import type { TenantDb } from "../db/pg/tenantDb.js";
import type { DocumentRow } from "./document.js";

/**
 * F1 — Internal vs External Designer access model.
 *
 * A user is a "designer" when they hold the `designer` role slug. The
 * `users.designer_type` column ('internal' | 'external' | NULL) refines the
 * access level:
 *   - internal: My Tasks + Documents nav; sees the standard metadata on
 *     documents they can read; cannot download source.
 *   - external (or NULL, restrictive default matching the pre-F1 UI which
 *     hid everything but My Tasks): can access ONLY documents they are explicitly
 *     involved with (current stage owned by their role, docs they created,
 *     docs they uploaded assets to, or docs they previously acted on);
 *     metadata is stripped from API responses.
 *
 * Elevated roles (reviewer/admin/etc.) supersede designer restrictions — a
 * user who is both designer and medical-reviewer is NOT treated as a
 * restricted designer.
 */
const ELEVATED_ROLE_SLUGS = new Set([
  "tenant-admin",
  "brand-manager",
  "marketing-head",
  "medical-reviewer",
  "legal-reviewer",
  "regulatory-reviewer",
  "author",
]);

export interface DesignerContext {
  /** True when the user's ONLY meaningful access role is `designer`. */
  isDesignerOnly: boolean;
  /** 'internal' | 'external' | null (null = not a designer / legacy internal). */
  designerType: "internal" | "external" | null;
  /** Convenience: designer-only AND external. */
  isExternalDesigner: boolean;
}

export async function getDesignerContext(tdb: TenantDb, userId: number): Promise<DesignerContext> {
  const roleRows = await tdb.all<{ slug: string }>(
    `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  const slugs = roleRows.map((r) => r.slug);
  const isDesigner = slugs.includes("designer");
  const hasElevated = slugs.some((s) => ELEVATED_ROLE_SLUGS.has(s));
  const isDesignerOnly = isDesigner && !hasElevated;

  let designerType: "internal" | "external" | null = null;
  if (isDesigner) {
    const row = await tdb.get<{ designer_type: string | null }>(
      "SELECT designer_type FROM users WHERE id = ?",
      [userId],
    );
    designerType = row?.designer_type === "external" ? "external"
      : row?.designer_type === "internal" ? "internal"
      : null;
  }

  return {
    isDesignerOnly,
    designerType,
    // NULL designer_type is treated as external (restrictive default) so the
    // server-side policy matches the UI, which has always hidden everything
    // except My Tasks from designer-only users.
    isExternalDesigner: isDesignerOnly && designerType !== "internal",
  };
}

/**
 * External-designer assignment check — the ONLY documents an external
 * designer may access:
 *   1. current stage is owned by one of their (effective) roles — i.e. the
 *      document sits in their My Tasks queue right now;
 *   2. they created the document;
 *   3. they uploaded at least one asset to it;
 *   4. they previously performed a workflow transition on it (they worked on
 *      it earlier in its lifecycle and may need to revisit comments).
 */
export async function externalDesignerCanAccess(
  tdb: TenantDb,
  userRoleIds: number[],
  doc: Pick<DocumentRow, "id" | "created_by" | "current_stage_id">,
  userId: number,
): Promise<boolean> {
  if (doc.created_by === userId) return true;

  const stage = await tdb.get<{ owner_role_id: number | null }>(
    "SELECT owner_role_id FROM stages WHERE id = ?",
    [doc.current_stage_id],
  );
  if (stage?.owner_role_id != null && userRoleIds.includes(stage.owner_role_id)) return true;

  const uploaded = await tdb.get<{ n: number }>(
    "SELECT 1 AS n FROM assets WHERE document_id = ? AND uploaded_by = ? LIMIT 1",
    [doc.id, userId],
  );
  if ((uploaded?.n ?? 0) > 0) return true;

  const acted = await tdb.get<{ n: number }>(
    "SELECT 1 AS n FROM document_transitions WHERE document_id = ? AND performed_by = ? LIMIT 1",
    [doc.id, userId],
  );
  return (acted?.n ?? 0) > 0;
}
