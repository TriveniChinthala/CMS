import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPut } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Server } from "lucide-react";
import { useState, useEffect } from "react";

interface McpServerConfig {
  tenant_id: number;
  enabled: boolean;
  rate_limit_per_min: number;
  allowed_tools: string[];
}

interface McpAuditRow {
  id: number;
  api_key_id: number | null;
  tool_name: string;
  response_status: "success" | "error";
  error_message: string | null;
  duration_ms: number | null;
  created_at: string;
}

// Admin > MCP Server — tenant-admin on/off switch, rate limit, and a view of
// recent tool calls. Per-key issuance lives at Settings > AI Connections
// (pages/settings/ai-connections.tsx); this page controls whether the
// server accepts calls at all.
export default function McpConfigAdmin() {
  const qc = useQueryClient();
  const configQ = useQuery({
    queryKey: ["mcp-config"],
    queryFn: () => apiFetch<McpServerConfig>("/api/admin/mcp-config"),
  });
  const auditQ = useQuery({
    queryKey: ["mcp-audit-log"],
    queryFn: () => apiFetch<{ events: McpAuditRow[] }>("/api/admin/mcp-config/audit-log"),
    enabled: !!configQ.data?.enabled,
  });

  const [rateLimit, setRateLimit] = useState("60");
  useEffect(() => {
    if (configQ.data) setRateLimit(String(configQ.data.rate_limit_per_min));
  }, [configQ.data]);

  const updateMut = useMutation({
    mutationFn: (patch: Partial<{ enabled: boolean; rate_limit_per_min: number }>) =>
      apiPut<McpServerConfig>("/api/admin/mcp-config", patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-config"] }),
  });

  const config = configQ.data;

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Server className="h-5 w-5" /> MCP Server</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Lets an external AI assistant call this tenant's CMS data through the Model Context Protocol.
          Tenant admins issue keys under Settings &gt; AI Connections.
        </p>
      </div>

      <Card className="p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="mcp-enabled">Enable MCP server</Label>
            <p className="text-xs text-muted-foreground">When off, all API key calls are rejected with 403.</p>
          </div>
          <Switch
            id="mcp-enabled"
            checked={!!config?.enabled}
            disabled={configQ.isLoading || updateMut.isPending}
            onCheckedChange={(checked) => updateMut.mutate({ enabled: checked })}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="mcp-rate-limit">Rate limit (calls / minute / key)</Label>
          </div>
          <div className="flex gap-2">
            <Input
              id="mcp-rate-limit"
              type="number"
              min={1}
              max={1000}
              className="w-24"
              value={rateLimit}
              onChange={(e) => setRateLimit(e.target.value)}
              onBlur={() => {
                const n = Number(rateLimit);
                if (Number.isInteger(n) && n >= 1 && n <= 1000 && n !== config?.rate_limit_per_min) {
                  updateMut.mutate({ rate_limit_per_min: n });
                }
              }}
            />
          </div>
        </div>
      </Card>

      <Card className="p-0 overflow-hidden">
        <div className="px-4 py-3 border-b">
          <h2 className="text-sm font-medium">Recent tool calls</h2>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Tool</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Duration</TableHead>
              <TableHead>When</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(auditQ.data?.events ?? []).map((e) => (
              <TableRow key={e.id}>
                <TableCell className="font-mono text-xs">{e.tool_name}</TableCell>
                <TableCell>
                  {e.response_status === "success"
                    ? <Badge>Success</Badge>
                    : <Badge variant="destructive" title={e.error_message ?? undefined}>Error</Badge>}
                </TableCell>
                <TableCell>{e.duration_ms != null ? `${e.duration_ms} ms` : "—"}</TableCell>
                <TableCell>{new Date(e.created_at).toLocaleString()}</TableCell>
              </TableRow>
            ))}
            {config?.enabled && (auditQ.data?.events.length ?? 0) === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-sm text-muted-foreground py-8">
                  No tool calls yet.
                </TableCell>
              </TableRow>
            )}
            {!config?.enabled && (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-sm text-muted-foreground py-8">
                  Enable the MCP server to see activity here.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
