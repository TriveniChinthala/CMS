import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactFlow, {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnSelectionChangeParams,
} from "reactflow";
import "reactflow/dist/style.css";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, Workflow, CheckCircle2, X, AlertTriangle, LayoutGrid, Loader2, Undo2, Redo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { apiFetch, apiPost, apiPatch, apiPut, apiDelete } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import {
  ACTION_TYPES,
  FLAG_DEFS,
  StageDialog,
  TransitionDialog,
  type ActionType,
  type LifecycleDetail,
  type Stage,
  type Transition,
} from "./detail";

// ---------------------------------------------------------------------------
// Edge style table - action_type is data, not code. Keep this table 1:1 with
// the values defined in ACTION_TYPES so adding a new action is a one-line
// change. The runtime executor (Step 11) reads the same values.
// ---------------------------------------------------------------------------
const EDGE_STYLE: Record<ActionType, { color: string; dash: string | undefined }> = {
  forward:   { color: "#030460", dash: undefined },
  send_back: { color: "#E08E2A", dash: "6 4" }, 
  withdraw:  { color: "#C0392B", dash: "6 4" },
  re_open:   { color: "#8B5CF6", dash: "6 4" },
  escalate:  { color: "#F97316", dash: "6 4" },
};

interface Role { id: number; name: string; slug: string }

interface StageNodeData {
  stage: Stage;
  ownerRoleName: string | null;
  canConfigureSla: boolean;
  lifecycleId: number;
  onSlaUpdate: (stageId: number, slaDays: number | null) => void;
}

