import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import {
  TEST_URL,
  makeDb,
  ensurePgMigrations,
  withRollback,
} from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  CANVA_AUTHORIZE_URL,
  CANVA_SCOPE_STRING,
  CanvaApiError,
  CanvaNotConfiguredError,
  CanvaNotConnectedError,
  buildAuthorizeUrl,
  codeChallengeFor,
  consumeAuthorizationState,
  decryptCanvaSecret,
  deleteUserConnection,
  encryptCanvaSecret,
  exchangeCodeForTokens,
  generateCodeVerifier,
  generateOAuthState,
  getCanvaSettings,
  getUserConnection,
  getValidAccessToken,
  isCanvaConfigComplete,
  isCanvaReady,
  parseSqlTimestamp,
  purgeExpiredOAuthStates,
  refreshAccessToken,
  requireCanvaSettings,
  safeReturnTo,
  saveUserConnection,
  startAuthorization,
  toPublicCanvaConnection,
  toPublicCanvaSettings,
  toSqlTimestamp,
  type CanvaTokenResponse,
} from "../src/services/canva.ts";
import { decryptCrmSecret } from "../src/services/crmOAuth.ts";
import {
  buildExportFormat,
  createAutofillJob,
  createExportJob,
  downloadExport,
  getExportJob,
  listBrandTemplates,
  getBrandTemplateDataset,
} from "../src/services/canvaApi.ts";
import {
  buildAutofillPlan,
  canvaExportFileName,
  indexedClaimNumber,
  isCanvaUploadableImage,
  normaliseKey,
  type CanvaSeedContent,
} from "../src/services/canvaDocument.ts";

// ---------------------------------------------------------------------------
// Canva Connect integration — Roadmap #50.
//
// WHAT THESE TESTS CAN AND CANNOT PROVE
//
// There are no Canva Developer app credentials in this environment, so nothing
// here talks to api.canva.com. Every HTTP assertion below runs against a REAL
// local server on 127.0.0.1 that speaks the request/response shapes taken from
// Canva's published Connect API documentation — the same approach, and for the
// same stated reason, as tests/webhooks.test.ts ("A mocked fetch would agree
// with whatever this code does"). Pointing the real client at a real socket
// exercises the Basic auth encoding, the form encoding, the header names and
// the error parsing exactly as production would.
//
// What that PROVES: this client sends what Canva documents and correctly reads
// what Canva documents.
// What it CANNOT prove: that Canva's live service behaves as documented. That
// is unverifiable here and is reported as unverified rather than claimed.
//
// The PKCE challenge test below is the one place with an external oracle: it
// uses the worked example published in RFC 7636 Appendix B, so a wrong S256
// implementation fails against a constant this codebase did not produce.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

type Db = ReturnType<typeof makeDb>;

interface Fixture {
  tenantId: number;
  tdb: TenantDb;
  userA: number;
  userB: number;
}

async function seed(db: Db, label: string): Promise<Fixture> {
  const rid = `${label}${Math.random().toString(36).slice(2, 8)}`;
  const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);
  const tenantId = num(
    await db.run("INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')", [
      `Canva ${rid}`,
      `canva-${rid}`,
    ]),
  );
  const userA = num(
    await db.run(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', 'User A', 'active')",
      [tenantId, `a-${rid}@canva.test`],
    ),
  );
  const userB = num(
    await db.run(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', 'User B', 'active')",
      [tenantId, `b-${rid}@canva.test`],
    ),
  );
  return { tenantId, tdb: getTenantDb(db, tenantId), userA, userB };
}

