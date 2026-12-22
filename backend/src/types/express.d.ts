import type { TenantDb } from "../db/pg/tenantDb";

declare module "express-session" {
  interface SessionData {
    tenantId?: number;
    userId?: number;
    adminId?: number;
    userType?: "user" | "admin";
    // Step 22b: snapshot of users.password_changed_at at login time.
    // requireUser destroys the session if this no longer matches the DB,
    // which is how we invalidate "other sessions" after a password change
    // (the session that performed the change updates its own snapshot in
    // the same request, so it stays alive on this device).
    passwordChangedAt?: string;
    // Set when a super-admin is impersonating a tenant user ("Log in as").
    // Presence of this field is what authorises POST /auth/impersonation/exit
    // to restore the super-admin session without re-entering credentials.
    impersonatorAdminId?: number;
    // In-flight OIDC SSO handshake state (set by /auth/sso/start, consumed
    // and cleared by /auth/sso/callback).
    sso?: {
      state: string;
      nonce: string;
      codeVerifier: string;
      tenantId: number;
      redirectUri: string;
    };
    // Set after password success when MFA is required. No userId/userType is
    // written until MFA completes, so requireUser still rejects the session.
    mfaPending?: {
      actor: "user" | "admin";
      userId: number;
      adminId?: number;
      tenantId: number;
      remember: boolean;
      ip: string;
      email: string;
      tenantSlug: string;
      purpose: "setup" | "challenge";
      totpSecret?: string;
    };
    // Logged-in authenticator enrollment (secret held until confirm).
    totpSetupSecret?: string;
    // Step-up: Login Security page. Set after password re-verify; GET/PUT
    // /api/admin/mfa require this timestamp to be recent.
    mfaSettingsUnlockedAt?: number;
    // Step-up: Super Admin email configuration. Set after password re-verify;
    // GET/PUT /api/platform/tenants/:id/email-config require this timestamp.
    emailConfigUnlockedAt?: number;
  }
}

declare global {
  namespace Express {
    interface Request {
      tenantId?: number;
      tenantDb?: TenantDb;
      /**
       * Innovation Feature 7. Set ONLY by requireAgencyContext in
       * routes/portal/agency.ts, which re-reads it from the database on every
       * request. Never populated from client input, and never set outside the
       * agency portal router.
       */
      agency?: import("../services/agency/agency-service").AgencyContext;
      /** Tenant's upload limit in MB, set by the asset upload middleware. */
      maxUploadMb?: number;
      id?: string | number;
      /** Set by requireMcpApiKey (backend/src/mcp) — the authenticated key's row id, for audit logging. */
      mcpApiKeyId?: number;
    }
  }
}

export {};
