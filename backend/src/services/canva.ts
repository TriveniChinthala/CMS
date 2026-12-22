// ---------------------------------------------------------------------------
// Canva Connect API — configuration, OAuth (Authorization Code + PKCE) and
// per-user token storage. Roadmap #50.
//
// Every URL, parameter name, scope string and response field in this file comes
// from Canva's published Connect API documentation (canva.dev/docs/connect),
// checked against the live docs while this was written. They are stated here as
// named constants rather than inlined so that a future drift in Canva's API
// shows up as one edit in one place.
//
// ---------------------------------------------------------------------------
// This is NOT the same shape as services/crmOAuth.ts, and that matters
// ---------------------------------------------------------------------------
// crmOAuth.ts is a client_credentials grant: the server mints a token for
// itself, whenever it likes, with no human present. Canva Connect has no such
// grant. It is Authorization Code with PKCE — a consent screen a real person
// clicks, producing a token bound to THAT person's Canva account.
//
// The consequence runs through everything below: configuration is per TENANT
// (an admin registers the tenant's Canva Developer app), but tokens are per
// USER per tenant, and a token minted for user A must never be reachable from
// a request made by user B. getValidAccessToken is the only way to obtain a
// bearer token in this codebase and it takes a userId, so there is no call
// shape that can accidentally borrow someone else's connection.
//
// The SECRET-STORAGE convention is reused verbatim from crmOAuth.ts /
// emailConfig.ts / storageConfig.ts: AES-256-GCM, `v1:iv:tag:ciphertext`,
// scrypt-derived key over config.sessionSecret with a feature-specific salt.
// The salt below is new. Already taken elsewhere, and deliberately not reused:
//   sciagen-s3-secret-v1, sciagen-sso-secret-v1, sciagen-ses-secret-v1,
//   sciagen-smtp-secret-v1, sciagen-ms-graph-secret-v1, sciagen-crm-secret-v1,
//   sciagen-webhook-secret-v1.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { fetchWithRetry, formatNetworkError } from "./crmOAuth.js";

const CANVA_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-canva-secret-v1",
  32,
);

// ---------------------------------------------------------------------------
// Canva's published endpoints
// ---------------------------------------------------------------------------

/** Authorization endpoint — note this is www.canva.com, NOT api.canva.com. */
export const CANVA_AUTHORIZE_URL = "https://www.canva.com/api/oauth/authorize";
/** Token endpoint (authorization_code and refresh_token grants). */
export const CANVA_TOKEN_URL = "https://api.canva.com/rest/v1/oauth/token";
/** Base for every other Connect API call. */
export const CANVA_API_BASE = "https://api.canva.com/rest/v1";

/**
 * The scopes this integration requests, and why each one is needed. Canva
 * grants a subset if the user's plan or admin policy restricts them, so the
 * granted set is stored on the connection row rather than assumed.
 *
 *   design:content:write     create designs; run brand-template autofill
 *   design:content:read      export a design ("Save to CMS")
 *   design:meta:read         read an autofill job's resulting design metadata
 *   asset:read / asset:write upload CMS images into Canva so an autofill
 *                            image field can reference them by asset_id
 *   brandtemplate:meta:read  list the user's brand templates
 *   brandtemplate:content:read  read a template's dataset (its field keys)
 *   profile:read             show WHICH Canva account is connected, so a user
 *                            who consented with the wrong one can tell
 *
 * Deliberately NOT requested: folder:*, comment:*, collaboration:event. This
 * integration never touches folders or comments, and collaboration:event exists
 * only to receive webhooks — which, as documented in migration 079, carry no
 * event this feature could use.
 */
export const CANVA_SCOPES = [
  "design:content:write",
  "design:content:read",
  "design:meta:read",
  "asset:read",
  "asset:write",
  "brandtemplate:meta:read",
  "brandtemplate:content:read",
  "profile:read",
] as const;

export const CANVA_SCOPE_STRING = CANVA_SCOPES.join(" ");

/** Canva's authorize endpoint requires exactly this value. */
const CODE_CHALLENGE_METHOD = "S256";

