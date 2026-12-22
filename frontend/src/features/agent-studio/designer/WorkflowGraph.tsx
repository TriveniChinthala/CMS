import { memo, useEffect, useMemo, useState } from "react";
import ReactFlow, {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from "reactflow";
import "reactflow/dist/style.css";
import { CircleAlert, FileInput, FileOutput, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { DesignerIssue, DesignerSpec, DesignerStep, DesignerTool, JsonObject } from "./designerModel";
import { objectValue } from "./designerModel";
import {
  kindsCompatible,
  referenceOptions,
  referenceSource,
  referencesIn,
  removeAtPath,
  sourceIndex,
  toolFor,
  toolInputFields,
} from "./designerSchema";
import { selectStyle } from "./SchemaFields";
import { displayField, toolTitle } from "./toolLabels";

/**
 * Visual canvas over the workflow spec. Nodes and edges are derived from the
 * spec on every render (inputs → steps → outputs, edges from `${…}`
 * references); every canvas action edits the spec. Positions are layout only
 * and are not stored, so the canvas adds no graph semantics.
 */

type NodeData = {
  kind: "input" | "step" | "output";
  stepKind?: "for_each" | "collect" | "tool";
  title: string;
  subtitle: string;
  badge?: string;
  innerSteps?: Array<{ id: string; title: string; version?: string }>;
  selected?: boolean;
  errors?: number;
  restricted?: string | null;
};

const GraphNode = memo(function GraphNode({ data }: NodeProps<NodeData>) {
  const Icon = data.kind === "input" ? FileInput : data.kind === "output" ? FileOutput : Wrench;
  const isForEach = data.stepKind === "for_each";
  const isCollect = data.stepKind === "collect";
  return (
    <div
      className={cn(
        "rounded-lg border bg-card px-3 py-2 text-left shadow-sm",
        isForEach ? "w-64" : "w-48",
        isCollect && "border-dashed bg-muted/40",
        data.kind === "input" && "border-sky-300 bg-sky-50 dark:bg-sky-950/30",
        data.kind === "output" && "border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30",
        data.selected && "ring-2 ring-primary",
        (data.errors || data.restricted) && "border-destructive",
      )}
    >
      {data.kind !== "input" && <Handle type="target" position={Position.Left} className="!size-3 !bg-primary" />}
      <div className="flex items-center gap-1.5">
        <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 break-words text-sm font-semibold">{data.title}</span>
        {data.badge && (
          <span className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {data.badge}
          </span>
        )}
        {!!data.errors && (
          <span className={cn("flex items-center gap-0.5 text-xs text-destructive", !data.badge && "ml-auto")} title={data.errors + " issue(s)"}>
            <CircleAlert aria-hidden className="size-3.5" />
            {data.errors}
          </span>
        )}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{data.subtitle}</div>
      {isForEach && !!data.innerSteps?.length && (
        <ol className="mt-2 grid gap-1 border-t pt-2">
          {data.innerSteps.map((inner, idx) => (
            <li
              key={inner.id || idx}
              className="flex items-center justify-between gap-2 rounded border bg-background px-2 py-1 text-xs"
            >
              <span className="truncate font-medium">
                {idx + 1}. {inner.title}
              </span>
              {inner.version && (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  v{inner.version}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {data.restricted && <div className="mt-0.5 text-[11px] text-destructive">Restricted</div>}
      {data.kind !== "output" && <Handle type="source" position={Position.Right} className="!size-3 !bg-primary" />}
    </div>
  );
});
const NODE_TYPES = { workflow: GraphNode };

const inputNode = (name: string) => "in:" + name;
const stepNode = (id: string) => "step:" + id;
const OUTPUT_NODE = "outputs";
type Mapping = { target: number; path: string; ref: string };

function nodeForSource(source: string) {
  return source.startsWith("inputs.") ? inputNode(source.slice(7)) : stepNode(source);
}

interface PendingConnection {
  /** Source in spec terms: `inputs.x` or a step ID. */
  source: string;
  /** Step index, or -1 for the workflow outputs. */
  target: number;
}

export interface WorkflowGraphProps {
  spec: DesignerSpec;
  tools: DesignerTool[];
  issues: DesignerIssue[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onSelectOutputs: () => void;
  onSelectInputs: () => void;
  onChange: (spec: DesignerSpec) => void;
  readOnly?: boolean;
}

function GraphInner({ spec, tools, issues, selectedIndex, onSelect, onSelectInputs, onSelectOutputs, onChange, readOnly }: WorkflowGraphProps) {
  const [pending, setPending] = useState<PendingConnection | null>(null);
  const [notice, setNotice] = useState("");
  const [selectedEdges, setSelectedEdges] = useState<string[]>([]);
  const [openedEdge, setOpenedEdge] = useState<string>();

  const { nodes, edges, stepIndexByNodeId } = useMemo(() => {
    const nodes: Node<NodeData>[] = [];
    const grouped = new Map<string, Edge<{ mappings: Mapping[] }>>();
    const connect = (source: string, target: string, mapping: Mapping) => {
      const id = JSON.stringify([source, target]);
      const edge = grouped.get(id);
      if (edge) {
        edge.data!.mappings.push(mapping);
        return;
      }
      grouped.set(id, { id, source, target, type: "smoothstep", markerEnd: { type: MarkerType.ArrowClosed },
        data: { mappings: [mapping] }, interactionWidth: 18 });
    };
    const inputs = Object.entries(spec.inputs);
    const colGap = 88;
    let nextX = 192 + colGap;
    const center = Math.max(0, (inputs.length - 1) * 51);
    const stepIndexByNodeId = new Map<string, number>();
    inputs.forEach(([name, type], i) =>
      nodes.push({
        id: inputNode(name),
        type: "workflow",
        position: { x: 0, y: i * 102 },
        data: { kind: "input", title: name === "file" && type === "DocumentRef" ? "Source PDF" : displayField(name), subtitle: "Workflow input" },
        draggable: false,
      }),
    );

    if (readOnly) {
      // View mode: expand for_each inner tools as normal horizontal nodes and bypass collect plumbing.
      const flatIndexByStepId = new Map<string, string>();
      const forEachFieldNode = new Map<string, Map<string, string>>();
      const forEachFallbackNode = new Map<string, string>();
      const forEachItemSourceNode = new Map<string, string>();
      const collectBypassNode = new Map<string, string>();
      const innerStepNode = (parentId: string, innerId: string) => `inner:${parentId}:${innerId}`;
      const outputFieldFromRef = (ref: string): string | null => {
        const m = /^\$\{[a-z][a-z0-9_]*\.output\.([a-zA-Z0-9_]+)/.exec(ref.trim());
        return m ? m[1]! : null;
      };
      const resolveFlatSource = (ref: string, forEachParent?: string): string | null => {
        const trimmed = ref.trim();
        if (forEachParent && /^\$\{item(?:\.|\[|\}|$)/.test(trimmed)) {
          return forEachItemSourceNode.get(forEachParent) ?? null;
        }
        const src = referenceSource(trimmed);
        if (!src) return null;
        if (src.startsWith("inputs.")) return inputNode(src.slice(7));
        if (forEachParent && flatIndexByStepId.has(`${forEachParent}:${src}`)) {
          return flatIndexByStepId.get(`${forEachParent}:${src}`)!;
        }
        if (collectBypassNode.has(src)) return collectBypassNode.get(src)!;
        if (forEachFieldNode.has(src)) {
          const field = outputFieldFromRef(trimmed);
          const fieldMap = forEachFieldNode.get(src)!;
          if (field && fieldMap.has(field)) return fieldMap.get(field)!;
          return forEachFallbackNode.get(src) ?? null;
        }
        return stepNode(src);
      };

      let flatStepNum = 0;
      spec.steps.forEach((step, i) => {
        const stepId = step.id || "#" + i;
        if (step.type === "for_each" && Array.isArray(step.steps) && step.steps.length > 0) {
          const loopLabel = typeof step.for_each === "string" && /documents/i.test(step.for_each) ? "per doc" : "per item";
          const itemSrc = typeof step.for_each === "string" ? referenceSource(step.for_each) : null;
          const itemNodeId = itemSrc ? resolveFlatSource(step.for_each!) : null;
          if (itemNodeId) forEachItemSourceNode.set(stepId, itemNodeId);

          step.steps.forEach((inner, j) => {
            const innerId = inner.id || `#${j}`;
            const nodeId = innerStepNode(stepId, innerId);
            const tool = toolFor(tools, inner.type, inner.tool_version);
            const x = nextX;
            nextX += 192 + colGap;
            flatStepNum += 1;
            flatIndexByStepId.set(`${stepId}:${innerId}`, nodeId);
            stepIndexByNodeId.set(nodeId, i);
            nodes.push({
              id: nodeId,
              type: "workflow",
              position: { x, y: center + ((flatStepNum - 1) % 2 ? 38 : -38) },
              data: {
                kind: "step",
                stepKind: "tool",
                title: toolTitle(inner.type),
                subtitle: `Step ${flatStepNum} · Version ${inner.tool_version ?? "not selected"}`,
                badge: loopLabel,
                selected: i === selectedIndex,
                errors: 0,
                restricted: tool && tool.designer_available === false ? tool.restriction_reason ?? "Restricted" : null,
              },
              draggable: false,
            });
            for (const r of referencesIn(inner.input)) {
              const targetSrc = resolveFlatSource(r.ref, stepId);
              if (!targetSrc) continue;
              connect(targetSrc, nodeId, { target: i, path: r.path, ref: r.ref });
            }
            if (typeof inner.when === "string") {
              for (const r of referencesIn(inner.when)) {
                const targetSrc = resolveFlatSource(r.ref, stepId);
                if (!targetSrc) continue;
                connect(targetSrc, nodeId, { target: i, path: "when", ref: r.ref });
              }
            }
          });

          const fieldMap = new Map<string, string>();
          if (objectValue(step.output)) {
            for (const [k, v] of Object.entries(step.output)) {
              if (typeof v === "string") {
                const src = referenceSource(v);
                if (src && !src.startsWith("inputs.") && flatIndexByStepId.has(`${stepId}:${src}`)) {
                  fieldMap.set(k, flatIndexByStepId.get(`${stepId}:${src}`)!);
                }
              }
            }
          }
          forEachFieldNode.set(stepId, fieldMap);
          const lastInner = step.steps[step.steps.length - 1]!;
          forEachFallbackNode.set(stepId, innerStepNode(stepId, lastInner.id || `#${step.steps.length - 1}`));
          return;
        }

        if (step.type === "collect") {
          const collectInput = objectValue(step.input) ? step.input : undefined;
          const fromRef = typeof collectInput?.from === "string" ? collectInput.from : "";
          const field = typeof collectInput?.field === "string" ? collectInput.field : "";
          const fromSrc = fromRef ? referenceSource(fromRef) : null;
          let resolved: string | null = null;
          if (fromSrc && forEachFieldNode.has(fromSrc)) {
            const fieldMap = forEachFieldNode.get(fromSrc)!;
            resolved = (field && fieldMap.get(field)) || forEachFallbackNode.get(fromSrc) || null;
          } else if (fromRef) {
            resolved = resolveFlatSource(fromRef);
          }
          if (resolved) collectBypassNode.set(stepId, resolved);
          return;
        }

        const tool = toolFor(tools, step.type, step.tool_version);
        const nodeId = stepNode(stepId);
        const x = nextX;
        nextX += 192 + colGap;
        flatStepNum += 1;
        stepIndexByNodeId.set(nodeId, i);
        nodes.push({
          id: nodeId,
          type: "workflow",
          position: { x, y: center + ((flatStepNum - 1) % 2 ? 38 : -38) },
          data: {
            kind: "step",
            stepKind: "tool",
            title: toolTitle(step.type),
            subtitle: `Step ${flatStepNum} · Version ${step.tool_version ?? "not selected"}`,
            selected: i === selectedIndex,
            errors: issues.filter((x) => x.step_index === i && x.severity === "error").length,
            restricted: tool && tool.designer_available === false ? tool.restriction_reason ?? "Restricted" : null,
          },
          draggable: false,
        });
        for (const r of referencesIn(step.input)) {
          const targetSrc = resolveFlatSource(r.ref);
          if (!targetSrc) continue;
          connect(targetSrc, nodeId, { target: i, path: r.path, ref: r.ref });
        }
      });

      nodes.push({
        id: OUTPUT_NODE,
        type: "workflow",
        position: { x: nextX, y: center },
        data: {
          kind: "output",
          title: "Workflow result",
          subtitle: typeof spec.outputs === "string" ? "entire step output" : Object.keys(objectValue(spec.outputs) ? spec.outputs : {}).length + " field(s)",
          errors: issues.filter((x) => x.field?.startsWith("outputs")).length,
        },
        draggable: false,
      });
      for (const r of referencesIn(spec.outputs)) {
        const targetSrc = resolveFlatSource(r.ref);
        if (!targetSrc) continue;
        connect(targetSrc, OUTPUT_NODE, { target: -1, path: r.path, ref: r.ref });
      }
      const ids = new Set(nodes.map((n) => n.id));
      return { nodes, edges: [...grouped.values()].filter((e) => ids.has(e.source)), stepIndexByNodeId };
    }

    spec.steps.forEach((step, i) => {
      const tool = step.type === "for_each" || step.type === "collect" ? undefined : toolFor(tools, step.type, step.tool_version);
      const isForEach = step.type === "for_each";
      const isCollect = step.type === "collect";
      const collectInput = isCollect && objectValue(step.input) ? step.input : undefined;
      const pickCount = Array.isArray(collectInput?.pick) ? collectInput.pick.length : 0;
      const title = isCollect && step.id
        ? displayField(step.id)
        : isForEach && step.id
          ? displayField(step.id)
          : toolTitle(step.type);
      const subtitle = isForEach
        ? `For Each · ${step.on_error ?? "fail"}`
        : isCollect
          ? `Collect${collectInput?.flatten ? " · flatten" : ""}${pickCount ? ` · ${pickCount} fields` : ""}`
          : `Step ${i + 1} · Version ${step.tool_version ?? "not selected"}`;
      const innerSteps = isForEach
        ? (step.steps ?? []).map((inner) => ({
            id: inner.id,
            title: toolTitle(inner.type),
            version: inner.tool_version,
          }))
        : undefined;
      const width = isForEach ? 256 : 192;
      const x = nextX;
      nextX += width + colGap;
      const nodeId = stepNode(step.id || "#" + i);
      stepIndexByNodeId.set(nodeId, i);
      nodes.push({
        id: nodeId,
        type: "workflow",
        position: { x, y: center + (i % 2 ? 38 : -38) },
        data: {
          kind: "step",
          stepKind: isForEach ? "for_each" : isCollect ? "collect" : "tool",
          title,
          subtitle,
          innerSteps,
          selected: i === selectedIndex,
          errors: issues.filter((x) => x.step_index === i && x.severity === "error").length,
          restricted: tool && tool.designer_available === false ? tool.restriction_reason ?? "Restricted" : null,
        },
        draggable: false,
      });
      if (isForEach && typeof step.for_each === "string") {
        const src = referenceSource(step.for_each);
        if (src) connect(nodeForSource(src), nodeId, { target: i, path: "for_each", ref: step.for_each });
      }
      for (const r of referencesIn(step.input)) {
        const src = referenceSource(r.ref);
        if (!src) continue;
        connect(nodeForSource(src), nodeId, { target: i, path: r.path, ref: r.ref });
      }
    });
    nodes.push({
      id: OUTPUT_NODE,
      type: "workflow",
      position: { x: nextX, y: center },
      data: {
        kind: "output",
        title: "Workflow result",
        subtitle: typeof spec.outputs === "string" ? "entire step output" : Object.keys(objectValue(spec.outputs) ? spec.outputs : {}).length + " field(s)",
        errors: issues.filter((x) => x.field?.startsWith("outputs")).length,
      },
      draggable: false,
    });
    for (const r of referencesIn(spec.outputs)) {
      const src = referenceSource(r.ref);
      if (!src) continue;
      connect(nodeForSource(src), OUTPUT_NODE, { target: -1, path: r.path, ref: r.ref });
    }
    // Drop edges whose source node does not exist (unknown input or step); validation reports them.
    const ids = new Set(nodes.map((n) => n.id));
    return { nodes, edges: [...grouped.values()].filter((e) => ids.has(e.source)), stepIndexByNodeId };
  }, [spec, tools, issues, selectedIndex, readOnly]);

  function onConnect(c: Connection) {
    if (readOnly || !c.source || !c.target) return;
    const source = c.source.startsWith("in:") ? "inputs." + c.source.slice(3) : c.source.slice(5);
    const target = c.target === OUTPUT_NODE ? -1 : spec.steps.findIndex((s) => stepNode(s.id) === c.target);
    if (target !== -1 && sourceIndex(spec, source) >= target) {
      setNotice("A step can only use workflow inputs or the output of an earlier step. Reorder the steps first.");
      return;
    }
    setNotice("");
    setPending({ source, target });
  }

  function removeMapping({ target, path }: Mapping) {
    if (readOnly) return;
    setSelectedEdges([]);
    setOpenedEdge(undefined);
    onChange(target === -1
      ? { ...spec, outputs: removeAtPath(spec.outputs, path) ?? {} }
      : { ...spec, steps: spec.steps.map((step, index) =>
          index === target ? { ...step, input: removeAtPath(step.input, path) ?? {} } : step) });
  }

  const opened = edges.find((edge) => edge.id === openedEdge);
  return (
    <div className="grid gap-2">
      <div className="h-[25rem] rounded-lg border bg-muted/30" data-testid="workflow-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges.map((edge) => {
            const count = edge.data!.mappings.length;
            return {
              ...edge,
              label: count > 1 ? String(count) : undefined,
              labelBgPadding: [5, 3],
              labelBgBorderRadius: 7,
              labelStyle: { fontSize: 12, fontWeight: 600 },
              selected: selectedEdges.includes(edge.id),
              ariaLabel: count === 1 ? "One connection" : `${count} connections`,
            };
          })}
          nodeTypes={NODE_TYPES}
          onConnect={onConnect}
          onEdgeClick={(_, edge) => setOpenedEdge(edge.id)}
          onEdgesDelete={(deleted) => {
            const edge = deleted[0];
            const mappings = edge?.data?.mappings as Mapping[] | undefined;
            if (mappings?.length === 1) removeMapping(mappings[0]!);
            else if (edge) setOpenedEdge(edge.id);
          }}
          onEdgesChange={(changes) => {
            const selection = changes.filter((change) => change.type === "select");
            if (!selection.length) return;
            setSelectedEdges((current) => {
              const next = new Set(current);
              for (const change of selection) {
                if (change.selected) next.add(change.id);
                else next.delete(change.id);
              }
              return [...next];
            });
          }}
          onNodeClick={(_, node) => {
            if (node.id === OUTPUT_NODE) onSelectOutputs();
            else if (node.id.startsWith("in:")) onSelectInputs();
            else onSelect(stepIndexByNodeId.get(node.id) ?? -1);
          }}
          nodesConnectable={!readOnly}
          edgesFocusable={!readOnly}
          deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
          fitView
          fitViewOptions={{ padding: 0.14, maxZoom: 1 }}
          minZoom={0.12}
          zoomOnScroll={false}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={16} />
          <Controls showInteractive={false} />
          <FitOnStructureChange signature={nodes.map((n) => n.id).join("|")} />
        </ReactFlow>
      </div>
      <p className="text-xs text-muted-foreground">{readOnly
        ? "Select a connection to view its mappings."
        : "Drag between handles to connect steps. Select a connection to view or remove its mappings."}</p>
      <Dialog open={!!opened} onOpenChange={(open) => { if (!open) setOpenedEdge(undefined); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connection mappings</DialogTitle>
            <DialogDescription>{nodes.find((node) => node.id === opened?.source)?.data.title} → {nodes.find((node) => node.id === opened?.target)?.data.title}</DialogDescription>
          </DialogHeader>
          <ul className="max-h-80 divide-y overflow-y-auto">
            {opened?.data?.mappings.map((mapping) => (
              <li key={mapping.path} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span>{mapping.path ? displayField(mapping.path) : "Entire output"}</span>
                {!readOnly && <Button size="sm" variant="outline" aria-label={`Remove mapping ${mapping.path || "entire output"}`}
                  onClick={() => removeMapping(mapping)}>Remove</Button>}
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
      {notice && (
        <p role="alert" className="text-xs text-destructive">
          {notice}
        </p>
      )}
      {pending && (
        <ConnectDialog
          spec={spec}
          tools={tools}
          pending={pending}
          onCancel={() => setPending(null)}
          onApply={(next) => {
            setPending(null);
            onChange(next);
          }}
        />
      )}
    </div>
  );
}

/** Re-fits the view when nodes are added or removed, so new inputs and steps are never off-screen. */
function FitOnStructureChange({ signature }: { signature: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const timer = setTimeout(() => fitView({ padding: 0.14, maxZoom: 1, duration: 150 }), 30);
    return () => clearTimeout(timer);
  }, [signature, fitView]);
  return null;
}

/** Chooses which target input receives which source value, then writes the reference into the spec. */
function ConnectDialog({
  spec,
  tools,
  pending,
  onCancel,
  onApply,
}: {
  spec: DesignerSpec;
  tools: DesignerTool[];
  pending: PendingConnection;
  onCancel: () => void;
  onApply: (spec: DesignerSpec) => void;
}) {
  const toOutputs = pending.target === -1;
  const step: DesignerStep | undefined = toOutputs ? undefined : spec.steps[pending.target];
  const tool = step ? toolFor(tools, step.type, step.tool_version) : undefined;
  const fields = toolInputFields(tool);
  const index = toOutputs ? spec.steps.length : pending.target;
  const sources = referenceOptions(spec, index, tools).filter((o) => o.source === pending.source);
  const mapping: JsonObject = step && objectValue(step.input) ? step.input : {};
  const outMap: JsonObject = objectValue(spec.outputs) ? spec.outputs : {};
  const firstOpen = fields.find((f) => mapping[f.name] === undefined) ?? fields[0];
  const [targetField, setTargetField] = useState(toOutputs ? "" : firstOpen?.name ?? "");
  const field = fields.find((f) => f.name === targetField);
  const fitting = sources.filter((o) => kindsCompatible(o.kinds, field?.kinds ?? null));
  const [sourceValue, setSourceValue] = useState(fitting[0]?.value ?? sources[0]?.value ?? "");
  const [wholeInput, setWholeInput] = useState(false);
  const sourceName = pending.source.startsWith("inputs.") ? "input " + pending.source.slice(7) : "step " + pending.source;
  const targetName = toOutputs ? "the workflow result" : "step " + step?.id;
  const selected = sources.find((option) => option.value === sourceValue);
  const matches = wholeInput ? selected?.whole : toOutputs || kindsCompatible(selected?.kinds ?? null, field?.kinds ?? null);
  const valid = !!selected && !!matches && (wholeInput || (toOutputs ? /^[a-zA-Z_]\w*$/.test(targetField) : !!field));

  function apply() {
    if (!valid) return;
    if (toOutputs) {
      onApply({ ...spec, outputs: wholeInput ? sourceValue : { ...outMap, [targetField]: sourceValue } });
      return;
    }
    onApply({
      ...spec,
      steps: spec.steps.map((s, i) =>
        i === pending.target ? { ...s, input: wholeInput ? sourceValue : { ...mapping, [targetField]: sourceValue } } : s,
      ),
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect {sourceName} to {targetName}</DialogTitle>
          <DialogDescription>Choose the value to pass and where it goes.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <label className="grid gap-1 text-sm font-medium">
            Value from {sourceName}
            <select aria-label="Source value" className={selectStyle} value={sourceValue} onChange={(e) => setSourceValue(e.target.value)}>
              {sources.map((o) => {
                const ok = wholeInput ? o.whole : toOutputs || kindsCompatible(o.kinds, field?.kinds ?? null);
                return (
                  <option key={o.value} value={o.value} disabled={!ok}>
                    {o.label} · {o.typeText}
                    {ok ? "" : " · incompatible type"}
                  </option>
                );
              })}
            </select>
          </label>
          {!pending.source.startsWith("inputs.") && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={wholeInput}
                onChange={(e) => {
                  setWholeInput(e.target.checked);
                  if (e.target.checked) setSourceValue(sources.find((o) => o.whole)?.value ?? sourceValue);
                }}
              />
              {toOutputs ? "Use this step's entire output as the workflow result" : "Pass this step's entire output as the whole input"}
            </label>
          )}
          {!wholeInput &&
            (toOutputs ? (
              <label className="grid gap-1 text-sm font-medium">
                Output name
                <Input aria-label="Output name" value={targetField} placeholder="result_field" list="designer-output-names" onChange={(e) => setTargetField(e.target.value)} />
                <datalist id="designer-output-names">
                  {Object.keys(outMap).map((k) => (
                    <option key={k} value={k} />
                  ))}
                </datalist>
              </label>
            ) : (
              <label className="grid gap-1 text-sm font-medium">
                Input of {step?.id}
                <select aria-label="Target input" className={selectStyle} value={targetField} onChange={(e) => {
                  const next = fields.find((input) => input.name === e.target.value);
                  setTargetField(e.target.value);
                  if (next && !kindsCompatible(selected?.kinds ?? null, next.kinds))
                    setSourceValue(sources.find((option) => kindsCompatible(option.kinds, next.kinds))?.value ?? "");
                }}>
                  {fields.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.title} · {f.typeText}
                      {f.required ? " · required" : ""}
                      {mapping[f.name] !== undefined ? " · replaces current" : ""}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          {field && !wholeInput && (!selected || !matches) && (
            <p role="alert" className="text-xs text-destructive">
              This value's type does not match {field.title} ({field.typeText}).
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" disabled={!valid} onClick={apply}>
            Connect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function WorkflowGraph(props: WorkflowGraphProps) {
  return (
    <ReactFlowProvider>
      <GraphInner {...props} />
    </ReactFlowProvider>
  );
}