async function configureCanva(
  fx: Pick<Fixture, "tdb">,
  over: { clientId?: string; secret?: string | null; redirectUri?: string; enabled?: number } = {},
): Promise<void> {
  await fx.tdb.run(
    `INSERT INTO tenant_canva_settings
       (client_id, client_secret_enc, redirect_uri, default_brand_template_id, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      over.clientId ?? "OCABC12-DeF",
      over.secret === null ? null : encryptCanvaSecret(over.secret ?? "cnvcaTESTSECRET"),
      over.redirectUri ?? "https://cms.example.test/api/canva/callback",
      null,
      over.enabled ?? 1,
      new Date().toISOString(),
    ],
  );
}

function tokenResponse(over: Partial<CanvaTokenResponse> = {}): CanvaTokenResponse {
  return {
    access_token: "at_initial",
    refresh_token: "rt_initial",
    token_type: "Bearer",
    expires_in: 14400,
    scope: CANVA_SCOPE_STRING,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A loopback stand-in for api.canva.com, speaking documented shapes only.
// ---------------------------------------------------------------------------

interface ReceivedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
}

interface FakeCanva {
  origin: string;
  tokenUrl: string;
  apiBase: string;
  received: ReceivedRequest[];
  /** Queue a canned reply for the next request to `path` (exact match). */
  reply: (method: string, path: string, status: number, body: unknown) => void;
  close: () => Promise<void>;
}

async function startFakeCanva(): Promise<FakeCanva> {
  const received: ReceivedRequest[] = [];
  const queues = new Map<string, { status: number; body: unknown }[]>();
  const key = (m: string, p: string) => `${m.toUpperCase()} ${p}`;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      received.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        rawBody,
      });
      const path = (req.url ?? "").split("?")[0] ?? "";
      const q = queues.get(key(req.method ?? "", path));
      const next = q?.shift();
      if (!next) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "not_found", message: `no canned reply for ${req.method} ${path}` }));
        return;
      }
      res.writeHead(next.status, { "Content-Type": "application/json" });
      res.end(typeof next.body === "string" ? next.body : JSON.stringify(next.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    tokenUrl: `${origin}/rest/v1/oauth/token`,
    apiBase: `${origin}/rest/v1`,
    received,
    reply(method, path, status, body) {
      const k = key(method, path);
      if (!queues.has(k)) queues.set(k, []);
      queues.get(k)!.push({ status, body });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

describe("canva PKCE", () => {
  it("generates a code_verifier meeting Canva's stated requirements", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const v = generateCodeVerifier();
      // Canva: "between 43 and 128 characters long", ASCII letters, numbers
      // and - . _ ~ only.
      assert.ok(v.length >= 43 && v.length <= 128, `bad length ${v.length}`);
      assert.match(v, /^[A-Za-z0-9\-._~]+$/, `illegal characters in ${v}`);
      // "unique for each request"
      assert.equal(seen.has(v), false, "code_verifier repeated");
      seen.add(v);
    }
  });

  it("computes the S256 challenge matching the RFC 7636 Appendix B worked example", () => {
    // This constant comes from the PKCE RFC, not from this codebase. A wrong
    // hash, encoding or padding choice fails here.
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    assert.equal(codeChallengeFor(verifier), expected);
  });

  it("the challenge is unpadded base64url of SHA-256 over the verifier's ASCII bytes", () => {
    const v = generateCodeVerifier();
    const independent = crypto.createHash("sha256").update(v, "ascii").digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    assert.equal(codeChallengeFor(v), independent);
    assert.equal(codeChallengeFor(v).includes("="), false, "challenge must be unpadded");
  });

  it("state and code_verifier are independently generated", () => {
    // Canva's docs: state "must not be used to store the code_verifier value".
    for (let i = 0; i < 50; i += 1) {
      const s = generateOAuthState();
      const v = generateCodeVerifier();
      assert.notEqual(s, v);
      assert.equal(s.includes(v), false);
      assert.equal(v.includes(s), false);
    }
  });

  it("buildAuthorizeUrl emits exactly the documented authorize parameters", () => {
    const verifier = generateCodeVerifier();
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "OCABC12-DeF",
        redirectUri: "https://cms.example.test/api/canva/callback",
        state: "st-123",
        codeChallenge: codeChallengeFor(verifier),
      }),
    );

    assert.equal(`${url.origin}${url.pathname}`, CANVA_AUTHORIZE_URL);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("code_challenge"), codeChallengeFor(verifier));
    assert.equal(url.searchParams.get("client_id"), "OCABC12-DeF");
    assert.equal(url.searchParams.get("state"), "st-123");
    assert.equal(
      url.searchParams.get("redirect_uri"),
      "https://cms.example.test/api/canva/callback",
    );
    // Space-separated scope list, per the docs.
    const scopes = (url.searchParams.get("scope") ?? "").split(" ");
    for (const required of [
      "design:content:write",
      "design:content:read",
      "design:meta:read",
      "brandtemplate:meta:read",
      "brandtemplate:content:read",
      "asset:write",
    ]) {
      assert.ok(scopes.includes(required), `missing scope ${required}`);
    }

    // The verifier itself must never appear in what the browser is handed.
    assert.equal(url.href.includes(verifier), false, "code_verifier leaked into the authorize URL");
  });
});

// ---------------------------------------------------------------------------
// OAuth state round trip
// ---------------------------------------------------------------------------

describe("canva OAuth state round trip", () => {
  it("persists a verifier that reproduces the challenge in the authorize URL", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "state");
      await configureCanva(fx);

      const { authorizeUrl, state } = await startAuthorization(fx.tdb, fx.userA, {
        returnTo: "/app/documents/7",
      });
      const challengeSent = new URL(authorizeUrl).searchParams.get("code_challenge")!;

      // Stored ciphertext, not plaintext.
      const stored = await fx.tdb.get<{ code_verifier_enc: string }>(
        "SELECT code_verifier_enc FROM canva_oauth_states WHERE state = ?",
        [state],
      );
      assert.ok(stored);
      assert.match(stored!.code_verifier_enc, /^v1:/);

      const consumed = await consumeAuthorizationState(fx.tdb, state, fx.userA);
      assert.equal(consumed.ok, true);
      if (!consumed.ok) return;

      // THE round-trip property: the verifier that comes back out is the one
      // that produced the challenge that went to Canva.
      assert.equal(codeChallengeFor(consumed.codeVerifier), challengeSent);
      assert.equal(consumed.returnTo, "/app/documents/7");
      assert.equal(consumed.redirectUri, "https://cms.example.test/api/canva/callback");
    });
  });

  it("a state is single-use", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "once");
      await configureCanva(fx);
      const { state } = await startAuthorization(fx.tdb, fx.userA);

      assert.equal((await consumeAuthorizationState(fx.tdb, state, fx.userA)).ok, true);
      const second = await consumeAuthorizationState(fx.tdb, state, fx.userA);
      assert.equal(second.ok, false);
      if (!second.ok) assert.equal(second.reason, "state_not_found");
    });
  });

  it("user B cannot consume user A's state — and it is burned either way", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "xuser");
      await configureCanva(fx);
      const { state } = await startAuthorization(fx.tdb, fx.userA);

      const hijack = await consumeAuthorizationState(fx.tdb, state, fx.userB);
      assert.equal(hijack.ok, false);
      if (!hijack.ok) assert.equal(hijack.reason, "state_user_mismatch");

      // Burned: even the rightful owner cannot now complete the hijacked flow,
      // which is the safe direction to fail.
      const later = await consumeAuthorizationState(fx.tdb, state, fx.userA);
      assert.equal(later.ok, false);
    });
  });

  it("rejects an expired state and purges it", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "exp");
      await configureCanva(fx);
      const past = Date.now() - 60 * 60 * 1000;
      const { state } = await startAuthorization(fx.tdb, fx.userA, { now: past });

      const consumed = await consumeAuthorizationState(fx.tdb, state, fx.userA);
      assert.equal(consumed.ok, false);
      if (!consumed.ok) assert.equal(consumed.reason, "state_expired");
    });
  });

  it("purgeExpiredOAuthStates removes only the expired rows", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "purge");
      await configureCanva(fx);
      await startAuthorization(fx.tdb, fx.userA, { now: Date.now() - 60 * 60 * 1000 });
      const fresh = await startAuthorization(fx.tdb, fx.userA);

      const removed = await purgeExpiredOAuthStates(fx.tdb);
      assert.equal(removed, 1);

      const still = await fx.tdb.get("SELECT id FROM canva_oauth_states WHERE state = ?", [
        fresh.state,
      ]);
      assert.ok(still, "the unexpired state must survive the purge");
    });
  });

  it("a state started in tenant A is invisible in tenant B", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "tenA");
      const b = await seed(db, "tenB");
      await configureCanva(a);
      await configureCanva(b);

      const { state } = await startAuthorization(a.tdb, a.userA);

      const crossTenant = await consumeAuthorizationState(b.tdb, state, b.userA);
      assert.equal(crossTenant.ok, false);
      if (!crossTenant.ok) assert.equal(crossTenant.reason, "state_not_found");

      // And it is still usable in its own tenant — tenant B's failed attempt
      // must not have burned tenant A's row.
      const own = await consumeAuthorizationState(a.tdb, state, a.userA);
      assert.equal(own.ok, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Secret storage
// ---------------------------------------------------------------------------

describe("canva secret storage", () => {
  it("round-trips AES-256-GCM with the Canva salt", () => {
    const enc = encryptCanvaSecret("cnvcaSUPERSECRET");
    assert.match(enc, /^v1:/);
    assert.equal(decryptCanvaSecret(enc), "cnvcaSUPERSECRET");
  });

  it("uses a salt distinct from every other feature's", () => {
    // If services/canva.ts had reused sciagen-crm-secret-v1, this would decrypt
    // cleanly and the assertion would fail. It is the salt separation itself
    // being tested, not the cipher.
    const enc = encryptCanvaSecret("cnvcaSUPERSECRET");
    assert.throws(
      () => decryptCrmSecret(enc),
      /unable to authenticate|bad decrypt|Unsupported state/i,
      "the Canva salt must not derive the same key as the CRM salt",
    );
  });

  it("rejects a malformed envelope rather than returning junk", () => {
    assert.throws(() => decryptCanvaSecret("v2:a:b:c"), /bad_secret_format/);
    assert.throws(() => decryptCanvaSecret("nonsense"), /bad_secret_format/);
  });

  it("toPublicCanvaSettings never exposes the client secret in any form", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "pub");
      await configureCanva(fx, { secret: "cnvcaNEVERSHOWME" });
      const row = await getCanvaSettings(fx.tdb);
      const pub = toPublicCanvaSettings(row);

      assert.equal(pub.has_client_secret, true);
      assert.equal("client_secret" in pub, false);
      assert.equal("client_secret_enc" in pub, false);
      assert.equal(JSON.stringify(pub).includes("cnvcaNEVERSHOWME"), false);
      assert.equal(JSON.stringify(pub).includes(row!.client_secret_enc!), false);
      // The client ID is not a secret — it travels in the authorize URL.
      assert.equal(pub.client_id, "OCABC12-DeF");
    });
  });

  it("toPublicCanvaConnection never exposes token material", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "pubconn");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({
        access_token: "at_SECRET_VALUE",
        refresh_token: "rt_SECRET_VALUE",
      }), { canvaUserId: "canva-u-1", displayName: "Ada" });

      const pub = toPublicCanvaConnection(await getUserConnection(fx.tdb, fx.userA));
      assert.equal(pub.connected, true);
      assert.equal(pub.canva_display_name, "Ada");
      const json = JSON.stringify(pub);
      assert.equal(json.includes("at_SECRET_VALUE"), false);
      assert.equal(json.includes("rt_SECRET_VALUE"), false);
      assert.equal(json.includes("access_token"), false);
      assert.equal(json.includes("refresh_token"), false);
    });
  });

  it("stores tokens encrypted at rest, never in plaintext", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "atrest");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({
        access_token: "at_PLAINTEXT_CHECK",
        refresh_token: "rt_PLAINTEXT_CHECK",
      }));

      const row = await getUserConnection(fx.tdb, fx.userA);
      assert.ok(row);
      assert.match(row!.access_token_enc, /^v1:/);
      assert.match(row!.refresh_token_enc, /^v1:/);
      assert.equal(row!.access_token_enc.includes("at_PLAINTEXT_CHECK"), false);
      assert.equal(decryptCanvaSecret(row!.access_token_enc), "at_PLAINTEXT_CHECK");
      assert.equal(decryptCanvaSecret(row!.refresh_token_enc), "rt_PLAINTEXT_CHECK");
    });
  });

  it("computes expires_at from the response's expires_in", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "expat");
      await configureCanva(fx);
      const before = Date.now();
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ expires_in: 14400 }));
      const row = await getUserConnection(fx.tdb, fx.userA);
      const at = parseSqlTimestamp(row!.expires_at);
      // 4 hours out, allowing a couple of seconds of slack for the round trip.
      assert.ok(Math.abs(at - (before + 14400_000)) < 5000, `expires_at off: ${row!.expires_at}`);
    });
  });
});

// ---------------------------------------------------------------------------
// Not-configured / not-connected graceful paths
// ---------------------------------------------------------------------------

describe("canva graceful degradation", () => {
  it("isCanvaConfigComplete requires client id, secret and redirect URI", () => {
    const base = {
      tenant_id: 1,
      client_id: "OCABC12-DeF",
      client_secret_enc: encryptCanvaSecret("s"),
      redirect_uri: "https://cms.example.test/api/canva/callback",
      default_brand_template_id: null,
      enabled: 1,
      created_at: "2026-09-01 00:00:00",
      updated_at: null,
    };
    assert.equal(isCanvaConfigComplete(base), true);
    assert.equal(isCanvaConfigComplete({ ...base, client_id: "" }), false);
    assert.equal(isCanvaConfigComplete({ ...base, client_secret_enc: null }), false);
    assert.equal(isCanvaConfigComplete({ ...base, redirect_uri: "" }), false);
    assert.equal(isCanvaConfigComplete(null), false);

    // complete but disabled is NOT ready — a tenant can stage the config.
    assert.equal(isCanvaReady({ ...base, enabled: 0 }), false);
    assert.equal(isCanvaReady(base), true);
  });

  it("reports 'not configured' rather than throwing something opaque", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "noconf");

      const pub = toPublicCanvaSettings(await getCanvaSettings(fx.tdb));
      assert.equal(pub.complete, false);
      assert.equal(pub.ready, false);
      assert.equal(pub.has_client_secret, false);

      await assert.rejects(
        () => requireCanvaSettings(fx.tdb),
        (e: unknown) => e instanceof CanvaNotConfiguredError && e.code === "canva_not_configured",
      );
      await assert.rejects(
        () => startAuthorization(fx.tdb, fx.userA),
        (e: unknown) => e instanceof CanvaNotConfiguredError,
      );
      await assert.rejects(
        () => getValidAccessToken(fx.tdb, fx.userA),
        (e: unknown) => e instanceof CanvaNotConfiguredError,
      );
    });
  });

  it("an incomplete or disabled tenant config is treated as not configured", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "partial");
      await configureCanva(fx, { secret: null, enabled: 0 });
      await assert.rejects(
        () => requireCanvaSettings(fx.tdb),
        (e: unknown) => e instanceof CanvaNotConfiguredError,
      );
    });
  });

  it("a configured tenant with no user consent reports 'not connected', not 'not configured'", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "noconn");
      await configureCanva(fx);

      assert.equal(toPublicCanvaConnection(await getUserConnection(fx.tdb, fx.userA)).connected, false);
      await assert.rejects(
        () => getValidAccessToken(fx.tdb, fx.userA),
        (e: unknown) => e instanceof CanvaNotConnectedError && e.code === "canva_not_connected",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Token exchange and refresh, against a loopback server
// ---------------------------------------------------------------------------

describe("canva token endpoint", () => {
  it("exchanges an authorization code using Basic auth and the documented form fields", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/oauth/token", 200, {
        access_token: "at_1",
        refresh_token: "rt_1",
        token_type: "Bearer",
        expires_in: 14400,
        scope: CANVA_SCOPE_STRING,
      });

      const tokens = await exchangeCodeForTokens({
        clientId: "OCABC12-DeF",
        clientSecret: "cnvcaSECRET",
        code: "auth-code-xyz",
        codeVerifier: "verifier-abc",
        redirectUri: "https://cms.example.test/api/canva/callback",
        tokenUrl: canva.tokenUrl,
      });

      assert.equal(tokens.access_token, "at_1");
      assert.equal(tokens.refresh_token, "rt_1");
      assert.equal(tokens.expires_in, 14400);

      const req = canva.received.at(-1)!;
      assert.equal(req.method, "POST");
      assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
      // Canva documents Basic auth over base64(client_id:client_secret).
      assert.equal(
        req.headers.authorization,
        "Basic " + Buffer.from("OCABC12-DeF:cnvcaSECRET").toString("base64"),
      );
      const form = new URLSearchParams(req.rawBody);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "auth-code-xyz");
      assert.equal(form.get("code_verifier"), "verifier-abc");
      assert.equal(form.get("redirect_uri"), "https://cms.example.test/api/canva/callback");
      // The secret must not ALSO be in the body when Basic auth is used.
      assert.equal(form.get("client_secret"), null);
    } finally {
      await canva.close();
    }
  });

  it("sends grant_type=refresh_token on refresh", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/oauth/token", 200, {
        access_token: "at_2",
        refresh_token: "rt_2",
        token_type: "Bearer",
        expires_in: 14400,
        scope: CANVA_SCOPE_STRING,
      });
      const t = await refreshAccessToken({
        clientId: "cid",
        clientSecret: "csec",
        refreshToken: "rt_1",
        tokenUrl: canva.tokenUrl,
      });
      assert.equal(t.access_token, "at_2");
      const form = new URLSearchParams(canva.received.at(-1)!.rawBody);
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "rt_1");
    } finally {
      await canva.close();
    }
  });

  it("surfaces Canva's documented OAuth error codes", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/oauth/token", 401, {
        error: "invalid_client",
        error_description: "Client authentication failed",
      });
      await assert.rejects(
        () =>
          refreshAccessToken({
            clientId: "cid",
            clientSecret: "wrong",
            refreshToken: "rt",
            tokenUrl: canva.tokenUrl,
          }),
        (e: unknown) =>
          e instanceof CanvaApiError &&
          e.canvaCode === "invalid_client" &&
          e.status === 401,
      );
    } finally {
      await canva.close();
    }
  });
});

describe("canva access-token lifecycle", () => {
  it("returns the stored token without a network call while it is still fresh", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "fresh");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ access_token: "at_fresh" }));

      const canva = await startFakeCanva();
      try {
        // No canned reply queued: any HTTP call would 404 and throw.
        const token = await getValidAccessToken(fx.tdb, fx.userA, { tokenUrl: canva.tokenUrl });
        assert.equal(token, "at_fresh");
        assert.equal(canva.received.length, 0, "a fresh token must not trigger a refresh");
      } finally {
        await canva.close();
      }
    });
  });

  it("refreshes an expiring token and PERSISTS the rotated refresh token", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "rot");
      await configureCanva(fx);
      // Already expired.
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({
        access_token: "at_old",
        refresh_token: "rt_old",
        expires_in: -10,
      }));

      const canva = await startFakeCanva();
      try {
        canva.reply("POST", "/rest/v1/oauth/token", 200, {
          access_token: "at_new",
          refresh_token: "rt_new",
          token_type: "Bearer",
          expires_in: 14400,
          scope: CANVA_SCOPE_STRING,
        });

        const token = await getValidAccessToken(fx.tdb, fx.userA, { tokenUrl: canva.tokenUrl });
        assert.equal(token, "at_new");

        // Canva's refresh tokens are SINGLE USE, so the rotated value must have
        // replaced the old one — otherwise the next refresh fails forever.
        const row = await getUserConnection(fx.tdb, fx.userA);
        assert.equal(decryptCanvaSecret(row!.refresh_token_enc), "rt_new");
        assert.equal(decryptCanvaSecret(row!.access_token_enc), "at_new");
        assert.ok(parseSqlTimestamp(row!.expires_at) > Date.now());

        // And the spent token was the one sent.
        const form = new URLSearchParams(canva.received.at(-1)!.rawBody);
        assert.equal(form.get("refresh_token"), "rt_old");
      } finally {
        await canva.close();
      }
    });
  });

  it("refreshes inside the 5-minute margin, before the token actually expires", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "margin");
      await configureCanva(fx);
      // Valid for another 60 seconds — inside the margin, so still refreshed.
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ expires_in: 60 }));

      const canva = await startFakeCanva();
      try {
        canva.reply("POST", "/rest/v1/oauth/token", 200, {
          access_token: "at_margin",
          refresh_token: "rt_margin",
          token_type: "Bearer",
          expires_in: 14400,
          scope: CANVA_SCOPE_STRING,
        });
        const token = await getValidAccessToken(fx.tdb, fx.userA, { tokenUrl: canva.tokenUrl });
        assert.equal(token, "at_margin");
        assert.equal(canva.received.length, 1);
      } finally {
        await canva.close();
      }
    });
  });

  it("drops the connection and reports 'not connected' when the refresh token is spent", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "spent");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ expires_in: -10 }));

      const canva = await startFakeCanva();
      try {
        canva.reply("POST", "/rest/v1/oauth/token", 400, {
          error: "invalid_grant",
          error_description: "refresh token is invalid or expired",
        });

        await assert.rejects(
          () => getValidAccessToken(fx.tdb, fx.userA, { tokenUrl: canva.tokenUrl }),
          (e: unknown) => e instanceof CanvaNotConnectedError,
        );

        // The dead row is gone, so the UI offers "Connect" rather than a button
        // that can only keep failing.
        assert.equal(await getUserConnection(fx.tdb, fx.userA), null);
      } finally {
        await canva.close();
      }
    });
  });

  it("a non-invalid_grant refresh failure leaves the connection intact", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "rate");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ expires_in: -10 }));

      const canva = await startFakeCanva();
      try {
        canva.reply("POST", "/rest/v1/oauth/token", 429, {
          error: "too_many_requests",
          error_description: "slow down",
        });
        await assert.rejects(
          () => getValidAccessToken(fx.tdb, fx.userA, { tokenUrl: canva.tokenUrl }),
          (e: unknown) => e instanceof CanvaApiError && e.canvaCode === "too_many_requests",
        );
        // A rate limit is transient — the user must NOT be silently logged out
        // of Canva because of it.
        assert.ok(await getUserConnection(fx.tdb, fx.userA));
      } finally {
        await canva.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

describe("canva per-user token isolation", () => {
  it("user A's connection is not readable or usable as user B", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "iso");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ access_token: "at_A" }));

      assert.equal(decryptCanvaSecret((await getUserConnection(fx.tdb, fx.userA))!.access_token_enc), "at_A");
      assert.equal(await getUserConnection(fx.tdb, fx.userB), null);

      // The only way to obtain a bearer token takes a userId, so asking as B
      // cannot return A's token — it fails.
      assert.equal(await getValidAccessToken(fx.tdb, fx.userA), "at_A");
      await assert.rejects(
        () => getValidAccessToken(fx.tdb, fx.userB),
        (e: unknown) => e instanceof CanvaNotConnectedError,
      );
    });
  });

  it("two users in one tenant hold independent connections", async () => {
    await withRollback(pool, async (_c, db) => {
      const fx = await seed(db, "twou");
      await configureCanva(fx);
      await saveUserConnection(fx.tdb, fx.userA, tokenResponse({ access_token: "at_A" }));
      await saveUserConnection(fx.tdb, fx.userB, tokenResponse({ access_token: "at_B" }));

      assert.equal(await getValidAccessToken(fx.tdb, fx.userA), "at_A");
      assert.equal(await getValidAccessToken(fx.tdb, fx.userB), "at_B");

      // Disconnecting one leaves the other untouched.
      assert.equal(await deleteUserConnection(fx.tdb, fx.userA), true);
      await assert.rejects(
        () => getValidAccessToken(fx.tdb, fx.userA),
        (e: unknown) => e instanceof CanvaNotConnectedError,
      );
      assert.equal(await getValidAccessToken(fx.tdb, fx.userB), "at_B");
    });
  });
});

describe("canva tenant isolation", () => {
  it("tenant B cannot read tenant A's settings or user connections", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "isoA");
      const b = await seed(db, "isoB");
      await configureCanva(a, { clientId: "OC-TENANT-A", secret: "cnvcaA" });
      await saveUserConnection(a.tdb, a.userA, tokenResponse({ access_token: "at_tenantA" }));

      // Tenant B sees nothing of tenant A's, even with the same user ids in
      // play — the wrapper's predicate is on tenant_id, not on the id space.
      assert.equal(await getCanvaSettings(b.tdb), null);
      assert.equal(await getUserConnection(b.tdb, a.userA), null);
      await assert.rejects(
        () => getValidAccessToken(b.tdb, a.userA),
        (e: unknown) => e instanceof CanvaNotConfiguredError,
      );

      // Tenant A is unaffected.
      assert.equal((await getCanvaSettings(a.tdb))!.client_id, "OC-TENANT-A");
      assert.equal(await getValidAccessToken(a.tdb, a.userA), "at_tenantA");
    });
  });

  it("deleting a tenant's connection does not touch another tenant's", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await seed(db, "delA");
      const b = await seed(db, "delB");
      await configureCanva(a);
      await configureCanva(b);
      await saveUserConnection(a.tdb, a.userA, tokenResponse({ access_token: "at_A" }));
      await saveUserConnection(b.tdb, b.userA, tokenResponse({ access_token: "at_B" }));

      assert.equal(await deleteUserConnection(a.tdb, a.userA), true);
      assert.equal(await getUserConnection(a.tdb, a.userA), null);
      assert.equal(await getValidAccessToken(b.tdb, b.userA), "at_B");
    });
  });
});

// ---------------------------------------------------------------------------
// The Connect REST client, against documented response shapes
// ---------------------------------------------------------------------------

describe("canva connect API client", () => {
  it("creates a brand-template autofill job with the documented request body", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/autofills", 200, {
        job: {
          id: "job-auto-1",
          status: "in_progress",
          created_at: "2026-09-17T10:00:00Z",
        },
      });

      const out = await createAutofillJob(
        { accessToken: "at_x", apiBase: canva.apiBase },
        {
          brandTemplateId: "DAFVztcvd9z",
          title: "PROMO-001 — Leaflet",
          data: {
            headline: { type: "text", text: "Once daily dosing" },
            hero: { type: "image", asset_id: "Msd59349ff" },
          },
        },
      );

      assert.equal(out.job.id, "job-auto-1");
      assert.equal(out.job.status, "in_progress");

      const req = canva.received.at(-1)!;
      assert.equal(req.headers.authorization, "Bearer at_x");
      assert.equal(req.headers["content-type"], "application/json");
      const body = JSON.parse(req.rawBody) as Record<string, unknown>;
      assert.equal(body.type, "create_from_brand_template");
      assert.equal(body.brand_template_id, "DAFVztcvd9z");
      assert.equal(body.title, "PROMO-001 — Leaflet");
      assert.deepEqual(body.data, {
        headline: { type: "text", text: "Once daily dosing" },
        hero: { type: "image", asset_id: "Msd59349ff" },
      });
    } finally {
      await canva.close();
    }
  });

  it("reads a completed autofill job's design URLs", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/autofills", 200, {
        job: {
          id: "job-auto-2",
          status: "success",
        },
        result: {
          design: {
            id: "DAFVztcvd9z",
            title: "PROMO-001",
            urls: {
              edit_url: "https://www.canva.com/design/DAFVztcvd9z/edit",
              view_url: "https://www.canva.com/design/DAFVztcvd9z/view",
            },
          },
        },
      });
      const out = await createAutofillJob(
        { accessToken: "at", apiBase: canva.apiBase },
        { brandTemplateId: "T1", data: {} },
      );
      assert.equal(out.result?.design?.urls?.edit_url, "https://www.canva.com/design/DAFVztcvd9z/edit");
    } finally {
      await canva.close();
    }
  });

  it("lists brand templates filtered to those with autofill fields", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("GET", "/rest/v1/brand-templates", 200, {
        items: [
          {
            id: "DEMzWSwy3BI",
            title: "Product leaflet",
            view_url: "https://www.canva.com/design/DEMzWSwy3BI/view",
            create_url: "https://www.canva.com/design/DEMzWSwy3BI/remix",
          },
        ],
        continuation: "next-page-token",
      });
      const out = await listBrandTemplates({ accessToken: "at", apiBase: canva.apiBase });
      assert.equal(out.items[0]!.id, "DEMzWSwy3BI");
      assert.equal(out.continuation, "next-page-token");

      const url = new URL(`http://x${canva.received.at(-1)!.url}`);
      // Only templates that CAN be autofilled are offered — see the comment on
      // listBrandTemplates.
      assert.equal(url.searchParams.get("dataset"), "non_empty");
      assert.equal(url.searchParams.get("limit"), "25");
    } finally {
      await canva.close();
    }
  });

  it("reads a brand template dataset", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("GET", "/rest/v1/brand-templates/T1/dataset", 200, {
        dataset: {
          headline: { type: "text" },
          hero: { type: "image" },
          sales: { type: "chart" },
        },
      });
      const out = await getBrandTemplateDataset({ accessToken: "at", apiBase: canva.apiBase }, "T1");
      assert.equal(out.dataset.headline!.type, "text");
      assert.equal(out.dataset.hero!.type, "image");
    } finally {
      await canva.close();
    }
  });

  it("creates and polls an export job, and surfaces Canva's export error codes", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/exports", 200, {
        job: { id: "exp-1", status: "in_progress" },
      });
      const created = await createExportJob(
        { accessToken: "at", apiBase: canva.apiBase },
        { designId: "DAFVztcvd9z", format: "pdf" },
      );
      assert.equal(created.job.id, "exp-1");
      const body = JSON.parse(canva.received.at(-1)!.rawBody) as Record<string, unknown>;
      assert.equal(body.design_id, "DAFVztcvd9z");
      assert.deepEqual(body.format, { type: "pdf", export_quality: "regular" });

      canva.reply("GET", "/rest/v1/exports/exp-1", 200, {
        job: {
          id: "exp-1",
          status: "success",
          urls: ["https://export-download.canva.com/abc/PROMO-001.pdf"],
        },
      });
      const done = await getExportJob({ accessToken: "at", apiBase: canva.apiBase }, "exp-1");
      assert.equal(done.job.status, "success");
      assert.equal(done.job.urls!.length, 1);

      canva.reply("GET", "/rest/v1/exports/exp-2", 200, {
        job: {
          id: "exp-2",
          status: "failed",
          error: { code: "approval_required", message: "Design requires approval" },
        },
      });
      const failed = await getExportJob({ accessToken: "at", apiBase: canva.apiBase }, "exp-2");
      assert.equal(failed.job.status, "failed");
      assert.equal(failed.job.error?.code, "approval_required");
    } finally {
      await canva.close();
    }
  });

  it("turns a Canva error body into a CanvaApiError carrying its code", async () => {
    const canva = await startFakeCanva();
    try {
      canva.reply("POST", "/rest/v1/exports", 403, {
        code: "permission_denied",
        message: "The user does not have permission to export this design",
      });
      await assert.rejects(
        () =>
          createExportJob(
            { accessToken: "at", apiBase: canva.apiBase },
            { designId: "D1", format: "pdf" },
          ),
        (e: unknown) =>
          e instanceof CanvaApiError &&
          e.status === 403 &&
          e.canvaCode === "permission_denied" &&
          /permission to export/.test(e.message),
      );
    } finally {
      await canva.close();
    }
  });

  it("downloads a completed export without leaking the bearer token to Canva's CDN", async () => {
    // Canva's export URLs are signed and served from a separate host, so the
    // Authorization header must NOT ride along.
    const cdn = await startFakeCanva();
    try {
      cdn.reply("GET", "/signed/export.pdf", 200, "%PDF-1.7 pretend");
      const bytes = await downloadExport(`${cdn.origin}/signed/export.pdf`);
      assert.match(bytes.toString("utf8"), /%PDF-1\.7/);
      assert.equal(cdn.received.at(-1)!.headers.authorization, undefined);
    } finally {
      await cdn.close();
    }
  });

  it("refuses an export larger than the caller's byte budget", async () => {
    // The route passes the TENANT's max_upload_mb here, so this is the check
    // that stops a Canva import from bypassing an admin's upload limit.
    const cdn = await startFakeCanva();
    try {
      cdn.reply("GET", "/signed/big.pdf", 200, "x".repeat(4096));
      await assert.rejects(
        () => downloadExport(`${cdn.origin}/signed/big.pdf`, { maxBytes: 1024 }),
        (e: unknown) => e instanceof CanvaApiError && e.canvaCode === "file_too_big",
      );
    } finally {
      await cdn.close();
    }
  });

  it("fills in the format options Canva requires", () => {
    // jpg's `quality` is mandatory per the docs; omitting it is a 400.
    assert.deepEqual(buildExportFormat("jpg"), { type: "jpg", quality: 90 });
    assert.deepEqual(buildExportFormat("png"), { type: "png", lossless: true });
    assert.deepEqual(buildExportFormat("pptx"), { type: "pptx" });
  });
});

