import { Fragment, useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, Pencil, Trash2, Loader2, Shield, Settings2, Check, Users, X,
  ChevronDown, SlidersHorizontal, UserPlus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip, TooltipContent, TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Collapsible, CollapsibleContent, CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  HoverCard, HoverCardContent, HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import { apiFetch, apiPost, apiPut, apiDelete, apiPatch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { useCrmFunctions } from "@/lib/crm-email-feature";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";
import {
  ReferenceSearch, SortableHead, referenceEmptyLabel, useReferenceTable,
} from "@/components/admin/reference-table";
import { PaginationBar, PAGE_SIZE_OPTIONS } from "@/components/PaginationBar";

interface RoleUser {
  id: number;
  name: string | null;
  email: string;
  status: string;
}

interface Role {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  is_system: number;
  content_type_access: "promotional" | "non_promotional" | "both";
  created_at: string;
  users?: RoleUser[];
}

interface AdminUser {
  id: number;
  email: string;
  name: string | null;
  status: "active" | "disabled";
  roles: Array<{ id: number }>;
}

const CONTENT_ACCESS_OPTIONS: Array<{ value: Role["content_type_access"]; label: string }> = [
  { value: "both", label: "Both" },
  { value: "promotional", label: "Promotional only" },
  { value: "non_promotional", label: "Non-promotional only" },
];

function contentAccessLabel(value: Role["content_type_access"]): string {
  return CONTENT_ACCESS_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

function userLabel(u: { name: string | null; email: string }): string {
  return u.name?.trim() || u.email;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function roleUsers(role: Role): RoleUser[] {
  return role.users ?? [];
}

function assignedUsersForRole(role: Role, allUsers?: AdminUser[]): RoleUser[] {
  if (allUsers) {
    return allUsers
      .filter((u) => u.roles.some((r) => r.id === role.id))
      .sort((a, b) => userLabel(a).localeCompare(userLabel(b), undefined, { sensitivity: "base" }))
      .map((u) => ({ id: u.id, name: u.name, email: u.email, status: u.status }));
  }
  return [...roleUsers(role)].sort((a, b) =>
    userLabel(a).localeCompare(userLabel(b), undefined, { sensitivity: "base" }),
  );
}

function unassignedUsersForRole(roleId: number, allUsers: AdminUser[]): AdminUser[] {
  return allUsers
    .filter((u) => !u.roles.some((r) => r.id === roleId))
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return userLabel(a).localeCompare(userLabel(b), undefined, { sensitivity: "base" });
    });
}

/** Map API / Postgres text to a short message the admin can act on. */
function friendlyRoleError(raw: string): string {
  const msg = (raw ?? "").trim();
  if (/violates foreign key|foreign key constraint/i.test(msg)) {
    if (/stages_owner_role_id|on table "stages"/i.test(msg)) {
      return "Cannot delete this role because it is still the owner of one or more workflow stages. Reassign those stages first.";
    }
    if (/transitions_required_role_id|on table "transitions"/i.test(msg)) {
      return "Cannot delete this role because it is still required on one or more workflow transitions. Reassign those transitions first.";
    }
    if (/user_roles/i.test(msg)) {
      return "Cannot delete this role because users are still assigned to it. Remove those users first.";
    }
    return "Cannot delete this role because it is still in use. Remove its workflow and user assignments first.";
  }
  switch (msg) {
    case "slug already exists for this tenant":
      return "A role with this name already exists.";
    case "name is required":
      return "Role name is required.";
    case "slug could not be generated":
      return "Could not create a slug from that name. Use letters or numbers.";
    case "not_found":
      return "This role could not be found. It may have been deleted.";
    case "invalid_id":
      return "This role could not be found.";
    case "invalid_content_type_access":
      return "That content-access value is not valid.";
    case "role_already_assigned":
      return "This user already has this role.";
    case "role_not_found":
      return "This role could not be found.";
    case "assignment_not_found":
      return "That user is no longer assigned to this role.";
    case "Cannot remove last Tenant Admin.":
      return "Cannot remove the last Tenant Admin. Assign another Tenant Admin first.";
    case "Cannot delete a system role.":
      return "System roles cannot be deleted.";
    case "server_error":
    case "request_failed":
      return "Something went wrong. Please try again.";
    default:
      return msg;
  }
}

/**
 * Per-role content-type access. Tenant admins bypass this rule entirely, so the
 * control is disabled for the tenant-admin role to avoid implying otherwise.
 */
function ContentAccessCell({ role }: { role: Role }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (value: Role["content_type_access"]) =>
      apiPut(`/api/admin/roles/${role.id}`, {
        name: role.name,
        slug: role.slug,
        description: role.description,
        content_type_access: value,
      }),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ["roles"] });
    },
    onError: (e: Error) => setError(friendlyRoleError(e.message)),
  });

  const isAdminRole = role.slug === "tenant-admin";

  return (
    <div className="flex flex-col gap-1">
      <select
        className="h-8 w-full max-w-[11rem] rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
        value={role.content_type_access}
        disabled={save.isPending || isAdminRole}
        title={isAdminRole ? "Tenant Admins always have access to both content types." : undefined}
        onChange={(e) => save.mutate(e.target.value as Role["content_type_access"])}
        data-testid={`select-content-access-${role.slug}`}
      >
        {CONTENT_ACCESS_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}

type FeaturePerm = { key: string; label: string; description: string; group: string };

const FEATURE_PERMISSIONS: FeaturePerm[] = [
  {
    key: "configure_lifecycle_sla",
    label: "Configure Workflow SLA",
    description: "Can set default SLA days on workflows and per-stage SLA overrides in the Workflow Designer.",
    group: "Workflow",
  },
  {
    // Enforced by backend/src/services/binderPermissions.ts. Binder owners and
    // tenant admins always manage their binders; grant this to the roles that
    // curate every binder (e.g. a marketing or brand role).
    key: "binders.manage",
    label: "Manage Binders",
    description: "Can rename, move, delete, lock, archive/restore, change visibility, filing rules and ordering of any binder they can see, and remove documents others filed. Unlocking stays with the user who locked it or a tenant admin.",
    group: "Binders",
  },
];

function permissionGroup(key: string): string {
  if (key.startsWith("audit.")) return "Audit Log";
  if (key.startsWith("error.")) return "Error Log";
  return "Workflow";
}

function PermissionToggle({
  role, permKey, granted, pending, onToggle,
}: {
  role: Role;
  permKey: string;
  granted: boolean;
  pending: boolean;
  onToggle: (roleId: number, key: string, granted: boolean) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onToggle(role.id, permKey, !granted)}
      disabled={pending}
      className={`inline-flex items-center justify-center w-7 h-7 rounded border transition-colors ${
        granted
          ? "bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100"
          : "bg-background border-border text-muted-foreground hover:bg-muted"
      } disabled:opacity-50`}
      title={granted ? "Revoke permission" : "Grant permission"}
      data-testid={`perm-${permKey}-${role.slug}`}
    >
      {pending ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : granted ? (
        <Check className="h-3.5 w-3.5" />
      ) : (
        <span className="text-[10px] text-muted-foreground">{"-"}</span>
      )}
    </button>
  );
}

