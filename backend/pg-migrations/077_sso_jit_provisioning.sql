-- ---------------------------------------------------------------------------
-- 077 — SSO just-in-time (JIT) provisioning (Roadmap #11)
--
-- Roadmap #11 reads "SAML 2.0 SSO with Azure AD/Okta. JIT provisioning. SP
-- metadata." Two of those three are worth being precise about before adding
-- any columns, because the roadmap line and the shipped code do not agree.
--
-- WHAT IS ACTUALLY SHIPPED IS OPENID CONNECT, NOT SAML 2.0. routes/sso.ts is
-- an OIDC Authorization Code + PKCE flow built on `openid-client`; services/
-- sso.ts does OIDC discovery against an issuer URL and stores an OAuth client
-- id + client secret. There is no SAML assertion, no ACS POST binding, no
-- signing certificate and no SAML library anywhere in the dependency tree —
-- verified by grep across backend/src and frontend/src before writing this.
-- Azure AD and Okta both speak OIDC, so the product capability the roadmap
-- line is really describing ("your users sign in with your corporate IdP")
-- is delivered; the protocol named in the line is not the one implemented.
--
-- This migration therefore adds JIT provisioning to the flow that EXISTS. It
-- does not add SAML. Converting the tenant SSO stack from OIDC to SAML 2.0 is
-- a much larger piece of work with its own migration (certificates, assertion
-- signature validation, an ACS POST endpoint) and it would be wrong to
-- half-start it here by adding SAML-shaped columns nothing reads.
--
-- ---------------------------------------------------------------------------
-- The gap being closed
-- ---------------------------------------------------------------------------
-- routes/sso.ts carries this comment at the top of the file:
--
--     Users are matched to existing users rows by email (no auto-provisioning).
--
-- and the callback correspondingly redirects to /login?sso_error=user_not_found
-- when an assertion authenticates an email with no `users` row. For a tenant
-- that already manages its people in Entra ID or Okta, that means every new
-- hire needs a second, manual account creation here before they can log in at
-- all — which is exactly the administrative burden SSO is bought to remove.
--
-- After this migration a tenant can opt in to having that row created on first
-- successful login instead.
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_sso_settings
  -- OFF by default, and deliberately so. Some tenants — in a regulated MLR
  -- context, most of them — want strictly pre-provisioned access: the set of
  -- people who can reach approved promotional material is itself a controlled
  -- list, and "anyone my IdP will authenticate" is a wider set than "anyone I
  -- have decided should see this". Defaulting to 0 also means this migration
  -- changes the behaviour of exactly zero existing tenants: every currently
  -- configured SSO tenant keeps the pre-provisioned-only semantics it has
  -- today until an admin explicitly turns this on.
  ADD COLUMN IF NOT EXISTS jit_provisioning_enabled integer NOT NULL DEFAULT 0;

ALTER TABLE tenant_sso_settings
  -- The role a JIT-created user is granted. NULL means "no role at all", which
  -- is a usable and safe state rather than an error: canReadNormal grants a
  -- roleless user nothing but the documents they created, so a JIT user with
  -- no default role lands in the app able to see essentially nothing until an
  -- admin assigns them something. That is the correct failure direction.
  --
  -- ON DELETE SET NULL rather than RESTRICT: deleting a role should not be
  -- blocked by an SSO setting pointing at it, and silently falling back to
  -- "no role" is the safe direction to fall. The alternative — leaving a
  -- dangling id — would have the JIT path grant a role that no longer exists
  -- or, worse, a recycled id belonging to a different role.
  ADD COLUMN IF NOT EXISTS jit_default_role_id integer
    REFERENCES roles(id) ON DELETE SET NULL;

DO $$
BEGIN
  -- JIT cannot be turned on without SSO itself being on. Without this a tenant
  -- could leave jit_provisioning_enabled = 1 on a disabled SSO config, and the
  -- flag would silently become live the moment someone re-enabled SSO for an
  -- unrelated reason. Same shape as the enforce/enabled guard that routes/
  -- admin/sso.ts already applies at the API layer, but expressed here so it
  -- holds for any writer.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_sso_jit_requires_enabled_check'
  ) THEN
    ALTER TABLE tenant_sso_settings
      ADD CONSTRAINT tenant_sso_jit_requires_enabled_check
      CHECK (jit_provisioning_enabled = 0 OR enabled = 1);
  END IF;
END $$;


-- ---------------------------------------------------------------------------
-- What is deliberately NOT here
-- ---------------------------------------------------------------------------
-- No `jit_default_division_id`. Division membership is mandatory at user
-- creation (routes/admin/users.ts returns `division_required`), and every
-- tenant is provisioned with a "Common" division (routes/platform.ts) that
-- getDivisionScopeForUser already treats as the shared, visible-to-everyone
-- one. A JIT user therefore joins Common, which is both the narrowest
-- meaningful placement and the one an admin would pick by hand. A configurable
-- default division would be a second knob controlling the same thing that
-- enforce_division_scope already governs.
--
-- No attribute-to-role MAPPING table (e.g. "IdP group X -> role Y"). That is a
-- genuinely useful feature and a genuinely separate one: it needs its own CRUD
-- surface, its own precedence rules when several groups match, and a decision
-- about whether it re-evaluates on every login or only at creation. Roadmap
-- #11 asks for JIT provisioning, and a single configurable default role is the
-- whole of what JIT provisioning requires. Shipping one column now does not
-- foreclose a mapping table later — it becomes the fallback when no mapping
-- matches.
--
-- No `jit_last_provisioned_at` or a JIT-specific audit column. Account
-- creation already produces an audit record through the normal audit path, and
-- users.created_at answers "when did this account appear".
