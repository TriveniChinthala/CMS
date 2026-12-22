// ---------------------------------------------------------------------------
// Roadmap #38 — AI ecosystem connectors.
//
// Builds ready-to-paste client configuration for the MCP server this repo
// already exposes (routes/mcp.ts — real @modelcontextprotocol/sdk over
// StreamableHTTPServerTransport, authenticated by an `Authorization: Bearer
// mcp_...` key from services/mcpKeys.ts).
//
// Everything here is a PURE function of (baseUrl, apiKey, serverName) so the
// shapes can be asserted in tests without standing up an HTTP server. The
// route layer (routes/admin/mcp-connectors.ts) only supplies those three.
//
// ---------------------------------------------------------------------------
// Why Claude Desktop gets a stdio bridge and the others get a direct URL
//
// Claude Desktop's claude_desktop_config.json `mcpServers` schema is
// stdio-only: `command` / `args` / `env`. Anthropic's own documentation
// configures remote (Streamable HTTP) servers through Settings > Connectors >
// "Add custom connector" — a URL typed into the UI — and NOT through a `url`
// key in the config file. A `url` entry in that file is not part of the
// documented schema.
//
// That UI path is also not usable for THIS server: the custom-connector dialog
// takes a URL and then runs the server's own OAuth / auth prompt. Our auth is a
// static pre-shared API key in an `Authorization` header, which that dialog has
// no field for. So the only file-based, works-today route for Claude Desktop is
// the `mcp-remote` stdio bridge, which speaks stdio to Claude Desktop and
// Streamable HTTP to us, injecting the header on the way.
//
// Cursor (.cursor/mcp.json) and VS Code (mcp.json) DO support remote servers
// natively with a `url` + `headers` object, so those get a direct entry with no
// bridge process.
//
// The `Authorization:${MCP_AUTH_HEADER}` form in the Claude Desktop args is
// deliberate and is NOT a typo for `Authorization: Bearer <key>`. mcp-remote's
// own README documents that Claude Desktop (Windows) and Cursor fail to escape
// spaces inside `args` when invoking npx, which mangles a value containing a
// space. Splitting at the colon with no space and moving "Bearer <key>" into
// `env` is the documented workaround, and it additionally keeps the key out of
// the process argument list where any other user on the machine could read it.
// ---------------------------------------------------------------------------

/**
 * Path the MCP endpoint is reachable at. routes/index.ts mounts mcpRouter's
 * "/mcp" on the shared api router, and app.ts mounts that router at BOTH
 * "/api" and "/api/v1" — so /api/mcp and /api/v1/mcp are the same handler.
 * The generated configs advertise the versioned alias, which app.ts documents
 * as the path to use for anything new.
 */
export const MCP_ENDPOINT_PATH = "/api/v1/mcp";

/** Placeholder used when configs are rendered without minting a real key. */
export const API_KEY_PLACEHOLDER = "mcp_REPLACE_WITH_YOUR_KEY";

export interface ConnectorConfigInput {
  /** Public origin of this deployment, no trailing slash, e.g. "https://cms.example.com". */
  baseUrl: string;
  /** A raw MCP API key ("mcp_..."), or API_KEY_PLACEHOLDER. */
  apiKey: string;
  /** Key the client lists the server under. Must be a safe identifier. */
  serverName?: string;
}

export interface ConnectorConfigs {
  endpointUrl: string;
  serverName: string;
  authHeaderName: string;
  authScheme: string;
  claudeDesktop: Record<string, unknown>;
  cursor: Record<string, unknown>;
  vscode: Record<string, unknown>;
  chatgpt: ChatGptConnectorInfo;
}

export interface ChatGptConnectorInfo {
  supported: boolean;
  reason: string;
  openApiUrl: string | null;
}

/** Client keys must be a bare identifier — they are object keys in the client's config. */
export function sanitizeServerName(raw: string | undefined): string {
  const cleaned = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "sciagen-cms";
}

export function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

