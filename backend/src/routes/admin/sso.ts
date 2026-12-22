// Tenant-admin SSO configuration (mounted at /api/admin/sso with
// requireTenantAdmin). The client secret is WRITE-ONLY: GET returns only
// whether one is stored, never the value.

import { Router, type IRouter, type Request, type Response } from "express";
import * as oidc from "openid-client";
import { db } from "../../db/pg/index";
import { fieldChangesFrom, writeAudit } from "../../services/audit";
import {
  PRIVILEGED_ROLE_SLUGS,
  assertPublicIssuer,
  buildBaseUrl,
  decryptSecret,
  encryptSecret,
  getSsoSettings,
  invalidateDiscoveryCache,
} from "../../services/sso";

const router: IRouter = Router();

// Roadmap #84 — "config changes". Authentication configuration was
// un-audited: turning SSO on, ENFORCING it (which takes password login away
// from every user in the tenant), pointing it at a different issuer or
// switching on just-in-time provisioning all left no trace. Same conventions
// as admin/users.ts and admin/roles.ts; see users.ts's header.
function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "admin",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/**
 * The auditable view of the SSO config.
 *
 * The client secret is represented as a BOOLEAN — whether one is stored, and
 * whether it changed — and never as a value or a ciphertext. writeAudit would
 * redact a key named client_secret anyway, but the safer thing is not to hand
 * it one: "a secret is now set" and "the secret was rotated" are the facts an
 * auditor needs, and neither requires the secret itself.
 */
function ssoSnapshot(row: Awaited<ReturnType<typeof getSsoSettings>>): Record<string, unknown> {
  return {
    issuer_url: row?.issuer_url ?? "",
    client_id: row?.client_id ?? "",
    has_client_secret: Boolean(row?.client_secret_enc),
    enabled: row?.enabled ?? 0,
    enforce: row?.enforce ?? 0,
    jit_provisioning_enabled: row?.jit_provisioning_enabled ?? 0,
    jit_default_role_id: row?.jit_default_role_id ?? null,
  };
}

