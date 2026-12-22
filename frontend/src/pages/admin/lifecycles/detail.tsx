import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, Plus, Pencil, Trash2, ChevronUp, ChevronDown, Loader2,
  CheckCircle2, Stamp, Droplets, RotateCw, FileCheck, Scale, ShieldCheck,
  AlertTriangle, Save, RotateCcw, Lock, Copy, Power, PowerOff, Link2, ListChecks,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import ConditionsEditor, {
  toConditionArray, type Condition,
} from "@/components/admin/ConditionsEditor";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Tabs, TabsList, TabsTrigger, TabsContent,
} from "@/components/ui/tabs";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import {
  Tooltip, TooltipContent, TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Collapsible, CollapsibleContent, CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { apiFetch, apiPost, apiPut, apiPatch, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import Designer from "./Designer";

export const ACTION_TYPES = ["forward", "send_back", "withdraw", "re_open", "escalate"] as const;
export type ActionType = typeof ACTION_TYPES[number];
export const ACTION_COLORS: Record<ActionType, string> = {
  forward: "bg-blue-100 text-blue-700 hover:bg-blue-100",
  send_back: "bg-amber-100 text-amber-700 hover:bg-amber-100",
  withdraw: "bg-red-100 text-red-700 hover:bg-red-100",
  re_open: "bg-purple-100 text-purple-700 hover:bg-purple-100",
  escalate: "bg-orange-100 text-orange-700 hover:bg-orange-100",
};

interface Role { id: number; name: string; slug: string }
interface ObjectType { id: number; name: string; slug: string }

export interface Stage {
  id: number;
  lifecycle_id: number;
  name: string;
  slug: string;
  order_index: number;
  color: string | null;
  icon: string | null;
  owner_role_id: number | null;
  sla_days: number | null;
  sla_warning_pct: number | null;
  is_medical_review: boolean;
  is_legal_review: boolean;
  is_regulatory_review: boolean;
  issues_approval_code: boolean;
  requires_esignature: boolean;
  esign_meaning_required: boolean;
  applies_watermark: boolean;
  /** Entering this stage requires a linked PI or ISI (CMS-277, migration 074). */
  requires_isi_pi_link: boolean;
  /** Leaving this stage forward needs its MLR checklist areas checked (CMS-289, migration 167). */
  requires_mlr_checklist_complete: boolean;
  parallel_approvers_required: number;
  triggers_re_review: boolean;
  re_review_months: number;
  entry_actions_json: unknown;
  exit_actions_json: unknown;
  required_fields_json: unknown;
  required_attachments_json: unknown;
  document_state_id: number | null;
  layout_x: number;
  layout_y: number;
}

export interface Transition {
  id: number;
  lifecycle_id: number;
  from_stage_id: number;
  to_stage_id: number;
  action_label: string;
  action_type: string;
  required_role_id: number | null;
  require_comment: boolean;
  require_esignature: boolean;
  conditions_json: unknown;
}

export interface LifecycleDetail {
  id: number;
  name: string;
  slug: string;
  version: number;
  is_active: boolean;
  object_type_id: number | null;
  /** document (the historical kind) or crm_email (the Approved Email review). */
  applies_to?: "document" | "crm_email";
  applies_to_conditions_json: string | null;
  can_configure_sla?: boolean;
  default_sla_days: number | null;
  stages: Stage[];
  transitions: Transition[];
}

export default function LifecycleDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const lcId = Number(id);

  const { data: lc, isLoading } = useQuery({
    queryKey: ["lifecycle", lcId],
    queryFn: () => apiFetch<LifecycleDetail>(`/api/admin/lifecycles/${lcId}`),
    enabled: Number.isFinite(lcId),
  });
  const { data: roles = [] } = useQuery({
    queryKey: ["roles"],
    queryFn: () => apiFetch<Role[]>("/api/admin/roles"),
  });
  const { data: ots = [] } = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectType[]>("/api/admin/object-types"),
  });

  if (isLoading) return <div className="p-8 text-sm text-muted-foreground">Loading…</div>;
  if (!lc) return <div className="p-8 text-sm text-destructive">Workflow not found.</div>;

  const objectTypeName = ots.find((o) => o.id === lc.object_type_id)?.name ?? "-";

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["lifecycle", lcId] });
    qc.invalidateQueries({ queryKey: ["lifecycles"] });
  };

  return (
    <div className="p-8 max-w-5xl">
      <Link to="/app/admin/workflows" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mb-3">
        <ArrowLeft className="h-3.5 w-3.5" /> Back to Workflows
      </Link>
      <div className="mb-6 flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-foreground">{lc.name}</h1>
            {lc.is_active
              ? <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100">active</Badge>
              : <Badge variant="secondary" className="text-muted-foreground">inactive</Badge>}
          </div>
          <p className="text-sm text-muted-foreground mt-0.5 font-mono">{lc.slug} · v{lc.version} · {objectTypeName}</p>
        </div>
        <HeaderActions lc={lc} ots={ots} objectTypeName={objectTypeName} onRefresh={refresh} onDeleted={() => navigate("/app/admin/workflows")} />
      </div>

      <Tabs defaultValue="designer">
        <TabsList>
          <TabsTrigger value="properties">Properties</TabsTrigger>
          <TabsTrigger value="designer">Designer</TabsTrigger>
          <TabsTrigger value="permissions" data-testid="tab-permissions">Permissions</TabsTrigger>
          <TabsTrigger value="stages">Stages ({lc.stages.length}) (list)</TabsTrigger>
          <TabsTrigger value="transitions">Transitions ({lc.transitions.length}) (list)</TabsTrigger>
        </TabsList>
        <TabsContent value="designer" className="mt-6">
          <Designer lc={lc} roles={roles} onChange={refresh} />
        </TabsContent>
        <TabsContent value="properties" className="mt-6">
          <PropertiesTab lc={lc} objectTypeName={objectTypeName} onChange={refresh} onDeleted={() => navigate("/app/admin/workflows")} />
        </TabsContent>
        <TabsContent value="permissions" className="mt-6">
          <PermissionsTab lc={lc} roles={roles} />
        </TabsContent>
        <TabsContent value="stages" className="mt-6">
          <StagesTab lc={lc} roles={roles} onChange={refresh} />
        </TabsContent>
        <TabsContent value="transitions" className="mt-6">
          <TransitionsTab lc={lc} roles={roles} onChange={refresh} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Header actions - Clone + Activate/Deactivate (shown in page header)
// ---------------------------------------------------------------------------

type HeaderDialogKind = "clone" | "activate" | "deactivate" | null;

function HeaderActions({ lc, ots, objectTypeName, onRefresh, onDeleted }: {
  lc: LifecycleDetail;
  ots: ObjectType[];
  objectTypeName: string;
  onRefresh: () => void;
  onDeleted: () => void;
}) {
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<HeaderDialogKind>(null);

  return (
    <>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => setDialog("clone")}>
          <Copy className="h-3.5 w-3.5 mr-1.5" /> Clone
        </Button>
        {lc.is_active ? (
          <Button variant="outline" size="sm" className="text-amber-600 border-amber-200 hover:bg-amber-50" onClick={() => setDialog("deactivate")}>
            <PowerOff className="h-3.5 w-3.5 mr-1.5" /> Deactivate
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="text-emerald-600 border-emerald-200 hover:bg-emerald-50" onClick={() => setDialog("activate")}>
            <Power className="h-3.5 w-3.5 mr-1.5" /> Activate
          </Button>
        )}
      </div>

      {/* Clone dialog */}
      {dialog === "clone" && (
        <DetailCloneDialog
          lc={lc}
          ots={ots}
          onClose={() => setDialog(null)}
          onCloned={(newId) => { setDialog(null); navigate(`/app/admin/workflows/${newId}`); }}
        />
      )}

      {/* Activate dialog */}
      {dialog === "activate" && (
        <DetailStatusDialog
          lc={lc}
          action="activate"
          objectTypeName={objectTypeName}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); onRefresh(); }}
        />
      )}

      {/* Deactivate dialog */}
      {dialog === "deactivate" && (
        <DetailStatusDialog
          lc={lc}
          action="deactivate"
          objectTypeName={objectTypeName}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); onRefresh(); }}
        />
      )}
    </>
  );
}

