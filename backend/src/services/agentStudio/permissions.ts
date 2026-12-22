import type { TenantDb } from "../../db/pg/tenantDb.js";
import { config } from "../../config/env.js";
import { featureActivationGate } from "./featureRegistry.js";
import { regularHarvestAllowed, regularValidatedPiAllowed } from "./catalog.js";

export const PERM_AGENTS_MANAGE = "agents.manage";
export const PERM_AGENTS_RUN = "agents.run";
export const PERM_AGENTS_APPROVE = "agents.approve";

/**
 * Check whether the user holds `tenant-admin` or an explicit `role_permissions`
 * grant for `permissionKey` (or any key in `permissionKeys`).
 */
export async function hasAgentPermission(
  tdb: TenantDb,
  userId: number,
  ...permissionKeys: string[]
): Promise<boolean> {
  if (permissionKeys.length === 0) return false;
  const adminRow = await tdb.get<{ n: number }>(
    `SELECT 1 AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND r.slug = 'tenant-admin'
      LIMIT 1`,
    [userId],
  );
  if (adminRow) return true;

  const placeholders = permissionKeys.map(() => "?").join(",");
  const permRow = await tdb.get<{ n: number }>(
    `SELECT 1 AS n
       FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
      WHERE ur.user_id = ? AND rp.permission_key IN (${placeholders})
      LIMIT 1`,
    [userId, ...permissionKeys],
  );
  return Boolean(permRow);
}

/** Presentation only: the same restrictions remain enforced on every route. */
export async function getAgentCapabilities(tdb: TenantDb, userId: number) {
  const { getDesignerContext } = await import("../designer.js");
  const {
    getUserRoleIds,
    isViewOnlyRole,
    getContentTypeScopeForUser,
    canAccessNonPromotional,
  } = await import("../document.js");
  const { hasClaimsLibraryWriteRole } = await import("../claimLibrary.js");
  const blocked =
    (await getDesignerContext(tdb, userId)).isExternalDesigner ||
    (await isViewOnlyRole(tdb, await getUserRoleIds(tdb, userId)));
  const manage =
    !blocked && (await hasAgentPermission(tdb, userId, PERM_AGENTS_MANAGE));
  const run =
    !blocked && (await hasAgentPermission(tdb, userId, PERM_AGENTS_RUN));
  const approve =
    !blocked && (await hasAgentPermission(tdb, userId, PERM_AGENTS_APPROVE));
  return {
    manage,
    run,
    approve,
    import_claims:
      (manage || run) && (await hasClaimsLibraryWriteRole(tdb, userId)),
    import_pi_sections:
      (manage || run) &&
      canAccessNonPromotional(await getContentTypeScopeForUser(tdb, userId)),
    // The regular release supports execution and result review. Keep the existing
    // approval, active cancellation and import controls scoped to their approved mode.
    runtime_actions: (manage || run || approve) && (config.agentStudio.localActivation || regularHarvestAllowed(tdb.tenantId)) && featureActivationGate(tdb.tenantId).open,
    validated_pi_import_runtime: (manage || run) && regularValidatedPiAllowed(tdb.tenantId) && featureActivationGate(tdb.tenantId).open,
  };
}