function toPublic(row: Awaited<ReturnType<typeof getSsoSettings>>) {
  return {
    issuer_url: row?.issuer_url ?? "",
    client_id: row?.client_id ?? "",
    has_client_secret: Boolean(row?.client_secret_enc),
    enabled: row?.enabled === 1,
    enforce: row?.enforce === 1,
    jit_provisioning_enabled: row?.jit_provisioning_enabled === 1,
    jit_default_role_id: row?.jit_default_role_id ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

/**
 * The SP metadata URL is returned from here rather than being assembled in the
 * browser, because only the server knows two things the client does not: this
 * tenant's slug (it is not in /api/me) and the PINNED public origin that
 * buildBaseUrl resolves — which is deliberately not window.location, so that a
 * spoofed Host header cannot influence what an admin hands to their IdP.
 */
async function spMetadataUrl(req: Request): Promise<string | null> {
  const tenant = await db.get<{ slug: string }>(
    "SELECT slug FROM tenants WHERE id = ?",
    [req.tenantId!],
  );
  if (!tenant) return null;
  const base = buildBaseUrl(req.protocol, req.get("host") ?? "");
  return `${base}/api/auth/sso/metadata?tenant=${encodeURIComponent(tenant.slug)}`;
}

router.get("/", async (req: Request, res: Response) => {
  res.json({
    ...toPublic(await getSsoSettings(db, req.tenantId!)),
    sp_metadata_url: await spMetadataUrl(req),
  });
});

router.put("/", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const body = req.body as Record<string, unknown>;

  const issuerUrl = typeof body.issuer_url === "string" ? body.issuer_url.trim() : undefined;
  const clientId = typeof body.client_id === "string" ? body.client_id.trim() : undefined;
  const clientSecret =
    typeof body.client_secret === "string" && body.client_secret.length > 0
      ? body.client_secret
      : undefined;
  const enabled = body.enabled === undefined ? undefined : body.enabled ? 1 : 0;
  const enforce = body.enforce === undefined ? undefined : body.enforce ? 1 : 0;
  const jitEnabled =
    body.jit_provisioning_enabled === undefined
      ? undefined
      : body.jit_provisioning_enabled
        ? 1
        : 0;
  // null is a meaningful value here ("grant no role"), so it is distinguished
  // from undefined ("leave unchanged") rather than folded together.
  let jitRoleId: number | null | undefined;
  if (body.jit_default_role_id !== undefined) {
    if (body.jit_default_role_id === null || body.jit_default_role_id === "") {
      jitRoleId = null;
    } else {
      const n = Number(body.jit_default_role_id);
      if (!Number.isFinite(n)) {
        res.status(400).json({ error: "invalid_jit_default_role_id" });
        return;
      }
      jitRoleId = n;
    }
  }

  if (issuerUrl !== undefined && issuerUrl !== "") {
    try {
      const u = new URL(issuerUrl);
      if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
        res.status(400).json({ error: "issuer_must_be_https" });
        return;
      }
    } catch {
      res.status(400).json({ error: "invalid_issuer_url" });
      return;
    }
  }

  const existing = await getSsoSettings(db, tenantId);
  const next = {
    issuer_url: issuerUrl ?? existing?.issuer_url ?? "",
    client_id: clientId ?? existing?.client_id ?? "",
    client_secret_enc: clientSecret
      ? encryptSecret(clientSecret)
      : existing?.client_secret_enc ?? "",
    enabled: enabled ?? existing?.enabled ?? 0,
    enforce: enforce ?? existing?.enforce ?? 0,
    jit_provisioning_enabled: jitEnabled ?? existing?.jit_provisioning_enabled ?? 0,
    jit_default_role_id:
      jitRoleId !== undefined ? jitRoleId : existing?.jit_default_role_id ?? null,
  };

  // Guard: cannot enable (or enforce) without a complete configuration.
  const complete = Boolean(next.issuer_url && next.client_id && next.client_secret_enc);
  if (next.enabled === 1 && !complete) {
    res.status(400).json({ error: "incomplete_config" });
    return;
  }
  if (next.enforce === 1 && next.enabled !== 1) {
    res.status(400).json({ error: "enforce_requires_enabled" });
    return;
  }
  // Mirrors the enforce/enabled guard, and matches the CHECK constraint that
  // pg-migrations/077 puts on the table — caught here so the admin gets a
  // named error instead of a constraint violation.
  if (next.jit_provisioning_enabled === 1 && next.enabled !== 1) {
    res.status(400).json({ error: "jit_requires_enabled" });
    return;
  }

  // The configured default role must exist in THIS tenant and must not be
  // privileged. Validated at save time so the admin finds out now; the login
  // path re-checks (services/sso.ts resolveJitDefaultRoleId) because a role's
  // slug can change after this row was written.
  if (next.jit_default_role_id != null) {
    const role = await db.get<{ id: number; slug: string | null }>(
      "SELECT id, slug FROM roles WHERE id = ? AND tenant_id = ?",
      [next.jit_default_role_id, tenantId],
    );
    if (!role) {
      res.status(400).json({ error: "invalid_jit_default_role_id" });
      return;
    }
    if (role.slug != null && PRIVILEGED_ROLE_SLUGS.includes(role.slug)) {
      res.status(400).json({ error: "jit_default_role_not_allowed" });
      return;
    }
  }

  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO tenant_sso_settings
       (tenant_id, issuer_url, client_id, client_secret_enc, enabled, enforce,
        jit_provisioning_enabled, jit_default_role_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       issuer_url = excluded.issuer_url,
       client_id = excluded.client_id,
       client_secret_enc = excluded.client_secret_enc,
       enabled = excluded.enabled,
       enforce = excluded.enforce,
       jit_provisioning_enabled = excluded.jit_provisioning_enabled,
       jit_default_role_id = excluded.jit_default_role_id,
       updated_at = excluded.updated_at`,
    [
      tenantId, next.issuer_url, next.client_id, next.client_secret_enc,
      next.enabled, next.enforce,
      next.jit_provisioning_enabled, next.jit_default_role_id, now,
    ],
  );

  if (existing) invalidateDiscoveryCache(existing.issuer_url, existing.client_id);
  invalidateDiscoveryCache(next.issuer_url, next.client_id);

  const saved = await getSsoSettings(db, tenantId);
  const beforeSnap = ssoSnapshot(existing);
  const afterSnap = ssoSnapshot(saved);
  const { changedFields, fieldChanges } = fieldChangesFrom(beforeSnap, afterSnap);
  // No row when the PUT re-submitted the same configuration, same rule as
  // everywhere else on this surface. Note that a ROTATED secret still shows up:
  // has_client_secret stays true, but the rotation is reported explicitly below
  // rather than being lost in an otherwise-empty diff.
  const secretRotated = Boolean(clientSecret);
  if (fieldChanges.length > 0 || secretRotated) {
    if (secretRotated) {
      changedFields.push("client_secret");
      fieldChanges.push({ field: "client_secret", old: "(previous)", new: "(rotated)" });
    }
    await writeAudit(db, {
      ...auditCtx(req),
      action: "sso.config.update",
      entityType: "tenant_sso_settings",
      entityId: String(tenantId),
      entityLabel: afterSnap.issuer_url ? String(afterSnap.issuer_url) : "SSO configuration",
      targetType: "tenant_sso_settings",
      targetId: tenantId,
      before: beforeSnap,
      after: afterSnap,
      changedFields,
      fieldChanges,
    });
  }

  res.json({
    ...toPublic(await getSsoSettings(db, tenantId)),
    sp_metadata_url: await spMetadataUrl(req),
  });
});

// Connection test: runs OIDC discovery against the saved config and reports
// the resolved endpoints. Does not touch enabled/enforce flags.
router.post("/test", async (req: Request, res: Response) => {
  const row = await getSsoSettings(db, req.tenantId!);
  if (!row || !row.issuer_url || !row.client_id || !row.client_secret_enc) {
    res.status(400).json({ ok: false, error: "incomplete_config" });
    return;
  }
  try {
    // Fresh discovery (bypass cache) so the test reflects reality right now.
    invalidateDiscoveryCache(row.issuer_url, row.client_id);
    await assertPublicIssuer(row.issuer_url); // SSRF guard
    const config = await oidc.discovery(
      new URL(row.issuer_url),
      row.client_id,
      decryptSecret(row.client_secret_enc),
    );
    const meta = config.serverMetadata();
    res.json({
      ok: true,
      issuer: meta.issuer,
      authorization_endpoint: meta.authorization_endpoint ?? null,
      token_endpoint: meta.token_endpoint ?? null,
    });
  } catch (err) {
    req.log.warn({ err }, "SSO discovery test failed");
    res.status(502).json({ ok: false, error: "discovery_failed" });
  }
});

export default router;
