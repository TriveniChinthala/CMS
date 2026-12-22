import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { FlaskConical, Play } from "lucide-react";

interface ToolParam { name: string; type: string; required: boolean; }
interface ToolMeta { name: string; description: string; params: ToolParam[]; writes?: boolean; }

// Phase 5 — AI ecosystem playground. Lets a tenant admin try any of the 9
// MCP tools (same registry an external AI client like Claude Desktop calls
// over the API-key endpoint — see Settings > AI Connections for issuing
// keys) directly from the browser, without needing a real MCP client.
// Moved unchanged into the AI Playground's MCP Tools tab (same API, same
// tenant-admin restriction).
export function McpToolsTab() {
  const toolsQ = useQuery({
    queryKey: ["ai-playground-tools"],
    queryFn: () => apiFetch<{ tools: ToolMeta[] }>("/api/admin/ai-playground/tools"),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});

  const tool = toolsQ.data?.tools.find((t) => t.name === selected) ?? null;

  const invokeMut = useMutation({
    mutationFn: () => {
      const args: Record<string, unknown> = {};
      for (const p of tool?.params ?? []) {
        const raw = formValues[p.name];
        if (raw === undefined || raw === "") continue;
        if (p.type === "object") {
          const invalidObject = `Enter a valid JSON object for ${p.name}.`;
          let value: unknown;
          try {
            value = JSON.parse(raw);
          } catch {
            throw new Error(invalidObject);
          }
          if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw new Error(invalidObject);
          }
          args[p.name] = value;
          continue;
        }
        args[p.name] = p.type === "number" ? Number(raw) : raw;
      }
      return apiPost<{ result: unknown }>(`/api/admin/ai-playground/tools/${selected}/invoke`, args);
    },
  });

  function selectTool(name: string) {
    setSelected(name);
    setFormValues({});
    invokeMut.reset();
  }

  return (
    <div className="space-y-8 max-w-4xl">
      <div>
        <h2 className="text-lg font-semibold flex items-center gap-2"><FlaskConical className="h-5 w-5" /> MCP Tools</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Try the MCP tools external AI clients (e.g. Claude Desktop) can call for this tenant. Runs over your own
          session — no API key needed here.
        </p>
      </div>

      <div className="grid grid-cols-3 gap-4">
        <Card className="p-2 col-span-1 max-h-[520px] overflow-auto">
          {(toolsQ.data?.tools ?? []).map((t) => (
            <button
              key={t.name}
              onClick={() => selectTool(t.name)}
              className={`w-full text-left px-3 py-2 rounded-md text-sm mb-1 ${
                selected === t.name ? "bg-primary text-primary-foreground" : "hover:bg-muted"
              }`}
            >
              {t.name}
              {t.writes && <span className="ml-1 text-[10px] font-semibold uppercase">· writes</span>}
            </button>
          ))}
        </Card>

        <Card className="p-4 col-span-2 space-y-4">
          {!tool && <p className="text-sm text-muted-foreground">Select a tool on the left.</p>}
          {tool && (
            <>
              <div>
                <h2 className="text-sm font-medium font-mono">{tool.name}</h2>
                <p className="text-sm text-muted-foreground mt-1">{tool.description}</p>
                {tool.writes && (
                  <p role="note" className="mt-2 text-sm text-amber-700">
                    Write operation: invoking this tool creates or changes a record in this tenant.
                  </p>
                )}
              </div>

              <div className="space-y-3">
                {tool.params.map((p) => (
                  <div key={p.name}>
                    <Label htmlFor={`param-${p.name}`}>
                      {p.name} <Badge variant="secondary" className="ml-1">{p.type}</Badge>
                      {p.required && <span className="text-destructive ml-1">*</span>}
                    </Label>
                    <Input
                      id={`param-${p.name}`}
                      type={p.type === "number" ? "number" : "text"}
                      placeholder={p.type === "object" ? '{"key": "value"}' : undefined}
                      value={formValues[p.name] ?? ""}
                      onChange={(e) => setFormValues((v) => ({ ...v, [p.name]: e.target.value }))}
                    />
                  </div>
                ))}
                {tool.params.length === 0 && <p className="text-sm text-muted-foreground">No parameters.</p>}
              </div>

              <Button onClick={() => invokeMut.mutate()} disabled={invokeMut.isPending}>
                <Play className="h-4 w-4 mr-1" /> {invokeMut.isPending ? "Running…" : "Run"}
              </Button>

              {invokeMut.isSuccess && (
                <pre className="text-xs bg-muted rounded-md p-3 overflow-auto max-h-80">
                  {JSON.stringify(invokeMut.data.result, null, 2)}
                </pre>
              )}
              {invokeMut.isError && (
                <p className="text-sm text-destructive">{(invokeMut.error as Error).message}</p>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
