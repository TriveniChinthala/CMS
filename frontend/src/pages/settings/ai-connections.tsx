import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { KeyRound, Plus, Trash2, Copy, Plug, Download } from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";

interface McpApiKeyRow {
  id: number;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

// Mirrors KNOWN_KEY_SCOPES in backend/src/services/mcpKeys.ts. A key gets one
// purpose here; "*" grants the MCP tools only, never Pre-MLR access.
const KEY_ACCESS = [
  { scope: "*", label: "MCP tools (AI assistants)" },
  { scope: "pre_mlr:context", label: "Pre-MLR agents (product context, read-only)" },
] as const;

function accessLabel(scopes: string[]): string {
  return KEY_ACCESS.filter((a) => scopes.includes(a.scope)).map((a) => a.label).join(", ") || scopes.join(", ");
}

// Roadmap #38 — AI ecosystem connectors. Shapes mirror
// backend/src/services/mcpConnectors.ts.
interface ConnectorConfigs {
  endpointUrl: string;
  serverName: string;
  authHeaderName: string;
  authScheme: string;
  claudeDesktop: unknown;
  cursor: unknown;
  vscode: unknown;
  chatgpt: { supported: boolean; reason: string; openApiUrl: string | null };
}

interface ConnectorResponse {
  configs: ConnectorConfigs;
  docs: string;
  usesPlaceholderKey: boolean;
}

const CLIENT_TABS = [
  {
    id: "claudeDesktop" as const,
    label: "Claude Desktop",
    file: "claude_desktop_config.json",
    hint:
      "Claude Desktop's config file takes stdio servers only, and its Custom Connector dialog expects OAuth rather "
      + "than a pre-shared key — so this routes through the mcp-remote bridge. Requires Node.js. The header is split "
      + "at the colon on purpose: npx mangles args containing spaces on Windows.",
  },
  {
    id: "cursor" as const,
    label: "Cursor",
    file: ".cursor/mcp.json",
    hint: "Cursor connects to remote MCP servers natively — no bridge process. Use ~/.cursor/mcp.json for every project.",
  },
  {
    id: "vscode" as const,
    label: "VS Code",
    file: ".vscode/mcp.json",
    hint: "Note the key is `servers`, not `mcpServers`, and the transport is named explicitly.",
  },
];

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 2000);
      }}
    >
      <Copy className="h-4 w-4 mr-1" /> {done ? "Copied" : label}
    </Button>
  );
}

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function ConnectAnAiClient() {
  const [tab, setTab] = useState<(typeof CLIENT_TABS)[number]["id"]>("claudeDesktop");
  const [keyName, setKeyName] = useState("");

  // Placeholder-key preview. Safe to load on mount: GET mints nothing.
  const previewQ = useQuery({
    queryKey: ["mcp-connectors"],
    queryFn: () => apiFetch<ConnectorResponse>("/api/admin/mcp-connectors"),
  });

  // Minting variant — returns the same configs with a real key substituted.
  const mintMut = useMutation({
    mutationFn: (body: { name: string }) =>
      apiPost<ConnectorResponse>("/api/admin/mcp-connectors", body),
  });

  const data = mintMut.data ?? previewQ.data;
  if (!data) return null;

  const active = CLIENT_TABS.find((t) => t.id === tab)!;
  const configJson = JSON.stringify(data.configs[active.id], null, 2);

  return (
    <Card className="p-4 space-y-4">
      <div>
        <h2 className="font-medium flex items-center gap-2"><Plug className="h-4 w-4" /> Connect an AI client</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Ready-to-paste configuration for this tenant's MCP endpoint{" "}
          <code className="font-mono text-xs">{data.configs.endpointUrl}</code>.
        </p>
      </div>

      <div className="flex gap-2 items-end flex-wrap">
        <div className="flex-1 min-w-[220px]">
          <Label htmlFor="connector-key-name">Generate with a new key</Label>
          <Input
            id="connector-key-name"
            placeholder="e.g. Cursor — Regulatory team"
            value={keyName}
            onChange={(e) => setKeyName(e.target.value)}
            maxLength={120}
          />
        </div>
        <Button onClick={() => mintMut.mutate({ name: keyName.trim() })} disabled={!keyName.trim() || mintMut.isPending}>
          <KeyRound className="h-4 w-4 mr-1" /> {mintMut.isPending ? "Generating…" : "Generate"}
        </Button>
      </div>
      {mintMut.isError && <p className="text-sm text-destructive">{(mintMut.error as Error).message}</p>}

      {data.usesPlaceholderKey ? (
        <p className="text-sm text-muted-foreground">
          The config below contains a placeholder. Generate one with a new key to get it filled in — an existing key
          cannot be shown again, because only its hash is stored.
        </p>
      ) : (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          This config contains a live key, shown only now. Copy or download it before leaving the page.
        </p>
      )}

      <div className="flex gap-1 border-b">
        {CLIENT_TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 text-sm rounded-t-md ${
              tab === t.id ? "bg-muted font-medium border-b-2 border-primary" : "text-muted-foreground hover:bg-muted/50"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <code className="font-mono text-xs text-muted-foreground">{active.file}</code>
          <div className="flex gap-2">
            <CopyButton text={configJson} />
            <Button size="sm" variant="outline" onClick={() => downloadText(active.file.split("/").pop()!, configJson)}>
              <Download className="h-4 w-4 mr-1" /> Download
            </Button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{active.hint}</p>
        <pre className="text-xs bg-muted rounded-md p-3 overflow-auto max-h-80">{configJson}</pre>
      </div>

      <div className="rounded-md border border-dashed p-3 space-y-1">
        <p className="text-sm font-medium">ChatGPT — not supported</p>
        <p className="text-xs text-muted-foreground">{data.configs.chatgpt.reason}</p>
      </div>

      <div className="flex gap-2">
        <CopyButton text={data.docs} label="Copy setup guide" />
        <Button size="sm" variant="outline" onClick={() => downloadText("sciagen-mcp-setup.md", data.docs)}>
          <Download className="h-4 w-4 mr-1" /> Download setup guide
        </Button>
      </div>
    </Card>
  );
}

// Settings > AI Connections — lets a tenant admin issue/revoke MCP API keys
// so an external AI client (e.g. Claude Desktop) can call this tenant's MCP
// server (see backend/src/routes/mcp.ts). Admin-only enable/config lives at
// Admin > MCP Server (pages/admin/mcp-config.tsx).
export default function AiConnectionsSettings() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<string>(KEY_ACCESS[0].scope);
  const [newRawKey, setNewRawKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const q = useQuery({
    queryKey: ["mcp-keys"],
    queryFn: () => apiFetch<{ keys: McpApiKeyRow[] }>("/api/admin/mcp-keys"),
  });

  const createMut = useMutation({
    mutationFn: (body: { name: string; scopes: string[] }) =>
      apiPost<McpApiKeyRow & { rawKey: string }>("/api/admin/mcp-keys", body),
    onSuccess: (row) => {
      setNewRawKey(row.rawKey);
      setName("");
      qc.invalidateQueries({ queryKey: ["mcp-keys"] });
    },
  });

  const revokeMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/mcp-keys/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-keys"] }),
  });

  const keys = q.data?.keys ?? [];

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      {dialog}
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><KeyRound className="h-5 w-5" /> AI Connections</h1>
        <p className="text-sm text-muted-foreground mt-1">
          API keys that let an external AI assistant (e.g. Claude Desktop) call this tenant's MCP server.
          The MCP server itself must be enabled by a tenant admin under Admin &gt; MCP Server.
        </p>
      </div>

      <Card className="p-4 space-y-3">
        <Label htmlFor="mcp-key-name">New key name</Label>
        <div className="flex gap-2">
          <Input
            id="mcp-key-name"
            placeholder="e.g. Claude Desktop — Medical team"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
          />
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger className="w-80" aria-label="Key access">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KEY_ACCESS.map((a) => (
                <SelectItem key={a.scope} value={a.scope}>{a.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            onClick={() => createMut.mutate({ name: name.trim(), scopes: [scope] })}
            disabled={!name.trim() || createMut.isPending}
          >
            <Plus className="h-4 w-4 mr-1" /> Create key
          </Button>
        </div>
        {createMut.isError && (
          <p className="text-sm text-destructive">{(createMut.error as Error).message}</p>
        )}
      </Card>

      {newRawKey && (
        <Card className="p-4 border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 space-y-2">
          <p className="text-sm font-medium">Copy this key now — it will not be shown again.</p>
          <div className="flex gap-2">
            <Input readOnly value={newRawKey} className="font-mono text-xs" />
            <Button
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(newRawKey);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              <Copy className="h-4 w-4 mr-1" /> {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setNewRawKey(null)}>Done</Button>
        </Card>
      )}

      <ConnectAnAiClient />

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>Access</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.map((k) => (
              <TableRow key={k.id}>
                <TableCell>{k.name}</TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{k.key_prefix}…</TableCell>
                <TableCell className="text-sm">{accessLabel(k.scopes ?? [])}</TableCell>
                <TableCell>{new Date(k.created_at).toLocaleDateString()}</TableCell>
                <TableCell>{k.last_used_at ? new Date(k.last_used_at).toLocaleString() : "Never"}</TableCell>
                <TableCell>
                  {k.revoked_at
                    ? <Badge variant="secondary">Revoked</Badge>
                    : <Badge>Active</Badge>}
                </TableCell>
                <TableCell>
                  {!k.revoked_at && (
                    <Button
                      size="icon"
                      variant="ghost"
                      onClick={() =>
                        confirm({
                          title: "Revoke API key",
                          description: `"${k.name}" will immediately stop working for any client using it.`,
                          confirmLabel: "Revoke",
                        }).then((ok) => { if (ok) revokeMut.mutate(k.id); })
                      }
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {keys.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-8">
                  No AI connection keys yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
