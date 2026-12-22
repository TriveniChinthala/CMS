import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Plus, Pencil, KeyRound, UserX, UserCheck, Loader2, Eye, EyeOff,
  RefreshCw, X, Mail, Shield,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
// Users sort on all fields except.
import { SortableHead, useReferenceTable } from "@/components/admin/reference-table";
// Users sort on all fields except.
interface Role { id: number; name: string; slug: string; is_system: number }

interface Brand { id: number; name: string }

function scopeBrandIds(scope: unknown): number[] {
  if (scope && typeof scope === "object" && !Array.isArray(scope)) {
    const ids = (scope as { brand_ids?: unknown }).brand_ids;
    if (Array.isArray(ids)) return ids.filter((x): x is number => typeof x === "number");
  }
  return [];
}

interface UserRoleAssign {
  user_role_id: number;
  id: number;
  name: string;
  slug: string;
  scope_json: unknown;
}

interface UserRow {
  id: number;
  tenant_id: number;
  email: string;
  name: string | null;
  status: "active" | "disabled";
  last_login_at: string | null;
  created_at: string;
  designer_type: "internal" | "external" | null;
  roles: UserRoleAssign[];
  division_ids: number[];
}

interface DivisionOption { id: number; name: string; slug: string }

const PW_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*";

function generateClientPassword(): string {
  const arr = new Uint8Array(12);
  crypto.getRandomValues(arr);
  let out = "";
  for (let i = 0; i < arr.length; i++) out += PW_ALPHABET[arr[i] % PW_ALPHABET.length];
  return out;
}