/**
 * The path routes/canva.ts serves the OAuth callback on, relative to the API
 * root. Lives here rather than in either route module because BOTH need it and
 * they must not drift: routes/canva.ts implements it, and routes/admin/canva.ts
 * shows it to the admin as the URL to register on the Canva app. A mismatch
 * between those two is a setup failure with no useful error message.
 */
export const CANVA_CALLBACK_PATH = "/api/canva/callback";

/** How long a started-but-unfinished authorize attempt stays valid. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Refresh this far before the token actually expires. Canva currently issues
 * 4-hour tokens, but expires_in is read from the response rather than assumed,
 * and this margin covers clock skew plus the round trip of the call about to
 * be made with the token.
 */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Secret encryption — same AES-256-GCM envelope as crmOAuth/emailConfig
// ---------------------------------------------------------------------------

function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function decryptSecret(stored: string, key: Buffer): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function encryptCanvaSecret(plain: string): string {
  return encryptSecret(plain, CANVA_ENC_KEY);
}

export function decryptCanvaSecret(stored: string): string {
  return decryptSecret(stored, CANVA_ENC_KEY);
}

// ---------------------------------------------------------------------------
// Graceful degradation
// ---------------------------------------------------------------------------
// Mirrors services/aiClient.ts's AiUnavailableError contract: an unconfigured
// integration is a first-class, clearly-named state that every caller must
// handle, never a 500 and never a silent no-op that looks like success.
//
// Two distinct states, because the remedy is different and the person who can
// apply it is different:
//   CanvaNotConfiguredError — the TENANT has no Canva app registered. Only an
//                             admin can fix this.
//   CanvaNotConnectedError  — the tenant is fine, but THIS USER has not
//                             consented yet (or their refresh token died).
//                             Only that user can fix it, by connecting.
// ---------------------------------------------------------------------------

export class CanvaNotConfiguredError extends Error {
  readonly code = "canva_not_configured";
  constructor() {
    super(
      "No Canva app is configured for this tenant — a tenant administrator must " +
        "register the organisation's Canva Developer app before Canva features are available.",
    );
    this.name = "CanvaNotConfiguredError";
  }
}

export class CanvaNotConnectedError extends Error {
  readonly code = "canva_not_connected";
  constructor() {
    super(
      "Your Canva account is not connected — connect it from your profile to use Canva features.",
    );
    this.name = "CanvaNotConnectedError";
  }
}

/** A non-2xx from a Canva Connect endpoint, carrying Canva's own error code. */
export class CanvaApiError extends Error {
  constructor(
    readonly status: number,
    readonly canvaCode: string | null,
    message: string,
  ) {
    super(message);
    this.name = "CanvaApiError";
  }
}

// ---------------------------------------------------------------------------
// Tenant configuration
// ---------------------------------------------------------------------------

export interface CanvaSettingsRow {
  tenant_id: number;
  client_id: string;
  client_secret_enc: string | null;
  redirect_uri: string;
  default_brand_template_id: string | null;
  enabled: number;
  created_at: string;
  updated_at: string | null;
}

export interface PublicCanvaSettings {
  has_client_id: boolean;
  client_id: string;
  has_client_secret: boolean;
  redirect_uri: string;
  default_brand_template_id: string | null;
  enabled: boolean;
  /** Every required field present — independent of `enabled`. */
  complete: boolean;
  /** complete AND enabled: the state in which Canva features actually work. */
  ready: boolean;
  scopes: string[];
  updated_at: string | null;
}

export async function getCanvaSettings(tdb: TenantDb): Promise<CanvaSettingsRow | null> {
  return (
    (await tdb.get<CanvaSettingsRow>("SELECT * FROM tenant_canva_settings", [])) ?? null
  );
}

export function isCanvaConfigComplete(row: CanvaSettingsRow | null): boolean {
  return Boolean(
    row &&
      row.client_id?.trim() &&
      row.client_secret_enc &&
      row.redirect_uri?.trim(),
  );
}

export function isCanvaReady(row: CanvaSettingsRow | null): boolean {
  return isCanvaConfigComplete(row) && row?.enabled === 1;
}

