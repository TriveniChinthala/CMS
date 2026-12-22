-- Super-admin MFA (platform login). Separate from tenant user tables because
-- auth_tokens.user_id FKs to users, and super_admins are not tenant-scoped.

CREATE TABLE IF NOT EXISTS super_admin_mfa_methods (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id      integer NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
  method        text NOT NULL CHECK (method IN ('email_otp', 'totp', 'security_text')),
  secret_enc    text,
  enabled       integer NOT NULL DEFAULT 1,
  verified_at   text,
  created_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (admin_id, method)
);

CREATE TABLE IF NOT EXISTS super_admin_registered_ips (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id      integer NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
  ip_address    text NOT NULL,
  user_agent    text,
  verified_via  text CHECK (verified_via IN ('email_otp', 'totp', 'security_text', 'first_setup')),
  first_seen_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  last_seen_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (admin_id, ip_address)
);

CREATE TABLE IF NOT EXISTS super_admin_mfa_otp (
  admin_id    integer PRIMARY KEY REFERENCES super_admins(id) ON DELETE CASCADE,
  token_hash  text NOT NULL,
  expires_at  text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0
);
