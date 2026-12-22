import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { agentKeys, type AgentSessionScope } from "../queryKeys";
import { designerApi } from "../designer/designerApi";
import { availableTool, objectValue, toolPin, type DesignerTool, type JsonObject } from "../designer/designerModel";
import { alternatives, describeType, toolInputFields, toolOutputFields } from "../designer/designerSchema";
import { JsonPreview, PanelState } from "../PanelState";
import { useStudioRoutes } from "./studioRoutes";

import { displayField as label, toolCategory, toolTitle } from "../designer/toolLabels";

// The Worker model validators enforce these alternatives beyond JSON Schema.
const inputAlternatives: Record<string, string> = {
  "pdf_extract@2.0.0": "Provide a document or inline PDF content for offline testing.",
  "chunker@1.0.0": "Provide a document, sections, or content blocks.",
  "claim_finder@1.0.0": "Provide text chunks, a document, or sections.",
};
const category = (tool: DesignerTool) => toolCategory(tool.name);
const title = (tool: DesignerTool) => toolTitle(tool.name);
const versionSort = (a: DesignerTool, b: DesignerTool) =>
  Number(availableTool(b)) - Number(availableTool(a)) || b.version.localeCompare(a.version, undefined, { numeric: true });
const asObject = (value: unknown): JsonObject => objectValue(value) ? value : {};

function configFields(schema: JsonObject, defs = asObject(schema.$defs), prefix = "", depth = 0) {
  const required = Array.isArray(schema.required) ? schema.required : [];
  const fields: { path: string; name: string; schema: JsonObject; required: boolean; depth: number }[] = [];
  if (depth > 8) return fields;
  for (const [key, value] of Object.entries(asObject(schema.properties))) {
    const declared = asObject(value);
    const shape = alternatives(declared, defs).find((entry) => entry.properties);
    const path = prefix + key;
    fields.push({ path, name: typeof declared.title === "string" ? declared.title : label(key), schema: declared, required: required.includes(key), depth });
    if (shape) fields.push(...configFields(shape, defs, path + ".", depth + 1));
  }
  return fields;
}