const StageNode = memo(function StageNode({ data, selected }: NodeProps<StageNodeData>) {
  const { stage, ownerRoleName, canConfigureSla, lifecycleId, onSlaUpdate } = data;
  const activeFlags = FLAG_DEFS.filter((f) => stage[f.key]);
  const [localSla, setLocalSla] = useState<string>(
    stage.sla_days != null ? String(stage.sla_days) : "",
  );
  // Sync localSla when stage data changes (e.g. after a successful PATCH refresh).
  useEffect(() => {
    setLocalSla(stage.sla_days != null ? String(stage.sla_days) : "");
  }, [stage.sla_days]);
  void lifecycleId;

  return (
    <div
      className={
        "rounded-lg bg-card shadow-sm w-56 border-2 " +
        (selected ? "border-indigo-600 ring-2 ring-indigo-200" : "border-border")
      }
      data-testid={`designer-node-${stage.slug}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!w-2 !h-2 !bg-indigo-500 !border-white"
      />
      <div className="p-3">
        <div className="flex items-center gap-2">
          <span
            className="inline-block w-2 h-2 rounded-full flex-shrink-0"
            style={{ background: stage.color ?? "#64748B" }}
          />
          <div className="text-sm font-semibold leading-tight truncate">{stage.name}</div>
        </div>
        <div className="text-[10px] text-muted-foreground font-mono mt-0.5 truncate">{stage.slug}</div>
        <div className="mt-2 flex items-center justify-between gap-1">
          <Badge variant="secondary" className="text-[10px] py-0 px-1.5 font-normal truncate">
            {ownerRoleName ?? "no owner"}
          </Badge>
          {canConfigureSla ? (
            <input
              type="number"
              min={1}
              max={30}
              value={localSla}
              placeholder="-"
              title="SLA days (working)"
              onChange={(e) => setLocalSla(e.target.value)}
              onBlur={() => {
                const trimmed = localSla.trim();
                const parsed = trimmed === "" ? null : Math.min(30, Math.max(1, Number(trimmed)));
                const current = stage.sla_days;
                if (parsed === current) return;
                onSlaUpdate(stage.id, parsed);
              }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="w-12 text-[10px] text-center rounded border border-border bg-transparent px-1 py-0 h-4 font-mono focus:outline-none focus:border-indigo-400 nodrag"
              data-testid={`designer-node-${stage.slug}-sla-input`}
            />
          ) : (
            <span className="text-[10px] font-mono text-muted-foreground whitespace-nowrap" title="SLA days (working)">
              {stage.sla_days != null ? `${stage.sla_days}d` : "-"}
            </span>
          )}
        </div>
        {activeFlags.length > 0 && (
          <div className="mt-2 flex items-center flex-wrap gap-1">
            {activeFlags.map((f) => (
              <Tooltip key={String(f.key)}>
                <TooltipTrigger asChild>
                  <span
                    className="inline-flex h-4 w-4 items-center justify-center rounded bg-indigo-100 text-indigo-700"
                    data-testid={`designer-node-${stage.slug}-flag-${String(f.key)}`}
                  >
                    <f.Icon className="h-2.5 w-2.5" />
                  </span>
                </TooltipTrigger>
                <TooltipContent>{f.label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
        )}
      </div>
      <Handle
        type="source"
        position={Position.Right}
        className="!w-2 !h-2 !bg-indigo-500 !border-white"
      />
    </div>
  );
});

// Custom edge - same bezier path as reactflow's default smoothstep, but we
// also render the action_type as a tiny badge near the label so reviewers can
// tell forward / send_back / escalate apart at a glance even when colour
// vision differs.
const TransitionEdge = memo(function TransitionEdge(props: EdgeProps<{ transition: Transition }>) {
  const {
    id, sourceX, sourceY, targetX, targetY,
    sourcePosition, targetPosition, data, selected, markerEnd,
  } = props;
  if (!data) return null;
  const t = data.transition;
  const style = EDGE_STYLE[t.action_type as ActionType] ?? EDGE_STYLE.forward;
  // Cubic bezier - symmetric horizontal control points
  const midX = (sourceX + targetX) / 2;
  const path =
    sourcePosition === Position.Right
      ? `M ${sourceX},${sourceY} C ${midX},${sourceY} ${midX},${targetY} ${targetX},${targetY}`
      : `M ${sourceX},${sourceY} L ${targetX},${targetY}`;
  void targetPosition;
  const labelX = (sourceX + targetX) / 2;
  const labelY = (sourceY + targetY) / 2;
  return (
    <g data-testid={`designer-edge-${t.id}`}>
      <path
        d={path}
        fill="none"
        stroke={style.color}
        strokeWidth={selected ? 3 : 2}
        strokeDasharray={style.dash}
        markerEnd={markerEnd}
      />
      <foreignObject
        x={labelX - 70}
        y={labelY - 14}
        width={140}
        height={28}
        style={{ overflow: "visible", pointerEvents: "none" }}
      >
        <div className="flex justify-center">
          <div
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-white border shadow-sm"
            title={`${t.action_label} (${t.action_type})`}
          >
            <span className="truncate max-w-[80px]">{t.action_label}</span>
            <span className="font-mono text-[8px] uppercase opacity-60">{t.action_type}</span>
          </div>
        </div>
      </foreignObject>
      {/* invisible wider hit area for easier clicking */}
      <path d={path} fill="none" stroke="transparent" strokeWidth={16} style={{ cursor: "pointer" }} />
      <title>{`${t.action_label} - ${t.action_type}`}</title>
      {/* satisfy reactflow id requirement */}
      <desc>{id}</desc>
    </g>
  );
});

const NODE_TYPES = { stage: StageNode };
const EDGE_TYPES = { transition: TransitionEdge };

// ---------------------------------------------------------------------------
// Auto-layout: forward-edge BFS levels. Only the "forward" action type is
// treated as forward flow; back / withdraw / re-open / escalate edges don't
// influence layout depth.
// ---------------------------------------------------------------------------
function autoLayout(stages: Stage[], transitions: Transition[]): Map<number, { x: number; y: number }> {
  const stageIds = stages.map((s) => s.id);
  const incoming = new Map<number, number[]>();
  const outgoing = new Map<number, number[]>();
  for (const id of stageIds) { incoming.set(id, []); outgoing.set(id, []); }
  for (const t of transitions) {
    if (t.action_type !== "forward") continue;
    if (!incoming.has(t.from_stage_id) || !incoming.has(t.to_stage_id)) continue;
    incoming.get(t.to_stage_id)!.push(t.from_stage_id);
    outgoing.get(t.from_stage_id)!.push(t.to_stage_id);
  }
  // Compute longest-path level (handles diamonds correctly).
  // Process in order_index order; for stages with no forward parents, level = 0.
  // Otherwise level = max(parent.level) + 1.
  const ordered = [...stages].sort((a, b) => a.order_index - b.order_index);
  const level = new Map<number, number>();
  // Iterate to fixed point in case of out-of-order dependencies (rare).
  let changed = true;
  let safety = stages.length + 2;
  while (changed && safety-- > 0) {
    changed = false;
    for (const s of ordered) {
      const parents = incoming.get(s.id) ?? [];
      const next = parents.length === 0
        ? 0
        : Math.max(...parents.map((pid) => (level.get(pid) ?? 0) + 1));
      if (level.get(s.id) !== next) { level.set(s.id, next); changed = true; }
    }
  }
  // Group by level, place by index-within-level
  const byLevel = new Map<number, Stage[]>();
  for (const s of ordered) {
    const lvl = level.get(s.id) ?? 0;
    if (!byLevel.has(lvl)) byLevel.set(lvl, []);
    byLevel.get(lvl)!.push(s);
  }
  const COL_W = 300;
  const ROW_H = 170;
  const out = new Map<number, { x: number; y: number }>();
  for (const [lvl, items] of byLevel) {
    items.forEach((s, i) => {
      out.set(s.id, { x: 40 + lvl * COL_W, y: 40 + i * ROW_H });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Designer
// ---------------------------------------------------------------------------

export default function Designer({ lc, roles, onChange }: {
  lc: LifecycleDetail; roles: Role[]; onChange: () => void;
}) {
  return (
    <ReactFlowProvider>
      <DesignerInner lc={lc} roles={roles} onChange={onChange} />
    </ReactFlowProvider>
  );
}

function DesignerInner({ lc, roles, onChange }: {
  lc: LifecycleDetail; roles: Role[]; onChange: () => void;
}) {
  const { confirm, dialog: confirmDialog } = useConfirm();
  const roleName = useCallback(
    (rid: number | null) => roles.find((r) => r.id === rid)?.name ?? null,
    [roles],
  );

  // ---------- Initial layout: auto-layout if every stage is at (0,0) ----------
  const initialPositions = useMemo<Map<number, { x: number; y: number }>>(() => {
    const allZero = lc.stages.length > 0 && lc.stages.every((s) => s.layout_x === 0 && s.layout_y === 0);
    if (allZero) return autoLayout(lc.stages, lc.transitions);
    const m = new Map<number, { x: number; y: number }>();
    for (const s of lc.stages) m.set(s.id, { x: s.layout_x, y: s.layout_y });
    return m;
    // We intentionally compute this only when lc identity changes - re-running
    // on every state change would clobber drag positions before persistence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lc.id]);

  // ---------- Undo / Redo ----------
  // History lives server-side (snapshots of the graph taken before each edit).
  // After an undo/redo we must force node positions to come from the restored
  // server data instead of preserving on-screen positions (see rebuild effect).
  const forceLayoutRef = useRef(false);
  const historyQuery = useQuery({
    queryKey: ["lifecycle-history", lc.id],
    queryFn: () => apiFetch<{ can_undo: boolean; can_redo: boolean }>(`/api/admin/lifecycles/${lc.id}/history`),
  });
  const refetchHistory = historyQuery.refetch;
  // Any change to lc (i.e. after each saved edit) may have pushed history - refresh flags.
  useEffect(() => { void refetchHistory(); }, [lc, refetchHistory]);

  const undoMut = useMutation({
    mutationFn: () => apiPost<{ ok: boolean; summary?: string }>(`/api/admin/lifecycles/${lc.id}/undo`, {}),
    onSuccess: (data) => {
      forceLayoutRef.current = true;
      onChange();
      void refetchHistory();
      toast({
        title: "Undone",
        description: data.summary
          ? data.summary.charAt(0).toUpperCase() + data.summary.slice(1) + "."
          : "Your last change was reversed.",
      });
    },
    onError: (e: Error) => toast({ title: "Undo failed", description: e.message, variant: "destructive" }),
  });
  const redoMut = useMutation({
    mutationFn: () => apiPost<{ ok: boolean; summary?: string }>(`/api/admin/lifecycles/${lc.id}/redo`, {}),
    onSuccess: (data) => {
      forceLayoutRef.current = true;
      onChange();
      void refetchHistory();
      toast({
        title: "Redone",
        description: data.summary
          ? data.summary.charAt(0).toUpperCase() + data.summary.slice(1) + "."
          : "Your last undone change was applied again.",
      });
    },
    onError: (e: Error) => toast({ title: "Redo failed", description: e.message, variant: "destructive" }),
  });

  // ---------- Stage SLA mutation (on-blur from inline card input) ----------
  const slaMut = useMutation({
    mutationFn: ({ stageId, slaDays }: { stageId: number; slaDays: number | null }) =>
      apiPatch(`/api/admin/lifecycles/${lc.id}/stages/${stageId}/sla`, { sla_days: slaDays }),
    onSuccess: onChange,
    onError: (e: Error) => toast({ title: "SLA update failed", description: e.message, variant: "destructive" }),
  });
  const handleSlaUpdate = useCallback(
    (stageId: number, slaDays: number | null) => slaMut.mutate({ stageId, slaDays }),
    // slaMut.mutate is stable between re-renders - only need lc.id as dep
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lc.id],
  );
  const canConfigureSla = lc.can_configure_sla ?? false;

  // ---------- Build nodes & edges ----------
  const buildNodes = useCallback((positions: Map<number, { x: number; y: number }>): Node<StageNodeData>[] =>
    lc.stages.map((s) => ({
      id: String(s.id),
      type: "stage",
      position: positions.get(s.id) ?? { x: s.layout_x, y: s.layout_y },
      data: { stage: s, ownerRoleName: roleName(s.owner_role_id), canConfigureSla, lifecycleId: lc.id, onSlaUpdate: handleSlaUpdate },
    })),
    [lc.stages, lc.id, roleName, canConfigureSla, handleSlaUpdate],
  );

  const buildEdges = useCallback((): Edge<{ transition: Transition }>[] =>
    lc.transitions.map((t) => {
      const style = EDGE_STYLE[t.action_type as ActionType] ?? EDGE_STYLE.forward;
      return {
        id: String(t.id),
        source: String(t.from_stage_id),
        target: String(t.to_stage_id),
        type: "transition",
        data: { transition: t },
        markerEnd: { type: MarkerType.ArrowClosed, color: style.color, width: 18, height: 18 },
      };
    }),
    [lc.transitions],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<StageNodeData>(buildNodes(initialPositions));
  const [edges, setEdges, onEdgesChange] = useEdgesState<{ transition: Transition }>(buildEdges());

  // ---------- Layout persistence ----------
  const layoutMut = useMutation({
    mutationFn: (items: Array<{ id: number; layout_x: number; layout_y: number }>) =>
      apiPut(`/api/admin/lifecycles/${lc.id}/layout`, items),
    // Layout saves don't refetch lc (positions are already on screen) but they
    // DO push an undo entry - refresh the undo/redo flags.
    onSuccess: () => { void refetchHistory(); },
  });

  // If we ran auto-layout on first load (all coords 0), persist that to the DB
  // so a refresh shows the same arrangement without re-running auto-layout.
  // Guarded by a ref so this fires at most once per lifecycle id mount.
  const persistedInitialRef = useRef<number | null>(null);
  useEffect(() => {
    if (persistedInitialRef.current === lc.id) return;
    const allZero = lc.stages.length > 0 && lc.stages.every((s) => s.layout_x === 0 && s.layout_y === 0);
    if (!allZero) { persistedInitialRef.current = lc.id; return; }
    persistedInitialRef.current = lc.id;
    const items = [...initialPositions.entries()].map(([id, p]) => ({
      id, layout_x: Math.round(p.x), layout_y: Math.round(p.y),
    }));
    if (items.length > 0) layoutMut.mutate(items);
    // layoutMut intentionally excluded to avoid retrigger after mutation lands
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lc.id, lc.stages, initialPositions]);

  // When lc data changes (after a save), rebuild - but preserve drag positions
  // that are already in flight by reading from current `nodes`.
  useEffect(() => {
    const forceServerLayout = forceLayoutRef.current;
    forceLayoutRef.current = false;
    setNodes((curr) => {
      const liveById = new Map(curr.map((n) => [n.id, n.position]));
      return lc.stages.map((s) => ({
        id: String(s.id),
        type: "stage",
        position: forceServerLayout
          ? { x: s.layout_x, y: s.layout_y }
          : liveById.get(String(s.id)) ?? initialPositions.get(s.id) ?? { x: s.layout_x, y: s.layout_y },
        data: { stage: s, ownerRoleName: roleName(s.owner_role_id), canConfigureSla, lifecycleId: lc.id, onSlaUpdate: handleSlaUpdate },
      }));
    });
    setEdges(buildEdges());
  }, [lc, initialPositions, buildEdges, roleName, canConfigureSla, handleSlaUpdate, setNodes, setEdges]);

  const onNodeDragStop = useCallback((_e: React.MouseEvent, _node: Node<StageNodeData>, draggedNodes: Node<StageNodeData>[]) => {
    // reactflow ≥11 passes the (possibly multi-)dragged set as the 3rd arg.
    // Persist whatever is currently on screen - simpler and more correct than
    // tracking individual drags.
    setNodes((curr) => {
      const items = curr.map((n) => ({
        id: Number(n.id),
        layout_x: Math.round(n.position.x),
        layout_y: Math.round(n.position.y),
      }));
      layoutMut.mutate(items);
      return curr;
    });
    void draggedNodes;
  }, [setNodes, layoutMut]);

  // ---------- Run auto-layout on demand (button) ----------
  const runAutoLayout = useCallback(() => {
    const positions = autoLayout(lc.stages, lc.transitions);
    setNodes((curr) => curr.map((n) => {
      const p = positions.get(Number(n.id));
      return p ? { ...n, position: p } : n;
    }));
    const items = [...positions.entries()].map(([id, p]) => ({
      id, layout_x: Math.round(p.x), layout_y: Math.round(p.y),
    }));
    layoutMut.mutate(items);
  }, [lc.stages, lc.transitions, setNodes, layoutMut]);

  // ---------- Dialog state ----------
  const [stageDialogOpen, setStageDialogOpen] = useState(false);
  const [editingStage, setEditingStage] = useState<Stage | null>(null);
  const [transitionDialogOpen, setTransitionDialogOpen] = useState(false);
  const [editingTransition, setEditingTransition] = useState<Transition | null>(null);
  const [transitionPrefill, setTransitionPrefill] = useState<{ from_stage_id: number; to_stage_id: number } | null>(null);

  const openAddStage = () => { setEditingStage(null); setStageDialogOpen(true); };
  const openEditStage = (s: Stage) => { setEditingStage(s); setStageDialogOpen(true); };
  const openEditTransition = (t: Transition) => { setEditingTransition(t); setTransitionPrefill(null); setTransitionDialogOpen(true); };

  // ---------- Connect mode (new transition by picking two nodes) ----------
  type ConnectMode = "idle" | "pick-from" | "pick-to";
  const [connectMode, setConnectMode] = useState<ConnectMode>("idle");
  const [pendingFrom, setPendingFrom] = useState<number | null>(null);

  const startConnect = () => { setConnectMode("pick-from"); setPendingFrom(null); };
  const cancelConnect = useCallback(() => { setConnectMode("idle"); setPendingFrom(null); }, []);

  const onNodeClick = useCallback((_e: React.MouseEvent, node: Node<StageNodeData>) => {
    const sid = Number(node.id);
    if (connectMode === "pick-from") {
      setPendingFrom(sid);
      setConnectMode("pick-to");
      return;
    }
    if (connectMode === "pick-to") {
      if (pendingFrom == null) { cancelConnect(); return; }
      if (pendingFrom === sid) {
        toast({ title: "Source and target must differ.", variant: "destructive" });
        return;
      }
      setEditingTransition(null);
      setTransitionPrefill({ from_stage_id: pendingFrom, to_stage_id: sid });
      setTransitionDialogOpen(true);
      cancelConnect();
      return;
    }
  }, [connectMode, pendingFrom, cancelConnect]);

  // Double-click a node → edit stage. (Single click in idle mode just selects.)
  const onNodeDoubleClick = useCallback((_e: React.MouseEvent, node: Node<StageNodeData>) => {
    const s = lc.stages.find((x) => x.id === Number(node.id));
    if (s) openEditStage(s);
  }, [lc.stages]);

  const onEdgeDoubleClick = useCallback((_e: React.MouseEvent, edge: Edge<{ transition: Transition }>) => {
    const t = lc.transitions.find((x) => x.id === Number(edge.id));
    if (t) openEditTransition(t);
  }, [lc.transitions]);

  // ---------- Selection-aware Delete key ----------
  const selRef = useRef<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] });
  const onSelectionChange = useCallback((sel: OnSelectionChangeParams) => {
    selRef.current = {
      nodes: sel.nodes.map((n) => n.id),
      edges: sel.edges.map((e) => e.id),
    };
  }, []);

  const delStageMut = useMutation({
    mutationFn: (sid: number) => apiDelete(`/api/admin/lifecycles/${lc.id}/stages/${sid}`),
    onSuccess: onChange,
    onError: (e: Error) => toast({ title: "Could not delete stage", description: e.message, variant: "destructive" }),
  });
  const delTransitionMut = useMutation({
    mutationFn: (tid: number) => apiDelete(`/api/admin/lifecycles/${lc.id}/transitions/${tid}`),
    onSuccess: onChange,
    onError: (e: Error) => toast({ title: "Could not delete transition", description: e.message, variant: "destructive" }),
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && connectMode !== "idle") { cancelConnect(); return; }
      const target = e.target as HTMLElement | null;
      const inField = !!target && (
        target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable
      );
      // Undo / Redo shortcuts (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y)
      if ((e.ctrlKey || e.metaKey) && !inField) {
        const k = e.key.toLowerCase();
        if (k === "z" || k === "y") {
          e.preventDefault();
          const wantRedo = k === "y" || (k === "z" && e.shiftKey);
          if (wantRedo) {
            if (historyQuery.data?.can_redo && !redoMut.isPending && !undoMut.isPending) redoMut.mutate();
          } else {
            if (historyQuery.data?.can_undo && !undoMut.isPending && !redoMut.isPending) undoMut.mutate();
          }
          return;
        }
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (inField) return;
      const { nodes: selN, edges: selE } = selRef.current;
      if (selE.length === 1) {
        const t = lc.transitions.find((x) => x.id === Number(selE[0]));
        if (!t) return;
        void (async () => {
          const ok = await confirm({
            title: `Delete transition "${t.action_label}"?`,
            confirmLabel: "Delete",
          });
          if (ok) delTransitionMut.mutate(t.id);
        })();
      } else if (selN.length === 1) {
        const s = lc.stages.find((x) => x.id === Number(selN[0]));
        if (!s) return;
        void (async () => {
          const ok = await confirm({
            title: `Delete stage "${s.name}"?`,
            description: "Its transitions will also be removed.",
            confirmLabel: "Delete",
          });
          if (ok) delStageMut.mutate(s.id);
        })();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connectMode, cancelConnect, lc.stages, lc.transitions, delStageMut, delTransitionMut, historyQuery.data, undoMut, redoMut, confirm]);

  // ---------- Publish ----------
  // Uses the dedicated /publish endpoint (not generic PUT) - that endpoint
  // also deactivates the prior active version of the same object_type, which
  // the generic PUT does not do.
  const publishMut = useMutation({
    mutationFn: () => apiPost(`/api/admin/lifecycles/${lc.id}/publish`, {}),
    onSuccess: onChange,
    onError: (e: Error) => toast({ title: "Publish failed", description: e.message, variant: "destructive" }),
  });

  // ---------- Render ----------
  const cursorClass =
    connectMode === "pick-from" ? "cursor-crosshair" :
    connectMode === "pick-to" ? "cursor-crosshair" : "";

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Button size="sm" variant="outline" onClick={openAddStage} className="gap-1.5" data-testid="designer-add-stage">
            <Plus className="h-4 w-4" /> Add Stage
          </Button>
          {connectMode === "idle" ? (
            <Button
              size="sm" variant="outline" onClick={startConnect}
              disabled={lc.stages.length < 2} className="gap-1.5"
              data-testid="designer-add-transition"
            >
              <Workflow className="h-4 w-4" /> Add Transition
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={cancelConnect} className="gap-1.5 border-amber-400 text-amber-700">
              <X className="h-4 w-4" /> Cancel
            </Button>
          )}
          <Button
            size="sm" variant="outline" onClick={runAutoLayout}
            disabled={lc.stages.length === 0} className="gap-1.5"
            data-testid="designer-auto-layout"
          >
            <LayoutGrid className="h-4 w-4" /> Auto-layout
          </Button>
          <div className="flex items-center gap-1 ml-1 pl-2 border-l border-border">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm" variant="ghost"
                  onClick={() => undoMut.mutate()}
                  disabled={!historyQuery.data?.can_undo || undoMut.isPending || redoMut.isPending}
                  className="px-2"
                  data-testid="designer-undo"
                >
                  {undoMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>Undo last change (Ctrl+Z)</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm" variant="ghost"
                  onClick={() => redoMut.mutate()}
                  disabled={!historyQuery.data?.can_redo || undoMut.isPending || redoMut.isPending}
                  className="px-2"
                  data-testid="designer-redo"
                >
                  {redoMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Redo2 className="h-4 w-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>Redo last undone change (Ctrl+Y)</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {layoutMut.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
          {lc.is_active ? (
            <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100 gap-1">
              <CheckCircle2 className="h-3 w-3" /> Published
            </Badge>
          ) : (
            <Button size="sm" onClick={() => publishMut.mutate()} disabled={publishMut.isPending} className="gap-1.5" data-testid="designer-publish">
              {publishMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              Publish
            </Button>
          )}
        </div>
      </div>

      {/* Connect-mode banner */}
      {connectMode !== "idle" && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" />
          {connectMode === "pick-from"
            ? "Click the source stage."
            : `Click the target stage. (Source: ${lc.stages.find((s) => s.id === pendingFrom)?.name ?? "?"})`}
          <span className="ml-auto text-xs opacity-75">Esc to cancel</span>
        </div>
      )}

      {/* Empty state */}
      {lc.stages.length === 0 && (
        <div className="rounded-md border border-dashed border-border bg-muted/30 px-4 py-12 text-center">
          <p className="text-sm text-muted-foreground">No stages yet. Click <strong>+ Add Stage</strong> to start designing.</p>
        </div>
      )}

      {/* Canvas */}
      {lc.stages.length > 0 && (
        <div
          className={"h-[600px] rounded-md border border-border bg-slate-50 " + cursorClass}
          data-testid="designer-canvas"
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={onNodeDragStop}
            onNodeClick={onNodeClick}
            onNodeDoubleClick={onNodeDoubleClick}
            onEdgeDoubleClick={onEdgeDoubleClick}
            onSelectionChange={onSelectionChange}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
            nodesConnectable={false}
            nodesDraggable
            elementsSelectable
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={20} size={1} color="#cbd5e1" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      )}

      {/* Legend */}
      <div className="flex items-center gap-3 flex-wrap text-[11px] text-muted-foreground">
        <span>Edges:</span>
        {ACTION_TYPES.map((a) => {
          const style = EDGE_STYLE[a];
          return (
            <span key={a} className="inline-flex items-center gap-1.5">
              <svg width="28" height="6">
                <line
                  x1="0" y1="3" x2="28" y2="3"
                  stroke={style.color} strokeWidth="2"
                  strokeDasharray={style.dash}
                />
              </svg>
              <span className="font-mono">{a}</span>
            </span>
          );
        })}
        <span className="ml-2 opacity-75"> |  Double-click a node to edit  |  Select + Delete to remove</span>
      </div>

      {/* Dialogs */}
      <StageDialog
        crm={lc.applies_to === "crm_email"}
        open={stageDialogOpen}
        onOpenChange={setStageDialogOpen}
        lifecycleId={lc.id}
        editing={editingStage}
        roles={roles}
        onSaved={() => { setStageDialogOpen(false); onChange(); }}
      />
      <TransitionDialog
        crm={lc.applies_to === "crm_email"}
        open={transitionDialogOpen}
        onOpenChange={(v) => { setTransitionDialogOpen(v); if (!v) setTransitionPrefill(null); }}
        lifecycleId={lc.id}
        stages={lc.stages}
        roles={roles}
        editing={editingTransition}
        prefill={transitionPrefill}
        onSaved={() => { setTransitionDialogOpen(false); setTransitionPrefill(null); onChange(); }}
      />
      {confirmDialog}
    </div>
  );
}
