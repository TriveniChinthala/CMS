import type { TenantDb } from "../../src/db/pg/tenantDb.js";
import { encryptCrmSecret } from "../../src/services/crmOAuth.js";

/**
 * A CRM function exists for a tenant only while the platform admin's connection is complete, its Enabled
 * switch is on and the function's own switch is on (crmFunctionsForTenant). This sets that up, keeping any
 * value a test already stored (its mock URLs and secret) and filling in only what is missing.
 */
export async function enableCrm(
  tdb: TenantDb,
  fns: { distribution?: boolean; email_template?: boolean } = { distribution: true, email_template: true },
): Promise<void> {
  const secret = await encryptCrmSecret("test-secret");
  const row = await tdb.get<{ token_name: string }>("SELECT token_name FROM tenant_crm_oauth_settings", []);
  if (!row) {
    await tdb.run(
      `INSERT INTO tenant_crm_oauth_settings (token_name, grant_type, access_token_url, client_id, client_secret_enc, scope, client_auth, api_url)
       VALUES ('Salesforce', 'client_credentials', '', '', NULL, '', 'basic', '')`,
      [],
    );
  }
  await tdb.run(
    `UPDATE tenant_crm_oauth_settings
        SET enabled = 1,
            distribution_enabled = ?,
            email_template_enabled = ?,
            access_token_url = CASE WHEN COALESCE(access_token_url, '') = '' THEN 'https://login.crm.test/oauth/token' ELSE access_token_url END,
            client_id = CASE WHEN COALESCE(client_id, '') = '' THEN 'test-client' ELSE client_id END,
            client_secret_enc = CASE WHEN COALESCE(client_secret_enc, '') LIKE 'v1:%' THEN client_secret_enc ELSE ? END,
            api_url = CASE WHEN COALESCE(api_url, '') = '' THEN 'https://api.crm.test/services/apexrest/cms/v1/content' ELSE api_url END`,
    [fns.distribution ? 1 : 0, fns.email_template ? 1 : 0, secret],
  );
}

/** Approved Email on (and CRM Distribution as it was, or off for a new connection). */
export async function enableCrmEmailFeature(tdb: TenantDb): Promise<void> {
  const row = await tdb.get<{ distribution_enabled: number }>("SELECT distribution_enabled FROM tenant_crm_oauth_settings", []);
  await enableCrm(tdb, { distribution: row ? row.distribution_enabled !== 0 : false, email_template: true });
}
