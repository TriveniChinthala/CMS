import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Users, Plus, Trash2, UserPlus } from "lucide-react";

interface DistributionList {
  id: number;
  name: string;
  description: string | null;
  list_type: string;
  is_active: boolean;
  member_count: number;
}

interface ListMember {
  id: number;
  member_type: string;
  member_id: number | null;
  member_name: string | null;
  member_email: string | null;
  country_code: string | null;
}

interface AddMembersResult {
  added: ListMember[];
  duplicates: number;
  invalid: Array<{ index: number; reason: string }>;
}

interface RoleOption { id: number; name: string }
interface UserOption { id: number; name: string | null; email: string }
interface CountryOption { country_code: string; country_name: string | null }

const MEMBER_TYPE_LABELS: Record<string, string> = {
  user: "User",
  role: "Role",
  country: "Country",
  external: "External contact",
};

export default function DistributionListsPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");

  // Add-member form
  const [memberType, setMemberType] = useState<string>("user");
  const [memberRef, setMemberRef] = useState<string>("");
  const [externalName, setExternalName] = useState("");
  const [externalEmail, setExternalEmail] = useState("");

  const listsQ = useQuery({
    queryKey: ["distribution-lists"],
    queryFn: () => apiFetch<{ lists: DistributionList[] }>("/api/distribution-lists"),
  });

  const membersQ = useQuery({
    queryKey: ["distribution-lists", selectedId, "members"],
    queryFn: () => apiFetch<{ members: ListMember[] }>(`/api/distribution-lists/${selectedId}/members`),
    enabled: selectedId !== null,
  });

  /**
   * What the list actually expands to right now. Shown alongside the raw member
   * count because the two differ whenever a role is a member — "3 members" and
   * "14 recipients" are both true and an author picking a list needs the second
   * number, not the first.
   */
  const resolvedQ = useQuery({
    queryKey: ["distribution-lists", selectedId, "resolved"],
    queryFn: () => apiFetch<{ count: number }>(`/api/distribution-lists/${selectedId}/resolved`),
    enabled: selectedId !== null,
  });

  // These three endpoints each return a BARE ARRAY (/api/admin/roles,
  // /api/admin/reference/countries) or either shape depending on the caller
  // (/api/users — see ReviewerTeams.tsx, which handles both). Normalised here
  // so the render code below does not have to.
  const rolesQ = useQuery({
    queryKey: ["admin", "roles"],
    queryFn: () => apiFetch<RoleOption[]>("/api/admin/roles"),
  });
  const usersQ = useQuery({
    queryKey: ["admin", "users", "for-lists"],
    queryFn: () => apiFetch<UserOption[] | { users: UserOption[] }>("/api/users"),
  });
  const countriesQ = useQuery({
    queryKey: ["admin", "reference", "countries"],
    queryFn: () => apiFetch<CountryOption[]>("/api/admin/reference/countries"),
  });

  const roleOptions: RoleOption[] = rolesQ.data ?? [];
  const userOptions: UserOption[] = Array.isArray(usersQ.data)
    ? usersQ.data
    : usersQ.data?.users ?? [];
  const countryOptions: CountryOption[] = countriesQ.data ?? [];

  function refreshLists() {
    void qc.invalidateQueries({ queryKey: ["distribution-lists"] });
  }

  const create = useMutation({
    mutationFn: () => apiPost<DistributionList>("/api/distribution-lists", {
      name: newName, description: newDescription,
    }),
    onSuccess: (list) => {
      refreshLists();
      setCreating(false);
      setNewName(""); setNewDescription("");
      setSelectedId(list.id);
    },
    onError: (e: Error) => toast({ title: "Could not create list", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/distribution-lists/${id}`),
    onSuccess: (_d, id) => { refreshLists(); if (selectedId === id) setSelectedId(null); },
    onError: (e: Error) => toast({ title: "Could not delete list", description: e.message, variant: "destructive" }),
  });

  const toggleActive = useMutation({
    mutationFn: (vars: { id: number; is_active: boolean }) =>
      apiPatch(`/api/distribution-lists/${vars.id}`, { is_active: vars.is_active }),
    onSuccess: refreshLists,
  });

  const addMember = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { member_type: memberType };
      if (memberType === "user" || memberType === "role") body.member_id = Number(memberRef);
      if (memberType === "country") body.country_code = memberRef;
      if (memberType === "external") {
        body.member_email = externalEmail;
        body.member_name = externalName;
      }
      return apiPost<AddMembersResult>(`/api/distribution-lists/${selectedId}/members`, body);
    },
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["distribution-lists", selectedId] });
      refreshLists();
      setMemberRef(""); setExternalEmail(""); setExternalName("");
      // The server reports per-member outcomes rather than failing; surface the
      // ones that did not land instead of silently showing a shorter list.
      if (result.added.length === 0) {
        toast({
          title: "Nothing added",
          description: result.duplicates > 0
            ? "That member is already on the list."
            : `Rejected: ${result.invalid.map((i) => i.reason).join(", ")}`,
          variant: "destructive",
        });
      }
    },
    onError: (e: Error) => toast({ title: "Could not add member", description: e.message, variant: "destructive" }),
  });

  const removeMember = useMutation({
    mutationFn: (memberId: number) =>
      apiDelete(`/api/distribution-lists/${selectedId}/members/${memberId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["distribution-lists", selectedId] });
      refreshLists();
    },
  });

  const lists = listsQ.data?.lists ?? [];
  const selected = lists.find((l) => l.id === selectedId) ?? null;
  const members = membersQ.data?.members ?? [];

  const canAdd =
    memberType === "external" ? externalEmail.trim().length > 0 : memberRef.trim().length > 0;

  return (
    <div className="p-8 space-y-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Users className="h-5 w-5" /> Distribution Lists
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Reusable audiences for publishing. A list can name people directly or name a{" "}
            <strong>role</strong> — a role expands to its holders at the moment you publish, so a
            list stays correct as the team changes.
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4 mr-1.5" /> New list
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <Card className="divide-y">
          {listsQ.isLoading && <div className="p-4 text-sm text-muted-foreground">Loading…</div>}
          {!listsQ.isLoading && lists.length === 0 && (
            <div className="p-4 text-sm text-muted-foreground">
              No distribution lists yet.
            </div>
          )}
          {lists.map((l) => (
            <button
              key={l.id}
              type="button"
              onClick={() => setSelectedId(l.id)}
              className={`w-full text-left p-3 hover:bg-muted/50 transition-colors ${
                l.id === selectedId ? "bg-muted" : ""
              }`}
              data-testid={`dist-list-${l.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-sm truncate">{l.name}</span>
                <Badge variant="secondary" className="text-[10px] flex-shrink-0">
                  {l.member_count}
                </Badge>
              </div>
              {l.description && (
                <p className="text-xs text-muted-foreground mt-0.5 truncate">{l.description}</p>
              )}
              {!l.is_active && (
                <Badge variant="outline" className="text-[10px] mt-1">inactive</Badge>
              )}
            </button>
          ))}
        </Card>

        <Card className="p-4">
          {!selected && (
            <p className="text-sm text-muted-foreground">
              Select a list to manage its members.
            </p>
          )}

          {selected && (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="font-semibold">{selected.name}</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {members.length} member{members.length === 1 ? "" : "s"}
                    {resolvedQ.data && (
                      <> · resolves to <strong>{resolvedQ.data.count}</strong> recipient
                        {resolvedQ.data.count === 1 ? "" : "s"}</>
                    )}
                  </p>
                </div>
                <div className="flex gap-2 flex-shrink-0">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => toggleActive.mutate({ id: selected.id, is_active: !selected.is_active })}
                  >
                    {selected.is_active ? "Deactivate" : "Activate"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-destructive"
                    onClick={() => remove.mutate(selected.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>

              <div className="rounded-md border p-3 space-y-3">
                <div className="text-xs font-medium flex items-center gap-1.5">
                  <UserPlus className="h-3.5 w-3.5" /> Add member
                </div>
                <div className="grid gap-2 sm:grid-cols-[150px_1fr_auto]">
                  <Select value={memberType} onValueChange={(v) => { setMemberType(v); setMemberRef(""); }}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {Object.entries(MEMBER_TYPE_LABELS).map(([v, label]) => (
                        <SelectItem key={v} value={v}>{label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {memberType === "user" && (
                    <Select value={memberRef} onValueChange={setMemberRef}>
                      <SelectTrigger><SelectValue placeholder="Select a user" /></SelectTrigger>
                      <SelectContent>
                        {userOptions.map((u) => (
                          <SelectItem key={u.id} value={String(u.id)}>
                            {u.name ?? u.email}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}

                  {memberType === "role" && (
                    <Select value={memberRef} onValueChange={setMemberRef}>
                      <SelectTrigger><SelectValue placeholder="Select a role" /></SelectTrigger>
                      <SelectContent>
                        {roleOptions.map((r) => (
                          <SelectItem key={r.id} value={String(r.id)}>{r.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}

                  {memberType === "country" && (
                    <Select value={memberRef} onValueChange={setMemberRef}>
                      <SelectTrigger><SelectValue placeholder="Select a country" /></SelectTrigger>
                      <SelectContent>
                        {countryOptions.map((c) => (
                          <SelectItem key={c.country_code} value={c.country_code}>
                            {c.country_name ?? c.country_code}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}

                  {memberType === "external" && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Input
                        placeholder="Name"
                        value={externalName}
                        onChange={(e) => setExternalName(e.target.value)}
                      />
                      <Input
                        placeholder="email@example.com"
                        value={externalEmail}
                        onChange={(e) => setExternalEmail(e.target.value)}
                      />
                    </div>
                  )}

                  <Button
                    size="sm"
                    disabled={!canAdd || addMember.isPending}
                    onClick={() => addMember.mutate()}
                  >
                    Add
                  </Button>
                </div>
                {memberType === "country" && (
                  <p className="text-xs text-muted-foreground">
                    A country member records the publication as reaching that market. It does not
                    expand to named people — this system scopes users by division and brand, not by
                    geography.
                  </p>
                )}
              </div>

              <div className="rounded-md border divide-y">
                {membersQ.isLoading && (
                  <div className="p-3 text-sm text-muted-foreground">Loading members…</div>
                )}
                {!membersQ.isLoading && members.length === 0 && (
                  <div className="p-3 text-sm text-muted-foreground">No members yet.</div>
                )}
                {members.map((m) => (
                  <div key={m.id} className="p-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2">
                      <Badge variant="outline" className="text-[10px] flex-shrink-0">
                        {MEMBER_TYPE_LABELS[m.member_type] ?? m.member_type}
                      </Badge>
                      <span className="text-sm truncate">
                        {m.member_name ?? m.member_email ?? m.country_code ?? `#${m.member_id}`}
                      </span>
                      {m.member_email && m.member_name && (
                        <span className="text-xs text-muted-foreground truncate">{m.member_email}</span>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive flex-shrink-0"
                      onClick={() => removeMember.mutate(m.id)}
                      aria-label="Remove member"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New distribution list</DialogTitle>
            <DialogDescription>
              A named audience you can publish to from any channel.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="list-name">Name</Label>
              <Input id="list-name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="list-description">Description</Label>
              <Textarea
                id="list-description"
                rows={3}
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreating(false)}>Cancel</Button>
            <Button
              onClick={() => create.mutate()}
              disabled={newName.trim().length === 0 || create.isPending}
            >
              {create.isPending ? "Creating…" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
