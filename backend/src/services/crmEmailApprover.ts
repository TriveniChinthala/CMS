import type { TenantDb } from "../db/pg/tenantDb.js";

/**
 * role_permissions key a tenant admin grants to existing roles. It opens CRM Email to a role and
 * makes its holders the PUBLISHERS: they hear when the workflow approves a template and publish it
 * to Salesforce. Approving is not theirs — that happens only in the CRM Email workflow.
 */
export const PERM_CRM_EMAIL_APPROVE = "crm_email.approve";

/** True when one of the user's (direct) roles holds `crm_email.approve`. */
export async function hasCrmEmailApproverPermission(tdb: TenantDb, userId: number): Promise<boolean> {
  const row = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
      WHERE ur.user_id = ? AND rp.permission_key = ?
      LIMIT 1`,
    [userId, PERM_CRM_EMAIL_APPROVE],
  );
  return !!row;
}