export function buildEndpointUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}${MCP_ENDPOINT_PATH}`;
}

/**
 * Claude Desktop — claude_desktop_config.json.
 *
 * stdio-only schema, so this wraps the remote server in the `mcp-remote`
 * bridge. See the header comment for why the header is split at the colon and
 * the "Bearer " prefix lives in `env`.
 */
export function buildClaudeDesktopConfig(input: ConnectorConfigInput): Record<string, unknown> {
  const name = sanitizeServerName(input.serverName);
  return {
    mcpServers: {
      [name]: {
        command: "npx",
        args: ["-y", "mcp-remote", buildEndpointUrl(input.baseUrl), "--header", "Authorization:${MCP_AUTH_HEADER}"],
        env: { MCP_AUTH_HEADER: `Bearer ${input.apiKey}` },
      },
    },
  };
}

/** Cursor — .cursor/mcp.json (project) or ~/.cursor/mcp.json (global). Native remote support. */
export function buildCursorConfig(input: ConnectorConfigInput): Record<string, unknown> {
  const name = sanitizeServerName(input.serverName);
  return {
    mcpServers: {
      [name]: {
        url: buildEndpointUrl(input.baseUrl),
        headers: { Authorization: `Bearer ${input.apiKey}` },
      },
    },
  };
}

/**
 * VS Code — .vscode/mcp.json. Uses `servers` (not `mcpServers`) and an explicit
 * transport `type`, which is where its shape differs from Cursor's.
 */
export function buildVsCodeConfig(input: ConnectorConfigInput): Record<string, unknown> {
  const name = sanitizeServerName(input.serverName);
  return {
    servers: {
      [name]: {
        type: "http",
        url: buildEndpointUrl(input.baseUrl),
        headers: { Authorization: `Bearer ${input.apiKey}` },
      },
    },
  };
}

/**
 * ChatGPT.
 *
 * Stated plainly rather than shipped as something untestable: ChatGPT's custom
 * connectors / GPT Actions consume an OpenAPI document and call plain REST —
 * they do not speak MCP, so the server built in mcp/server.ts is not reachable
 * from ChatGPT as-is. This repo's OpenAPI contract (lib/api-spec/openapi.yaml)
 * describes the session-authenticated REST API, whose auth is a browser session
 * cookie, not the MCP bearer key — so it is not directly consumable as a GPT
 * Action against this tenant's MCP key either.
 *
 * There is a second, independent blocker: routes/docs.ts serves the spec at
 * /api/v1/docs.json behind requireAnyAuth, i.e. a signed-in browser session.
 * A GPT Action holds no session cookie, so it could not even fetch the
 * document, let alone call the operations in it.
 *
 * Bridging that gap means exposing the 9 tools as key-authenticated REST
 * endpoints and publishing them in the spec. That is a genuine piece of work,
 * not a config file, and OpenAI-side connector behaviour cannot be verified
 * from this environment — so this reports unsupported with the reason instead
 * of emitting a config that would not work.
 */
export function buildChatGptInfo(baseUrl: string): ChatGptConnectorInfo {
  return {
    supported: false,
    reason:
      "ChatGPT custom connectors and GPT Actions consume an OpenAPI document over plain REST and do not speak MCP. "
      + "This server's 9 tools are exposed over MCP (Streamable HTTP) only, and this repo's OpenAPI contract covers the "
      + "session-authenticated REST API rather than the MCP key-authenticated surface — it is served at /api/v1/docs.json "
      + "behind a browser session, which a GPT Action does not have. Connecting ChatGPT would require publishing the tools "
      + "as key-authenticated REST operations in the spec first; it is not a configuration change.",
    openApiUrl: `${normalizeBaseUrl(baseUrl)}/api/v1/docs.json`,
  };
}

/**
 * Connection walkthrough, generated with THIS deployment's endpoint and the
 * key in hand already substituted — a static file in the repo would make the
 * admin hand-edit both back in, which is exactly what roadmap #38 asks us not
 * to ship. docs/mcp-connectors.md is the repo-browsable twin of this, written
 * against the placeholder.
 */
export function buildConnectionDocs(input: ConnectorConfigInput): string {
  const cfg = buildConnectorConfigs(input);
  const j = (v: unknown) => JSON.stringify(v, null, 2);
  const isPlaceholder = input.apiKey === API_KEY_PLACEHOLDER;

  return `# Connect an AI client to Sciagen CMS