// ---------------------------------------------------------------------------
// Seeding a design from real document content
// ---------------------------------------------------------------------------

function seedContent(over: Partial<CanvaSeedContent> = {}): CanvaSeedContent {
  return {
    document: {
      id: 12,
      document_number: "PROMO-2026-001",
      title: "Cardiozan Detail Aid",
      content_type: "promotional",
      version_number: 2,
      created_at: "2026-09-01 00:00:00",
      updated_at: "2026-09-10 00:00:00",
      approved_at: null,
      expires_at: null,
      needs_re_review: 0,
      brand_name: "Cardiozan",
      molecule_name: "amlodipine",
      therapy_area_name: "Cardiology",
      document_type: "Detail Aid",
      stage_name: "Medical Review",
      stage_is_review: true,
      countries: ["IN", "GB"],
      compliance_risk_score: null,
      compliance_risk_breakdown: null,
    },
    claims: [
      {
        id: 101,
        claim_text: "Reduces systolic blood pressure by 18 mmHg at 12 weeks.",
        claim_type: "efficacy",
        approval_status: "approved",
        pi_sections: ["Clinical Studies"],
      },
      {
        id: 102,
        claim_text: "Once-daily oral dosing.",
        claim_type: "convenience",
        approval_status: "approved",
        pi_sections: [],
      },
      {
        id: 103,
        claim_text: "Contraindicated in severe hypotension. See full PI.",
        claim_type: "safety",
        approval_status: "approved",
        pi_sections: ["Contraindications"],
      },
    ],
    pi_sections: [
      { section_name: "Clinical Studies", content: "..." },
      { section_name: "Contraindications", content: "..." },
    ],
    text: {
      combined: "",
      segments: [
        {
          marker: "[DESCRIPTION:key_message]",
          location: 'Field "key_message"',
          source: "field",
          text: "Proven 24-hour control.",
          start: 0,
          end: 23,
        },
      ],
      assetsScanned: [],
      assetsSkipped: [],
    },
    ...over,
  } as CanvaSeedContent;
}

