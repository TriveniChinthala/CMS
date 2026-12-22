// Public per-tenant SSO endpoints (OpenID Connect, Authorization Code + PKCE).
//
//   GET /api/auth/sso/start?tenant=<slug>  — redirect the browser to the IdP
//   GET /api/auth/sso/callback             — token exchange + session mint
//
//   GET /api/auth/sso/metadata?tenant=<slug>  — this SP's metadata XML
//
// Users are matched to existing users rows by email. When the tenant has
// enabled just-in-time provisioning (Roadmap #11, pg-migrations/077) an
// unmatched email has an account created for it on first login instead of
// being refused; with JIT off the behaviour is unchanged and unknown emails
// still get user_not_found.
//
// On any failure the browser is redirected back to /login?sso_error=<code>
// so the login page can show a friendly message.

import { Router, type IRouter, type Request, type Response } from "express";
import * as oidc from "openid-client";
import { db } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";
import {
  buildBaseUrl,
  buildRedirectUri,
  buildSpMetadataXml,
  getOidcConfiguration,
  getSsoSettings,
  isSsoUsable,
  jitProvisionSsoUser,
} from "../services/sso";
import { beginMfaPending, clientIp, decideUserMfa, recordKnownNetworkSkip } from "../services/mfa";

const router: IRouter = Router();

function loginRedirect(res: Response, slug: string, error: string): void {
  const qs = new URLSearchParams({ sso_error: error, tenant: slug });
  res.redirect(`/login?${qs.toString()}`);
}

router.get("/auth/sso/start", async (req: Request, res: Response) => {
  const slug = String(req.query.tenant ?? "").trim().toLowerCase();
  if (!slug) { loginRedirect(res, "", "bad_request"); return; }

  const tenant = (await db.get("SELECT id, slug, status FROM tenants WHERE slug = ?", [slug])) as
    | { id: number; slug: string; status: string }
    | undefined;
  if (!tenant || tenant.status !== "active") {
    loginRedirect(res, slug, "sso_not_available");
    return;
  }

  const settings = await getSsoSettings(db, tenant.id);
  if (!isSsoUsable(settings)) {
    loginRedirect(res, slug, "sso_not_available");
    return;
  }

  try {
    const config = await getOidcConfiguration(settings!);
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const redirectUri = buildRedirectUri(req.protocol, req.get("host") ?? "");

    req.session.sso = { state, nonce, codeVerifier, tenantId: tenant.id, redirectUri };

    const authUrl = oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    res.redirect(authUrl.href);
  } catch (err) {
    req.log.error({ err, tenant: slug }, "SSO start failed");
    loginRedirect(res, slug, "idp_unreachable");
  }
});

/**
 * Roadmap #11 — SP metadata, so an admin configuring Entra ID or Okta can
 * import this deployment's identifiers instead of copying them by hand.
 *
 * Deliberately unauthenticated, like /auth/sso/start: it is fetched while
 * setting SSO up, which is exactly when nobody can log in yet, and it contains
 * nothing secret — an entity id, a callback URL that is already public, and a
 * name-id format. The tenant NAME is the only tenant-owned value in it, and it
 * is already shown on that tenant's login page.
 *
 * Only active tenants are served, and the slug must resolve — so this cannot
 * be used to enumerate which slugs exist beyond what /auth/sso/start already
 * reveals.
 */