This tenant's MCP server exposes 9 pharma-compliance tools over
**Streamable HTTP** at:

    ${cfg.endpointUrl}

Authentication is a per-tenant API key sent as \`${cfg.authHeaderName}: ${cfg.authScheme} <key>\`.

## 1. Enable the MCP server

Admin > MCP Server. If it is disabled, every call returns \`403 mcp_disabled\`.
That screen also sets the per-minute rate limit and which of the 9 tools are
exposed.

## 2. Get an API key

Settings > AI Connections > **Create key**. The raw key is shown **once** —
copy it immediately. It is stored only as a SHA-256 hash, so it cannot be
recovered later; if you lose it, revoke the key and issue another.

${isPlaceholder
    ? `The configs below use the placeholder \`${API_KEY_PLACEHOLDER}\`. Replace it with your real key, or use the "Connect an AI client" button on that screen to get these same files with a fresh key already filled in.`
    : `The configs below already contain a real, working key. Treat this document as a secret.`}

## 3. Claude Desktop

Claude Desktop's \`claude_desktop_config.json\` accepts **stdio servers only**
(\`command\` / \`args\` / \`env\`) — a bare \`url\` entry is not part of that
schema. Anthropic's documented route for a remote server is Settings >
Connectors > "Add custom connector", but that dialog runs the server's own
OAuth flow and has nowhere to put a static pre-shared key like ours.

So Claude Desktop connects through the \`mcp-remote\` bridge, which speaks
stdio to Claude Desktop and Streamable HTTP to us:

- **macOS**: \`~/Library/Application Support/Claude/claude_desktop_config.json\`
- **Windows**: \`%APPDATA%\\Claude\\claude_desktop_config.json\`

\`\`\`json
${j(cfg.claudeDesktop)}
\`\`\`

The header is deliberately written as \`Authorization:\${MCP_AUTH_HEADER}\`
with **no space** after the colon, and \`Bearer \` lives in \`env\`. mcp-remote
documents that Claude Desktop on Windows (and Cursor) fail to escape spaces
inside \`args\`, which mangles the value. This form also keeps the key out of
the process list.

Requires Node.js on the machine. Restart Claude Desktop fully after saving.

## 4. Cursor

Cursor supports remote MCP servers natively — no bridge. Project-scoped
\`.cursor/mcp.json\`, or \`~/.cursor/mcp.json\` for every project:

\`\`\`json
${j(cfg.cursor)}
\`\`\`

## 5. VS Code

\`.vscode/mcp.json\`. Note the shape differs from Cursor's: the object is
\`servers\`, not \`mcpServers\`, and the transport is named explicitly.

\`\`\`json
${j(cfg.vscode)}
\`\`\`

## 6. ChatGPT

**Not supported today.** ${cfg.chatgpt.reason}

## Verifying the connection

\`\`\`bash
curl -sS -X POST ${cfg.endpointUrl} \\
  -H 'Content-Type: application/json' \\
  -H 'Accept: application/json, text/event-stream' \\
  -H '${cfg.authHeaderName}: ${cfg.authScheme} ${input.apiKey}' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
\`\`\`

A healthy server lists the tools your Admin > MCP Server allow-list permits.
\`401\` means the key is wrong or revoked, \`403\` means the server is disabled
for this tenant, \`429\` means the rate limit was hit.

## Revoking

Settings > AI Connections > trash icon. Revocation takes effect on the next
call — there is no cached grant. Every tool call is recorded in the MCP audit
log against the key that made it.
`;
}

export function buildConnectorConfigs(input: ConnectorConfigInput): ConnectorConfigs {
  return {
    endpointUrl: buildEndpointUrl(input.baseUrl),
    serverName: sanitizeServerName(input.serverName),
    authHeaderName: "Authorization",
    authScheme: "Bearer",
    claudeDesktop: buildClaudeDesktopConfig(input),
    cursor: buildCursorConfig(input),
    vscode: buildVsCodeConfig(input),
    chatgpt: buildChatGptInfo(input.baseUrl),
  };
}
