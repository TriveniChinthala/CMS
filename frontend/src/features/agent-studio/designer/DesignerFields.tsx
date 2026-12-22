import { useState } from "react";
import { toolTitle } from "./toolLabels";
import type { ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Braces,
  GripVertical,
  Info,
  Layers3,
  Lock,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { JsonPreview } from "../PanelState";
import type { DesignerContext } from "./designerApi";
import { availableTool, objectValue, toolPin } from "./designerModel";
import type { DesignerIssue, DesignerSpec, DesignerStep, DesignerTool, JsonObject } from "./designerModel";
import { toolFor, toolInputFields, toolOutputFields } from "./designerSchema";
import { SchemaFields, selectStyle } from "./SchemaFields";
import { StepInputMapping } from "./ValueEditor";

export const panelStyle = "min-w-0 rounded-xl border bg-card text-card-foreground shadow-sm";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1.5 text-sm font-medium">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** True when a step calls a model: the tool always does, or an AI option is switched on. */
export function stepUsesModel(tool: DesignerTool | undefined, config: JsonObject | undefined) {
  if (!tool) return false;
  if (tool.uses_llm) return true;
  const props = objectValue(tool.config_schema?.properties) ? (tool.config_schema!.properties as JsonObject) : {};
  return Object.entries(props).some(([name, p]) => {
    if (!name.startsWith("use_llm")) return false;
    const v = config?.[name] ?? (objectValue(p) ? p.default : undefined);
    return v === true;
  });
}

export function ToolDetails({ tool, onClose }: { tool: DesignerTool; onClose: () => void }) {
  const inputs = toolInputFields(tool);
  const outputs = toolOutputFields(tool);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{toolTitle(tool.name)} · Version {tool.version}</DialogTitle>
          <DialogDescription>{tool.description || "No description registered."}</DialogDescription>
          {tool.runtime_availability === "unknown" && <p className="text-xs text-muted-foreground">Worker support for this exact version has not been confirmed.</p>}
          {tool.runtime_availability === "observed" && <p className="text-xs text-muted-foreground">A Worker completed this exact version in the last 10 minutes.</p>}
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          <p>
            {tool.uses_llm ? "Uses a model (alias pinned at job start)" : "Deterministic unless an AI option is switched on"} · {tool.timeout_seconds}s timeout
          </p>
          {!availableTool(tool) && (
            <p role="note" className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-destructive">
              <Lock aria-hidden className="mr-1 inline size-3.5" />
              {tool.restriction_reason ?? "This tool version is not available."}
            </p>
          )}
          <div>
            <h3 className="font-semibold">Inputs</h3>
            <ul className="mt-1 grid gap-1">
              {inputs.map((f) => (
                <li key={f.name}>
                  <code>{f.name}</code> · {f.typeText}
                  {f.required ? " · required" : ""}
                  {f.description && <span className="text-muted-foreground"> — {f.description}</span>}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="font-semibold">Outputs</h3>
            <ul className="mt-1 grid gap-1">
              {outputs.map((f) => (
                <li key={f.name}>
                  <code>{f.name}</code> · {f.typeText}
                </li>
              ))}
            </ul>
          </div>
          <details className="rounded-md border p-2 text-xs">
            <summary className="cursor-pointer font-medium">Registered schemas</summary>
            <p className="mt-2 break-all font-mono">{toolPin(tool)} · Metadata SHA-256 {tool.metadata_sha256}</p>
            <JsonPreview value={{ input: tool.input_schema, output: tool.output_schema, config: tool.config_schema }} />
          </details>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ToolShelf({
  tools,
  loading,
  error,
  onRetry,
  onAdd,
  onAddForEach,
  onAddCollect,
}: {
  tools: DesignerTool[];
  loading: boolean;
  error: string;
  onRetry: () => void;
  onAdd: (tool: DesignerTool) => void;
  onAddForEach?: () => void;
  onAddCollect?: () => void;
}) {
  const [search, setSearch] = useState("");
  const [showRestricted, setShowRestricted] = useState(false);
  const [details, setDetails] = useState<DesignerTool>();
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({});
  const q = search.trim().toLowerCase();
  const cmpVersion = (a: string, b: string) => {
    const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
    const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
    }
    return b.localeCompare(a);
  };
  const filtered = tools
    .filter((tool) => (toolTitle(tool.name) + " " + toolPin(tool) + " " + tool.description).toLowerCase().includes(q))
    .filter((tool) => showRestricted || availableTool(tool));
  // Group versioned tool rows under their existing tool identity (latest version first).
  const groupedMap = new Map<string, DesignerTool[]>();
  for (const tool of filtered) {
    const list = groupedMap.get(tool.name) ?? [];
    list.push(tool);
    groupedMap.set(tool.name, list);
  }
  const groups = Array.from(groupedMap.entries())
    .map(([name, versions]) => {
      const sorted = [...versions].sort(
        (a, b) => Number(availableTool(b)) - Number(availableTool(a)) || cmpVersion(a.version, b.version),
      );
      const chosen = sorted.find((v) => v.version === selectedVersions[name]) ?? sorted[0]!;
      return { name, versions: sorted, active: chosen };
    })
    .sort((a, b) => Number(availableTool(b.active)) - Number(availableTool(a.active)) || a.name.localeCompare(b.name));
  const available = tools.filter(availableTool).length;
  const distinctCount = new Set(tools.map((tool) => tool.name)).size;
  return (
    <section className={panelStyle} aria-label="Tool library">
      <header className="flex items-center gap-2 border-b px-4 py-3.5">
        <Layers3 aria-hidden className="size-4 text-primary" />
        <h2 className="font-semibold">Tool library</h2>
        {!loading && !error && (
          <Badge variant="secondary" className="ml-auto" title={`${distinctCount} distinct tools across ${tools.length} registered versions (${available} authorable)`}>
            {groups.length} tools · {tools.length} versions
          </Badge>
        )}
      </header>
      <div className="space-y-3 p-3.5">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search tools"
            className="pl-9"
            placeholder="Search tools…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            disabled={loading || !!error}
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={showRestricted} onChange={(e) => setShowRestricted(e.target.checked)} />
          Show restricted tools
        </label>
        {(onAddForEach || onAddCollect) && (
          <div className="flex flex-wrap gap-1.5 border-t pt-2.5" aria-label="Control flow blocks">
            {onAddForEach && (
              <Button type="button" size="sm" variant="outline" onClick={onAddForEach}>
                <Plus aria-hidden className="size-3.5" /> For Each Group
              </Button>
            )}
            {onAddCollect && (
              <Button type="button" size="sm" variant="outline" onClick={onAddCollect}>
                <Plus aria-hidden className="size-3.5" /> Collect / Flatten
              </Button>
            )}
          </div>
        )}
        {loading ? (
          <p role="status" className="p-2 text-sm text-muted-foreground">Loading tools…</p>
        ) : error ? (
          <div role="alert" className="space-y-2 p-2 text-sm">
            <p>{error}</p>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry</Button>
          </div>
        ) : groups.length === 0 ? (
          <p className="p-2 text-sm text-muted-foreground">{tools.length ? "No tools match your search." : "No tools are registered."}</p>
        ) : (
          <ul className="max-h-72 space-y-2 overflow-y-auto pr-1 md:max-h-[36rem]">
            {groups.map(({ name, versions, active: tool }) => {
              const ok = availableTool(tool);
              return (
                <li key={name} className={cn("rounded-lg border bg-background p-2.5", !ok && "opacity-80")} data-tool={toolPin(tool)}>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold">{toolTitle(tool.name)}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        {versions.length > 1 ? (
                          <select
                            aria-label={"Version of " + toolTitle(name)}
                            className="rounded border bg-background px-1.5 py-0.5 text-xs text-foreground"
                            value={tool.version}
                            onChange={(e) => setSelectedVersions((prev) => ({ ...prev, [name]: e.target.value }))}
                          >
                            {versions.map((v) => (
                              <option key={v.version} value={v.version}>
                                v{v.version}{!availableTool(v) ? " (restricted)" : ""}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span>v{tool.version}</span>
                        )}
                        {tool.uses_llm && <span>· Uses AI</span>}
                        {tool.local_candidate && <span>· Isolated lab candidate</span>}
                      </div>
                    </div>
                    <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label={"Details of " + toolPin(tool)} onClick={() => setDetails(tool)}>
                      <Info aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="size-7 shrink-0"
                      aria-label={"Add " + toolPin(tool)}
                      disabled={!ok}
                      title={ok ? "Add to the workflow" : tool.restriction_reason ?? "Restricted"}
                      onClick={() => onAdd(tool)}
                    >
                      {ok ? <Plus aria-hidden /> : <Lock aria-hidden />}
                    </Button>
                  </div>
                  {tool.description && (
                    <p className="mt-2 line-clamp-2 text-xs text-muted-foreground" title={tool.description}>{tool.description}</p>
                  )}
                  {!ok && <p className="mt-1.5 text-xs text-destructive">{tool.restriction_reason ?? "Restricted."}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {details && <ToolDetails tool={details} onClose={() => setDetails(undefined)} />}
    </section>
  );
}

function SortableStep({
  id,
  step,
  index,
  count,
  selected,
  errors,
  onSelect,
  onMove,
  onRemove,
}: {
  id: string;
  step: DesignerStep;
  index: number;
  count: number;
  selected: boolean;
  errors: number;
  onSelect: () => void;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn("flex min-w-0 items-center gap-1 rounded-lg border bg-card p-1", selected && "border-primary/50 ring-1 ring-primary/20")}
    >
      <button type="button" className="cursor-grab p-1 text-muted-foreground" aria-label={"Drag step " + (index + 1) + " to reorder"} {...attributes} {...listeners}>
        <GripVertical aria-hidden className="size-4" />
      </button>
      <button type="button" className="min-w-0 flex-1 rounded p-1 text-left" aria-pressed={selected} onClick={onSelect}>
        <span className="block truncate text-sm font-semibold">
          {index + 1}. {toolTitle(step.type)}
          {errors > 0 && <span className="ml-1 text-xs text-destructive">· {errors} issue{errors > 1 ? "s" : ""}</span>}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {step.type === "for_each"
            ? `Control · ${step.steps?.length ?? 0} inner step(s) · ${step.on_error ?? "fail"}`
            : step.type === "collect"
              ? `Control · collect${objectValue(step.input) && step.input.flatten ? " / flatten" : ""}`
              : `Version ${step.tool_version ?? "not selected"}`}
        </span>
      </button>
      <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={"Move step " + (index + 1) + " up"} disabled={index === 0} onClick={() => onMove(index - 1)}>
        <ArrowUp aria-hidden />
      </Button>
      <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={"Move step " + (index + 1) + " down"} disabled={index === count - 1} onClick={() => onMove(index + 1)}>
        <ArrowDown aria-hidden />
      </Button>
      <Button type="button" size="icon" variant="ghost" className="size-7" aria-label={"Remove step " + (index + 1)} onClick={onRemove}>
        <Trash2 aria-hidden />
      </Button>
    </li>
  );
}

/** Ordered step list (drag, keyboard, or arrow buttons). Order is the execution order. */
export function StepOrder({
  spec,
  issues,
  selectedIndex,
  onSelect,
  onMove,
  onRemove,
}: {
  spec: DesignerSpec;
  issues: DesignerIssue[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onMove: (from: number, to: number) => void;
  onRemove: (index: number) => void;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const ids = spec.steps.map((s, i) => "s" + i + ":" + s.id);
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    onMove(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
  };
  if (!spec.steps.length)
    return <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">Add a tool from the library to start the workflow.</p>;
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ol className="grid gap-1.5" aria-label="Workflow steps">
          {spec.steps.map((step, index) => (
            <SortableStep
              key={ids[index]}
              id={ids[index]!}
              step={step}
              index={index}
              count={spec.steps.length}
              selected={index === selectedIndex}
              errors={issues.filter((x) => x.step_index === index && x.severity === "error").length}
              onSelect={() => onSelect(index)}
              onMove={(to) => onMove(index, to)}
              onRemove={() => onRemove(index)}
            />
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}

export function StepInspector({
  spec,
  index,
  tools,
  context,
  issues,
  onChange,
}: {
  spec: DesignerSpec;
  index: number;
  tools: DesignerTool[];
  context: DesignerContext;
  issues: DesignerIssue[];
  onChange: (step: DesignerStep) => void;
}) {
  const step = spec.steps[index];
  const versions = tools.filter((tool) => tool.name === step?.type);
  const pinned = step ? toolFor(tools, step.type, step.tool_version) : undefined;
  const stepIssues = issues.filter((x) => x.step_index === index);
  const general = stepIssues.filter((x) => !x.field || (!x.field.startsWith("input") && !x.field.startsWith("config")));
  return (
    <section className={panelStyle} aria-label="Step settings">
      <header className="flex items-center gap-2 border-b px-4 py-3.5">
        <SlidersHorizontal aria-hidden className="size-4 text-primary" />
        <h2 className="font-semibold">Step settings</h2>
      </header>
      {step ? (
        <div className="space-y-4 p-4">
          <h3 className="font-medium">{toolTitle(step.type)}</h3>
          {step.type === "for_each" ? (
            <div className="space-y-3">
              <Field label="Array source (For Each)">
                <Input
                  list={`foreach-sources-${index}`}
                  value={step.for_each ?? ""}
                  placeholder="${inputs.documents}"
                  onChange={(event) => onChange({ ...step, for_each: event.target.value })}
                />
                <datalist id={`foreach-sources-${index}`}>
                  {Object.entries(spec.inputs)
                    .filter(([, type]) => type === "array")
                    .map(([name]) => (
                      <option key={name} value={`\${inputs.${name}}`} />
                    ))}
                </datalist>
              </Field>
              <Field label="On item error">
                <select
                  className={selectStyle}
                  value={step.on_error ?? "fail"}
                  onChange={(event) => onChange({ ...step, on_error: event.target.value as "fail" | "skip_item" })}
                >
                  <option value="fail">Stop workflow on first error (fail)</option>
                  <option value="skip_item">Record failed item and continue (skip_item)</option>
                </select>
              </Field>
              <div className="space-y-2 border-t pt-3">
                <h4 className="text-sm font-semibold">Inner steps ({step.steps?.length ?? 0})</h4>
                {step.steps?.length ? (
                  <ol className="space-y-2 text-xs">
                    {step.steps.map((child, ci) => {
                      const childInput = objectValue(child.input) ? child.input : {};
                      const childVersions = tools.filter((t) => t.name === child.type);
                      const childStepId = child.id || `inner_${ci}`;
                      const updateChild = (patch: Partial<DesignerStep>) =>
                        onChange({
                          ...step,
                          steps: (step.steps ?? []).map((item, idx) =>
                            idx === ci ? { ...item, ...patch } : item,
                          ),
                        });
                      const moveChild = (to: number) => {
                        const list = [...(step.steps ?? [])];
                        if (to < 0 || to >= list.length) return;
                        const [moved] = list.splice(ci, 1);
                        list.splice(to, 0, moved!);
                        onChange({ ...step, steps: list });
                      };
                      return (
                        <li key={childStepId} className="space-y-1.5 rounded border bg-muted/30 p-2">
                          <div className="flex items-center justify-between gap-1">
                            <span className="min-w-0 truncate">
                              <strong>{ci + 1}. {toolTitle(child.type)}</strong> ({child.id})
                            </span>
                            <div className="flex shrink-0 items-center gap-0.5">
                              <Button type="button" size="icon" variant="ghost" className="size-6"
                                disabled={ci === 0} aria-label={`Move ${child.id} up`} onClick={() => moveChild(ci - 1)}>
                                <ArrowUp aria-hidden className="size-3" />
                              </Button>
                              <Button type="button" size="icon" variant="ghost" className="size-6"
                                disabled={ci === (step.steps?.length ?? 0) - 1} aria-label={`Move ${child.id} down`} onClick={() => moveChild(ci + 1)}>
                                <ArrowDown aria-hidden className="size-3" />
                              </Button>
                              <Button type="button" size="icon" variant="ghost" className="size-6"
                                aria-label={`Remove inner step ${child.id}`}
                                onClick={() => onChange({ ...step, steps: (step.steps ?? []).filter((_, idx) => idx !== ci) })}>
                                <Trash2 aria-hidden className="size-3" />
                              </Button>
                            </div>
                          </div>
                          <details className="space-y-2">
                            <summary className="cursor-pointer text-[11px] font-medium text-primary">Configure step</summary>
                            <div className="mt-2 space-y-2 border-t pt-2">
                              <Field label="Tool version">
                                <select className={selectStyle} value={child.tool_version ?? ""}
                                  onChange={(e) => updateChild({ tool_version: e.target.value })}>
                                  {childVersions.map((t) => (
                                    <option key={toolPin(t)} value={t.version}>{t.version}</option>
                                  ))}
                                </select>
                              </Field>
                              <Field label="Run condition (optional)">
                                <Input value={typeof child.when === "string" ? child.when : ""}
                                  placeholder="${safety.output.safe}"
                                  onChange={(e) => updateChild({ when: e.target.value.trim() ? e.target.value : undefined })} />
                              </Field>
                              <div className="space-y-1">
                                <div className="font-medium">Inputs</div>
                                {Object.entries(childInput).map(([key, val]) => (
                                  <div key={key} className="flex items-center gap-1">
                                    <span className="w-24 shrink-0 truncate font-mono text-[11px]">{key}</span>
                                    <Input
                                      aria-label={`${child.id} input ${key}`}
                                      value={typeof val === "string" ? val : JSON.stringify(val)}
                                      onChange={(e) => updateChild({ input: { ...childInput, [key]: e.target.value } })}
                                    />
                                    <Button type="button" size="icon" variant="ghost" className="size-6 shrink-0"
                                      aria-label={`Remove input ${key} from ${child.id}`}
                                      onClick={() => {
                                        const next = { ...childInput };
                                        delete next[key];
                                        updateChild({ input: next });
                                      }}>
                                      <Trash2 aria-hidden className="size-3" />
                                    </Button>
                                  </div>
                                ))}
                                <select className={selectStyle} value="" onChange={(e) => {
                                  const key = e.target.value;
                                  if (!key) return;
                                  const prev = ci > 0 ? step.steps?.[ci - 1] : undefined;
                                  const fallback = key === "document" && !prev ? "${item}" : key === "document_id" ? "${item.document_id}" : "";
                                  updateChild({ input: { ...childInput, [key]: fallback } });
                                }}>
                                  <option value="">+ Add input mapping…</option>
                                  {toolInputFields(toolFor(tools, child.type, child.tool_version))
                                    .filter((f) => !(f.name in childInput))
                                    .map((f) => (
                                      <option key={f.name} value={f.name}>{f.title} ({f.name})</option>
                                    ))}
                                </select>
                              </div>
                            </div>
                          </details>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <p className="text-xs text-muted-foreground">No child steps yet. Add a reusable tool below.</p>
                )}
                <select
                  className={selectStyle}
                  value=""
                  onChange={(event) => {
                    const pin = event.target.value;
                    const chosen = tools.find((t) => toolPin(t) === pin);
                    if (!chosen) return;
                    const existing = step.steps ?? [];
                    let cid = chosen.name;
                    for (let s = 2; existing.some((x) => x.id === cid); s++) cid = `${chosen.name}_${s}`;
                    const defaultInput = chosen.name === "pdf_extract" ? { document: "${item}" } : {};
                    onChange({
                      ...step,
                      steps: [...existing, { id: cid, type: chosen.name, tool_version: chosen.version, input: defaultInput }],
                    });
                  }}
                >
                  <option value="">+ Add reusable tool inside For Each…</option>
                  {tools.filter(availableTool).map((t) => (
                    <option key={toolPin(t)} value={toolPin(t)}>{toolTitle(t.name)} · {t.version}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5 border-t pt-3">
                <h4 className="text-sm font-semibold">Per-item output fields</h4>
                {objectValue(step.output) && Object.entries(step.output).map(([outKey, outVal]) => (
                  <div key={outKey} className="flex items-center gap-1 text-xs">
                    <span className="w-24 shrink-0 truncate font-mono text-[11px]">{outKey}</span>
                    <Input
                      aria-label={`For Each output ${outKey}`}
                      value={typeof outVal === "string" ? outVal : JSON.stringify(outVal)}
                      onChange={(e) =>
                        onChange({
                          ...step,
                          output: { ...(objectValue(step.output) ? step.output : {}), [outKey]: e.target.value },
                        })
                      }
                    />
                    <Button type="button" size="icon" variant="ghost" className="size-6 shrink-0"
                      aria-label={`Remove output ${outKey}`}
                      onClick={() => {
                        const next = { ...(objectValue(step.output) ? step.output : {}) };
                        delete next[outKey];
                        onChange({ ...step, output: next });
                      }}>
                      <Trash2 aria-hidden className="size-3" />
                    </Button>
                  </div>
                ))}
                <form className="flex items-center gap-1" onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const inputEl = form.elements.namedItem("newOutKey") as HTMLInputElement | null;
                  const key = inputEl?.value.trim().replace(/[^a-zA-Z0-9_]/g, "_") ?? "";
                  if (!key) return;
                  const cur = objectValue(step.output) ? step.output : {};
                  if (!(key in cur)) onChange({ ...step, output: { ...cur, [key]: "" } });
                  if (inputEl) inputEl.value = "";
                }}>
                  <Input name="newOutKey" placeholder="Add output field name…" className="h-8 text-xs" />
                  <Button type="submit" size="sm" variant="outline" className="h-8 shrink-0">Add</Button>
                </form>
              </div>
              <p className="text-xs text-muted-foreground">
                Each item runs sequentially with <code>{"${item}"}</code> and <code>{"${item_index}"}</code> in scope (max 100 items, no nested loops).
              </p>
            </div>
          ) : step.type === "collect" ? (
            <div className="space-y-3">
              {(() => {
                const collectInput = objectValue(step.input) ? step.input : {};
                const fromVal = typeof collectInput.from === "string" ? collectInput.from : "";
                const fromMatch = /^\$\{([a-z][a-z0-9_]*)\.output\.items\}$/.exec(fromVal.trim());
                const sourceForEach = fromMatch ? spec.steps.find((s) => s.id === fromMatch[1] && s.type === "for_each") : undefined;
                const outputKeys = sourceForEach && objectValue(sourceForEach.output) ? Object.keys(sourceForEach.output) : [];
                const pickText = Array.isArray(collectInput.pick) ? collectInput.pick.join(", ") : "";
                return (
                  <>
                    <Field label="From array reference">
                      <Input
                        list={`collect-sources-${index}`}
                        value={fromVal}
                        placeholder="${process_documents.output.items}"
                        onChange={(event) =>
                          onChange({ ...step, input: { ...collectInput, from: event.target.value } })
                        }
                      />
                      <datalist id={`collect-sources-${index}`}>
                        {spec.steps
                          .slice(0, index)
                          .filter((s) => s.type === "for_each" && s.id)
                          .map((s) => (
                            <option key={s.id} value={`\${${s.id}.output.items}`} />
                          ))}
                        {Object.entries(spec.inputs)
                          .filter(([, type]) => type === "array")
                          .map(([name]) => (
                            <option key={name} value={`\${inputs.${name}}`} />
                          ))}
                      </datalist>
                    </Field>
                    <Field label="Extract field (optional)">
                      <Input
                        list={`collect-fields-${index}`}
                        value={typeof collectInput.field === "string" ? collectInput.field : ""}
                        placeholder="e.g. verified or claims"
                        onChange={(event) => {
                          const nextInput = { ...collectInput };
                          if (event.target.value) nextInput.field = event.target.value;
                          else delete nextInput.field;
                          onChange({ ...step, input: nextInput });
                        }}
                      />
                      {outputKeys.length > 0 && (
                        <datalist id={`collect-fields-${index}`}>
                          {outputKeys.map((key) => (
                            <option key={key} value={key} />
                          ))}
                        </datalist>
                      )}
                    </Field>
                    <Field label="Pick fields (optional, comma-separated)">
                      <Input
                        value={pickText}
                        placeholder="claim_id, claim_text, claim_type, source_quote"
                        onChange={(event) => {
                          const nextInput = { ...collectInput };
                          const picked = event.target.value
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean);
                          if (picked.length > 0) nextInput.pick = picked;
                          else delete nextInput.pick;
                          onChange({ ...step, input: nextInput });
                        }}
                      />
                    </Field>
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={Boolean(collectInput.flatten)}
                        onChange={(event) =>
                          onChange({ ...step, input: { ...collectInput, flatten: event.target.checked } })
                        }
                      />
                      Flatten nested arrays one level
                    </label>
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={Boolean(collectInput.tag_source_index)}
                        onChange={(event) =>
                          onChange({ ...step, input: { ...collectInput, tag_source_index: event.target.checked } })
                        }
                      />
                      Tag collected objects with source_index for provenance
                    </label>
                  </>
                );
              })()}
            </div>
          ) : (
            <>
          <Field label="Tool version">
            <select className={selectStyle} value={step.tool_version ?? ""} onChange={(event) => onChange({ ...step, tool_version: event.target.value })}>
              {!pinned && (
                <option value={step.tool_version ?? ""} disabled>
                  {step.tool_version ? step.tool_version + " · not registered" : "Select exact version"}
                </option>
              )}
              {versions.map((tool) => (
                <option key={toolPin(tool)} value={tool.version}>
                  {tool.version}
                  {availableTool(tool) ? "" : " · restricted"}
                </option>
              ))}
            </select>
          </Field>
          {pinned && !availableTool(pinned) && (
            <p role="alert" className="text-xs text-destructive">{pinned.restriction_reason ?? "This tool version is restricted."}</p>
          )}
          {general.map((x) => (
            <p key={x.code + x.message} role="alert" className={cn("text-xs", x.severity === "error" ? "text-destructive" : "text-amber-700")}>
              {x.message}
            </p>
          ))}
          <div className="space-y-2 border-t pt-3">
            <h3 className="text-sm font-semibold">Inputs</h3>
            <StepInputMapping
              spec={spec}
              index={index}
              tool={pinned}
              tools={tools}
              issues={stepIssues}
              onChange={(input) => onChange({ ...step, input })}
            />
          </div>
          <div className="space-y-2 border-t pt-3">
            <h3 className="text-sm font-semibold">Settings</h3>
            {pinned ? (
              <SchemaFields
                schema={pinned.config_schema}
                value={step.config ?? {}}
                context={context}
                issues={stepIssues}
                usesModel={stepUsesModel(pinned, step.config)}
                onChange={(config) => {
                  const next = { ...step };
                  if (Object.keys(config).length) next.config = config;
                  else delete next.config;
                  onChange(next);
                }}
              />
            ) : (
              <p className="text-xs text-muted-foreground">Select a registered tool version to see its settings.</p>
            )}
          </div>
          <details className="border-t pt-3">
            <summary className="cursor-pointer text-sm font-medium">Advanced step settings</summary>
            <div className="mt-2 grid gap-1">
              <Field label="Step ID">
                <Input value={step.id} onChange={(event) => onChange({ ...step, id: event.target.value })} />
              </Field>
              <Field label="Run this step only when">
                <Input
                  placeholder="Always (leave empty), or e.g. ${inputs.enabled}"
                  value={step.when === undefined ? "" : String(step.when)}
                  onChange={(event) => {
                    const value = event.target.value;
                    const next = { ...step };
                    if (!value) delete next.when;
                    else next.when = value === "true" ? true : value === "false" ? false : value;
                    onChange(next);
                  }}
                />
              </Field>
              <p className="text-xs text-muted-foreground">A step that is skipped produces no output. A Human Approval step cannot be conditional in a Harvest workflow.</p>
            </div>
          </details>
            </>
          )}
        </div>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">Select a step on the canvas or in the step list.</p>
      )}
    </section>
  );
}

export function WorkflowIdentity({
  spec,
  context,
  agentLocked,
  onChange,
}: {
  spec: DesignerSpec;
  context: DesignerContext;
  /** The workflow belongs to an existing agent: the slug cannot change. */
  agentLocked: boolean;
  onChange: (spec: DesignerSpec) => void;
}) {
  const known = context.features.some((f) => f.feature_key === spec.trigger.feature);
  return (
    <section className={cn(panelStyle, "space-y-3.5 p-4")} aria-label="Workflow details">
      <div className="grid gap-3">
        {!agentLocked && <Field label="Agent slug">
          <Input
            value={spec.agent}
            placeholder="my-workflow"
            onChange={(event) => onChange({ ...spec, agent: event.target.value })}
          />
        </Field>}
        <Field label="Description">
          <Input value={spec.description ?? ""} placeholder="What does this workflow do?" onChange={(event) => onChange({ ...spec, description: event.target.value })} />
        </Field>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Business feature">
            <select
              className={selectStyle}
              value={known ? spec.trigger.feature : "__testing"}
              onChange={(e) => {
                const feature = e.target.value === "__testing"
                  ? (spec.agent ? "test_" + spec.agent.replaceAll("-", "_").slice(0, 123) : "")
                  : e.target.value;
                onChange({ ...spec, trigger: { ...spec.trigger, feature } });
              }}
            >
              <option value="__testing">{context.contractError && !known && !spec.trigger.feature.startsWith("test_") && spec.trigger.feature ? "Selected feature (details unavailable)" : "Testing only"}</option>
              {context.features.map((f) => (
                <option key={f.feature_key} value={f.feature_key}>{f.label}</option>
              ))}
            </select>
        </Field>
        <Field label="Trigger">
          <select className={selectStyle} value={spec.trigger.type} onChange={(e) => onChange({ ...spec, trigger: { ...spec.trigger, type: e.target.value } })}>
            <option value="manual">Manual (run from the business page or Testing)</option>
            {["upload", "api", "schedule", "event"].map((t) => (
              <option key={t} value={t}>{t} — recorded only, nothing starts it automatically</option>
            ))}
          </select>
        </Field>
      </div>
      {!known && (
        <details className="space-y-2 text-sm">
          <summary className="cursor-pointer font-medium">Advanced feature settings</summary>
          <Field label="Testing feature identifier">
            <Input value={spec.trigger.feature} onChange={(e) => onChange({ ...spec, trigger: { ...spec.trigger, feature: e.target.value } })} />
          </Field>
        </details>
      )}
      {spec.trigger.type !== "manual" && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Braces aria-hidden className="mt-0.5 size-3.5" />
          This CMS has no scheduler or event dispatcher. The trigger is stored with the version, and the workflow still runs only when started manually.
        </p>
      )}
      {spec.trigger.type === "schedule" && (
        <Field label="Schedule (recorded only)">
          <Input
            value={spec.trigger.schedule ?? ""}
            placeholder="e.g. 0 2 * * *"
            onChange={(event) => {
              const trigger = { ...spec.trigger };
              if (event.target.value) trigger.schedule = event.target.value;
              else delete trigger.schedule;
              onChange({ ...spec, trigger });
            }}
          />
        </Field>
      )}
    </section>
  );
}