function fmtRelative(iso: string | null): string {
  if (!iso) return "Never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const diff = Date.now() - t;
  const m = Math.round(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

// Users sort on all fields except.

function timestampSortValue(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

function rolesSortText(user: UserRow): string {
  const roleNames = user.roles.map((r) => r.name).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
  if (user.roles.some((r) => r.slug === "designer") && user.designer_type) {
    roleNames.push(user.designer_type);
  }
  return roleNames.join(" ");
}
// Users add new division column after Roles.
function divisionNamesForUser(user: UserRow, divisionById: Map<number, string>): string[] {
  return user.division_ids.map((id) => divisionById.get(id) ?? `Division #${id}`);
}
// Users add new division column after Roles.
// Users sort on all fields except.

export default function UsersPage() {
  const qc = useQueryClient();
  const { toast } = useToast();

  const [newOpen, setNewOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [resetting, setResetting] = useState<UserRow | null>(null);
  // CMS-106: the tenant admin types the new password directly instead of a
  // random one being generated and shown once.
  const [resetPassword, setResetPassword] = useState("");
  const [showResetPw, setShowResetPw] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState<UserRow | null>(null);
  const [confirmMfaReset, setConfirmMfaReset] = useState<UserRow | null>(null);

  const users = useQuery({
    queryKey: ["admin", "users"],
    queryFn: () => apiFetch<UserRow[]>("/api/admin/users"),
  });
  const roles = useQuery({
    queryKey: ["admin", "roles"],
    queryFn: () => apiFetch<Role[]>("/api/admin/roles"),
  });
  // Users add new division column after Roles.
  const divisions = useQuery({
    queryKey: ["divisions", "active"],
    queryFn: () => apiFetch<DivisionOption[]>("/api/divisions?active=1"),
  });
  const divisionById = useMemo(
    () => new Map((divisions.data ?? []).map((d) => [d.id, d.name])),
    [divisions.data],
  );
  const userRows = useMemo(() => [...(users.data ?? [])], [users.data, divisionById]);
  // Users add new division column after Roles.
  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "users"] });
  
  // Users sort on all fields except.
  const table = useReferenceTable({
    rows: userRows,
    searchKeys: ["email", "name"],
    defaultSortKey: "email",
    sortAccessors: {
      email: (u) => u.email,
      name: (u) => u.name,
      status: (u) => u.status,
      roles: rolesSortText,
      division: (u) => divisionNamesForUser(u, divisionById).join(" "),
      last_login_at: (u) => timestampSortValue(u.last_login_at),
      created_at: (u) => fmtDate(u.created_at),
    },
  });
  // Users sort on all fields except.
  
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: "active" | "disabled" }) =>
      apiPut<UserRow>(`/api/admin/users/${id}`, { status }),
    onSuccess: (_d, vars) => {
      invalidate();
      setConfirmDisable(null);
      toast({ title: vars.status === "active" ? "User enabled" : "User disabled" });
    },
    onError: (e: Error) => toast({
      title: "Failed",
      description: e.message === "tenant_user_limit_reached"
        ? "All licensed seats are in use. Disable another user or ask your platform administrator to raise the limit."
        : e.message,
      variant: "destructive",
    }),
  });

  const handleResetPassword = (resetPassword:string) => {
    setResetPasswordError(null);
    if(!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/.test(resetPassword)){
      setResetPasswordError("Password must be at least 8 characters with uppercase, lowercase, number and special character."); 
      return false;
    };
    return true;
  }

  const resetPw = useMutation({
    mutationFn: ({ id, password }: { id: number; password: string }) =>
      apiPost<{ ok: true }>(`/api/admin/users/${id}/reset-password`, { password }),
    onSuccess: () => {
      toast({ title: "Password reset", description: "The user can sign in with the new password now." });
      setResetting(null);
      setResetPassword("");
    },
    onError: (e: Error) => {
      setResetError(e.message === "password_too_short" ? "Password must be at least 8 characters." : e.message);      
    },
  });

  const resetMfa = useMutation({
    mutationFn: (id: number) => apiPost<{ ok: true }>(`/api/admin/mfa/users/${id}/reset`, {}),
    onSuccess: () => {
      toast({ title: "MFA reset", description: "Enrolled methods and trusted networks were cleared. The user will set up MFA on next sign-in." });
      setConfirmMfaReset(null);
    },
    onError: (e: Error) => toast({ title: "Failed to reset MFA", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Users</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Manage user accounts and role assignments for your tenant
          </p>
        </div>
        <Button size="sm" onClick={() => setNewOpen(true)} className="gap-1.5"
          data-testid="btn-new-user">
          <Plus className="h-4 w-4" /> New User
        </Button>
      </div>

      <div className="mb-4">
        <Input
          placeholder="Search by email or name…"
          value={table.search}
          onChange={(e) => table.setSearch(e.target.value)}
          className="max-w-sm"
          // The reset-password dialog's password field sits on this same page;
          // without this, some browsers pair this as the "username" for that
          // field and autofill a saved account into the search box.
          autoComplete="off"
        />
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Email" columnKey="email" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Name" columnKey="name" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Status" columnKey="status" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-24" />
              <SortableHead label="Roles" columnKey="roles" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} />
              <SortableHead label="Division" columnKey="division" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-48" />
              <SortableHead label="Last Login" columnKey="last_login_at" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-32" />
              <SortableHead label="Created" columnKey="created_at" sortKey={table.sortKey} sortDir={table.sortDir} onSort={table.toggleSort} className="w-28" />
              <TableHead className="w-44 text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.isLoading ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">Loading…</TableCell></TableRow>
            ) : table.rows.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">
                {table.search ? "No matches." : "No users yet."}
              </TableCell></TableRow>
            ) : table.rows.map((u) => {
              const disabled = u.status === "disabled";
              const divisionNames = divisionNamesForUser(u, divisionById);
              return (
                <TableRow key={u.id} className={disabled ? "opacity-60" : ""}
                  data-testid={`user-row-${u.email}`}>
                  <TableCell className="font-medium">
                    <span className="inline-flex items-center gap-2">
                      <Mail className="h-3.5 w-3.5 text-muted-foreground" />
                      {u.email}
                    </span>
                  </TableCell>
                  <TableCell>{u.name || <span className="text-muted-foreground">{"-"}</span>}</TableCell>
                  <TableCell>
                    {disabled
                      ? <Badge variant="secondary" className="bg-amber-100 text-amber-800 border-amber-200">Disabled</Badge>
                      : <Badge variant="secondary" className="bg-green-100 text-green-800 border-green-200">Active</Badge>}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {u.roles.length === 0
                        ? <span className="text-xs text-muted-foreground italic">no roles</span>
                        : u.roles.map((r) => (
                          <Badge key={r.user_role_id} variant="outline" className="text-xs">
                            <Shield className="h-3 w-3 mr-1" />{r.name}
                          </Badge>
                        ))}
                      {u.roles.some((r) => r.slug === "designer") && u.designer_type && (
                        <Badge variant="secondary" className={
                          u.designer_type === "external"
                            ? "text-xs bg-orange-100 text-orange-800 border-orange-200"
                            : "text-xs bg-sky-100 text-sky-800 border-sky-200"
                        } data-testid={`badge-designer-type-${u.email}`}>
                          {u.designer_type === "external" ? "External" : "Internal"}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {divisionNames.length === 0
                        ? <span className="text-xs text-muted-foreground italic">no divisions</span>
                        : divisionNames.map((name) => (
                          <Badge key={name} variant="secondary" className="text-xs">
                            {name}
                          </Badge>
                        ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{fmtRelative(u.last_login_at)}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{fmtDate(u.created_at)}</TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit"
                        onClick={() => setEditing(u)} data-testid={`btn-edit-${u.email}`}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Reset Password"
                        onClick={() => { setResetting(u); setResetPassword(""); setResetError(null); }}
                        data-testid={`btn-reset-${u.email}`}>
                        <KeyRound className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Reset MFA"
                        onClick={() => setConfirmMfaReset(u)}
                        data-testid={`btn-reset-mfa-${u.email}`}>
                        <Shield className="h-3.5 w-3.5" />
                      </Button>
                      {disabled ? (
                        <Button size="icon" variant="ghost" className="h-7 w-7 text-green-700" title="Enable"
                          onClick={() => setStatus.mutate({ id: u.id, status: "active" })}
                          data-testid={`btn-enable-${u.email}`}>
                          <UserCheck className="h-3.5 w-3.5" />
                        </Button>
                      ) : (
                        <Button size="icon" variant="ghost" className="h-7 w-7 text-amber-700" title="Disable"
                          onClick={() => setConfirmDisable(u)}
                          data-testid={`btn-disable-${u.email}`}>
                          <UserX className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* New User */}
      <NewUserDialog
        open={newOpen} onOpenChange={setNewOpen}
        roles={roles.data ?? []}
        onCreated={() => { invalidate(); toast({ title: "User created" }); }}
      />

      {/* Edit User */}
      {editing && (
        <EditUserDialog
          user={editing}
          roles={roles.data ?? []}
          onClose={() => setEditing(null)}
          onChanged={invalidate}
        />
      )}

      {/* Reset password */}
      <Dialog open={!!resetting} onOpenChange={(o) => !o && setResetting(null)}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-reset-password">
          <DialogHeader>
            <DialogTitle>Reset password</DialogTitle>
            <DialogDescription>
              Set a new password for <strong>{resetting?.email}</strong>. This invalidates their current password
              and any active sessions.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label htmlFor="reset-password-input" className="text-xs font-medium">New Password <span className="text-muted-foreground font-normal">(min 8 chars)</span></label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input id="reset-password-input" type={showResetPw ? "text" : "password"} value={resetPassword}
                  onChange={(e) => { setResetPassword(e.target.value); setResetError(null); }}
                  className="pr-9" data-testid="input-reset-password"
                  // "new-password" (not "off", which Chrome ignores for
                  // password fields) stops the browser offering this user's
                  // OLD saved password here -- the admin is choosing a new one.
                  autoComplete="new-password" />
                <button type="button" onClick={() => setShowResetPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground">
                  {showResetPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <Button variant="outline" size="sm" className="gap-1.5"
                onClick={() => { setResetPassword(generateClientPassword()); setShowResetPw(true); setResetError(null); }}>
                <RefreshCw className="h-3.5 w-3.5" /> Generate
              </Button>
            </div>
            {resetError && <p className="text-xs text-destructive" data-testid="text-reset-error">{resetError}</p>}
            {resetPasswordError && <p className="text-xs text-destructive" data-testid="text-reset-error">{resetPasswordError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetting(null)}>Cancel</Button>
            <Button
              onClick={() => resetting && handleResetPassword(resetPassword) && resetPw.mutate({ id: resetting.id, password: resetPassword })}
              disabled={resetPw.isPending || resetPassword.length < 8}
              data-testid="btn-confirm-reset"
            >
              {resetPw.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Reset Password
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm MFA reset */}
      <Dialog open={!!confirmMfaReset} onOpenChange={(o) => !o && setConfirmMfaReset(null)}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-reset-mfa">
          <DialogHeader>
            <DialogTitle>Reset MFA?</DialogTitle>
            <DialogDescription>
              Clear enrolled sign-in methods and trusted networks for{" "}
              <strong>{confirmMfaReset?.email}</strong>. They will set up MFA again on the next
              sign-in from an unknown network.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmMfaReset(null)}>Cancel</Button>
            <Button
              variant="destructive"
              onClick={() => confirmMfaReset && resetMfa.mutate(confirmMfaReset.id)}
              disabled={resetMfa.isPending}
              data-testid="btn-confirm-reset-mfa"
            >
              {resetMfa.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Reset MFA"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm disable */}
      <Dialog open={!!confirmDisable} onOpenChange={(o) => !o && setConfirmDisable(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Disable account?</DialogTitle>
            <DialogDescription>
              Disable account for <strong>{confirmDisable?.email}</strong>? They will not be able to log in until re-enabled.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDisable(null)}>Cancel</Button>
            <Button variant="destructive"
              onClick={() => confirmDisable && setStatus.mutate({ id: confirmDisable.id, status: "disabled" })}
              disabled={setStatus.isPending} data-testid="btn-confirm-disable">
              {setStatus.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Disable"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------- New User Dialog ---------------- */
function NewUserDialog({
  open, onOpenChange, roles, onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  roles: Role[];
  onCreated: () => void;
}) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [pickedRoles, setPickedRoles] = useState<number[]>([]);
  const [pickedDivisions, setPickedDivisions] = useState<number[]>([]);
  const [designerType, setDesignerType] = useState<"internal" | "external">("internal");
  const [emailErr, setEmailErr] = useState<string | null>(null);
  const [passwordErr, setPasswordErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const divisionsQ = useQuery({
    queryKey: ["divisions", "active"],
    queryFn: () => apiFetch<DivisionOption[]>("/api/divisions?active=1"),
    enabled: open,
  });
  const availDivisions = divisionsQ.data ?? [];

  const designerRoleIds = roles.filter((r) => r.slug === "designer").map((r) => r.id);
  const designerPicked = pickedRoles.some((id) => designerRoleIds.includes(id));

  useEffect(() => {
    if (open) {
      setEmail(""); setName(""); setPassword("");
      setShowPw(false); setPickedRoles([]); setPickedDivisions([]);
      setDesignerType("internal");
      setEmailErr(null); setPending(false);
      setPasswordErr(null);
    }
  }, [open]);

  const submit = async () => {
    setEmailErr(null);
    setPasswordErr(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setEmailErr("Enter a valid email"); return;
    }    
    if(!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/.test(password)){
      setPasswordErr("Password must be at least 8 characters with uppercase, lowercase, number and special character."); return;
    };
    if (!name.trim()) return;    
    setPending(true);
    try {
      await apiPost("/api/admin/users", {
        email: email.trim(), name: name.trim(), password,
        initial_role_ids: pickedRoles,
        division_ids: pickedDivisions,
        designer_type: designerPicked ? designerType : null,
      });
      onCreated();
      onOpenChange(false);
    } catch (e) {
      const msg = (e as Error).message;
      if (msg === "email_already_exists") setEmailErr("A user with this email already exists in this tenant.");
      else if (msg === "tenant_user_limit_reached") {
        setEmailErr("This tenant has reached its maximum number of users. Contact your platform administrator to raise the limit.");
      } else setEmailErr(msg);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-lg" data-testid="dialog-new-user">
        <DialogHeader>
          <DialogTitle>New User</DialogTitle>
          <DialogDescription>
            Create an account in your tenant. The user will receive credentials out-of-band.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <div>
            <label className="text-xs font-medium">Email <span className="text-destructive">*</span></label>
            <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="user@hetero.com"
              className="mt-1" data-testid="input-email" />
            {emailErr && <p className="text-xs text-destructive mt-1" data-testid="text-email-error">{emailErr}</p>}
          </div>
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sai Kiran M"
              className="mt-1" data-testid="input-name" />
          </div>
          <div>
            <label className="text-xs font-medium">Password <span className="text-destructive">*</span> <span className="text-muted-foreground font-normal">(min 8 chars)</span></label>
            <div className="flex gap-2 mt-1">
              <div className="relative flex-1">
                <Input type={showPw ? "text" : "password"} value={password}
                  onChange={(e) => setPassword(e.target.value)} className="pr-9"
                  data-testid="input-password" autoComplete="new-password" />
                <button type="button" onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground">
                  {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>                
              </div>
              <Button variant="outline" size="sm" onClick={() => { setPassword(generateClientPassword()); setShowPw(true); }}
                className="gap-1.5">
                <RefreshCw className="h-3.5 w-3.5" /> Generate
              </Button>
            </div>
            {passwordErr && <div className="text-xs text-destructive mt-1" data-testid="text-email-error">{passwordErr}</div>}
          </div>
          <div>
            <label className="text-xs font-medium">Divisions <span className="text-destructive">*</span></label>
            <p className="text-xs text-muted-foreground mb-2">
              Assign at least one division. Pick "Common" for users who work across divisions.
            </p>
            <div className="space-y-1.5 max-h-36 overflow-y-auto rounded-md border border-border p-2">
              {availDivisions.length === 0 && (
                <p className="text-xs text-muted-foreground px-1 py-0.5">
                  {divisionsQ.isLoading ? "Loading divisions…" : "No active divisions found."}
                </p>
              )}
              {availDivisions.map((d) => (
                <label key={d.id} className="flex items-center gap-2 text-sm py-1 px-1 hover:bg-muted/40 rounded cursor-pointer">
                  <Checkbox checked={pickedDivisions.includes(d.id)}
                    onCheckedChange={(checked) => setPickedDivisions((cur) => checked ? [...cur, d.id] : cur.filter((x) => x !== d.id))}
                    data-testid={`checkbox-new-division-${d.id}`} />
                  <span>{d.name}</span>
                </label>
              ))}
            </div>
            {pickedDivisions.length === 0 && (
              <p className="text-xs text-destructive mt-1" data-testid="text-division-required">
                At least one division is required.
              </p>
            )}
          </div>
          <div>
            <label className="text-xs font-medium">Roles</label>
            <p className="text-xs text-muted-foreground mb-2">
              User will be created without permissions if no role assigned. You can add roles later.
            </p>
            <div className="space-y-1.5 max-h-48 overflow-y-auto rounded-md border border-border p-2">
              {roles.map((r) => (
                <label key={r.id} className="flex items-center gap-2 text-sm py-1 px-1 hover:bg-muted/40 rounded cursor-pointer">
                  <Checkbox checked={pickedRoles.includes(r.id)}
                    onCheckedChange={(checked) => setPickedRoles((cur) => checked ? [...cur, r.id] : cur.filter((x) => x !== r.id))}
                    data-testid={`checkbox-role-${r.slug}`} />
                  <Shield className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{r.name}</span>
                  {r.is_system ? <span className="text-xs text-muted-foreground">(system)</span> : null}
                </label>
              ))}
            </div>
            {designerPicked && (
              <div className="mt-3">
                <label className="text-xs font-medium">Designer Type <span className="text-destructive">*</span></label>
                <p className="text-xs text-muted-foreground mb-1.5">
                  Internal designers see My Tasks and their assigned documents with metadata.
                  External designers see My Tasks only, with metadata hidden.
                </p>
                <Select value={designerType} onValueChange={(v) => setDesignerType(v as "internal" | "external")}>
                  <SelectTrigger className="mt-1" data-testid="select-designer-type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="internal">Internal Designer</SelectItem>
                    <SelectItem value="external">External Designer</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        </div>
        <DialogFooter className="shrink-0 border-t border-border pt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={submit}
            disabled={pending || !email.trim() || !name.trim() || password.length < 8 || pickedDivisions.length === 0}
            data-testid="btn-create-user">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create User"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Edit User Dialog ---------------- */
function EditUserDialog({
  user, roles, onClose, onChanged,
}: {
  user: UserRow;
  roles: Role[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [email, setEmail] = useState(user.email);
  const [name, setName] = useState(user.name ?? "");
  const [status, setStatus] = useState<"active" | "disabled">(user.status);
  const [roleErr, setRoleErr] = useState<string | null>(null);
  const [pendingSave, setPendingSave] = useState(false);
  // Radix Select rejects "" as a controlled value — use undefined for "none".
  const [addRoleId, setAddRoleId] = useState<string | undefined>(undefined);
  const [designerType, setDesignerType] = useState<"internal" | "external" | "none">(
    user.designer_type ?? "none",
  );

  const brandsQ = useQuery({
    queryKey: ["admin", "brands"],
    queryFn: () => apiFetch<Brand[]>("/api/admin/reference/brands"),
  });
  const divisionsQ = useQuery({
    queryKey: ["divisions", "active"],
    queryFn: () => apiFetch<DivisionOption[]>("/api/divisions?active=1"),
  });
  const availDivisions = divisionsQ.data ?? [];
  const [pickedDivisions, setPickedDivisions] = useState<number[]>(() => user.division_ids ?? []);

  // Fresh roles for mid-edit add/remove. Avoid initialData — it can keep the
  // dialog stuck on the open-time snapshot after invalidate/refetch.
  const userQ = useQuery({
    queryKey: ["admin", "users", user.id],
    queryFn: () => apiFetch<UserRow>(`/api/admin/users/${user.id}`),
    placeholderData: user,
  });
  const current = userQ.data ?? user;

  const refresh = async () => {
    await qc.refetchQueries({ queryKey: ["admin", "users", user.id] });
    qc.invalidateQueries({ queryKey: ["admin", "users"] });
  };

  const addRole = useMutation({
    mutationFn: (rid: number) => apiPost(`/api/admin/users/${user.id}/roles`, { role_id: rid }),
    onSuccess: async () => {
      setAddRoleId(undefined);
      setRoleErr(null);
      await refresh();
    },
    onError: (e: Error) => setRoleErr(e.message),
  });
  const removeRole = useMutation({
    mutationFn: (rid: number) => apiDelete(`/api/admin/users/${user.id}/roles/${rid}`),
    onSuccess: async () => { setRoleErr(null); await refresh(); },
    onError: (e: Error) => setRoleErr(e.message),
  });

  const save = async () => {
    setPendingSave(true);
    try {
      // Role add is a separate API; if the admin picked a role but didn't click
      // Add, apply it on Save so the selection isn't silently discarded.
      if (addRoleId) {
        const rid = Number(addRoleId);
        if (!Number.isFinite(rid)) throw new Error("invalid_role_id");
        await apiPost(`/api/admin/users/${user.id}/roles`, { role_id: rid });
        setAddRoleId(undefined);
      }
      const body: Record<string, unknown> = {};
      const nextEmail = email.trim().toLowerCase();
      if (nextEmail !== current.email.toLowerCase()) body.email = nextEmail;
      if (name.trim() !== (current.name ?? "")) body.name = name.trim();
      if (status !== current.status) body.status = status;
      // Always send division_ids so the replace-all path runs even if unchanged.
      body.division_ids = pickedDivisions;
      const dt = designerType === "none" ? null : designerType;
      if (dt !== (current.designer_type ?? null)) body.designer_type = dt;
      await apiPut(`/api/admin/users/${user.id}`, body);
      onChanged();
      toast({ title: "User updated" });
      onClose();
    } catch (e) {
      const msg = (e as Error).message;
      const description =
        msg === "email_already_exists" ? "A user with this email already exists in this tenant."
        : msg === "invalid_email" ? "Please enter a valid email address."
        : msg;
      toast({ title: "Save failed", description, variant: "destructive" });
    } finally {
      setPendingSave(false);
    }
  };

  const availableRoles = roles.filter((r) => !current.roles.some((ur) => ur.id === r.id));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-lg" data-testid="dialog-edit-user">
        <DialogHeader>
          <DialogTitle>Edit User</DialogTitle>
          <DialogDescription>
            Update email, name, status, and role assignments.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          <div>
            <label className="text-xs font-medium">Email</label>
            <Input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1"
              data-testid="input-edit-email"
            />
          </div>
          <div>
            <label className="text-xs font-medium">Name<span className="user-vaildation-error">*</span></label>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1"
              data-testid="input-edit-name" />
          </div>
          <div>
            <label className="text-xs font-medium">Status</label>
            <Select value={status} onValueChange={(v) => setStatus(v as "active" | "disabled")}>
              <SelectTrigger className="mt-1" data-testid="select-status"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="disabled">Disabled</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {current.roles.some((r) => r.slug === "designer") && (
            <div>
              <label className="text-xs font-medium">Designer Type</label>
              <Select value={designerType} onValueChange={(v) => setDesignerType(v as "internal" | "external" | "none")}>
                <SelectTrigger className="mt-1" data-testid="select-edit-designer-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not set (treated as external)</SelectItem>
                  <SelectItem value="internal">Internal Designer</SelectItem>
                  <SelectItem value="external">External Designer</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div>
            <label className="text-xs font-medium">Roles</label>
            <p className="text-xs text-muted-foreground mb-1">
              Select a role and click Add, or click Save to apply a pending selection.
            </p>
            <div className="mt-1 space-y-2">
              <div className="space-y-2 min-h-[2rem]">
                {current.roles.length === 0
                  ? <span className="text-xs text-muted-foreground italic">No roles assigned</span>
                  : current.roles.map((r) => (
                    <div key={r.user_role_id} className="rounded-md border border-border p-2">
                      <div className="flex items-center gap-1.5">
                        <Shield className="h-3.5 w-3.5 text-muted-foreground" />
                        <span className="text-xs font-medium">{r.name}</span>
                        <button onClick={() => removeRole.mutate(r.id)}
                          className="ml-auto h-4 w-4 inline-flex items-center justify-center rounded-sm hover:bg-muted"
                          title="Remove role"
                          data-testid={`btn-remove-role-${r.slug}`}>
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                      <RoleScopeEditor
                        userId={user.id}
                        roleId={r.id}
                        roleSlug={r.slug}
                        initialBrandIds={scopeBrandIds(r.scope_json)}
                        brands={brandsQ.data ?? []}
                        onSaved={refresh}
                      />
                    </div>
                  ))}
              </div>
              {availableRoles.length > 0 && (
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <SearchableSelect
                      value={addRoleId ?? ""}
                      onChange={(v) => setAddRoleId(v || undefined)}
                      options={availableRoles.map((r) => ({ value: String(r.id), label: r.name }))}
                      placeholder="+ Add role…"
                      searchPlaceholder="Search role…"
                      emptyLabel="No roles found."
                      testId="select-add-role"
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!addRoleId || addRole.isPending}
                    onClick={() => {
                      if (!addRoleId) return;
                      addRole.mutate(Number(addRoleId));
                    }}
                    data-testid="btn-add-role"
                  >
                    {addRole.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
                  </Button>
                </div>
              )}
              {roleErr && (
                <p className="text-xs text-destructive" data-testid="text-role-error">
                  {roleErr === "Cannot remove last Tenant Admin." ? roleErr : `Failed: ${roleErr}`}
                </p>
              )}
            </div>
          </div>
          {availDivisions.length > 0 && (
            <div>
              <label className="text-xs font-medium">Divisions</label>
              <p className="text-xs text-muted-foreground mb-2">
                Assign one or more organizational divisions to this user.
              </p>
              <div className="space-y-1.5 max-h-36 overflow-y-auto rounded-md border border-border p-2">
                {availDivisions.map((d) => (
                  <label key={d.id} className="flex items-center gap-2 text-sm py-1 px-1 hover:bg-muted/40 rounded cursor-pointer">
                    <Checkbox
                      checked={pickedDivisions.includes(d.id)}
                      onCheckedChange={(checked) =>
                        setPickedDivisions((cur) => checked ? [...cur, d.id] : cur.filter((x) => x !== d.id))
                      }
                    />
                    <span>{d.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
        <DialogFooter className="shrink-0 border-t border-border pt-4">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={pendingSave || !name.trim()}
            data-testid="btn-save-user">
            {pendingSave ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Role Scope Editor (per-brand DAC) ---------------- */
function RoleScopeEditor({
  userId, roleId, roleSlug, initialBrandIds, brands, onSaved,
}: {
  userId: number;
  roleId: number;
  roleSlug: string;
  initialBrandIds: number[];
  brands: Brand[];
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<number[]>(initialBrandIds);

  useEffect(() => { setPicked(initialBrandIds); }, [initialBrandIds.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = useMemo(() => {
    const a = [...picked].sort((x, y) => x - y).join(",");
    const b = [...initialBrandIds].sort((x, y) => x - y).join(",");
    return a !== b;
  }, [picked, initialBrandIds]);

  const save = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/users/${userId}/roles/${roleId}`, {
        method: "PATCH",
        body: JSON.stringify({ scope_json: { brand_ids: picked } }),
      }),
    onSuccess: () => { onSaved(); toast({ title: "Brand access updated" }); },
    onError: (e: Error) => toast({ title: "Update failed", description: e.message, variant: "destructive" }),
  });

  const summary = initialBrandIds.length === 0
    ? "All brands"
    : `${initialBrandIds.length} brand${initialBrandIds.length === 1 ? "" : "s"}`;

  return (
    <div className="mt-1.5 pl-5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
        data-testid={`btn-scope-toggle-${roleSlug}`}
      >
        Brand access: <span className="font-medium text-foreground">{summary}</span>
        <span className="text-muted-foreground">{open ? "▲" : "▼"}</span>
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5">
          <p className="text-[11px] text-muted-foreground">
            Leave all unchecked for unrestricted access to every brand.
          </p>
          <div className="max-h-40 overflow-y-auto rounded-md border border-border p-2 space-y-1">
            {brands.length === 0
              ? <span className="text-[11px] text-muted-foreground italic">No brands defined.</span>
              : activeOnly(brands, picked).map((b) => (
                <label key={b.id} className="flex items-center gap-2 text-xs py-0.5 cursor-pointer">
                  <Checkbox
                    checked={picked.includes(b.id)}
                    onCheckedChange={(c) =>
                      setPicked((cur) => c ? [...cur, b.id] : cur.filter((x) => x !== b.id))}
                    data-testid={`checkbox-brand-${b.id}`}
                  />
                  <span>{b.name}</span>
                </label>
              ))}
          </div>
          <div className="flex gap-2">
            <Button
              size="sm" variant="outline" className="h-7 text-xs"
              disabled={!dirty || save.isPending}
              onClick={() => save.mutate()}
              data-testid={`btn-scope-save-${roleSlug}`}
            >
              {save.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Save brand access"}
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" className="h-7 text-xs"
                onClick={() => setPicked(initialBrandIds)}>
                Reset
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