router.get("/auth/sso/metadata", async (req: Request, res: Response) => {
  const slug = String(req.query.tenant ?? "").trim().toLowerCase();
  if (!slug) {
    res.status(400).json({ error: "tenant_required" });
    return;
  }

  const tenant = (await db.get(
    "SELECT id, name, slug, status FROM tenants WHERE slug = ?",
    [slug],
  )) as { id: number; name: string; slug: string; status: string } | undefined;
  if (!tenant || tenant.status !== "active") {
    res.status(404).json({ error: "tenant_not_found" });
    return;
  }

  const xml = buildSpMetadataXml({
    baseUrl: buildBaseUrl(req.protocol, req.get("host") ?? ""),
    tenantSlug: tenant.slug,
    tenantName: tenant.name,
  });

  res.type("application/samlmetadata+xml");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="sp-metadata-${tenant.slug}.xml"`,
  );
  res.send(xml);
});

router.get("/auth/sso/callback", async (req: Request, res: Response) => {
  const pending = req.session.sso;
  // Always single-use.
  req.session.sso = undefined;

  if (!pending) {
    loginRedirect(res, "", "sso_session_expired");
    return;
  }

  const tenant = (await db.get(
    "SELECT id, name, slug, status FROM tenants WHERE id = ?",
    [pending.tenantId],
  )) as
    | { id: number; name: string; slug: string; status: string }
    | undefined;
  if (!tenant || tenant.status !== "active") {
    loginRedirect(res, tenant?.slug ?? "", "sso_not_available");
    return;
  }

  const settings = await getSsoSettings(db, tenant.id);
  if (!isSsoUsable(settings)) {
    loginRedirect(res, tenant.slug, "sso_not_available");
    return;
  }

  try {
    const config = await getOidcConfiguration(settings!);
    // Reconstruct the exact callback URL the IdP redirected to (query intact)
    // so openid-client can validate code/state against it.
    const currentUrl = new URL(
      `${pending.redirectUri}${req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : ""}`,
    );

    const tokens = await oidc.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: pending.codeVerifier,
      expectedState: pending.state,
      expectedNonce: pending.nonce,
    });

    const claims = tokens.claims();
    const email = typeof claims?.email === "string" ? claims.email.trim().toLowerCase() : "";
    if (!email) {
      loginRedirect(res, tenant.slug, "no_email_claim");
      return;
    }

    interface SsoUserRow {
      id: number;
      tenant_id: number;
      email: string;
      name: string;
      status: string;
      password_changed_at: string | null;
      default_landing: string;
    }
    const USER_FIELDS =
      "id, tenant_id, email, name, status, password_changed_at, default_landing";

    let user = (await db.get(
      `SELECT ${USER_FIELDS} FROM users WHERE tenant_id = ? AND email = ?`,
      [tenant.id, email],
    )) as SsoUserRow | undefined;

    if (!user) {
      // Roadmap #11 — just-in-time provisioning. Only reached AFTER
      // authorizationCodeGrant has validated the code, state and nonce, so the
      // email being provisioned is one the IdP asserted, not one the browser
      // offered. With JIT off this is exactly the previous behaviour.
      const jit = await jitProvisionSsoUser(
        getTenantDb(db, tenant.id),
        db,
        tenant.id,
        settings!,
        {
          email,
          name: typeof claims?.name === "string" ? claims.name : null,
        },
      );

      if (!jit.ok) {
        // Distinguished so the login page can say something useful, and so a
        // seat-limit problem is not reported to an admin as "that user does
        // not exist". jit_disabled keeps the original code for an unchanged
        // tenant.
        const code =
          jit.reason === "jit_disabled"
            ? "user_not_found"
            : jit.reason === "user_limit"
              ? "user_limit_reached"
              : "provisioning_failed";
        req.log.warn(
          { tenant: tenant.slug, email, reason: jit.reason },
          "SSO login: no matching user and JIT did not provision one",
        );
        loginRedirect(res, tenant.slug, code);
        return;
      }

      user = (await db.get(
        `SELECT ${USER_FIELDS} FROM users WHERE tenant_id = ? AND id = ?`,
        [tenant.id, jit.userId],
      )) as SsoUserRow | undefined;

      if (!user) {
        // Defensive: createUser reported success, so this cannot normally
        // happen. Fail the login rather than continuing without a user row.
        req.log.error({ tenant: tenant.slug, email }, "SSO JIT: provisioned user not readable");
        loginRedirect(res, tenant.slug, "provisioning_failed");
        return;
      }
      req.log.info(
        { tenant: tenant.slug, userId: user.id, email },
        "SSO login: user provisioned just-in-time",
      );
    }

    if (!user) {
      req.log.warn({ tenant: tenant.slug, email }, "SSO login: no matching user");
      loginRedirect(res, tenant.slug, "user_not_found");
      return;
    }
    if (user.status !== "active") {
      loginRedirect(res, tenant.slug, "account_disabled");
      return;
    }

    const ip = clientIp(req);
    const decision = await decideUserMfa(db, tenant.id, user.id, ip);
    if (decision.kind === "challenge") {
      await beginMfaPending(req, {
        actor: "user",
        userId: user.id,
        tenantId: tenant.id,
        remember: false,
        ip,
        email: user.email,
        tenantSlug: tenant.slug,
        purpose: decision.purpose,
      });
      req.log.info({ tenant: tenant.slug, userId: user.id }, "SSO login MFA required");
      res.redirect(`/login?tenant=${encodeURIComponent(tenant.slug)}&mfa=1`);
      return;
    }

    await db.run("UPDATE users SET last_login_at = ? WHERE id = ?", [
      new Date().toISOString(),
      user.id,
    ]);
    await recordKnownNetworkSkip(db, tenant.id, user.id);

    // Rotate the session id at the authentication boundary (prevents session
    // fixation — the pre-auth session survived a cross-site redirect chain).
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((e) => (e ? reject(e) : resolve())),
    );

    // Same session shape as password login (routes/auth.ts) so every
    // downstream check (stale-session, RBAC, delegation) behaves identically.
    req.session.userId = user.id;
    req.session.tenantId = tenant.id;
    req.session.userType = "user";
    req.session.passwordChangedAt = user.password_changed_at ?? undefined;

    req.log.info({ tenant: tenant.slug, userId: user.id }, "SSO login success");
    res.redirect(`/app/${user.default_landing || "tasks"}`);
  } catch (err) {
    req.log.error({ err, tenant: tenant.slug }, "SSO callback failed");
    loginRedirect(res, tenant.slug, "sso_failed");
  }
});

export default router;
