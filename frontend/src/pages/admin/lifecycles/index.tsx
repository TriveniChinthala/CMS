import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, Workflow, Loader2, MoreHorizontal, Eye, Copy, Power, PowerOff, Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiFetch, apiPost, apiPatch, apiDelete } from "@/lib/api";
import { toast } from "sonner";

interface Lifecycle {
  id: number;
  name: string;
  slug: string;
  version: number;
  is_active: boolean;
  object_type_id: number | null;
  object_type_name: string | null;
  applies_to?: "document" | "crm_email";
  stage_count: number;
  transition_count: number;
  created_at: string;
}

interface ObjectType { id: number; name: string; slug: string }

type DialogKind =
  | { type: "create" }
  | { type: "clone"; lc: Lifecycle }
  | { type: "activate"; lc: Lifecycle }
  | { type: "deactivate"; lc: Lifecycle }
  | { type: "delete"; lc: Lifecycle };

export default function LifecyclesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const close = () => setDialog(null);

  const emailOn = useCrmFunctions().email_template;
  const { data: allItems = [], isLoading } = useQuery({
    queryKey: ["lifecycles"],
    queryFn: () => apiFetch<Lifecycle[]>("/api/admin/lifecycles"),
  });
  const items = allItems.filter((lc) => emailOn || lc.applies_to !== "crm_email");
  const { data: ots = [] } = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectType[]>("/api/admin/object-types"),
  });

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Workflows</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Define the stages, transitions, and permissions that govern your document workflows.
          </p>
        </div>
        <Button size="sm" onClick={() => setDialog({ type: "create" })} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Workflow
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Content Type</TableHead>
              <TableHead className="w-20">Version</TableHead>
              <TableHead className="w-24">Status</TableHead>
              <TableHead className="w-20">Stages</TableHead>
              <TableHead className="w-24">Transitions</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-16 text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">
                  Loading…
                </TableCell>
              </TableRow>
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">
                  No workflows yet. Click + New Workflow.
                </TableCell>
              </TableRow>
            ) : items.map((lc) => (
              <TableRow
                key={lc.id}
                data-testid={`lifecycle-row-${lc.slug}`}
                className={lc.is_active ? undefined : "opacity-60"}
              >
                <TableCell className="font-medium">
                  <Link
                    to={`/app/admin/workflows/${lc.id}`}
                    className="inline-flex items-center gap-2 text-primary hover:underline"
                  >
                    <Workflow className="h-3.5 w-3.5" /> {lc.name}
                  </Link>
                </TableCell>
                <TableCell className="text-sm">
                  {lc.applies_to === "crm_email" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Badge variant="outline" className="border-indigo-300 text-indigo-700">CRM Email</Badge>
                      <span className="text-xs text-muted-foreground">{lc.object_type_name || "All content types"}</span>
                    </span>
                  ) : (
                    lc.object_type_name
                  )}
                </TableCell>
                <TableCell className="text-sm font-mono">v{lc.version}</TableCell>
                <TableCell>
                  {lc.is_active
                    ? <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100">active</Badge>
                    : <Badge variant="secondary" className="text-muted-foreground">inactive</Badge>}
                </TableCell>
                <TableCell className="text-sm">{lc.stage_count}</TableCell>
                <TableCell className="text-sm">{lc.transition_count}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {lc.created_at?.split(" ")[0]}
                </TableCell>
                <TableCell className="text-right">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-7 w-7">
                        <MoreHorizontal className="h-4 w-4" />
                        <span className="sr-only">Actions</span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => navigate(`/app/admin/workflows/${lc.id}`)}>
                        <Eye className="h-3.5 w-3.5 mr-2" /> View
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setDialog({ type: "clone", lc })}>
                        <Copy className="h-3.5 w-3.5 mr-2" /> Clone
                      </DropdownMenuItem>
                      {lc.is_active ? (
                        <DropdownMenuItem
                          className="text-amber-600"
                          onClick={() => setDialog({ type: "deactivate", lc })}
                        >
                          <PowerOff className="h-3.5 w-3.5 mr-2" /> Deactivate
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem
                          className="text-emerald-600"
                          onClick={() => setDialog({ type: "activate", lc })}
                        >
                          <Power className="h-3.5 w-3.5 mr-2" /> Activate
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        disabled={lc.is_active}
                        onClick={() => !lc.is_active && setDialog({ type: "delete", lc })}
                      >
                        <Trash2 className="h-3.5 w-3.5 mr-2" /> Delete
                        {lc.is_active && (
                          <span className="ml-auto text-xs text-muted-foreground">Deactivate first</span>
                        )}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* Create dialog */}
      {dialog?.type === "create" && (
        <CreateDialog
          ots={ots}
          onClose={close}
          onCreated={() => {
            qc.invalidateQueries({ queryKey: ["lifecycles"] });
            close();
          }}
        />
      )}

      {/* Clone dialog */}
      {dialog?.type === "clone" && (
        <CloneDialog
          lc={dialog.lc}
          ots={ots}
          onClose={close}
          onCloned={(newId) => {
            qc.invalidateQueries({ queryKey: ["lifecycles"] });
            close();
            navigate(`/app/admin/workflows/${newId}`);
          }}
        />
      )}

      {/* Activate dialog */}
      {dialog?.type === "activate" && (
        <StatusDialog
          lc={dialog.lc}
          action="activate"
          onClose={close}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ["lifecycles"] });
            close();
          }}
        />
      )}

      {/* Deactivate dialog */}
      {dialog?.type === "deactivate" && (
        <StatusDialog
          lc={dialog.lc}
          action="deactivate"
          onClose={close}
          onDone={() => {
            qc.invalidateQueries({ queryKey: ["lifecycles"] });
            close();
          }}
        />
      )}

      {/* Delete dialog */}
      {dialog?.type === "delete" && (
        <DeleteDialog
          lc={dialog.lc}
          onClose={close}
          onDeleted={() => {
            qc.invalidateQueries({ queryKey: ["lifecycles"] });
            close();
          }}
        />
      )}
    </div>
  );
}

