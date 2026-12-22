// Roadmap #38 — AI ecosystem connectors.
//
// The claim worth testing is not "does the endpoint return JSON" — it is that
// the config we hand an admin is a config that WORKS. So the centrepiece here
// is an end-to-end pass: mint a key through the real admin route, pull the
// endpoint URL and Authorization header back OUT of the generated Claude
// Desktop / Cursor / VS Code configs, and use exactly those values to drive
// the REAL MCP endpoint (routes/mcp.ts, real @modelcontextprotocol/sdk over
// StreamableHTTPServerTransport). If the generated config ever drifts from the
// endpoint's actual path or auth scheme, those tests fail.
//
// Both routers are mounted the way the app mounts them — the MCP router at
// both /api and /api/v1, since app.ts mounts the shared router twice and the
// generated configs advertise the /api/v1 alias.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import mcpConnectorsRouter from "../src/routes/admin/mcp-connectors.js";
import mcpRouter from "../src/routes/mcp.js";
import {
  MCP_ENDPOINT_PATH,
  API_KEY_PLACEHOLDER,
  buildConnectorConfigs,
  buildClaudeDesktopConfig,
  buildCursorConfig,
  buildVsCodeConfig,
  buildConnectionDocs,
  sanitizeServerName,
  buildEndpointUrl,
} from "../src/services/mcpConnectors.js";

interface Actor { userId: number; tenantId: number }
let actor: Actor;

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user",
      userId: actor.userId,
      tenantId: actor.tenantId,
      passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  app.use("/api/admin/mcp-connectors", requireUser, requireTenantAdmin, mcpConnectorsRouter);
  // The MCP router carries its own "/mcp" path and its own API-key auth — it
  // must NOT sit behind the session middleware above. Mounted at both prefixes
  // exactly as app.ts does.
  app.use("/api/v1", mcpRouter);
  app.use("/api", mcpRouter);
  return app;
}