function DetailCloneDialog({ lc, ots, onClose, onCloned }: {
  lc: LifecycleDetail;
  ots: ObjectType[];
  onClose: () => void;
  onCloned: (newId: number) => void;
}) {
  const [name, setName] = useState(`${lc.name} (Copy)`);
  const [otId, setOtId] = useState<string>(String(lc.object_type_id));
  const [error, setError] = useState<string | null>(null);

  const clone = useMutation({
    mutationFn: () => apiPost<{ id: number }>(`/api/admin/lifecycles/${lc.id}/clone`, {
      name, object_type_id: Number(otId),
    }),
    onSuccess: (data) => { toast.success("Workflow cloned."); onCloned(data.id); },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Clone Workflow</DialogTitle>
          <DialogDescription>
            Creates an exact copy of <span className="font-medium">{lc.name}</span> including all stages, transitions, and permissions. The clone starts as inactive.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1" />
          </div>
          <div>
            <label className="text-xs font-medium">Content Type <span className="text-destructive">*</span></label>
            <Select value={otId} onValueChange={setOtId}>
              <SelectTrigger className="mt-1"><SelectValue placeholder="Select content type" /></SelectTrigger>
              <SelectContent>
                {ots.map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => clone.mutate()} disabled={!name.trim() || !otId || clone.isPending}>
            {clone.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Clone"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DetailStatusDialog({ lc, action, objectTypeName, onClose, onDone }: {
  lc: LifecycleDetail;
  action: "activate" | "deactivate";
  objectTypeName: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const isActivate = action === "activate";

  const toggle = useMutation({
    mutationFn: () => apiPatch(`/api/admin/lifecycles/${lc.id}/status`, {
      status: isActivate ? "active" : "inactive",
    }),
    onSuccess: () => {
      toast.success(isActivate ? "Workflow activated." : "Workflow deactivated.");
      onDone();
    },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isActivate ? "Activate Workflow?" : "Deactivate Workflow?"}</DialogTitle>
          <DialogDescription>
            {isActivate
              ? `This workflow will become available for new documents in ${objectTypeName}.`
              : "This workflow will no longer be available for new documents. Documents already in progress will continue using this workflow. Are you sure?"}
          </DialogDescription>
        </DialogHeader>
        {error && <p className="text-xs text-destructive px-1">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            variant={isActivate ? "default" : "destructive"}
            onClick={() => toggle.mutate()}
            disabled={toggle.isPending}
          >
            {toggle.isPending
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : isActivate ? "Activate" : "Deactivate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Properties tab
// ---------------------------------------------------------------------------

function PropertiesTab({ lc, objectTypeName, onChange, onDeleted }: {
  lc: LifecycleDetail; objectTypeName: string; onChange: () => void; onDeleted: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const [name, setName] = useState(lc.name);
  const [conds, setConds] = useState<Condition[]>(
    () => toConditionArray(lc.applies_to_conditions_json),
  );
  const [defaultSlaDays, setDefaultSlaDays] = useState<string>(lc.default_sla_days != null ? String(lc.default_sla_days) : "");
  const [error, setError] = useState<string | null>(null);
  const [slaError, setSlaError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => apiPut(`/api/admin/lifecycles/${lc.id}`, {
      name,
      // The column is TEXT, so the condition list is stringified here; the
      // server validates it against the evaluator's vocabulary before storing.
      applies_to_conditions_json: conds.length > 0 ? JSON.stringify(conds) : null,
    }),
    onSuccess: () => { setError(null); onChange(); },
    onError: (e: Error) => setError(e.message),
  });
  const saveSla = useMutation({
    mutationFn: () => apiPatch(`/api/admin/lifecycles/${lc.id}/sla`, {
      default_sla_days: defaultSlaDays.trim() === "" ? null : Number(defaultSlaDays),
    }),
    onSuccess: () => { setSlaError(null); onChange(); },
    onError: (e: Error) => setSlaError(e.message),
  });
  const del = useMutation({
    mutationFn: () => apiDelete(`/api/admin/lifecycles/${lc.id}`),
    onSuccess: onDeleted,
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-4 max-w-xl">
      <div>
        <label className="text-xs font-medium">Name</label>
        <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1" />
      </div>
      <div>
        <label className="text-xs font-medium">Slug</label>
        <Input value={lc.slug} readOnly className="mt-1 font-mono" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-medium">Version</label>
          <Input value={`v${lc.version}`} readOnly className="mt-1 font-mono" />
        </div>
        <div>
          <label className="text-xs font-medium">Content Type</label>
          <Input value={objectTypeName} readOnly className="mt-1" />
        </div>
      </div>
      <div>
        <label className="text-xs font-medium">Status</label>
        <div className="mt-1">
          {lc.is_active
            ? <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100">active</Badge>
            : <Badge variant="secondary" className="text-muted-foreground">inactive</Badge>}
        </div>
        <p className="text-xs text-muted-foreground mt-1">Use the Activate / Deactivate button in the top-right to toggle.</p>
      </div>
      <div>
        <label className="text-xs font-medium">Applies To</label>
        <div className="mt-1">
          {lc.applies_to === "crm_email" ? (
            <p className="text-xs text-muted-foreground">
              Every CRM email template of this organisation. Scoping by brand or language is planned as a later step.
            </p>
          ) : (
          <ConditionsEditor
            value={conds}
            onChange={setConds}
            description="When set, this workflow is only selected for — and only accepted for — documents that match EVERY condition at creation time. Leave empty to apply to all documents of this content type."
          />
          )}
        </div>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex items-center justify-between pt-2 border-t border-border">
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive"
          disabled={lc.is_active}
          onClick={() => {
            void (async () => {
              if (await confirm({
                title: `Delete workflow "${lc.name}"?`,
                description: "All stages and transitions will also be removed.",
                confirmLabel: "Delete",
              })) del.mutate();
            })();
          }}>
          <Trash2 className="h-3.5 w-3.5 mr-1.5" /> Delete workflow
          {lc.is_active && <span className="ml-1 text-xs opacity-60">(deactivate first)</span>}
        </Button>
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
        </Button>
      </div>

      <div className="pt-4 border-t border-border space-y-3">
        <div>
          <label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">SLA Configuration</label>
          <p className="text-xs text-muted-foreground mt-0.5">
            Default SLA applies to any stage in this workflow that does not have its own stage-level SLA set.
            Leave blank to disable workflow-level SLA. Requires the Configure Workflow SLA permission.
          </p>
        </div>
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <label className="text-xs font-medium">Default SLA (working days)</label>
            <Input
              type="number"
              min={1}
              max={30}
              value={defaultSlaDays}
              onChange={(e) => setDefaultSlaDays(e.target.value)}
              placeholder="e.g. 10"
              className="mt-1 w-40"
              disabled={!lc.can_configure_sla}
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => saveSla.mutate()}
            disabled={saveSla.isPending || !lc.can_configure_sla}
          >
            {saveSla.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save SLA"}
          </Button>
        </div>
        {slaError && <p className="text-xs text-destructive">{slaError}</p>}
        {lc.default_sla_days != null && (
          <p className="text-xs text-emerald-700">
            Current default: {lc.default_sla_days} working day{lc.default_sla_days === 1 ? "" : "s"}
          </p>
        )}
      </div>
      {dialog}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stages tab
// ---------------------------------------------------------------------------

export interface FlagDef { key: keyof Stage; label: string; Icon: React.ComponentType<{ className?: string }> }
export const FLAG_DEFS: FlagDef[] = [
  { key: "is_medical_review", label: "Medical Review", Icon: FileCheck },
  { key: "is_legal_review", label: "Legal Review", Icon: Scale },
  { key: "is_regulatory_review", label: "Regulatory Review", Icon: ShieldCheck },
  { key: "issues_approval_code", label: "Issues Approval Code", Icon: Stamp },
  { key: "requires_esignature", label: "Requires E-signature", Icon: CheckCircle2 },
  { key: "applies_watermark", label: "Applies Watermark", Icon: Droplets },
  { key: "requires_isi_pi_link", label: "Requires ISI/PI Link", Icon: Link2 },
  { key: "requires_mlr_checklist_complete", label: "MLR Checklist Gate", Icon: ListChecks },
  { key: "triggers_re_review", label: "Triggers Re-review", Icon: RotateCw },
];

function StagesTab({ lc, roles, onChange }: { lc: LifecycleDetail; roles: Role[]; onChange: () => void }) {
  const { confirm, dialog } = useConfirm();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Stage | null>(null);

  const reorder = useMutation({
    mutationFn: (items: Array<{ id: number; order_index: number }>) =>
      apiPut(`/api/admin/lifecycles/${lc.id}/stages/reorder`, items),
    onSuccess: onChange,
  });
  const del = useMutation({
    mutationFn: (sid: number) => apiDelete(`/api/admin/lifecycles/${lc.id}/stages/${sid}`),
    onSuccess: onChange,
    onError: (e: Error) => toast.error(e.message),
  });
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= lc.stages.length) return;
    const next = [...lc.stages];
    [next[i], next[j]] = [next[j], next[i]];
    reorder.mutate(next.map((s, idx) => ({ id: s.id, order_index: idx })));
  };
  const roleName = (rid: number | null) => roles.find((r) => r.id === rid)?.name ?? "-";

  return (
    <div>
      <div className="flex items-start justify-between mb-4">
        <p className="text-sm text-muted-foreground">
          Stages are the steps a document passes through. Pharma flags are read at runtime by the workflow executor.
        </p>
        <Button size="sm" onClick={() => { setEditing(null); setDialogOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Stage
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-16">Order</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead className="w-20">SLA</TableHead>
              <TableHead>Flags</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {lc.stages.length === 0 ? (
              <TableRow><TableCell colSpan={6} className="text-center py-8 text-muted-foreground text-sm">No stages yet. Click + Add Stage.</TableCell></TableRow>
            ) : lc.stages.map((s, i) => (
              <TableRow key={s.id} data-testid={`stage-row-${s.slug}`}>
                <TableCell>
                  <div className="flex items-center gap-1">
                    <span className="text-xs text-muted-foreground font-mono w-4">{i + 1}</span>
                    <div className="flex flex-col">
                      <Button size="icon" variant="ghost" className="h-4 w-4"
                        data-testid={`stage-move-up-${s.slug}`}
                        disabled={i === 0 || reorder.isPending} onClick={() => move(i, -1)} aria-label="Move up">
                        <ChevronUp className="h-3 w-3" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-4 w-4"
                        data-testid={`stage-move-down-${s.slug}`}
                        disabled={i === lc.stages.length - 1 || reorder.isPending} onClick={() => move(i, 1)} aria-label="Move down">
                        <ChevronDown className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <span className="inline-block w-2 h-2 rounded-full" style={{ background: s.color ?? "#64748B" }} />
                    <div>
                      <div className="text-sm font-medium">{s.name}</div>
                      <div className="text-[11px] text-muted-foreground font-mono">{s.slug}</div>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-sm">{roleName(s.owner_role_id)}</TableCell>
                <TableCell className="text-sm font-mono">{s.sla_days != null ? `${s.sla_days}d` : <span className="text-muted-foreground">- (default)</span>}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    {FLAG_DEFS.filter((f) => s[f.key]).map((f) => (
                      <Tooltip key={String(f.key)}>
                        <TooltipTrigger asChild>
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded bg-primary/10 text-primary">
                            <f.Icon className="h-3 w-3" />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>{f.label}</TooltipContent>
                      </Tooltip>
                    ))}
                    {!FLAG_DEFS.some((f) => s[f.key]) && <span className="text-xs text-muted-foreground">{"-"}</span>}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7"
                      data-testid={`stage-edit-${s.slug}`} aria-label={`Edit stage ${s.name}`}
                      onClick={() => { setEditing(s); setDialogOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      data-testid={`stage-delete-${s.slug}`} aria-label={`Delete stage ${s.name}`}
                      onClick={() => {
                        void (async () => {
                          if (await confirm({
                            title: `Delete stage "${s.name}"?`,
                            confirmLabel: "Delete",
                          })) del.mutate(s.id);
                        })();
                      }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <StageDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        lifecycleId={lc.id}
        editing={editing}
        roles={roles}
        onSaved={() => { setDialogOpen(false); onChange(); }}
        canConfigureSla={lc.can_configure_sla}
        crm={lc.applies_to === "crm_email"}
      />
      {dialog}
    </div>
  );
}

export function StageDialog({
  open, onOpenChange, lifecycleId, editing, roles, onSaved, canConfigureSla = true, crm = false,
}: {
  open: boolean; onOpenChange: (v: boolean) => void;
  lifecycleId: number; editing: Stage | null; roles: Role[]; onSaved: () => void;
  canConfigureSla?: boolean;
  /** CRM Email workflow (migration 171): the document-only fields are hidden. */
  crm?: boolean;
}) {
  const empty = useMemo(() => ({
    name: "", slug: "", color: "#64748B", icon: "Circle",
    owner_role_id: "" as string,
    sla_days: "" as string, sla_warning_pct: "80" as string,
    is_medical_review: false, is_legal_review: false, is_regulatory_review: false,
    issues_approval_code: false, requires_esignature: false, esign_meaning_required: false,
    applies_watermark: false, requires_isi_pi_link: false, requires_mlr_checklist_complete: false, parallel_approvers_required: "1" as string,
    triggers_re_review: false, re_review_months: "24" as string,
    entry_actions_json: "", exit_actions_json: "",
    required_fields_json: "", required_attachments_json: "",
    document_state_id: "" as string,
  }), []);
  const { data: docStates = [] } = useQuery({
    queryKey: ["document-states", "active"],
    queryFn: () => apiFetch<Array<{ id: number; name: string; color: string }>>("/api/document-states?active=1"),
  });
  const [form, setForm] = useState(empty);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof form>(k: K, v: typeof form[K]) => setForm((f) => ({ ...f, [k]: v }));

  // E-signature meanings: tenant catalogue + this stage's selection.
  // Empty selection = legacy review-flag fallback at runtime.
  const { data: meaningCatalog = [] } = useQuery({
    queryKey: ["esign-meanings"],
    queryFn: () =>
      apiFetch<{ meanings: Array<{ id: number; slug: string; label: string; statement_text: string; active: number }> }>(
        "/api/admin/esign-meanings",
      ).then((r) => r.meanings),
    enabled: open,
  });
  const [selectedMeaningIds, setSelectedMeaningIds] = useState<number[]>([]);
  useEffect(() => {
    if (!open) return;
    if (!editing) { setSelectedMeaningIds([]); return; }
    apiFetch<{ meaning_ids: number[] }>(
      `/api/admin/lifecycles/${lifecycleId}/stages/${editing.id}/esign-meanings`,
    )
      .then((r) => setSelectedMeaningIds(r.meaning_ids))
      .catch(() => setSelectedMeaningIds([]));
  }, [open, editing, lifecycleId]);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setForm({
        name: editing.name, slug: editing.slug,
        color: editing.color ?? "#64748B", icon: editing.icon ?? "Circle",
        owner_role_id: editing.owner_role_id == null ? "" : String(editing.owner_role_id),
        sla_days: editing.sla_days == null ? "" : String(editing.sla_days),
        sla_warning_pct: editing.sla_warning_pct == null ? "80" : String(editing.sla_warning_pct),
        is_medical_review: editing.is_medical_review,
        is_legal_review: editing.is_legal_review,
        is_regulatory_review: editing.is_regulatory_review,
        issues_approval_code: editing.issues_approval_code,
        requires_esignature: editing.requires_esignature,
        esign_meaning_required: editing.esign_meaning_required,
        applies_watermark: editing.applies_watermark,
        requires_isi_pi_link: !!editing.requires_isi_pi_link,
        requires_mlr_checklist_complete: !!editing.requires_mlr_checklist_complete,
        parallel_approvers_required: String(editing.parallel_approvers_required ?? 1),
        triggers_re_review: editing.triggers_re_review,
        re_review_months: String(editing.re_review_months ?? 24),
        entry_actions_json: editing.entry_actions_json == null ? "" : JSON.stringify(editing.entry_actions_json, null, 2),
        exit_actions_json: editing.exit_actions_json == null ? "" : JSON.stringify(editing.exit_actions_json, null, 2),
        required_fields_json: editing.required_fields_json == null ? "" : JSON.stringify(editing.required_fields_json, null, 2),
        required_attachments_json: editing.required_attachments_json == null ? "" : JSON.stringify(editing.required_attachments_json, null, 2),
        document_state_id: editing.document_state_id == null ? "" : String(editing.document_state_id),
      });
    } else {
      setForm(empty);
    }
    setError(null);
  }, [open, editing, empty]);

  const save = useMutation({
    mutationFn: () => {
      const parseJsonField = (s: string, label: string): unknown => {
        if (!s.trim()) return null;
        try { return JSON.parse(s); } catch { throw new Error(`${label} is not valid JSON`); }
      };
      const payload: Record<string, unknown> = {
        name: form.name,
        slug: editing ? undefined : (form.slug || undefined),
        color: form.color, icon: form.icon,
        owner_role_id: form.owner_role_id ? Number(form.owner_role_id) : null,
        is_medical_review: form.is_medical_review,
        is_legal_review: form.is_legal_review,
        is_regulatory_review: form.is_regulatory_review,
        issues_approval_code: form.issues_approval_code,
        requires_esignature: form.requires_esignature,
        esign_meaning_required: form.esign_meaning_required,
        applies_watermark: form.applies_watermark,
        requires_isi_pi_link: form.requires_isi_pi_link,
        requires_mlr_checklist_complete: form.requires_mlr_checklist_complete,
        parallel_approvers_required: Number(form.parallel_approvers_required) || 1,
        triggers_re_review: form.triggers_re_review,
        re_review_months: Number(form.re_review_months) || 24,
        entry_actions_json: parseJsonField(form.entry_actions_json, "Entry actions"),
        exit_actions_json: parseJsonField(form.exit_actions_json, "Exit actions"),
        required_fields_json: parseJsonField(form.required_fields_json, "Required fields"),
        required_attachments_json: parseJsonField(form.required_attachments_json, "Required attachments"),
        document_state_id: form.document_state_id ? Number(form.document_state_id) : null,
      };
      const slaDays = form.sla_days.trim() === "" ? null : Number(form.sla_days);
      const slaWarningPct = form.sla_warning_pct.trim() === "" ? null : Number(form.sla_warning_pct);
      if (!editing) {
        // On create, SLA values ride along in the POST (backend inherits the
        // lifecycle default when sla_days is blank).
        if (canConfigureSla) {
          payload.sla_days = slaDays;
          payload.sla_warning_pct = slaWarningPct ?? 80;
        }
        return apiPost<{ id: number }>(`/api/admin/lifecycles/${lifecycleId}/stages`, payload).then(async (r) => {
          if (selectedMeaningIds.length > 0) {
            await apiPut(`/api/admin/lifecycles/${lifecycleId}/stages/${r.id}/esign-meanings`, {
              meaning_ids: selectedMeaningIds,
            });
          }
          return r;
        });
      }
      // On edit, SLA is intentionally omitted from the PUT (backend preserves
      // existing values) and changes go through the dedicated SLA endpoint.
      const slaChanged =
        slaDays !== (editing.sla_days ?? null) ||
        slaWarningPct !== (editing.sla_warning_pct ?? null);
      return apiPut(`/api/admin/lifecycles/${lifecycleId}/stages/${editing.id}`, payload).then(async (r) => {
        if (canConfigureSla && slaChanged) {
          await apiPatch(`/api/admin/lifecycles/${lifecycleId}/stages/${editing.id}/sla`, {
            sla_days: slaDays,
            sla_warning_pct: slaWarningPct,
          });
        }
        await apiPut(`/api/admin/lifecycles/${lifecycleId}/stages/${editing.id}/esign-meanings`, {
          meaning_ids: selectedMeaningIds,
        });
        return r;
      });
    },
    onSuccess: onSaved,
    onError: (e: Error) => {
      const msg = e.message?.trim();
      if (!msg || msg === "request_failed" || msg === "server_error") {
        setError(editing
          ? "Could not save this stage. Please check your changes and try again."
          : "Could not add this stage. Please check your changes and try again.");
        return;
      }
      setError(msg);
    },
  });

  const autoSlug = useMemo(
    () => form.name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
    [form.name],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Stage" : "Add Stage"}</DialogTitle>
        </DialogHeader>

        <div className="space-y-5">
          <Section title="Basic">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Name *">
                <Input value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Medical Content Approval" />
              </Field>
              <Field label="Slug">
                <Input value={editing ? form.slug : (form.slug || autoSlug)}
                  onChange={(e) => set("slug", e.target.value)}
                  readOnly={!!editing} className="font-mono" placeholder="auto-generated" />
              </Field>
              <Field label="Color">
                <div className="flex items-center gap-2">
                  <Input type="color" value={form.color} onChange={(e) => set("color", e.target.value)} className="h-9 w-12 p-1" />
                  <Input value={form.color} onChange={(e) => set("color", e.target.value)} className="font-mono" />
                </div>
              </Field>
              <Field label="Icon (Lucide name)">
                <Input value={form.icon} onChange={(e) => set("icon", e.target.value)} placeholder="Circle" />
              </Field>
              {!crm && (
                <Field label="Document State">
                  <Select
                    value={form.document_state_id || "none"}
                    onValueChange={(v) => set("document_state_id", v === "none" ? "" : v)}
                  >
                    <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">None</SelectItem>
                      {docStates.map((s) => (
                        <SelectItem key={s.id} value={String(s.id)}>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="h-2.5 w-2.5 rounded-full inline-block" style={{ backgroundColor: s.color }} />
                            {s.name}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </div>
          </Section>

          <Section title="Ownership & SLA">
            <div className="grid grid-cols-3 gap-3">
              <Field label="Owner Role">
                <Select value={form.owner_role_id} onValueChange={(v) => set("owner_role_id", v)}>
                  <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
                  <SelectContent>
                    {roles.map((r) => <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="SLA Override (working days)">
                <Input type="number" min={1} max={30} value={form.sla_days} onChange={(e) => set("sla_days", e.target.value)} placeholder="Workflow default" disabled={!canConfigureSla} />
              </Field>
              <Field label="SLA Warning %">
                <Input type="number" value={form.sla_warning_pct} onChange={(e) => set("sla_warning_pct", e.target.value)} disabled={!canConfigureSla} />
              </Field>
            </div>
          </Section>

          <Section title="Review Type">
            <div className="grid grid-cols-3 gap-3">
              <Toggle label="Medical Review" value={form.is_medical_review} onChange={(v) => set("is_medical_review", v)} />
              <Toggle label="Legal Review" value={form.is_legal_review} onChange={(v) => set("is_legal_review", v)} />
              <Toggle label="Regulatory Review" value={form.is_regulatory_review} onChange={(v) => set("is_regulatory_review", v)} />
            </div>
          </Section>

          <Section title="E-Signature Meanings">
            <p className="text-xs text-muted-foreground mb-2">
              Meanings offered when signing into this stage. Leave all unchecked to use the
              automatic defaults based on the Review Type flags above.
            </p>
            <div className="grid grid-cols-2 gap-2">
              {meaningCatalog.filter((m) => m.active === 1).map((m) => (
                <label key={m.id} className="flex items-start gap-2 rounded-md border border-border px-3 py-2 cursor-pointer">
                  <Checkbox
                    checked={selectedMeaningIds.includes(m.id)}
                    onCheckedChange={(v) => setSelectedMeaningIds((prev) =>
                      v ? [...prev, m.id] : prev.filter((x) => x !== m.id))}
                  />
                  <span className="text-sm leading-tight">
                    {m.label}
                    <span className="block text-[11px] text-muted-foreground line-clamp-2">"{m.statement_text}"</span>
                  </span>
                </label>
              ))}
            </div>
          </Section>

          <Section title="Approval Behavior">
            <div className="grid grid-cols-2 gap-3">
              {!crm && <Toggle label="Issues Approval Code" value={form.issues_approval_code} onChange={(v) => set("issues_approval_code", v)} />}
              <Toggle label="Requires E-signature" value={form.requires_esignature} onChange={(v) => set("requires_esignature", v)} />
              <Toggle label="E-sign Meaning Required" value={form.esign_meaning_required} onChange={(v) => set("esign_meaning_required", v)} />
              {!crm && <Toggle label="Applies Watermark" value={form.applies_watermark} onChange={(v) => set("applies_watermark", v)} />}
              {!crm && <Toggle label="Requires ISI/PI Link" value={form.requires_isi_pi_link} onChange={(v) => set("requires_isi_pi_link", v)} />}
              {/* CMS-289: a document MLR checklist gate — documents only, like the two above. */}
              {!crm && <Toggle label="Require MLR Checklist Complete to Leave" value={form.requires_mlr_checklist_complete} onChange={(v) => set("requires_mlr_checklist_complete", v)} />}
            </div>
            {crm && (
              <p className="mt-2 text-[11px] text-muted-foreground">
                Can Send to Initiator: this stage's reviewers may return the template straight to its creator (they must
                leave at least one comment on the email first). Other stages send it back one step.
              </p>
            )}
            <Field label="Parallel Approvers Required" className="mt-3 max-w-xs">
              <Input type="number" value={form.parallel_approvers_required}
                onChange={(e) => set("parallel_approvers_required", e.target.value)} />
            </Field>
          </Section>

          {!crm && (
            <Section title="Re-review">
              <Toggle label="Triggers Re-review" value={form.triggers_re_review} onChange={(v) => set("triggers_re_review", v)} />
              {form.triggers_re_review && (
                <Field label="Re-review After (months)" className="mt-3 max-w-xs">
                  <Input type="number" value={form.re_review_months} onChange={(e) => set("re_review_months", e.target.value)} />
                </Field>
              )}
            </Section>
          )}

          {!crm && (
            <Collapsible>
              <CollapsibleTrigger className="text-xs font-semibold text-muted-foreground hover:text-foreground flex items-center gap-1">
                <ChevronDown className="h-3 w-3" /> Advanced (JSON)
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-3 space-y-3">
                <JsonField label="Entry Actions" value={form.entry_actions_json} onChange={(v) => set("entry_actions_json", v)} />
                <JsonField label="Exit Actions" value={form.exit_actions_json} onChange={(v) => set("exit_actions_json", v)} />
                <JsonField label="Required Fields" value={form.required_fields_json} onChange={(v) => set("required_fields_json", v)} />
                <JsonField label="Required Attachments" value={form.required_attachments_json} onChange={(v) => set("required_attachments_json", v)} />
              </CollapsibleContent>
            </Collapsible>
          )}

          {error && <p className="text-xs text-destructive flex items-center gap-1"><AlertTriangle className="h-3 w-3" />{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={!form.name.trim() || save.isPending}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{title}</div>
      {children}
    </div>
  );
}

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="text-xs font-medium">{label}</label>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
      <span className="text-sm">{label}</span>
      <Switch checked={value} onCheckedChange={onChange} />
    </div>
  );
}

function JsonField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className="text-xs font-medium">{label}</label>
      <Textarea rows={3} value={value} onChange={(e) => onChange(e.target.value)} className="mt-1 font-mono text-xs" placeholder="Leave blank or enter JSON" />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Permissions tab - Role ├ù Stage ├ù Action matrix
// ---------------------------------------------------------------------------

const PERMISSION_ACTIONS = [
  { key: "view",         letter: "V", label: "View",       desc: "Can see this stage in the document workflow" },
  { key: "transition",   letter: "T", label: "Transition", desc: "Can move documents into/out of this stage" },
  { key: "approve",      letter: "A", label: "Approve",    desc: "Can approve documents at this stage" },
  { key: "esign",        letter: "E", label: "E-sign",     desc: "Can apply electronic signatures at this stage" },
  { key: "add_comment",  letter: "C", label: "Comment",    desc: "Can add comments to documents at this stage" },
] as const;
type PermAction = typeof PERMISSION_ACTIONS[number]["key"];

interface PermissionRow { stage_id: number; role_id: number; action: string; allowed: boolean }
type PermKey = `${number}:${number}:${PermAction}`;
const permKey = (stage_id: number, role_id: number, action: PermAction): PermKey =>
  `${stage_id}:${role_id}:${action}` as PermKey;

const EMPTY_PERMISSION_ROWS: PermissionRow[] = [];
const setsEqual = (a: Set<PermKey>, b: Set<PermKey>) =>
  a.size === b.size && [...a].every((k) => b.has(k));

function PermissionsTab({ lc, roles }: { lc: LifecycleDetail; roles: Role[] }) {
  const qc = useQueryClient();
  const [view, setView] = useState<"matrix" | "by-role">("matrix");

  // Server state - sparse on the wire (only granted rows).
  // Stable empty fallback: `data ?? []` would allocate a new [] every render
  // while loading and retrigger the sync effect → Maximum update depth.
  const { data, isLoading } = useQuery({
    queryKey: ["lifecycle-permissions", lc.id],
    queryFn: () => apiFetch<PermissionRow[]>(`/api/admin/lifecycles/${lc.id}/permissions`),
  });
  const serverRows = data ?? EMPTY_PERMISSION_ROWS;

  // Server set as a Set<PermKey> for quick membership; only includes allowed=true rows.
  const serverSet = useMemo(() => {
    const s = new Set<PermKey>();
    for (const r of serverRows) {
      if (r.allowed && PERMISSION_ACTIONS.some((a) => a.key === r.action)) {
        s.add(permKey(r.stage_id, r.role_id, r.action as PermAction));
      }
    }
    return s;
  }, [serverRows]);

  // Owner set - for each stage, owner role gets all 5 actions implicitly (not stored).
  const ownerSet = useMemo(() => {
    const s = new Set<PermKey>();
    for (const st of lc.stages) {
      if (st.owner_role_id != null) {
        for (const a of PERMISSION_ACTIONS) s.add(permKey(st.id, st.owner_role_id, a.key));
      }
    }
    return s;
  }, [lc.stages]);

  // Local (editable) state mirrors server; only non-owner cells are editable.
  const [local, setLocal] = useState<Set<PermKey>>(serverSet);
  // Resync only when the user has no pending edits relative to the previously
  // known server state. This prevents background refetches (window focus,
  // reconnect, etc.) from clobbering unsaved changes. We read `local` via a
  // ref so the effect doesn't re-fire on every keystroke and infinite-loop.
  const lastAppliedServerRef = useRef<Set<PermKey>>(serverSet);
  const localRef = useRef<Set<PermKey>>(local);
  useEffect(() => { localRef.current = local; }, [local]);
  useEffect(() => {
    const prev = lastAppliedServerRef.current;
    const cur = localRef.current;
    const cleanRelativeToPrev = setsEqual(prev, cur);
    // Skip setState when contents already match — a new Set() with the same
    // keys still triggers a re-render and can loop if serverSet's identity
    // churns (e.g. refetch returning a fresh array with identical rows).
    if (cleanRelativeToPrev && !setsEqual(cur, serverSet)) {
      setLocal(new Set(serverSet));
    }
    lastAppliedServerRef.current = serverSet;
  }, [serverSet]);

  // Diff between local and server (owner cells never appear in either set, so they
  // never produce diffs and never get written to DB).
  const diff = useMemo(() => {
    const adds: PermKey[] = [];
    const removes: PermKey[] = [];
    for (const k of local) if (!serverSet.has(k)) adds.push(k);
    for (const k of serverSet) if (!local.has(k)) removes.push(k);
    return { adds, removes, dirty: adds.length > 0 || removes.length > 0 };
  }, [local, serverSet]);

  const sortedRoles = useMemo(() => [...roles].sort((a, b) => a.name.localeCompare(b.name)), [roles]);
  const sortedStages = useMemo(() => [...lc.stages].sort((a, b) => a.order_index - b.order_index), [lc.stages]);

  const toggle = (stage_id: number, role_id: number, action: PermAction) => {
    const k = permKey(stage_id, role_id, action);
    if (ownerSet.has(k)) return;
    setLocal((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k); else next.add(k);
      return next;
    });
  };

  const save = useMutation({
    mutationFn: async () => {
      const parseKey = (k: PermKey) => {
        const [s, r, a] = k.split(":") as [string, string, PermAction];
        return { stage_id: Number(s), role_id: Number(r), action: a };
      };
      const payload = [
        ...diff.adds.map((k)    => ({ ...parseKey(k), allowed: true  })),
        ...diff.removes.map((k) => ({ ...parseKey(k), allowed: false })),
      ];
      return apiPost(`/api/admin/lifecycles/${lc.id}/permissions/bulk`, payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["lifecycle-permissions", lc.id] });
      toast.success(`Saved ${diff.adds.length + diff.removes.length} change(s).`);
    },
    onError: (e: Error) => toast.error(`Save failed: ${e.message}`),
  });

  const reset = () => setLocal(new Set(serverSet));

  if (isLoading) return <div className="py-8 text-sm text-muted-foreground">Loading permissions…</div>;

  return (
    <div>
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <h2 className="text-base font-semibold">Stage Permissions</h2>
          <p className="text-sm text-muted-foreground mt-0.5 max-w-2xl">
            Define which roles can take which actions at each stage. The owner role of each stage automatically
            has all actions - these grants are for additional access.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {diff.dirty && (
            <Button variant="ghost" size="sm" onClick={reset} disabled={save.isPending} data-testid="permissions-reset">
              <RotateCcw className="h-3.5 w-3.5 mr-1.5" /> Reset Changes
            </Button>
          )}
          <Button size="sm" disabled={!diff.dirty || save.isPending} onClick={() => save.mutate()} data-testid="permissions-save">
            {save.isPending
              ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              : <Save className="h-4 w-4 mr-1.5" />}
            Save Changes{diff.dirty ? ` (${diff.adds.length + diff.removes.length})` : ""}
          </Button>
        </div>
      </div>

      <div className="inline-flex rounded-md border border-border bg-muted p-0.5 mb-4" data-testid="permissions-view-toggle">
        <button
          type="button"
          onClick={() => setView("matrix")}
          className={`px-3 py-1 text-xs rounded-sm ${view === "matrix" ? "bg-background shadow-sm" : "text-muted-foreground"}`}
          data-testid="permissions-view-matrix"
        >Matrix</button>
        <button
          type="button"
          onClick={() => setView("by-role")}
          className={`px-3 py-1 text-xs rounded-sm ${view === "by-role" ? "bg-background shadow-sm" : "text-muted-foreground"}`}
          data-testid="permissions-view-by-role"
        >By Role</button>
      </div>

      {view === "matrix" ? (
        <PermissionsMatrix
          stages={sortedStages}
          roles={sortedRoles}
          local={local}
          ownerSet={ownerSet}
          serverSet={serverSet}
          onToggle={toggle}
        />
      ) : (
        <PermissionsByRole
          stages={sortedStages}
          roles={sortedRoles}
          local={local}
          ownerSet={ownerSet}
        />
      )}
    </div>
  );
}

function PermissionsMatrix({
  stages, roles, local, ownerSet, serverSet, onToggle,
}: {
  stages: Stage[]; roles: Role[];
  local: Set<PermKey>; ownerSet: Set<PermKey>; serverSet: Set<PermKey>;
  onToggle: (stage_id: number, role_id: number, action: PermAction) => void;
}) {
  return (
    <div className="rounded-md border border-border bg-card overflow-auto max-w-full">
      <table className="text-xs border-collapse" data-testid="permissions-matrix">
        <thead>
          <tr>
            <th className="sticky left-0 z-20 bg-muted/60 text-left p-2 border-b border-r border-border min-w-[180px]">Role</th>
            {stages.map((st) => (
              <th key={st.id} className="bg-muted/60 text-left p-2 border-b border-r border-border min-w-[200px] align-top">
                <div className="font-medium text-sm">{st.name}</div>
                <div className="text-[10px] text-muted-foreground font-mono">{st.slug}</div>
                <div className="mt-1 grid grid-cols-5 gap-0.5">
                  {PERMISSION_ACTIONS.map((a) => (
                    <Tooltip key={a.key}>
                      <TooltipTrigger asChild>
                        <span className="text-center text-[10px] font-mono text-muted-foreground cursor-help">
                          {a.letter}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <div className="text-xs"><b>{a.label}</b> - {a.desc}</div>
                      </TooltipContent>
                    </Tooltip>
                  ))}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {roles.map((r) => (
            <tr key={r.id} className="hover:bg-muted/30" data-testid={`permissions-row-${r.slug}`}>
              <td className="sticky left-0 z-10 bg-card p-2 border-b border-r border-border">
                <div className="font-medium">{r.name}</div>
                <div className="text-[10px] text-muted-foreground font-mono">{r.slug}</div>
              </td>
              {stages.map((st) => (
                <td key={st.id} className="p-2 border-b border-r border-border">
                  <div className="grid grid-cols-5 gap-0.5">
                    {PERMISSION_ACTIONS.map((a) => {
                      const k = permKey(st.id, r.id, a.key);
                      const isOwner = ownerSet.has(k);
                      const checked = isOwner || local.has(k);
                      const dirty = !isOwner && (local.has(k) !== serverSet.has(k));
                      return (
                        <Tooltip key={a.key}>
                          <TooltipTrigger asChild>
                            <div
                              className={`flex items-center justify-center h-5 w-5 rounded ${
                                dirty ? "ring-2 ring-amber-500 bg-amber-100" : ""
                              }`}
                            >
                              {isOwner ? (
                                <div
                                  aria-label={`${r.name} is owner of ${st.name} - automatic ${a.label}`}
                                  data-testid={`perm-${r.slug}-${st.slug}-${a.key}`}
                                  data-state="checked"
                                  data-owner="true"
                                  className="h-3.5 w-3.5 flex items-center justify-center rounded-sm bg-indigo-100 border border-indigo-300"
                                >
                                  <Lock className="h-2.5 w-2.5 text-indigo-700" strokeWidth={2.5} />
                                </div>
                              ) : (
                                <Checkbox
                                  checked={checked}
                                  onCheckedChange={() => onToggle(st.id, r.id, a.key)}
                                  aria-label={`${r.name} can ${a.label} at ${st.name}`}
                                  data-testid={`perm-${r.slug}-${st.slug}-${a.key}`}
                                  className="h-3.5 w-3.5"
                                />
                              )}
                            </div>
                          </TooltipTrigger>
                          <TooltipContent>
                            {isOwner
                              ? <span className="text-xs"><Lock className="h-3 w-3 inline mr-1" />Owner role automatically has all actions</span>
                              : <span className="text-xs"><b>{a.label}</b> - {a.desc}</span>}
                          </TooltipContent>
                        </Tooltip>
                      );
                    })}
                  </div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PermissionsByRole({
  stages, roles, local, ownerSet,
}: {
  stages: Stage[]; roles: Role[];
  local: Set<PermKey>; ownerSet: Set<PermKey>;
}) {
  return (
    <div className="space-y-4" data-testid="permissions-by-role">
      {roles.map((r) => {
        // Group grants by stage
        const perStage = stages.map((st) => {
          const granted: string[] = [];
          let isOwner = false;
          for (const a of PERMISSION_ACTIONS) {
            const k = permKey(st.id, r.id, a.key);
            if (ownerSet.has(k)) { isOwner = true; granted.push(a.label); }
            else if (local.has(k)) granted.push(a.label);
          }
          return { stage: st, granted, isOwner };
        }).filter((x) => x.granted.length > 0);

        return (
          <div key={r.id} className="rounded-md border border-border bg-card p-4" data-testid={`by-role-${r.slug}`}>
            <div className="font-medium text-sm">{r.name}</div>
            <div className="text-[11px] text-muted-foreground font-mono mb-2">{r.slug}</div>
            {perStage.length === 0 ? (
              <p className="text-xs text-muted-foreground">No stage access.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {perStage.map(({ stage, granted, isOwner }) => (
                  <li key={stage.id}>
                    Can <span className="font-medium">{granted.join(", ")}</span> at{" "}
                    <span className="font-medium">{stage.name}</span>
                    {isOwner && <span className="text-muted-foreground"> (owner)</span>}.
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Transitions tab
// ---------------------------------------------------------------------------

function TransitionsTab({ lc, roles, onChange }: { lc: LifecycleDetail; roles: Role[]; onChange: () => void }) {
  const { confirm, dialog } = useConfirm();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Transition | null>(null);
  const stagesById = useMemo(() => new Map(lc.stages.map((s) => [s.id, s])), [lc.stages]);
  const roleName = (rid: number | null) => roles.find((r) => r.id === rid)?.name ?? "-";

  const del = useMutation({
    mutationFn: (tid: number) => apiDelete(`/api/admin/lifecycles/${lc.id}/transitions/${tid}`),
    onSuccess: onChange,
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div>
      <div className="flex items-start justify-between mb-4">
        <p className="text-sm text-muted-foreground">
          Transitions are how a document moves between stages.
        </p>
        <Button size="sm" disabled={lc.stages.length < 2} onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Transition
        </Button>
      </div>

      {lc.stages.length < 2 && (
        <p className="text-xs text-amber-600 mb-3 flex items-center gap-1"><AlertTriangle className="h-3 w-3" /> Add at least 2 stages first.</p>
      )}

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Flow</TableHead>
              <TableHead>Label</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Required Role</TableHead>
              <TableHead className="w-24">Comment</TableHead>
              <TableHead className="w-24">E-sign</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {lc.transitions.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">No transitions yet.</TableCell></TableRow>
            ) : lc.transitions.map((t) => (
              <TableRow key={t.id} data-testid={`transition-row-${t.id}`}>
                <TableCell className="text-sm">
                  <span className="font-medium">{stagesById.get(t.from_stage_id)?.name ?? "?"}</span>
                  <span className="text-muted-foreground mx-2">{"->"}</span>
                  <span className="font-medium">{stagesById.get(t.to_stage_id)?.name ?? "?"}</span>
                </TableCell>
                <TableCell className="text-sm">{t.action_label}</TableCell>
                <TableCell>
                  <Badge className={ACTION_COLORS[t.action_type as ActionType] ?? ""}>{t.action_type}</Badge>
                </TableCell>
                <TableCell className="text-sm">{roleName(t.required_role_id)}</TableCell>
                <TableCell className="text-sm">{t.require_comment ? "yes" : "-"}</TableCell>
                <TableCell className="text-sm">{t.require_esignature ? "yes" : "-"}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(t); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => {
                        void (async () => {
                          if (await confirm({
                            title: `Delete transition "${t.action_label}"?`,
                            confirmLabel: "Delete",
                          })) del.mutate(t.id);
                        })();
                      }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <TransitionDialog
        crm={lc.applies_to === "crm_email"}
        open={open} onOpenChange={setOpen}
        lifecycleId={lc.id} stages={lc.stages} roles={roles}
        editing={editing}
        onSaved={() => { setOpen(false); onChange(); }}
      />
      {dialog}
    </div>
  );
}

export function TransitionDialog({
  open, onOpenChange, lifecycleId, stages, roles, editing, prefill, onSaved, crm = false,
}: {
  open: boolean; onOpenChange: (v: boolean) => void;
  lifecycleId: number; stages: Stage[]; roles: Role[]; editing: Transition | null;
  prefill?: { from_stage_id: number; to_stage_id: number } | null;
  onSaved: () => void;
  /** CRM Email workflow: the document condition vocabulary does not apply. */
  crm?: boolean;
}) {
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [label, setLabel] = useState("");
  const [type, setType] = useState<string>("forward");
  const [roleId, setRoleId] = useState("");
  const [reqComment, setReqComment] = useState(false);
  const [reqEsig, setReqEsig] = useState(false);
  const [conditions, setConditions] = useState<Condition[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFromId(editing ? String(editing.from_stage_id) : prefill ? String(prefill.from_stage_id) : "");
    setToId(editing ? String(editing.to_stage_id) : prefill ? String(prefill.to_stage_id) : "");
    setLabel(editing?.action_label ?? "");
    setType(editing?.action_type ?? "forward");
    setRoleId(editing?.required_role_id == null ? "" : String(editing.required_role_id));
    setReqComment(editing?.require_comment ?? false);
    setReqEsig(editing?.require_esignature ?? false);
    setConditions(toConditionArray(editing?.conditions_json));
    setError(null);
  }, [open, editing, prefill]);

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        from_stage_id: Number(fromId), to_stage_id: Number(toId),
        action_label: label, action_type: type,
        required_role_id: roleId ? Number(roleId) : null,
        require_comment: reqComment, require_esignature: reqEsig,
        // Always sent, so a save from this dialog cannot silently drop routing
        // conditions configured elsewhere. (The server also treats an ABSENT
        // key as "leave alone" for callers that are not this dialog.)
        conditions_json: conditions.length > 0 ? conditions : null,
      };
      return editing
        ? apiPut(`/api/admin/lifecycles/${lifecycleId}/transitions/${editing.id}`, payload)
        : apiPost(`/api/admin/lifecycles/${lifecycleId}/transitions`, payload);
    },
    onSuccess: onSaved,
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Transition" : "Add Transition"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <Field label="From Stage *">
              <Select value={fromId} onValueChange={setFromId}>
                <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                <SelectContent>
                  {stages.map((s) => <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="To Stage *">
              <Select value={toId} onValueChange={setToId}>
                <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                <SelectContent>
                  {stages.map((s) => <SelectItem key={s.id} value={String(s.id)}>{s.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label="Action Label *">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Send for Medical Review" />
          </Field>
          <Field label="Action Type *">
            <Select value={type} onValueChange={setType}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {ACTION_TYPES.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Required Role">
            <Select value={roleId} onValueChange={setRoleId}>
              <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
              <SelectContent>
                {roles.map((r) => <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Toggle label="Require comment" value={reqComment} onChange={setReqComment} />
          <Toggle label="Require e-signature" value={reqEsig} onChange={setReqEsig} />
          <div className="border-t pt-3">
            <p className="text-xs font-medium mb-1.5">Routing Conditions</p>
            {crm ? (
              <p className="text-xs text-muted-foreground">Conditions use the document vocabulary and do not apply to CRM email reviews yet.</p>
            ) : (
              <ConditionsEditor value={conditions} onChange={setConditions} />
            )}
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()}
            disabled={!fromId || !toId || !label.trim() || save.isPending}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