describe("canva autofill mapping", () => {
  it("fills known roles from the document's real content", () => {
    const plan = buildAutofillPlan(
      {
        title: { type: "text" },
        brand_name: { type: "text" },
        Molecule: { type: "text" },
        safety: { type: "text" },
        claim_1: { type: "text" },
        claim_2: { type: "text" },
        key_message: { type: "text" },
        markets: { type: "text" },
      },
      seedContent(),
    );

    assert.equal((plan.data.title as { text: string }).text, "Cardiozan Detail Aid");
    assert.equal((plan.data.brand_name as { text: string }).text, "Cardiozan");
    assert.equal((plan.data.Molecule as { text: string }).text, "amlodipine");
    assert.equal((plan.data.markets as { text: string }).text, "IN, GB");

    // Safety claims go to the safety field and NOWHERE else.
    assert.match((plan.data.safety as { text: string }).text, /Contraindicated in severe hypotension/);

    // Indexed claim fields take the promotional claims, in order, and never a
    // safety claim.
    assert.match((plan.data.claim_1 as { text: string }).text, /18 mmHg/);
    assert.match((plan.data.claim_2 as { text: string }).text, /Once-daily/);
    assert.equal(
      JSON.stringify(plan.data.claim_1).includes("Contraindicated"),
      false,
      "a safety claim must never land in a promotional claim slot",
    );

    // A field named after one of the object type's own slugs is filled from
    // document_versions.data_json via the existing text gatherer.
    assert.equal((plan.data.key_message as { text: string }).text, "Proven 24-hour control.");

    assert.equal(plan.unmatched.length, 0);
    assert.equal(plan.title, "PROMO-2026-001 — Cardiozan Detail Aid");
  });

  it("leaves unrecognised fields EMPTY and reports them", () => {
    const plan = buildAutofillPlan(
      {
        footer_disclaimer: { type: "text" },
        legal_small_print: { type: "text" },
        title: { type: "text" },
      },
      seedContent(),
    );

    // The load-bearing property: leftover approved claims are NOT poured into
    // whatever slot happens to be free.
    assert.equal("footer_disclaimer" in plan.data, false);
    assert.equal("legal_small_print" in plan.data, false);
    assert.equal(Object.keys(plan.data).length, 1);

    const keys = plan.unmatched.map((u) => u.key).sort();
    assert.deepEqual(keys, ["footer_disclaimer", "legal_small_print"]);
    for (const u of plan.unmatched) assert.match(u.reason, /no CMS field matches/);
  });

  it("reports a claim slot the document cannot fill instead of inventing one", () => {
    const plan = buildAutofillPlan({ claim_9: { type: "text" } }, seedContent());
    assert.equal("claim_9" in plan.data, false);
    assert.match(plan.unmatched[0]!.reason, /fewer than 9 approved claims/);
  });

  it("reports a missing role value rather than substituting a different one", () => {
    const content = seedContent();
    content.document.brand_name = null;
    const plan = buildAutofillPlan({ brand: { type: "text" } }, content);
    assert.equal("brand" in plan.data, false);
    assert.match(plan.unmatched[0]!.reason, /no brand on this document/);
  });

  it("places uploaded images into image fields in order and reports the rest", () => {
    const plan = buildAutofillPlan(
      { hero: { type: "image" }, logo: { type: "image" }, sales: { type: "chart" } },
      seedContent(),
      [{ canvaAssetId: "Msd59349ff", label: "detail-aid.png" }],
    );
    assert.deepEqual(plan.data.hero, { type: "image", asset_id: "Msd59349ff" });
    assert.equal("logo" in plan.data, false);

    const logo = plan.unmatched.find((u) => u.key === "logo")!;
    assert.match(logo.reason, /no remaining CMS image asset/);
    const chart = plan.unmatched.find((u) => u.key === "sales")!;
    assert.match(chart.reason, /chart fields are not populated/);
  });

  it("matches field names irrespective of case and punctuation", () => {
    assert.equal(normaliseKey("Brand Name"), "brandname");
    assert.equal(normaliseKey("brand_name"), "brandname");
    assert.equal(normaliseKey("brandName"), "brandname");
    assert.equal(indexedClaimNumber("claim_3"), 3);
    assert.equal(indexedClaimNumber("Claim3"), 3);
    assert.equal(indexedClaimNumber("claims"), null);
    assert.equal(indexedClaimNumber("claim_0"), null);
  });

  it("recognises the image types Canva can ingest", () => {
    assert.equal(isCanvaUploadableImage("logo.PNG", null), true);
    assert.equal(isCanvaUploadableImage("photo.jpeg", null), true);
    assert.equal(isCanvaUploadableImage("leaflet.pdf", "application/pdf"), false);
    assert.equal(isCanvaUploadableImage("x.bin", "image/webp"), true);
  });

  it("names a saved-back export so its origin is obvious in the file list", () => {
    const name = canvaExportFileName("PROMO/2026 001", "pdf", new Date("2026-09-17T09:30:00Z"));
    assert.equal(name, "PROMO_2026_001-canva-2026-09-17-09-30-00.pdf");
    assert.equal(/[/\\]/.test(name), false, "the file name must not contain path separators");
  });
});