let server: http.Server;
let baseUrl: string;
let tenantId: number;
let otherTenantId: number;
let adminUserId: number;
let otherAdminUserId: number;

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/** Drive the REAL MCP endpoint the way an MCP client would. */
async function mcpCall(url: string, authHeader: string, payload: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // StreamableHTTPServerTransport requires the client to accept both.
      Accept: "application/json, text/event-stream",
      Authorization: authHeader,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function seedTenant(slug: string) {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$2) RETURNING id", [slug, slug]);
  const tid = t.rows[0].id as number;
  const u = await pool.query(
    `INSERT INTO users (tenant_id, email, password_hash, name, password_changed_at)
     VALUES ($1,$2,'x','Admin',NULL) RETURNING id`,
    [tid, `admin@${slug}.test`]);
  const r = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access)
     VALUES ($1,'Tenant Admin','tenant-admin','both') RETURNING id`, [tid]);
  await pool.query("INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1,$2,$3)",
    [tid, u.rows[0].id, r.rows[0].id]);
  const div = await pool.query(
    `INSERT INTO divisions (tenant_id, name, slug, status) VALUES ($1,'Common','common','active') RETURNING id`, [tid]);
  await pool.query("INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1,$2,$3)",
    [tid, u.rows[0].id, div.rows[0].id]);
  // The MCP endpoint refuses with 403 mcp_disabled unless the tenant has it on.
  await pool.query(
    `INSERT INTO mcp_server_config (tenant_id, enabled, allowed_tools, rate_limit_per_min)
     VALUES ($1, 1, $2, 600)
     ON CONFLICT (tenant_id) DO UPDATE SET enabled = 1, rate_limit_per_min = 600`,
    [tid, JSON.stringify(["*"])]);
  return { tenantId: tid, adminUserId: u.rows[0].id as number };
}

before(async () => {
  await ensurePgMigrations(pool);
  const rid = Math.random().toString(36).slice(2, 10);
  const main = await seedTenant(`connectors-a-${rid}`);
  const other = await seedTenant(`connectors-b-${rid}`);
  tenantId = main.tenantId;
  otherTenantId = other.tenantId;
  adminUserId = main.adminUserId;
  otherAdminUserId = other.adminUserId;
  actor = { userId: adminUserId, tenantId };

  server = http.createServer(buildApp());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const TABLES = [
    "mcp_audit_log", "mcp_api_keys", "mcp_server_config",
    "user_roles", "user_divisions", "users", "roles", "divisions",
  ];
  for (const tid of [tenantId, otherTenantId]) {
    for (const table of TABLES) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tid]).catch(() => undefined);
    }
    await pool.query("DELETE FROM tenants WHERE id = $1", [tid]).catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// Pure config shapes
// ---------------------------------------------------------------------------

describe("connector configs — Claude Desktop uses a stdio bridge, deliberately", () => {
  const input = { baseUrl: "https://cms.example.com", apiKey: "mcp_testkey123" };

  it("is a stdio entry (command/args/env), NOT a bare url entry", () => {
    const cfg = buildClaudeDesktopConfig(input) as any;
    const entry = cfg.mcpServers["sciagen-cms"];
    assert.equal(entry.command, "npx");
    assert.ok(Array.isArray(entry.args));
    // claude_desktop_config.json's documented schema has no `url` key; a `url`
    // here would be silently ignored (or worse) by Claude Desktop.
    assert.equal(entry.url, undefined, "Claude Desktop's config schema is stdio-only");
  });

  it("bridges through mcp-remote to the real endpoint URL", () => {
    const entry = (buildClaudeDesktopConfig(input) as any).mcpServers["sciagen-cms"];
    assert.ok(entry.args.includes("mcp-remote"), "the stdio<->HTTP bridge is named");
    assert.ok(entry.args.includes("https://cms.example.com/api/v1/mcp"));
  });

  it("splits the auth header with NO space, keeping the key out of argv", () => {
    // mcp-remote's README documents that Claude Desktop (Windows) and Cursor
    // fail to escape spaces inside args when invoking npx, mangling the value.
    // The documented workaround is to split at the colon and put the whole
    // "Bearer <key>" in env — which also keeps the key out of the process list.
    const entry = (buildClaudeDesktopConfig(input) as any).mcpServers["sciagen-cms"];
    assert.ok(entry.args.includes("Authorization:${MCP_AUTH_HEADER}"));
    assert.ok(
      !entry.args.some((a: string) => a.includes(" ")),
      "no argv entry may contain a space, or npx mangles it",
    );
    assert.ok(
      !entry.args.some((a: string) => a.includes(input.apiKey)),
      "the key must not appear in argv, where other local users could read it",
    );
    assert.equal(entry.env.MCP_AUTH_HEADER, "Bearer mcp_testkey123");
  });
});

describe("connector configs — Cursor and VS Code use native remote entries", () => {
  const input = { baseUrl: "https://cms.example.com", apiKey: "mcp_testkey123" };

  it("Cursor gets a direct url + headers under mcpServers, no bridge", () => {
    const entry = (buildCursorConfig(input) as any).mcpServers["sciagen-cms"];
    assert.equal(entry.url, "https://cms.example.com/api/v1/mcp");
    assert.equal(entry.headers.Authorization, "Bearer mcp_testkey123");
    assert.equal(entry.command, undefined, "Cursor supports remote natively — no npx bridge");
  });

  it("VS Code uses `servers` and an explicit transport type", () => {
    const cfg = buildVsCodeConfig(input) as any;
    // The two shapes really do differ — this is the bit that is easy to get
    // wrong by copying Cursor's file.
    assert.equal(cfg.mcpServers, undefined, "VS Code's key is `servers`, not `mcpServers`");
    const entry = cfg.servers["sciagen-cms"];
    assert.equal(entry.type, "http");
    assert.equal(entry.url, "https://cms.example.com/api/v1/mcp");
    assert.equal(entry.headers.Authorization, "Bearer mcp_testkey123");
  });

  it("every generated config is real JSON that round-trips", () => {
    const cfgs = buildConnectorConfigs(input);
    for (const [name, cfg] of Object.entries({
      claudeDesktop: cfgs.claudeDesktop, cursor: cfgs.cursor, vscode: cfgs.vscode,
    })) {
      const text = JSON.stringify(cfg);
      assert.deepEqual(JSON.parse(text), cfg, `${name} survives a JSON round-trip`);
    }
  });
});

describe("connector configs — URL and name handling", () => {
  it("advertises the versioned alias", () => {
    assert.equal(MCP_ENDPOINT_PATH, "/api/v1/mcp");
  });

  it("does not double a slash when the base URL has a trailing one", () => {
    assert.equal(buildEndpointUrl("https://cms.example.com/"), "https://cms.example.com/api/v1/mcp");
    assert.equal(buildEndpointUrl("https://cms.example.com///"), "https://cms.example.com/api/v1/mcp");
  });

  it("sanitizes a server name into something usable as a config key", () => {
    assert.equal(sanitizeServerName("My Tenant!"), "my-tenant");
    assert.equal(sanitizeServerName("  "), "sciagen-cms");
    assert.equal(sanitizeServerName(undefined), "sciagen-cms");
    assert.equal(sanitizeServerName("--x--"), "x");
  });

  it("reports ChatGPT as unsupported with a stated reason", () => {
    // Roadmap #38 explicitly asks us to say so plainly rather than ship
    // something untestable. This pins that we do.
    const chatgpt = buildConnectorConfigs({ baseUrl: "https://x.test", apiKey: "mcp_k" }).chatgpt;
    assert.equal(chatgpt.supported, false);
    assert.ok(/does not speak MCP|do not speak MCP/.test(chatgpt.reason));
  });
});

describe("connection docs", () => {
  it("embeds this deployment's endpoint and the key in hand", () => {
    const docs = buildConnectionDocs({ baseUrl: "https://cms.example.com", apiKey: "mcp_realkey" });
    assert.ok(docs.includes("https://cms.example.com/api/v1/mcp"));
    assert.ok(docs.includes("mcp_realkey"), "the walkthrough is filled in, not a hand-edit exercise");
    assert.ok(docs.includes("Claude Desktop") && docs.includes("Cursor") && docs.includes("VS Code"));
    assert.ok(docs.includes("ChatGPT"));
  });

  it("says so when it is rendered against the placeholder", () => {
    const docs = buildConnectionDocs({ baseUrl: "https://cms.example.com", apiKey: API_KEY_PLACEHOLDER });
    assert.ok(docs.includes(API_KEY_PLACEHOLDER));
    assert.ok(/Replace it with your real key/.test(docs));
  });
});

// ---------------------------------------------------------------------------
// The admin endpoint, over real HTTP
// ---------------------------------------------------------------------------

describe("GET /admin/mcp-connectors", () => {
  it("returns configs with a placeholder and mints nothing", async () => {
    const before = await pool.query("SELECT count(*)::int AS n FROM mcp_api_keys WHERE tenant_id = $1", [tenantId]);
    const res = await api("GET", "/api/admin/mcp-connectors");
    assert.equal(res.status, 200);
    assert.equal(res.body.usesPlaceholderKey, true);
    assert.ok(JSON.stringify(res.body.configs).includes(API_KEY_PLACEHOLDER));
    const after = await pool.query("SELECT count(*)::int AS n FROM mcp_api_keys WHERE tenant_id = $1", [tenantId]);
    assert.equal(after.rows[0].n, before.rows[0].n, "a GET must never mint a credential");
  });

  it("honours a requested server name", async () => {
    const res = await api("GET", "/api/admin/mcp-connectors?serverName=Acme%20Pharma");
    assert.equal(res.body.configs.serverName, "acme-pharma");
    assert.ok(res.body.configs.cursor.mcpServers["acme-pharma"]);
  });

  it("points at the host the request arrived on", async () => {
    const res = await api("GET", "/api/admin/mcp-connectors");
    assert.equal(res.body.configs.endpointUrl, `${baseUrl}/api/v1/mcp`);
  });

  it("is refused for a non-admin", async () => {
    const original = actor;
    // A user with no Tenant Admin role.
    const u = await pool.query(
      `INSERT INTO users (tenant_id, email, password_hash, name, password_changed_at)
       VALUES ($1,$2,'x','Plain',NULL) RETURNING id`,
      [tenantId, `plain-${Math.random().toString(36).slice(2, 8)}@connectors.test`]);
    actor = { userId: u.rows[0].id, tenantId };
    try {
      const res = await api("GET", "/api/admin/mcp-connectors");
      assert.ok(res.status === 401 || res.status === 403, `expected a refusal, got ${res.status}`);
    } finally {
      actor = original;
    }
  });
});

describe("POST /admin/mcp-connectors", () => {
  it("rejects a missing name rather than minting an unlabelled key", async () => {
    const res = await api("POST", "/api/admin/mcp-connectors", {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "invalid_name");
  });

  it("mints a key and fills it into every config", async () => {
    const res = await api("POST", "/api/admin/mcp-connectors", { name: "Claude Desktop — Medical" });
    assert.equal(res.status, 201);
    assert.equal(res.body.usesPlaceholderKey, false);
    const raw = res.body.rawKey as string;
    assert.ok(raw.startsWith("mcp_"));

    assert.equal(res.body.configs.cursor.mcpServers["sciagen-cms"].headers.Authorization, `Bearer ${raw}`);
    assert.equal(res.body.configs.vscode.servers["sciagen-cms"].headers.Authorization, `Bearer ${raw}`);
    assert.equal(
      res.body.configs.claudeDesktop.mcpServers["sciagen-cms"].env.MCP_AUTH_HEADER, `Bearer ${raw}`);
    assert.ok(!JSON.stringify(res.body.configs).includes(API_KEY_PLACEHOLDER),
      "nothing is left for the admin to hand-edit");
  });

  it("stores only a hash of the key it just handed out", async () => {
    const res = await api("POST", "/api/admin/mcp-connectors", { name: "Hash check" });
    const raw = res.body.rawKey as string;
    const row = await pool.query("SELECT key_hash, key_prefix FROM mcp_api_keys WHERE id = $1", [res.body.key.id]);
    assert.notEqual(row.rows[0].key_hash, raw, "the raw key is never stored");
    assert.ok(raw.startsWith(row.rows[0].key_prefix));
  });

  it("writes a distinct audit action so connector-minted keys are traceable", async () => {
    const res = await api("POST", "/api/admin/mcp-connectors", { name: "Audited key" });
    const row = await pool.query(
      `SELECT action, target_id FROM system_audit_log
        WHERE action = 'mcp_connector.key_created' ORDER BY id DESC LIMIT 1`);
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].target_id, res.body.key.id);
  });
});

// ---------------------------------------------------------------------------
// The claim that matters: the generated config actually works.
// ---------------------------------------------------------------------------

describe("generated configs drive the REAL MCP endpoint", () => {
  let cursorUrl: string;
  let cursorAuth: string;
  let claudeEnvAuth: string;
  let vscodeUrl: string;

  before(async () => {
    const res = await api("POST", "/api/admin/mcp-connectors", { name: "E2E key" });
    assert.equal(res.status, 201);
    const cfg = res.body.configs;
    cursorUrl = cfg.cursor.mcpServers["sciagen-cms"].url;
    cursorAuth = cfg.cursor.mcpServers["sciagen-cms"].headers.Authorization;
    claudeEnvAuth = cfg.claudeDesktop.mcpServers["sciagen-cms"].env.MCP_AUTH_HEADER;
    vscodeUrl = cfg.vscode.servers["sciagen-cms"].url;
  });

  it("the Cursor config's url + header authenticate and list tools", async () => {
    // Values taken verbatim out of the generated config — nothing re-derived.
    const res = await mcpCall(cursorUrl, cursorAuth, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 200, `the generated config must authenticate: ${res.text.slice(0, 300)}`);
    // Streamable HTTP may answer as SSE; either framing carries the payload.
    assert.ok(res.text.includes("list_brands"), "the 9 tools are reachable with this config");
    assert.ok(res.text.includes("search_approved_content"));
  });

  it("the Claude Desktop config's env header is the same working credential", async () => {
    // mcp-remote sends exactly this value as the Authorization header, so the
    // bridge config is only correct if this works against the same endpoint.
    const res = await mcpCall(cursorUrl, claudeEnvAuth, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 200, `mcp-remote's env header must authenticate: ${res.text.slice(0, 300)}`);
  });

  it("the VS Code config points at the same live endpoint", async () => {
    const res = await mcpCall(vscodeUrl, cursorAuth, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 200);
  });

  it("the unversioned alias works too, so an older config keeps running", async () => {
    const res = await mcpCall(cursorUrl.replace("/api/v1/mcp", "/api/mcp"), cursorAuth, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 200, "app.ts mounts the router at both prefixes");
  });

  it("a tampered key from the same config is refused", async () => {
    const res = await mcpCall(cursorUrl, `${cursorAuth}x`, {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 401);
  });

  it("dropping the Bearer scheme is refused", async () => {
    // Pins that "Bearer " really is required, i.e. the scheme in the config is
    // not decorative.
    const res = await mcpCall(cursorUrl, cursorAuth.replace("Bearer ", ""), {
      jsonrpc: "2.0", id: 1, method: "tools/list", params: {},
    });
    assert.equal(res.status, 401);
  });

  it("a revoked key stops working immediately", async () => {
    const minted = await api("POST", "/api/admin/mcp-connectors", { name: "To be revoked" });
    const url = minted.body.configs.cursor.mcpServers["sciagen-cms"].url;
    const auth = minted.body.configs.cursor.mcpServers["sciagen-cms"].headers.Authorization;

    const before = await mcpCall(url, auth, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(before.status, 200, "works before revocation");

    await pool.query("UPDATE mcp_api_keys SET revoked_at = now() WHERE id = $1", [minted.body.key.id]);

    const after = await mcpCall(url, auth, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(after.status, 401, "revocation takes effect on the next call, with no cached grant");
  });
});

describe("connector endpoint — tenant isolation", () => {
  it("a key minted for one tenant resolves to that tenant, not the caller's", async () => {
    // Mint under tenant B, then confirm the key maps to B.
    const original = actor;
    actor = { userId: otherAdminUserId, tenantId: otherTenantId };
    let keyId: number;
    try {
      const res = await api("POST", "/api/admin/mcp-connectors", { name: "Tenant B key" });
      assert.equal(res.status, 201);
      keyId = res.body.key.id;
    } finally {
      actor = original;
    }
    const row = await pool.query("SELECT tenant_id FROM mcp_api_keys WHERE id = $1", [keyId]);
    assert.equal(row.rows[0].tenant_id, otherTenantId);
  });

  it("tenant A's key list never contains a key minted under tenant B", async () => {
    const original = actor;
    actor = { userId: otherAdminUserId, tenantId: otherTenantId };
    let foreignId: number;
    try {
      const res = await api("POST", "/api/admin/mcp-connectors", { name: "Foreign key" });
      foreignId = res.body.key.id;
    } finally {
      actor = original;
    }
    const mine = await pool.query("SELECT id FROM mcp_api_keys WHERE tenant_id = $1", [tenantId]);
    assert.ok(!mine.rows.some((r) => r.id === foreignId), "a foreign key must not appear under this tenant");
  });

  it("a tenant-B key calling the MCP endpoint sees tenant B's data only", async () => {
    const original = actor;
    actor = { userId: otherAdminUserId, tenantId: otherTenantId };
    let url: string; let auth: string;
    try {
      const res = await api("POST", "/api/admin/mcp-connectors", { name: "Isolation probe" });
      url = res.body.configs.cursor.mcpServers["sciagen-cms"].url;
      auth = res.body.configs.cursor.mcpServers["sciagen-cms"].headers.Authorization;
    } finally {
      actor = original;
    }

    const res = await mcpCall(url, auth, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "list_brands", arguments: {} },
    });
    assert.equal(res.status, 200);
    // Tenant B has no brands seeded; the call must resolve against B's data
    // rather than the caller's session tenant.
    const audit = await pool.query(
      `SELECT tenant_id FROM mcp_audit_log WHERE tool_name = 'list_brands' ORDER BY id DESC LIMIT 1`);
    assert.equal(audit.rows[0].tenant_id, otherTenantId,
      "the call is attributed to the key's tenant, not the admin session's");
  });
});