/**
 * The admin-facing view. The client SECRET never appears here in any form —
 * not the plaintext and not the ciphertext — matching toPublicCrmOAuth and
 * toPublicS3. The client ID does appear, because it is not a secret: it travels
 * in the authorize URL query string on every connect.
 */
export function toPublicCanvaSettings(row: CanvaSettingsRow | null): PublicCanvaSettings {
  return {
    has_client_id: Boolean(row?.client_id?.trim()),
    client_id: row?.client_id ?? "",
    has_client_secret: Boolean(row?.client_secret_enc),
    redirect_uri: row?.redirect_uri ?? "",
    default_brand_template_id: row?.default_brand_template_id ?? null,
    enabled: row?.enabled === 1,
    complete: isCanvaConfigComplete(row),
    ready: isCanvaReady(row),
    scopes: [...CANVA_SCOPES],
    updated_at: row?.updated_at ?? null,
  };
}

/** Throws CanvaNotConfiguredError unless the tenant has a usable Canva app. */
export async function requireCanvaSettings(tdb: TenantDb): Promise<CanvaSettingsRow> {
  const row = await getCanvaSettings(tdb);
  if (!isCanvaReady(row)) throw new CanvaNotConfiguredError();
  return row!;
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

/**
 * A code_verifier meeting Canva's stated requirement: 43-128 characters drawn
 * from ASCII letters, digits and `-._~`, high entropy, unique per request.
 *
 * base64url of 32 random bytes is 43 characters and uses only [A-Za-z0-9-_],
 * which is a subset of the permitted alphabet — so the output is always
 * exactly at the minimum legal length with a full 256 bits behind it.
 */
export function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * The challenge Canva expects for code_challenge_method=S256: base64url of the
 * SHA-256 of the verifier's ASCII bytes, unpadded.
 */
export function codeChallengeFor(codeVerifier: string): string {
  return crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** CSRF `state`. Separate generator from the verifier on purpose: Canva's docs
 *  explicitly forbid deriving one from the other or storing one inside the
 *  other, and reusing a single value for both would do exactly that. */
export function generateOAuthState(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export interface AuthorizeUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}

/** Build the exact URL the browser is sent to for consent. */
export function buildAuthorizeUrl(opts: AuthorizeUrlOptions): string {
  const url = new URL(CANVA_AUTHORIZE_URL);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", CODE_CHALLENGE_METHOD);
  url.searchParams.set("scope", (opts.scopes ?? CANVA_SCOPES).join(" "));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  return url.href;
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

/** The documented 200 body of POST /rest/v1/oauth/token. */
export interface CanvaTokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

function basicAuthHeader(clientId: string, clientSecret: string): string {
  return "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
}

/**
 * Endpoint overrides.
 *
 * Production never passes these — the defaults above ARE Canva's endpoints.
 * They exist because this repo's test convention (see tests/webhooks.test.ts:
 * "A mocked fetch would agree with whatever this code does") is to point the
 * real code at a real loopback HTTP server rather than to stub `fetch`. That
 * only works if the base URL is a parameter, and it keeps the exercised code
 * path — headers, Basic auth encoding, form encoding, error parsing — the same
 * one production runs.
 */
export interface CanvaEndpoints {
  tokenUrl?: string;
  apiBase?: string;
}

async function postToken(
  clientId: string,
  clientSecret: string,
  body: URLSearchParams,
  label: string,
  tokenUrl: string = CANVA_TOKEN_URL,
): Promise<CanvaTokenResponse> {
  let res: Response;
  try {
    res = await fetchWithRetry(tokenUrl, {
      method: "POST",
      headers: {
        // Canva documents Basic auth as the way to present client credentials
        // at this endpoint (client_id/client_secret in the body is offered as
        // an alternative). Basic keeps the secret out of the body, which is
        // also what crmOAuth.ts defaults to.
        Authorization: basicAuthHeader(clientId, clientSecret),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
  } catch (e) {
    const msg = formatNetworkError(e, `canva_${label}`);
    logger.warn({ err: msg }, "canva token request failed");
    throw new CanvaApiError(0, null, msg);
  }

  const json = (await res.json().catch(() => ({}))) as Partial<CanvaTokenResponse> & {
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !json.access_token || !json.refresh_token) {
    // Canva's documented OAuth error codes: invalid_grant, invalid_client,
    // unauthorized_client, unsupported_grant_type, invalid_scope,
    // too_many_requests.
    const code = json.error ?? null;
    const msg = json.error_description || json.error || `canva_token_http_${res.status}`;
    logger.warn({ status: res.status, code }, "canva token exchange failed");
    throw new CanvaApiError(res.status, code, msg);
  }

  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    token_type: json.token_type ?? "Bearer",
    // Fall back to Canva's current documented 4 hours only if the field is
    // missing entirely; the response value always wins when present.
    expires_in: typeof json.expires_in === "number" ? json.expires_in : 14400,
    scope: typeof json.scope === "string" ? json.scope : "",
  };
}

/** grant_type=authorization_code — completes the PKCE flow. */
export async function exchangeCodeForTokens(opts: {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  tokenUrl?: string;
}): Promise<CanvaTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
  });
  return postToken(
    opts.clientId,
    opts.clientSecret,
    body,
    "authorization_code",
    opts.tokenUrl,
  );
}

/**
 * grant_type=refresh_token.
 *
 * Canva's refresh tokens are SINGLE USE — the docs state each one "can only be
 * used once" — so the caller MUST persist the new refresh_token from the
 * response. persistRefreshedTokens below is the only caller and does exactly
 * that, inside the same await as the exchange.
 */
export async function refreshAccessToken(opts: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  tokenUrl?: string;
}): Promise<CanvaTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: opts.refreshToken,
  });
  return postToken(opts.clientId, opts.clientSecret, body, "refresh_token", opts.tokenUrl);
}