// ---------------------------------------------------------------------------
// Callback hardening
// ---------------------------------------------------------------------------

describe("canva callback return_to", () => {
  it("accepts only same-site absolute paths", () => {
    const fallback = "/app/profile";
    assert.equal(safeReturnTo("/app/documents/12", fallback), "/app/documents/12");
    // Everything that could redirect off-site falls back.
    assert.equal(safeReturnTo("https://evil.example/steal", fallback), fallback);
    assert.equal(safeReturnTo("//evil.example/steal", fallback), fallback);
    assert.equal(safeReturnTo("javascript:alert(1)", fallback), fallback);
    assert.equal(safeReturnTo("app/documents/12", fallback), fallback);
    assert.equal(safeReturnTo("/ok\r\nSet-Cookie: x=1", fallback), fallback);
    assert.equal(safeReturnTo(null, fallback), fallback);
    assert.equal(safeReturnTo(undefined, fallback), fallback);
  });
});

describe("canva timestamp helpers", () => {
  it("round-trips a UTC timestamp in this schema's text format", () => {
    const d = new Date("2026-09-17T09:30:00.000Z");
    const s = toSqlTimestamp(d);
    assert.equal(s, "2026-09-17 09:30:00");
    assert.equal(parseSqlTimestamp(s), d.getTime());
  });
});
