/**
 * Who may bring pasted HTML into an email design (plan Phase 5): the tenant has it switched on (platform
 * admin, tenant_crm_oauth_settings.html_import_enabled) AND the user is a tenant admin or holds
 * crm_email.import_html. The import endpoint and every design save use this, so a hand-crafted request
 * cannot add or change a Custom HTML block where the builder would not offer it.
 */
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { getCrmOAuthSettings, isHtmlImportEnabled } from "../crmOAuth.js";
import { allBlocks, type EmailDesign } from "./design.js";

export const PERM_CRM_EMAIL_IMPORT_HTML = "crm_email.import_html";

export class HtmlImportAccessError extends Error {
  constructor(public readonly code: "html_import_disabled" | "html_import_not_allowed", message: string) {
    super(message);
  }
}

export async function htmlImportAccess(tdb: TenantDb, userId: number): Promise<{ enabled: boolean; allowed: boolean }> {
  const enabled = isHtmlImportEnabled(await getCrmOAuthSettings(tdb));
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.permission_key = ?
      WHERE ur.user_id = ? AND (r.slug = 'tenant-admin' OR rp.permission_key IS NOT NULL)`,
    [PERM_CRM_EMAIL_IMPORT_HTML, userId],
  );
  return { enabled, allowed: Number(row?.n ?? 0) > 0 };
}

export async function assertHtmlImportAllowed(tdb: TenantDb, userId: number): Promise<void> {
  const access = await htmlImportAccess(tdb, userId);
  if (!access.enabled) {
    throw new HtmlImportAccessError("html_import_disabled", "Pasted HTML is not switched on for this organisation (Platform admin → Salesforce).");
  }
  if (!access.allowed) {
    throw new HtmlImportAccessError("html_import_not_allowed", "Pasting HTML needs the Paste and edit email HTML permission (Admin → Roles).");
  }
}

/**
 * A save may keep a Custom HTML block it already had; adding one, or changing its HTML or styles, needs the
 * switch and the permission. `previous` is the design as last saved (null for a new one).
 */
export async function assertHtmlBlocksAllowed(tdb: TenantDb, userId: number, design: EmailDesign, previous: EmailDesign | null): Promise<void> {
  const before = new Map((previous ? allBlocks(previous) : []).filter((b) => b.type === "html").map((b) => [b.id, `${b.html ?? ""}\u0000${b.css ?? ""}`]));
  const changed = allBlocks(design).some((b) => b.type === "html" && before.get(b.id) !== `${b.html ?? ""}\u0000${b.css ?? ""}`);
  if (changed) await assertHtmlImportAllowed(tdb, userId);
}