// ---------------------------------------------------------------------------
// Per-user connection storage
// ---------------------------------------------------------------------------

export interface CanvaConnectionRow {
  id: number;
  tenant_id: number;
  user_id: number;
  access_token_enc: string;
  refresh_token_enc: string;
  scope: string;
  expires_at: string;
  canva_user_id: string | null;
  canva_display_name: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface PublicCanvaConnection {
  connected: boolean;
  canva_user_id: string | null;
  canva_display_name: string | null;
  scopes: string[];
  expires_at: string | null;
  connected_at: string | null;
}

/** UTC 'YYYY-MM-DD HH:MM:SS', the timestamp convention used across this schema. */
export function toSqlTimestamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

export function parseSqlTimestamp(s: string): number {
  // Stored values are UTC without a zone marker; `Z` makes that explicit so
  // the parse does not drift with the server's local timezone.
  return Date.parse(s.includes("T") ? s : `${s.replace(" ", "T")}Z`);
}

/**
 * The user's own view of their connection. Carries no token material of any
 * kind — not the plaintext, not the ciphertext — for the same reason
 * toPublicCanvaSettings omits the client secret.
 */
export function toPublicCanvaConnection(row: CanvaConnectionRow | null): PublicCanvaConnection {
  return {
    connected: Boolean(row),
    canva_user_id: row?.canva_user_id ?? null,
    canva_display_name: row?.canva_display_name ?? null,
    scopes: row?.scope ? row.scope.split(/\s+/).filter(Boolean) : [],
    expires_at: row?.expires_at ?? null,
    connected_at: row?.created_at ?? null,
  };
}

export async function getUserConnection(
  tdb: TenantDb,
  userId: number,
): Promise<CanvaConnectionRow | null> {
  return (
    (await tdb.get<CanvaConnectionRow>(
      "SELECT * FROM user_canva_connections WHERE user_id = ?",
      [userId],
    )) ?? null
  );
}

export async function deleteUserConnection(tdb: TenantDb, userId: number): Promise<boolean> {
  const r = await tdb.run("DELETE FROM user_canva_connections WHERE user_id = ?", [userId]);
  return (r.changes ?? 0) > 0;
}

/**
 * Store (or replace) a user's tokens. Called on first consent and again on
 * every refresh, because Canva rotates the refresh token each time.
 *
 * tenant_id is injected by the tenantDb wrapper on INSERT and asserted as a
 * predicate on UPDATE, so there is no code path here that can write a row for
 * one tenant while serving another.
 */
export async function saveUserConnection(
  tdb: TenantDb,
  userId: number,
  tokens: CanvaTokenResponse,
  identity?: { canvaUserId?: string | null; displayName?: string | null },
): Promise<void> {
  const now = new Date();
  const expiresAt = toSqlTimestamp(new Date(now.getTime() + tokens.expires_in * 1000));
  const existing = await getUserConnection(tdb, userId);

  if (existing) {
    await tdb.run(
      `UPDATE user_canva_connections
          SET access_token_enc = ?, refresh_token_enc = ?, scope = ?, expires_at = ?,
              canva_user_id = COALESCE(?, canva_user_id),
              canva_display_name = COALESCE(?, canva_display_name),
              updated_at = ?
        WHERE user_id = ?`,
      [
        encryptCanvaSecret(tokens.access_token),
        encryptCanvaSecret(tokens.refresh_token),
        tokens.scope,
        expiresAt,
        identity?.canvaUserId ?? null,
        identity?.displayName ?? null,
        toSqlTimestamp(now),
        userId,
      ],
    );
    return;
  }

  await tdb.run(
    `INSERT INTO user_canva_connections
       (user_id, access_token_enc, refresh_token_enc, scope, expires_at,
        canva_user_id, canva_display_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      encryptCanvaSecret(tokens.access_token),
      encryptCanvaSecret(tokens.refresh_token),
      tokens.scope,
      expiresAt,
      identity?.canvaUserId ?? null,
      identity?.displayName ?? null,
    ],
  );
}

/**
 * The single entry point for obtaining a bearer token for a Canva API call.
 *
 * Nothing else in this codebase decrypts a Canva access token, and this
 * function takes a userId, so "whose token is this" is answered at every call
 * site by construction. Passing user B's id returns user B's token or throws —
 * it can never return user A's.
 *
 * Refreshes (and persists the rotated refresh token) when the stored token is
 * within REFRESH_MARGIN_MS of expiry. A refresh that Canva rejects with
 * invalid_grant means the refresh token is spent or revoked: the row is deleted
 * and CanvaNotConnectedError is raised, so the user is told to reconnect rather
 * than left with a row that will fail forever.
 */
export async function getValidAccessToken(
  tdb: TenantDb,
  userId: number,
  opts: { now?: number; tokenUrl?: string } = {},
): Promise<string> {
  const settings = await requireCanvaSettings(tdb);
  const row = await getUserConnection(tdb, userId);
  if (!row) throw new CanvaNotConnectedError();

  const now = opts.now ?? Date.now();
  const expiresAtMs = parseSqlTimestamp(row.expires_at);
  if (Number.isFinite(expiresAtMs) && expiresAtMs - REFRESH_MARGIN_MS > now) {
    return decryptCanvaSecret(row.access_token_enc);
  }

  const clientSecret = decryptCanvaSecret(settings.client_secret_enc!);
  let refreshed: CanvaTokenResponse;
  try {
    refreshed = await refreshAccessToken({
      clientId: settings.client_id,
      clientSecret,
      refreshToken: decryptCanvaSecret(row.refresh_token_enc),
      tokenUrl: opts.tokenUrl,
    });
  } catch (e) {
    if (e instanceof CanvaApiError && e.canvaCode === "invalid_grant") {
      // Spent, revoked, or invalidated by the user changing their Canva
      // password. The stored row is now permanently useless — drop it so the
      // UI shows "not connected" and offers the one action that helps.
      await deleteUserConnection(tdb, userId);
      throw new CanvaNotConnectedError();
    }
    throw e;
  }

  await saveUserConnection(tdb, userId, refreshed);
  return refreshed.access_token;
}

// ---------------------------------------------------------------------------
// In-flight PKCE state
// ---------------------------------------------------------------------------

export interface CanvaOAuthStateRow {
  id: number;
  tenant_id: number;
  user_id: number;
  state: string;
  code_verifier_enc: string;
  redirect_uri: string;
  return_to: string | null;
  created_at: string;
  expires_at: string;
}

/**
 * Start an authorize attempt: persist the verifier (encrypted) against a fresh
 * random state and return the URL to send the browser to.
 *
 * The verifier is never returned to the caller and never reaches the browser —
 * Canva's docs require that it "must not be accessible by the user or their
 * browser", which is why it is not in a cookie, not in the session payload sent
 * to the client, and not encoded into `state`.
 */
export async function startAuthorization(
  tdb: TenantDb,
  userId: number,
  opts: { returnTo?: string | null; now?: number } = {},
): Promise<{ authorizeUrl: string; state: string }> {
  const settings = await requireCanvaSettings(tdb);

  const state = generateOAuthState();
  const codeVerifier = generateCodeVerifier();
  const now = opts.now ?? Date.now();

  await tdb.run(
    `INSERT INTO canva_oauth_states
       (user_id, state, code_verifier_enc, redirect_uri, return_to, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      userId,
      state,
      encryptCanvaSecret(codeVerifier),
      settings.redirect_uri,
      opts.returnTo ?? null,
      toSqlTimestamp(new Date(now + OAUTH_STATE_TTL_MS)),
    ],
  );

  return {
    state,
    authorizeUrl: buildAuthorizeUrl({
      clientId: settings.client_id,
      redirectUri: settings.redirect_uri,
      state,
      codeChallenge: codeChallengeFor(codeVerifier),
    }),
  };
}

export type ConsumeStateFailure =
  | "state_not_found"
  | "state_expired"
  | "state_user_mismatch";

export type ConsumeStateResult =
  | { ok: true; codeVerifier: string; redirectUri: string; returnTo: string | null }
  | { ok: false; reason: ConsumeStateFailure };

/**
 * Validate and single-use-consume a `state` returned by Canva.
 *
 * Three checks, all of which must pass:
 *   1. the state exists (and is scoped to this tenant by the tenantDb wrapper),
 *   2. it has not expired,
 *   3. it belongs to the user whose session is making the callback request.
 *
 * (3) is the one that is easy to omit and expensive to omit. Without it, a
 * user who obtains another user's `state` value could complete that flow inside
 * their own session and have the resulting tokens — minted against the OTHER
 * person's Canva consent — written to their own row.
 *
 * The row is deleted whether or not the checks pass, so a state is consumable
 * exactly once either way and a failed attempt cannot be retried.
 */
export async function consumeAuthorizationState(
  tdb: TenantDb,
  state: string,
  userId: number,
  opts: { now?: number } = {},
): Promise<ConsumeStateResult> {
  const row = await tdb.get<CanvaOAuthStateRow>(
    "SELECT * FROM canva_oauth_states WHERE state = ?",
    [state],
  );
  if (!row) return { ok: false, reason: "state_not_found" };

  await tdb.run("DELETE FROM canva_oauth_states WHERE id = ?", [row.id]);

  if (row.user_id !== userId) return { ok: false, reason: "state_user_mismatch" };

  const now = opts.now ?? Date.now();
  const expiresAtMs = parseSqlTimestamp(row.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
    return { ok: false, reason: "state_expired" };
  }

  return {
    ok: true,
    codeVerifier: decryptCanvaSecret(row.code_verifier_enc),
    redirectUri: row.redirect_uri,
    returnTo: row.return_to,
  };
}

/** Housekeeping for abandoned flows. Safe to call at any time. */
export async function purgeExpiredOAuthStates(
  tdb: TenantDb,
  opts: { now?: number } = {},
): Promise<number> {
  const r = await tdb.run("DELETE FROM canva_oauth_states WHERE expires_at <= ?", [
    toSqlTimestamp(new Date(opts.now ?? Date.now())),
  ]);
  return r.changes ?? 0;
}

/**
 * `return_to` comes back through a third party, so it is treated as hostile:
 * only a same-origin absolute PATH is accepted. Anything with a scheme, a
 * host, or a protocol-relative `//` prefix is dropped in favour of the
 * fallback, which is what makes this callback useless as an open redirect.
 */
export function safeReturnTo(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v.startsWith("/")) return fallback;
  if (v.startsWith("//")) return fallback;
  if (/[\r\n]/.test(v)) return fallback;
  return v;
}