// ── Create dialog ─────────────────────────────────────────────────────────────

function CreateDialog({
  ots, onClose, onCreated,
}: {
  ots: ObjectType[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [otId, setOtId] = useState<string>("");
  // Migration 171: a workflow is for a document content type, or for the CRM Email (Approved Email) review.
  const [appliesTo, setAppliesTo] = useState<"document" | "crm_email">("document");
  const [error, setError] = useState<string | null>(null);

  const ready = name.trim() && (appliesTo === "crm_email" || otId);
  const create = useMutation({
    mutationFn: () =>
      apiPost("/api/admin/lifecycles", {
        name,
        applies_to: appliesTo,
        // Migration 174: a CRM Email workflow may also bind to a content type — it then reviews
        // only the emails whose source document has that type; "all" is the general workflow.
        ...(appliesTo === "document"
          ? { object_type_id: Number(otId) }
          : otId && otId !== "all" ? { object_type_id: Number(otId) } : {}),
      }),
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New Workflow</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {/* Migration 182: Approved Email templates are reviewed by the document workflow of their content type, so a
              separate "CRM Email" workflow is no longer created here. */}
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={appliesTo === "crm_email" ? "e.g. CRM Email MLR flow" : "e.g. Hetero Standard Promo Workflow"}
              className="mt-1"
              onKeyDown={(e) => e.key === "Enter" && ready && create.mutate()}
            />
          </div>
          <div>
            <label className="text-xs font-medium">Content Type <span className="text-destructive">*</span></label>
            <Select value={otId} onValueChange={setOtId}>
              <SelectTrigger className="mt-1" data-testid="select-workflow-content-type">
                <SelectValue placeholder={appliesTo === "crm_email" ? "All content types" : "Select content type"} />
              </SelectTrigger>
              <SelectContent>
                {appliesTo === "crm_email" && <SelectItem value="all">All content types</SelectItem>}
                {ots.map((o) => <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>)}
              </SelectContent>
            </Select>
            {appliesTo === "crm_email" && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                With a content type, this workflow reviews only the email templates whose source document has that
                type; “All content types” is the general route. One workflow per scope can be active at a time, and
                a typed workflow wins over the general one. It stays inactive until you activate it.
              </p>
            )}
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            onClick={() => create.mutate()}
            disabled={!ready || create.isPending}
          >
            {create.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Clone dialog ──────────────────────────────────────────────────────────────

function CloneDialog({
  lc, ots, onClose, onCloned,
}: {
  lc: Lifecycle;
  ots: ObjectType[];
  onClose: () => void;
  onCloned: (newId: number) => void;
}) {
  const [name, setName] = useState(`${lc.name} (Copy)`);
  const [otId, setOtId] = useState<string>(String(lc.object_type_id));
  const [error, setError] = useState<string | null>(null);

  const clone = useMutation({
    mutationFn: () => apiPost<{ id: number }>(`/api/admin/lifecycles/${lc.id}/clone`, {
      name,
      object_type_id: Number(otId),
    }),
    onSuccess: (data) => onCloned(data.id),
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
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1"
              onKeyDown={(e) => e.key === "Enter" && name.trim() && clone.mutate()}
            />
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
          <Button
            onClick={() => clone.mutate()}
            disabled={!name.trim() || !otId || clone.isPending}
          >
            {clone.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Clone"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Activate / Deactivate dialog ──────────────────────────────────────────────

function StatusDialog({
  lc, action, onClose, onDone,
}: {
  lc: Lifecycle;
  action: "activate" | "deactivate";
  onClose: () => void;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | null>(null);

  const toggle = useMutation({
    mutationFn: () => apiPatch(`/api/admin/lifecycles/${lc.id}/status`, {
      status: action === "activate" ? "active" : "inactive",
    }),
    onSuccess: () => { toast.success(action === "activate" ? "Workflow activated." : "Workflow deactivated."); onDone(); },
    onError: (e: Error) => setError(e.message),
  });

  const isActivate = action === "activate";

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isActivate ? "Activate Workflow?" : "Deactivate Workflow?"}</DialogTitle>
          <DialogDescription>
            {isActivate
              ? "This workflow will become available for new documents."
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

// ── Delete dialog ─────────────────────────────────────────────────────────────

function DeleteDialog({
  lc, onClose, onDeleted,
}: {
  lc: Lifecycle;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [error, setError] = useState<string | null>(null);

  const del = useMutation({
    mutationFn: () => apiDelete(`/api/admin/lifecycles/${lc.id}`),
    onSuccess: () => { toast.success("Workflow deleted."); onDeleted(); },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete Workflow?</DialogTitle>
          <DialogDescription>
            This will permanently delete <span className="font-medium">{lc.name}</span> and all its stages, transitions, and permissions. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {error && <p className="text-xs text-destructive px-1">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button variant="destructive" onClick={() => del.mutate()} disabled={del.isPending}>
            {del.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
