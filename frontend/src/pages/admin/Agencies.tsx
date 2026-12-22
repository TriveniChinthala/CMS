import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPatch, apiDelete } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useConfirm } from "@/hooks/use-confirm";
import { cn } from "@/lib/utils";
import { Building, Plus, UserPlus, Trash2, X, ChevronRight, ChevronDown } from "lucide-react";

/**
 * Innovation Feature 7 — tenant-admin management of external agencies.
 *
 * Creating an agency user provisions a real login that holds ONLY the
 * `agency_external` role. That role is deliberately granted no stage
 * ownership and no stage permissions anywhere, which is what makes an agency
 * account incapable of acting on the internal workflow.
 */

interface Agency {
  id: number; name: string; agency_code: string;
  primary_contact_name: string | null; primary_contact_email: string | null;
  is_active: boolean; brands_authorized: number[] | string;
  created_at: string; user_count: number; assignment_count: number;
}
interface AgencyUser {
  agency_user_id: number; user_id: number; email: string; name: string | null;
  status: string; agency_role: string; created_at: string;
}
interface Brand { id: number; name: string }

const EMPTY_FORM = {
  name: "", agency_code: "", primary_contact_name: "", primary_contact_email: "",
  brands_authorized: [] as number[],
};

export default function AgenciesPage() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [expanded, setExpanded] = useState<number | null>(null);

  const agenciesQ = useQuery({
    queryKey: ["admin", "agencies"],
    queryFn: () => apiFetch<{ agencies: Agency[] }>("/api/admin/agencies"),
  });
  const brandsQ = useQuery({
    queryKey: ["admin", "reference", "brands"],
    queryFn: () => apiFetch<Brand[] | { brands: Brand[] }>("/api/admin/reference/brands"),
  });
  const brands: Brand[] = Array.isArray(brandsQ.data)
    ? brandsQ.data : (brandsQ.data?.brands ?? []);

  const createMut = useMutation({
    mutationFn: () => apiPost("/api/admin/agencies", form),
    onSuccess: () => {
      setCreating(false); setForm(EMPTY_FORM);
      void qc.invalidateQueries({ queryKey: ["admin", "agencies"] });
    },
  });
  const toggleMut = useMutation({
    mutationFn: (args: { id: number; isActive: boolean }) =>
      apiPatch(`/api/admin/agencies/${args.id}`, { is_active: args.isActive }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["admin", "agencies"] }),
  });
  const brandsMut = useMutation({
    mutationFn: (args: { id: number; brands: number[] }) =>
      apiPatch(`/api/admin/agencies/${args.id}`, { brands_authorized: args.brands }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["admin", "agencies"] }),
  });

  const agencies = agenciesQ.data?.agencies ?? [];

  function authorizedIds(a: Agency): number[] {
    if (Array.isArray(a.brands_authorized)) return a.brands_authorized;
    try { const p = JSON.parse(String(a.brands_authorized)); return Array.isArray(p) ? p : []; }
    catch { return []; }
  }

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      {dialog}
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Building className="h-5 w-5" /> Agencies
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          External creative agencies and their logins. An agency account can only reach the agency
          portal and only the documents explicitly assigned to that agency — it has no access to
          the internal application, the claims library, or any other agency's work.
        </p>
      </div>

      <Card className="p-4 flex items-center justify-between gap-4">
        <span className="text-sm text-muted-foreground">
          {agencies.length} {agencies.length === 1 ? "agency" : "agencies"}
        </span>
        <Button onClick={() => setCreating(true)}><Plus className="h-4 w-4 mr-1" /> Add agency</Button>
      </Card>

      {creating && (
        <Card className="p-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Name</Label>
              <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </div>
            <div>
              <Label>Agency code</Label>
              <Input
                value={form.agency_code} maxLength={32}
                onChange={(e) => setForm((f) => ({ ...f, agency_code: e.target.value.toUpperCase() }))}
                placeholder="e.g. WBH"
              />
            </div>
            <div>
              <Label>Primary contact</Label>
              <Input value={form.primary_contact_name}
                onChange={(e) => setForm((f) => ({ ...f, primary_contact_name: e.target.value }))} />
            </div>
            <div>
              <Label>Contact email</Label>
              <Input value={form.primary_contact_email}
                onChange={(e) => setForm((f) => ({ ...f, primary_contact_email: e.target.value }))} />
            </div>
          </div>
          <div>
            <Label>Authorised brands</Label>
            <p className="text-xs text-muted-foreground mb-1">
              Leave empty for no brand restriction. When set, a document outside these brands cannot
              be assigned to this agency at all.
            </p>
            <BrandPicker
              brands={brands}
              selected={form.brands_authorized}
              onChange={(ids) => setForm((f) => ({ ...f, brands_authorized: ids }))}
            />
          </div>
          <div className="flex gap-2">
            <Button onClick={() => createMut.mutate()} disabled={createMut.isPending}>Save</Button>
            <Button variant="outline" onClick={() => { setCreating(false); setForm(EMPTY_FORM); }}>Cancel</Button>
          </div>
          {createMut.isError && <p className="text-sm text-destructive">{(createMut.error as Error).message}</p>}
        </Card>
      )}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Agency</TableHead>
              <TableHead>Contact</TableHead>
              <TableHead className="text-right">Users</TableHead>
              <TableHead className="text-right">Assignments</TableHead>
              <TableHead>Brands</TableHead>
              <TableHead>Active</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agencies.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-8">
                  No agencies configured.
                </TableCell>
              </TableRow>
            )}
            {agencies.map((a) => {
              const ids = authorizedIds(a);
              const isOpen = expanded === a.id;
              return (
                <>
                  <TableRow key={a.id}>
                    <TableCell>
                      <Button size="icon" variant="ghost" className="h-6 w-6"
                        onClick={() => setExpanded(isOpen ? null : a.id)}>
                        {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </Button>
                    </TableCell>
                    <TableCell>
                      <div className="font-medium">{a.name}</div>
                      <div className="font-mono text-[10px] text-muted-foreground">{a.agency_code}</div>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {a.primary_contact_name ?? "—"}
                      {a.primary_contact_email && <div>{a.primary_contact_email}</div>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{a.user_count}</TableCell>
                    <TableCell className="text-right tabular-nums">{a.assignment_count}</TableCell>
                    <TableCell className="text-xs">
                      {ids.length === 0
                        ? <span className="text-muted-foreground">All</span>
                        : <Badge variant="outline" className="text-[10px]">{ids.length} restricted</Badge>}
                    </TableCell>
                    <TableCell>
                      <Switch
                        checked={a.is_active}
                        onCheckedChange={(v) => toggleMut.mutate({ id: a.id, isActive: v })}
                        aria-label={`Activate ${a.name}`}
                      />
                    </TableCell>
                  </TableRow>
                  {isOpen && (
                    <TableRow key={`${a.id}-detail`}>
                      <TableCell colSpan={7} className="bg-muted/30">
                        <div className="space-y-4 py-2">
                          <div>
                            <div className="text-xs font-medium mb-1">Authorised brands</div>
                            <BrandPicker
                              brands={brands}
                              selected={ids}
                              onChange={(next) => brandsMut.mutate({ id: a.id, brands: next })}
                            />
                          </div>
                          <AgencyUsers agencyId={a.id} confirm={confirm} />
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </>
              );
            })}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

function BrandPicker({
  brands, selected, onChange,
}: {
  brands: Brand[]; selected: number[]; onChange: (ids: number[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {brands.length === 0 && <span className="text-xs text-muted-foreground">No brands configured.</span>}
      {activeOnly(brands, selected).map((b) => {
        const on = selected.includes(b.id);
        return (
          <button
            key={b.id}
            type="button"
            className={cn(
              "px-2 py-0.5 rounded border text-xs",
              on ? "bg-primary text-primary-foreground border-primary" : "bg-background text-muted-foreground",
            )}
            onClick={() => onChange(on ? selected.filter((x) => x !== b.id) : [...selected, b.id])}
          >
            {b.name}
          </button>
        );
      })}
    </div>
  );
}

function AgencyUsers({
  agencyId, confirm,
}: {
  agencyId: number;
  confirm: (opts: { title: string; description: string; confirmLabel: string }) => Promise<boolean>;
}) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ email: "", name: "", password: "", agency_role: "contributor" });

  const usersQ = useQuery({
    queryKey: ["admin", "agencies", agencyId, "users"],
    queryFn: () => apiFetch<{ users: AgencyUser[] }>(`/api/admin/agencies/${agencyId}/users`),
  });
  const addMut = useMutation({
    mutationFn: () => apiPost(`/api/admin/agencies/${agencyId}/users`, form),
    onSuccess: () => {
      setAdding(false);
      setForm({ email: "", name: "", password: "", agency_role: "contributor" });
      void qc.invalidateQueries({ queryKey: ["admin", "agencies", agencyId, "users"] });
      void qc.invalidateQueries({ queryKey: ["admin", "agencies"] });
    },
  });
  const removeMut = useMutation({
    mutationFn: (userId: number) => apiDelete(`/api/admin/agencies/${agencyId}/users/${userId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["admin", "agencies", agencyId, "users"] });
      void qc.invalidateQueries({ queryKey: ["admin", "agencies"] });
    },
  });

  const users = usersQ.data?.users ?? [];

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <div className="text-xs font-medium">Agency logins</div>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAdding((v) => !v)}>
          {adding ? <X className="h-3.5 w-3.5 mr-1" /> : <UserPlus className="h-3.5 w-3.5 mr-1" />}
          {adding ? "Cancel" : "Add user"}
        </Button>
      </div>

      {adding && (
        <div className="border rounded p-3 mb-2 space-y-2 bg-background">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs">Email</Label>
              <Input className="h-8 text-xs" value={form.email}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} />
            </div>
            <div>
              <Label className="text-xs">Name</Label>
              <Input className="h-8 text-xs" value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </div>
          </div>
          <div>
            <Label className="text-xs">Initial password</Label>
            <Input className="h-8 text-xs" type="password" value={form.password}
              onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} />
            <p className="text-[11px] text-muted-foreground mt-1">
              At least 12 characters. Stored only as a bcrypt hash and never shown again — hand it
              over out of band and have the agency change it at first sign-in.
            </p>
          </div>
          <Button size="sm" disabled={addMut.isPending} onClick={() => addMut.mutate()}>
            Create login
          </Button>
          {addMut.isError && <p className="text-xs text-destructive">{(addMut.error as Error).message}</p>}
        </div>
      )}

      {users.length === 0 ? (
        <p className="text-xs text-muted-foreground">No logins yet.</p>
      ) : (
        <div className="space-y-1">
          {users.map((u) => (
            <div key={u.agency_user_id} className="flex items-center gap-2 text-xs border rounded p-1.5 bg-background">
              <span className="flex-1">
                <span className="font-medium">{u.name ?? u.email}</span>
                <span className="text-muted-foreground"> · {u.email}</span>
              </span>
              <Badge variant="outline" className="text-[10px]">{u.agency_role}</Badge>
              {u.status !== "active" && <Badge variant="secondary" className="text-[10px]">{u.status}</Badge>}
              <Button
                size="icon" variant="ghost" className="h-6 w-6"
                onClick={() =>
                  confirm({
                    title: "Revoke agency access",
                    description: `${u.email} will lose portal access and their login will be disabled.`,
                    confirmLabel: "Revoke",
                  }).then((ok) => { if (ok) removeMut.mutate(u.user_id); })
                }
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