function FeaturePermissionsSection({ roles }: { roles: Role[] }) {
  const qc = useQueryClient();
  const { tenantLogs } = useAuth();
  // Only offered while the platform admin has Approved Email switched on for the tenant.
  const crmEmailOn = useCrmFunctions().email_template;
  const [open, setOpen] = useState(true);
  const [focusRoleId, setFocusRoleId] = useState<string>("all");

  const permissions: FeaturePerm[] = useMemo(() => [
    ...FEATURE_PERMISSIONS,
    ...(tenantLogs?.audit.enabled
      ? [{
          key: "audit.view",
          label: "View Audit Log",
          description: "Can open this tenant’s Audit Log (fields chosen by Super Admin).",
          group: "Audit Log",
        }]
      : []),
    ...(tenantLogs?.audit.export_enabled
      ? [{
          key: "audit.export",
          label: "Export Audit Log",
          description: "Can export this tenant’s Audit Log to CSV or Excel.",
          group: "Audit Log",
        }]
      : []),
    ...(tenantLogs?.error.enabled
      ? [{
          key: "error.view",
          label: "View Error Log",
          description: "Can open this tenant’s Error Log (no stack traces).",
          group: "Error Log",
        }]
      : []),
    ...(crmEmailOn
      ? [{
          key: "crm_email.approve",
          label: "CRM Email Publisher",
          description: "Can open CRM Email, follow the workflow review of submitted templates, and publish a template the workflow approved to Salesforce (is told when one is ready). Approving is done only in the CRM Email workflow, by its stage roles. Cannot design, submit or withdraw templates.",
          group: "CRM Email",
        }]
      : []),
    ...(crmEmailOn
      ? [{
          key: "crm_email.import_html",
          label: "Paste and edit email HTML",
          description: "Can paste an email designed in another tool into the email builder (whole, or as a Custom HTML block) and edit its code. Only where the platform admin switched pasted HTML on; the CMS cleans every paste and every save.",
          group: "CRM Email",
        }]
      : []),
  ], [tenantLogs, crmEmailOn]);

  const groups = useMemo(() => {
    const map = new Map<string, FeaturePerm[]>();
    for (const p of permissions) {
      const g = p.group || permissionGroup(p.key);
      const list = map.get(g) ?? [];
      list.push(p);
      map.set(g, list);
    }
    return [...map.entries()];
  }, [permissions]);

  useEffect(() => {
    if (focusRoleId !== "all" && !roles.some((r) => String(r.id) === focusRoleId)) {
      setFocusRoleId("all");
    }
  }, [roles, focusRoleId]);

  const permsByRole = useQuery({
    queryKey: ["role-permissions-all", roles.map((r) => r.id)],
    queryFn: async () => {
      const results = await Promise.all(
        roles.map((r) =>
          apiFetch<string[]>(`/api/admin/roles/${r.id}/permissions`).then((keys) => ({ roleId: r.id, keys }))
        ),
      );
      const map = new Map<number, Set<string>>();
      for (const { roleId, keys } of results) map.set(roleId, new Set(keys));
      return map;
    },
    enabled: roles.length > 0,
  });

  const toggleMut = useMutation({
    mutationFn: ({ roleId, key, granted }: { roleId: number; key: string; granted: boolean }) =>
      apiPatch(`/api/admin/roles/${roleId}/permissions`, { permission_key: key, granted }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["role-permissions-all"] });
    },
    onError: (e: Error) => {
      toast({ title: "Could not update permission", description: friendlyRoleError(e.message), variant: "destructive" });
    },
  });

  const permMap = permsByRole.data ?? new Map<number, Set<string>>();
  const focusedRole = focusRoleId === "all" ? null : roles.find((r) => String(r.id) === focusRoleId) ?? null;
  const matrixRoles = focusedRole ? [focusedRole] : roles;
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  function toggleGroup(name: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function onToggle(roleId: number, key: string, granted: boolean) {
    toggleMut.mutate({ roleId, key, granted });
  }

  function isPending(roleId: number, key: string) {
    return toggleMut.isPending
      && toggleMut.variables?.roleId === roleId
      && toggleMut.variables?.key === key;
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-3">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex items-start gap-2 text-left group min-w-0"
            data-testid="btn-toggle-feature-permissions"
          >
            <ChevronDown className={`h-4 w-4 mt-0.5 shrink-0 text-muted-foreground transition-transform ${open ? "" : "-rotate-90"}`} />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Settings2 className="h-4 w-4 text-muted-foreground" />
                <h2 className="text-base font-semibold text-foreground">Feature Permissions</h2>
              </div>
              <p className="text-sm text-muted-foreground mt-1">
                Grant or revoke fine-grained feature access per role, independent of stage and transition permissions.
              </p>
            </div>
          </button>
        </CollapsibleTrigger>
      </div>

      <CollapsibleContent>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-3">
          <p className="text-xs text-muted-foreground">
            Role headers stay fixed. Collapse a group, or pick one role on smaller screens.
          </p>
          <div className="w-full sm:w-56">
            <Select value={focusRoleId} onValueChange={setFocusRoleId}>
              <SelectTrigger className="h-8 text-xs" data-testid="select-perm-role">
                <SelectValue placeholder="All roles" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All roles</SelectItem>
                {roles.map((r) => (
                  <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {permsByRole.isLoading ? (
          <div className="text-sm text-muted-foreground py-4">Loading permissions…</div>
        ) : (
          <>
            {/* Stacked / wrap — phones and when a single role is focused */}
            <div className={focusedRole ? "block" : "md:hidden"} data-testid="perm-wrap-list">
              <div className="rounded-md border border-border bg-card divide-y divide-border">
                {groups.map(([groupName, perms]) => {
                  const collapsed = collapsedGroups.has(groupName);
                  return (
                    <div key={groupName}>
                      <button
                        type="button"
                        onClick={() => toggleGroup(groupName)}
                        className="flex w-full items-center gap-2 px-3 py-2.5 text-sm font-medium hover:bg-muted/40"
                      >
                        <ChevronDown className={`h-3.5 w-3.5 text-muted-foreground transition-transform ${collapsed ? "-rotate-90" : ""}`} />
                        {groupName}
                        <Badge variant="secondary" className="text-[10px] font-normal">{perms.length}</Badge>
                      </button>
                      {!collapsed && (
                        <div className="flex flex-col gap-2 px-3 pb-3">
                          {perms.map((fp) => (
                            <div key={fp.key} className="rounded-md border border-border p-3">
                              <div className="text-sm font-medium">{fp.label}</div>
                              <div className="text-xs text-muted-foreground mt-0.5 mb-2">{fp.description}</div>
                              <div className="flex flex-wrap gap-2">
                                {matrixRoles.map((r) => {
                                  const granted = permMap.get(r.id)?.has(fp.key) ?? false;
                                  return (
                                    <label key={r.id} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
                                      <PermissionToggle
                                        role={r}
                                        permKey={fp.key}
                                        granted={granted}
                                        pending={isPending(r.id, fp.key)}
                                        onToggle={onToggle}
                                      />
                                      <span className="max-w-[9rem] truncate">{r.name}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* One matrix — desktop, all roles. Role headers are sticky and not repeated per group. */}
            {!focusedRole && (
              <div className="hidden md:block rounded-md border border-border bg-card overflow-hidden" data-testid="perm-matrix">
                <div className="overflow-auto max-h-[min(28rem,60vh)]">
                  <table className="w-full caption-bottom text-sm border-separate border-spacing-0">
                    <thead className="sticky top-0 z-20">
                      <tr className="bg-card">
                        <th className="sticky left-0 z-30 bg-card h-10 px-2 text-left align-middle font-medium text-muted-foreground w-72 min-w-52 border-b border-border" />
                        {roles.map((r) => (
                          <th key={r.id} className="h-10 px-2 text-center align-middle font-medium text-muted-foreground min-w-[5.5rem] border-b border-border bg-card">
                            <div className="flex flex-col items-center gap-0.5">
                              <span className="text-xs font-medium text-foreground whitespace-normal leading-tight">{r.name}</span>
                              <span className="text-[10px] text-muted-foreground font-mono">{r.slug}</span>
                            </div>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {groups.map(([groupName, perms]) => {
                        const collapsed = collapsedGroups.has(groupName);
                        return (
                          <Fragment key={groupName}>
                            <tr className="bg-muted/50">
                              <td
                                colSpan={1 + roles.length}
                                className="sticky left-0 z-10 bg-muted/50 p-0 border-b border-border"
                              >
                                <button
                                  type="button"
                                  onClick={() => toggleGroup(groupName)}
                                  className="flex w-full items-center gap-2 px-2 py-2 text-sm font-medium hover:bg-muted/80"
                                >
                                  <ChevronDown className={`h-3.5 w-3.5 text-muted-foreground transition-transform ${collapsed ? "-rotate-90" : ""}`} />
                                  {groupName}
                                  <Badge variant="secondary" className="text-[10px] font-normal">{perms.length}</Badge>
                                </button>
                              </td>
                            </tr>
                            {!collapsed && perms.map((fp) => (
                              <tr key={fp.key} className="border-b hover:bg-muted/40">
                                <td className="sticky left-0 z-10 bg-card p-2 align-middle border-b border-border w-72 min-w-52">
                                  <div className="text-sm font-medium">{fp.label}</div>
                                  <div className="text-xs text-muted-foreground">{fp.description}</div>
                                </td>
                                {roles.map((r) => {
                                  const granted = permMap.get(r.id)?.has(fp.key) ?? false;
                                  return (
                                    <td key={r.id} className="p-2 text-center align-middle border-b border-border">
                                      <PermissionToggle
                                        role={r}
                                        permKey={fp.key}
                                        granted={granted}
                                        pending={isPending(r.id, fp.key)}
                                        onToggle={onToggle}
                                      />
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function UsersCell({
  role, assigned, available, usersLoading,
}: {
  role: Role;
  assigned: RoleUser[];
  available: AdminUser[];
  usersLoading?: boolean;
}) {
  const qc = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = assigned.length;

  function invalidate() {
    void qc.invalidateQueries({ queryKey: ["roles"] });
    void qc.invalidateQueries({ queryKey: ["admin", "users"] });
  }

  const addUser = useMutation({
    mutationFn: (userId: number) => apiPost(`/api/admin/users/${userId}/roles`, { role_id: role.id }),
    onSuccess: () => {
      setError(null);
      setAddOpen(false);
      invalidate();
    },
    onError: (e: Error) => {
      const msg = friendlyRoleError(e.message);
      setError(msg);
      toast({ title: "Could not add user", description: msg, variant: "destructive" });
    },
  });

  const removeUser = useMutation({
    mutationFn: (userId: number) => apiDelete(`/api/admin/users/${userId}/roles/${role.id}`),
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (e: Error) => {
      const msg = friendlyRoleError(e.message);
      setError(msg);
      toast({ title: "Could not remove user", description: msg, variant: "destructive" });
    },
  });

  const countButton = (
    <button
      type="button"
      className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border bg-muted/40 px-2 text-xs font-semibold tabular-nums text-foreground transition-colors hover:bg-muted"
      data-testid={`role-user-count-${role.slug}`}
      aria-label={`${count} user${count === 1 ? "" : "s"} on ${role.name}`}
    >
      {count}
    </button>
  );

  return (
    <div className="flex items-center gap-1 min-w-[5.5rem]">
      {count === 0 ? (
        <span className="inline-flex h-6 min-w-6 items-center justify-center px-2 text-xs tabular-nums text-muted-foreground" data-testid={`role-user-count-${role.slug}`}>0</span>
      ) : (
        <HoverCard openDelay={120} closeDelay={280}>
          <HoverCardTrigger asChild>{countButton}</HoverCardTrigger>
          <HoverCardContent align="start" className="z-[60] w-72 p-0" data-testid={`role-user-hover-${role.slug}`}>
            <div className="border-b border-border/60 bg-muted/40 px-3 py-2">
              <p className="text-xs font-semibold text-foreground">
                {count} user{count === 1 ? "" : "s"} on {role.name}
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">Hover to review. Remove with the ×.</p>
            </div>
            <ul className="cms-scrollbar max-h-56 overflow-y-auto p-1">
              {assigned.map((u) => (
                <li key={u.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/50">
                  <Users className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium truncate">{userLabel(u)}</div>
                    <div className="text-[11px] text-muted-foreground truncate">{u.email}</div>
                  </div>
                  {u.status === "disabled" && (
                    <Badge variant="secondary" className="text-[10px]">disabled</Badge>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      removeUser.mutate(u.id);
                    }}
                    disabled={removeUser.isPending}
                    className="h-6 w-6 inline-flex items-center justify-center rounded-sm hover:bg-muted text-muted-foreground hover:text-destructive disabled:opacity-50"
                    title={`Remove ${userLabel(u)}`}
                    data-testid={`btn-remove-user-${role.slug}-${u.id}`}
                  >
                    {removeUser.isPending && removeUser.variables === u.id
                      ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      : <X className="h-3.5 w-3.5" />}
                  </button>
                </li>
              ))}
            </ul>
            {error && (
              <p className="border-t border-border/60 px-3 py-2 text-xs text-destructive">{error}</p>
            )}
          </HoverCardContent>
        </HoverCard>
      )}

      <Popover open={addOpen} onOpenChange={(next) => { setAddOpen(next); if (next) setError(null); }}>
        <PopoverTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 shrink-0"
            title="Add user"
            data-testid={`btn-add-user-${role.slug}`}
          >
            <UserPlus className="h-3.5 w-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="z-[70] w-72 p-0" data-testid={`role-add-user-${role.slug}`}>
          <Command>
            <CommandInput placeholder="Search users not on this role…" />
            <CommandList className="cms-scrollbar max-h-[min(16rem,40dvh)]">
              <CommandEmpty>{usersLoading ? "Loading users…" : "No unassigned users."}</CommandEmpty>
              <CommandGroup heading="Not assigned to this role">
                {available.map((u) => (
                  <CommandItem
                    key={u.id}
                    value={`${userLabel(u)} ${u.email} ${u.id}`}
                    disabled={addUser.isPending}
                    onSelect={() => addUser.mutate(u.id)}
                    data-testid={`opt-add-user-${u.id}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm">{userLabel(u)}</div>
                      {u.name?.trim() ? (
                        <div className="truncate text-[11px] text-muted-foreground">{u.email}</div>
                      ) : null}
                    </div>
                    {u.status === "disabled" && (
                      <span className="text-[10px] text-muted-foreground">disabled</span>
                    )}
                    {addUser.isPending && addUser.variables === u.id && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
          {error && (
            <p className="border-t border-border px-3 py-2 text-xs text-destructive">{error}</p>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export default function RolesPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Role | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [advOpen, setAdvOpen] = useState(false);
  const [accessFilter, setAccessFilter] = useState<"all" | Role["content_type_access"]>("all");
  const [systemFilter, setSystemFilter] = useState<"all" | "system" | "custom">("all");
  const [usersFilter, setUsersFilter] = useState<"all" | "assigned" | "empty">("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);

  const { data: roles = [], isLoading } = useQuery({
    queryKey: ["roles"],
    queryFn: () => apiFetch<Role[]>("/api/admin/roles"),
  });
  const usersQ = useQuery({
    queryKey: ["admin", "users"],
    queryFn: () => apiFetch<AdminUser[]>("/api/admin/users"),
  });
  const allUsers = usersQ.data;

  const rolesWithUsers = useMemo(
    () => roles.map((role) => ({ ...role, users: assignedUsersForRole(role, allUsers) })),
    [roles, allUsers],
  );

  const filteredByAdv = useMemo(() => {
    return rolesWithUsers.filter((r) => {
      if (accessFilter !== "all" && r.content_type_access !== accessFilter) return false;
      if (systemFilter === "system" && !r.is_system) return false;
      if (systemFilter === "custom" && r.is_system) return false;
      const n = roleUsers(r).length;
      if (usersFilter === "assigned" && n === 0) return false;
      if (usersFilter === "empty" && n > 0) return false;
      return true;
    });
  }, [rolesWithUsers, accessFilter, systemFilter, usersFilter]);

  const table = useReferenceTable({
    rows: filteredByAdv,
    searchKeys: [
      "name",
      "slug",
      "description",
      (r) => contentAccessLabel(r.content_type_access),
      (r) => (r.is_system ? "system" : "custom"),
      (r) => roleUsers(r).map((u) => `${u.name ?? ""} ${u.email}`).join(" "),
    ],
    defaultSortKey: "name",
    sortAccessors: {
      name: (r) => r.name,
      slug: (r) => r.slug,
      description: (r) => r.description,
      users: (r) => roleUsers(r).length,
      content_type_access: (r) => contentAccessLabel(r.content_type_access),
      is_system: (r) => (r.is_system ? 1 : 0),
      created_at: (r) => r.created_at,
    },
  });

  const advActive = accessFilter !== "all" || systemFilter !== "all" || usersFilter !== "all";

  useEffect(() => {
    setPage(1);
  }, [table.search, table.sortKey, table.sortDir, accessFilter, systemFilter, usersFilter, pageSize]);

  const totalItems = table.rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const pageSafe = Math.min(page, totalPages);
  const paged = table.rows.slice((pageSafe - 1) * pageSize, pageSafe * pageSize);

  const emptyMsg = referenceEmptyLabel(
    isLoading, table.total, table.matched,
    "No roles yet.", "roles",
  );

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setDescription(editing?.description ?? "");
      setError(null);
    }
  }, [open, editing]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["roles"] });

  const save = useMutation({
    mutationFn: () =>
      editing
        ? apiPut(`/api/admin/roles/${editing.id}`, { name, description: description || null })
        : apiPost("/api/admin/roles", { name, description: description || null }),
    onSuccess: () => { invalidate(); setOpen(false); },
    onError: (e: Error) => setError(friendlyRoleError(e.message)),
  });

  const del = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/roles/${id}`),
    onSuccess: () => {
      invalidate();
      setDeleteError(null);
    },
    onError: (e: Error) => {
      const msg = friendlyRoleError(e.message);
      setDeleteError(msg);
      toast({ title: "Cannot delete role", description: msg, variant: "destructive" });
    },
  });

  function clearAdvanced() {
    setAccessFilter("all");
    setSystemFilter("all");
    setUsersFilter("all");
  }

  const colCount = 8;

  return (
    <div className="p-4 sm:p-6 lg:p-8 min-w-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-6">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-foreground">Roles</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Roles control who can do what across stages and transitions.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5 self-start sm:self-auto">
          <Plus className="h-4 w-4" /> New Role
        </Button>
      </div>

      {deleteError && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="roles-delete-error">
          <p className="flex-1 min-w-0">{deleteError}</p>
          <button type="button" className="shrink-0 hover:text-foreground" onClick={() => setDeleteError(null)} aria-label="Dismiss">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <ReferenceSearch
          value={table.search}
          onChange={table.setSearch}
          placeholder="Search name, slug, description, users…"
          className="max-w-md"
        />
        <Button
          type="button"
          size="sm"
          variant={advOpen || advActive ? "secondary" : "outline"}
          className="gap-1.5 self-start"
          onClick={() => setAdvOpen((v) => !v)}
          data-testid="btn-advanced-search"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          Advanced
          {advActive && <Badge variant="default" className="h-4 px-1.5 text-[10px]">on</Badge>}
        </Button>
        {advActive && (
          <Button type="button" size="sm" variant="ghost" className="self-start text-xs" onClick={clearAdvanced}>
            Clear filters
          </Button>
        )}
      </div>

      <Collapsible open={advOpen} onOpenChange={setAdvOpen}>
        <CollapsibleContent>
          <div className="mb-3 grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-md border border-border bg-card p-3" data-testid="roles-advanced-filters">
            <div>
              <label htmlFor="filter-content-access" className="text-xs font-medium text-muted-foreground">Content access</label>
              <Select value={accessFilter} onValueChange={(v) => setAccessFilter(v as typeof accessFilter)}>
                <SelectTrigger id="filter-content-access" className="mt-1 h-8 text-sm" data-testid="filter-content-access">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  {CONTENT_ACCESS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <label htmlFor="filter-system" className="text-xs font-medium text-muted-foreground">Type</label>
              <Select value={systemFilter} onValueChange={(v) => setSystemFilter(v as typeof systemFilter)}>
                <SelectTrigger id="filter-system" className="mt-1 h-8 text-sm" data-testid="filter-system">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="system">System</SelectItem>
                  <SelectItem value="custom">Custom</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <label htmlFor="filter-users" className="text-xs font-medium text-muted-foreground">Users</label>
              <Select value={usersFilter} onValueChange={(v) => setUsersFilter(v as typeof usersFilter)}>
                <SelectTrigger id="filter-users" className="mt-1 h-8 text-sm" data-testid="filter-users">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="assigned">With users</SelectItem>
                  <SelectItem value="empty">No users</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      <div className="rounded-md border border-border bg-card overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Slug" columnKey="slug" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Description" columnKey="description" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Users" columnKey="users" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="min-w-[10rem]" />
              <SortableHead label="Content access" columnKey="content_type_access" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-52" />
              <SortableHead label="System" columnKey="is_system" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-24" />
              <SortableHead label="Created" columnKey="created_at" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {emptyMsg ? (
              <TableRow><TableCell colSpan={colCount} className="text-center py-8 text-muted-foreground text-sm">{emptyMsg}</TableCell></TableRow>
            ) : paged.map((r) => (
              <TableRow key={r.id} data-testid={`role-row-${r.slug}`}>
                <TableCell className="font-medium">
                  <span className="inline-flex items-center gap-2">
                    <Shield className="h-3.5 w-3.5 text-muted-foreground shrink-0" /> {r.name}
                  </span>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground font-mono">{r.slug}</TableCell>
                <TableCell className="text-sm text-muted-foreground max-w-[16rem] truncate">{r.description || "-"}</TableCell>
                <TableCell>
                  <UsersCell
                    role={r}
                    assigned={roleUsers(r)}
                    available={unassignedUsersForRole(r.id, allUsers ?? [])}
                    usersLoading={usersQ.isLoading}
                  />
                </TableCell>
                <TableCell><ContentAccessCell role={r} /></TableCell>
                <TableCell>{r.is_system ? <Badge variant="secondary">system</Badge> : <span className="text-xs text-muted-foreground">{"-"}</span>}</TableCell>
                <TableCell className="text-sm text-muted-foreground whitespace-nowrap">{fmtDate(r.created_at)}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7"
                      onClick={() => { setEditing(r); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {r.is_system ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span
                            tabIndex={0}
                            aria-disabled="true"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive opacity-30 cursor-not-allowed"
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>Cannot delete system role</TooltipContent>
                      </Tooltip>
                    ) : (
                      <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                        onClick={async () => {
                          if (await confirm({
                            title: `Delete role "${r.name}"?`,
                            description: "This cannot be undone. Roles that are still used by workflow stages, transitions, or assigned users cannot be deleted until those links are removed.",
                            confirmLabel: "Delete",
                          })) del.mutate(r.id);
                        }}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <PaginationBar
          page={pageSafe}
          totalPages={totalPages}
          pageSize={pageSize}
          totalItems={totalItems}
          onPage={setPage}
          onPageSize={setPageSize}
          noun="role"
          testIdPrefix="roles"
        />
      </div>

      {roles.length > 0 && <FeaturePermissionsSection roles={roles} />}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Role" : "New Role"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Country SPOC" className="mt-1" />
            </div>
            <div>
              <label className="text-xs font-medium">Description</label>
              <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} className="mt-1" />
            </div>
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => save.mutate()} disabled={!name.trim() || save.isPending}>
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