export function Catalog({ scope }: { scope: AgentSessionScope }) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<DesignerTool | null>(null);
  const catalog = useQuery({
    queryKey: [...agentKeys.scope(scope), "catalog"],
    queryFn: ({ signal }) => designerApi.catalog(signal),
    retry: false,
  });
  const terms = search.toLowerCase().trim().split(/\s+/);
  const groups = new Map<string, DesignerTool[]>();
  for (const tool of catalog.data ?? []) {
    const group = groups.get(tool.name) ?? [];
    group.push(tool);
    groups.set(tool.name, group);
  }
  const rows = [...groups.values()].map((group) => group.sort(versionSort))
    .filter((group) => terms.every((term) => group.some((tool) =>
      [tool.name, title(tool), category(tool), tool.description, tool.version].join(" ").toLowerCase().includes(term))))
    .sort(([a], [b]) => title(a).localeCompare(title(b)));
  const tool = (selected && catalog.data?.find((entry) => toolPin(entry) === toolPin(selected))) ?? selected;
  return (
    <section className="grid gap-3">
      <h2 className="text-lg font-semibold">Tool Registry</h2>
      <Input aria-label="Search registered tools" placeholder="Search tools" className="max-w-sm"
        value={search} onChange={(event) => setSearch(event.target.value)} />
      <PanelState error={catalog.error} loading={catalog.isPending} retry={() => void catalog.refetch()} />
      {catalog.isSuccess && (rows.length ? (
        <div className="rounded-lg border">
          <Table>
            <TableHeader><TableRow><TableHead>Tool</TableHead><TableHead>Category</TableHead><TableHead>Authoring</TableHead><TableHead>Actions</TableHead></TableRow></TableHeader>
            <TableBody>{rows.map(([entry, ...versions]) => (
              <TableRow key={entry.name}>
                <TableCell className="min-w-52 max-w-xl">
                  <p className="font-medium">{title(entry)}</p><p className="line-clamp-2 text-sm text-muted-foreground">{entry.description}</p>
                </TableCell>
                <TableCell>{category(entry)}</TableCell>
                <TableCell><Badge variant={availableTool(entry) ? "secondary" : "outline"}>{availableTool(entry) ? "Available" : "Restricted"}</Badge></TableCell>
                <TableCell><Button variant="outline" size="sm" aria-label={`View ${title(entry)} details`} onClick={() => setSelected(entry)}>View details{versions.length ? ` (${versions.length + 1} versions)` : ""}</Button></TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        </div>
      ) : <p className="rounded-lg border p-4 text-sm text-muted-foreground">{search.trim() ? "No tools match your search." : "No tools are registered."}</p>)}
      <Dialog open={!!tool} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        {tool && <ToolDetails tool={tool} versions={groups.get(tool.name) ?? [tool]} onVersion={setSelected} />}
      </Dialog>
    </section>
  );
}

function ToolDetails({ tool, versions, onVersion }: {
  tool: DesignerTool;
  versions: DesignerTool[];
  onVersion: (tool: DesignerTool) => void;
}) {
  const routes = useStudioRoutes();
  const settings = configFields(asObject(tool.config_schema));
  const switches = settings.filter((field) => field.path.startsWith("use_llm") && field.depth === 0);
  const inputs = toolInputFields(tool);
  const outputs = toolOutputFields(tool);
  const allowed = availableTool(tool);
  const defs = asObject(tool.config_schema?.$defs);
  return (
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl" data-tool={toolPin(tool)}>
      <DialogHeader>
        <DialogTitle>{title(tool)}</DialogTitle>
        <DialogDescription>{tool.description}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="outline">{category(tool)}</Badge>
        <label className="flex items-center gap-2">Registered version
          <select value={tool.version} className="h-8 rounded-md border bg-background px-2"
            onChange={(event) => {
              const option = versions.find((entry) => entry.version === event.target.value);
              if (option) onVersion(option);
            }}>
            {versions.map((entry) => <option key={entry.version} value={entry.version}>{entry.version}</option>)}
          </select>
        </label>
        <Badge variant={allowed ? "secondary" : "outline"}>{allowed ? "Available in Designer" : "Restricted in Designer"}</Badge>
      </div>
      {!allowed && tool.restriction_reason && <p className="text-sm text-destructive">{tool.restriction_reason}</p>}
      <p className="text-sm text-muted-foreground">
        {tool.runtime_availability === "observed" ? "A Worker executed this exact version in the last 10 minutes." : "Worker execution evidence is unavailable for this version."}
      </p>
      {allowed && <Button asChild size="sm" className="justify-self-start">
        <Link to={routes.agents + "?add=" + encodeURIComponent(toolPin(tool))}>Use in a workflow</Link>
      </Button>}
      <div className="grid gap-3 rounded-md border p-3 text-sm">
        <h3 className="font-semibold">Model and prompt requirements</h3>
        <p>{tool.uses_llm ? "Requires a model." : switches.length
          ? `Uses a model when ${switches.map((entry) => entry.name).join(" or ")} is enabled.`
          : "Runs without a model."} {settings.some((field) => field.path === "prompt_ref" || field.path === "prompt_key")
          ? "Requires a saved prompt or a system prompt in the tool settings."
          : "Uses no separately configured prompt."}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {([["Inputs", inputs], ["Outputs", outputs]] as const).map(([heading, fields]) => (
          <section key={heading} className="rounded-md border p-3 text-sm">
            <h3 className="mb-2 font-semibold">{heading}</h3>
            {heading === "Inputs" && inputAlternatives[toolPin(tool)] && (
              <p className="mb-2 text-muted-foreground">{inputAlternatives[toolPin(tool)]}</p>
            )}
            {fields.length ? <dl className="grid gap-2">
              {fields.map((field) => <div key={field.name}>
                <dt className="font-medium">{label(field.name)}{"required" in field && <span className="ml-2 font-normal text-muted-foreground">{field.required ? "Required" : "Optional"}</span>}</dt>
                <dd className="text-muted-foreground">{field.typeText}</dd>
                {field.description && <dd className="text-muted-foreground">{field.description}</dd>}
              </div>)}
            </dl> : <p className="text-muted-foreground">No named fields are declared.</p>}
          </section>
        ))}
      </div>
      <section className="grid gap-2 text-sm">
        <h3 className="font-semibold">Configuration</h3>
        {settings.length ? <dl className="divide-y rounded-md border px-3">
          {settings.map((field) => <div key={field.path} className="py-2" style={{ paddingInlineStart: field.depth * 12 }}>
            <dt className="font-medium">{field.name}{field.required && <span className="ml-2 font-normal text-muted-foreground">Required</span>}</dt>
            <dd className="break-words text-muted-foreground">
              {typeof field.schema.description === "string" && <p>{field.schema.description}</p>}
              <p>{describeType(field.schema, defs)}
                {Object.hasOwn(field.schema, "default") && <> · Default {field.schema.default === null ? "None" : JSON.stringify(field.schema.default)}</>}
              </p>
            </dd>
          </div>)}
        </dl> : <p className="text-muted-foreground">No settings are declared for this version.</p>}
      </section>
      <details className="min-w-0 rounded-md border p-3 text-sm">
        <summary className="cursor-pointer font-medium">Advanced details</summary>
        <p className="my-2 break-all text-xs text-muted-foreground">{toolPin(tool)} · Timeout {tool.timeout_seconds}s · Metadata checksum {tool.metadata_sha256}</p>
        <JsonPreview value={{ input: tool.input_schema, output: tool.output_schema, config: tool.config_schema }} />
      </details>
    </DialogContent>
  );
}
