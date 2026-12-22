import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";

// Reviewer team administration (migration 051). Membership decides who shows
// up in the Team Queue and who a manager may hand work to.

interface Team {
  id: number;
  name: string;
  manager_user_id: number;
  manager_name: string | null;
  description: string | null;
  is_active: boolean;
  member_count: number;
}

interface TenantUser {
  id: number;
  name: string | null;
  email: string;
  status?: string;
}

interface Member {
  user_id: number;
  name: string;
  email: string;
  joined_at: string;
}

export default function ReviewerTeams() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState<Team | null>(null);

  const teamsQ = useQuery({
    queryKey: ["admin-teams"],
    queryFn: () => apiFetch<Team[]>("/api/admin/teams"),
  });
  const usersQ = useQuery({
    queryKey: ["admin-teams", "users"],
    queryFn: () => apiFetch<TenantUser[] | { users: TenantUser[] }>("/api/users"),
  });
  const users: TenantUser[] = Array.isArray(usersQ.data)
    ? usersQ.data
    : usersQ.data?.users ?? [];

  async function toggleActive(team: Team) {
    try {
      await apiFetch(`/api/admin/teams/${team.id}`, {
        method: "PATCH",
        body: JSON.stringify({ is_active: !team.is_active }),
      });
      qc.invalidateQueries({ queryKey: ["admin-teams"] });
    } catch (e) {
      toast({ title: "Could not update team", description: (e as Error).message, variant: "destructive" });
    }
  }

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-semibold">Reviewer Teams</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Group reviewers under a manager so that manager can see their workload and
            redistribute stuck tasks.
          </p>
        </div>
        <Button onClick={() => setCreating(true)} data-testid="button-new-team">
          <Plus className="h-3.5 w-3.5 mr-1.5" /> New Team
        </Button>
      </div>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Team</TableHead>
                <TableHead>Manager</TableHead>
                <TableHead className="text-right">Members</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {teamsQ.isLoading && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!teamsQ.isLoading && (teamsQ.data?.length ?? 0) === 0 && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  <Users className="inline h-3.5 w-3.5 mr-1.5" />No reviewer teams yet.
                </TableCell></TableRow>
              )}
              {teamsQ.data?.map((t) => (
                <TableRow key={t.id} data-testid={`row-team-${t.id}`}>
                  <TableCell>
                    <div className="font-medium text-sm">{t.name}</div>
                    {t.description && <div className="text-xs text-muted-foreground">{t.description}</div>}
                  </TableCell>
                  <TableCell className="text-sm">{t.manager_name ?? "—"}</TableCell>
                  <TableCell className="text-right text-sm">{t.member_count}</TableCell>
                  <TableCell className="text-xs">{t.is_active ? "Active" : "Inactive"}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button variant="ghost" size="sm" onClick={() => setManaging(t)}>Members</Button>
                    <Button variant="ghost" size="sm" onClick={() => toggleActive(t)}>
                      {t.is_active ? "Deactivate" : "Activate"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      {creating && (
        <CreateTeamDialog
          users={users}
          onClose={() => setCreating(false)}
          onDone={() => { setCreating(false); qc.invalidateQueries({ queryKey: ["admin-teams"] }); }}
        />
      )}
      {managing && (
        <MembersDialog
          team={managing}
          users={users}
          onClose={() => { setManaging(null); qc.invalidateQueries({ queryKey: ["admin-teams"] }); }}
        />
      )}
    </div>
  );
}

function CreateTeamDialog({
  users, onClose, onDone,
}: {
  users: TenantUser[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState("");
  const [managerId, setManagerId] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch("/api/admin/teams", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          manager_user_id: Number(managerId),
          description: description.trim() || null,
        }),
      });
      onDone();
    } catch (e) {
      const err = e as Error & { payload?: { message?: string } };
      setError(err.payload?.message ?? err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose(); }}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>New reviewer team</DialogTitle>
          <DialogDescription>The manager sees this team&rsquo;s workload in Team Queue.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="team-name">Team name</Label>
            <Input id="team-name" data-testid="input-team-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="team-manager">Manager</Label>
            <Select value={managerId} onValueChange={setManagerId}>
              <SelectTrigger id="team-manager" data-testid="select-team-manager">
                <SelectValue placeholder="Select a manager" />
              </SelectTrigger>
              <SelectContent>
                {users.map((u) => (
                  <SelectItem key={u.id} value={String(u.id)}>{u.name ?? u.email}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="team-description">Description (optional)</Label>
            <Textarea id="team-description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          {error && <Alert variant="destructive"><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={submit} disabled={!name.trim() || !managerId || submitting} data-testid="button-create-team">
            {submitting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
            Create Team
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MembersDialog({
  team, users, onClose,
}: {
  team: Team;
  users: TenantUser[];
  onClose: () => void;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [addUserId, setAddUserId] = useState("");

  const membersQ = useQuery({
    queryKey: ["admin-teams", team.id, "members"],
    queryFn: () => apiFetch<Member[]>(`/api/admin/teams/${team.id}/members`),
  });

  async function add() {
    try {
      await apiFetch(`/api/admin/teams/${team.id}/members`, {
        method: "POST",
        body: JSON.stringify({ user_id: Number(addUserId) }),
      });
      setAddUserId("");
      qc.invalidateQueries({ queryKey: ["admin-teams", team.id, "members"] });
    } catch (e) {
      toast({ title: "Could not add member", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function remove(userId: number) {
    try {
      await apiFetch(`/api/admin/teams/${team.id}/members/${userId}`, { method: "DELETE" });
      qc.invalidateQueries({ queryKey: ["admin-teams", team.id, "members"] });
    } catch (e) {
      toast({ title: "Could not remove member", description: (e as Error).message, variant: "destructive" });
    }
  }

  const memberIds = new Set((membersQ.data ?? []).map((m) => m.user_id));
  const addable = users.filter((u) => !memberIds.has(u.id));

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{team.name} — members</DialogTitle>
          <DialogDescription>
            Members appear in this team&rsquo;s queue and can receive reassigned tasks.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="add-member">Add member</Label>
              <Select value={addUserId} onValueChange={setAddUserId}>
                <SelectTrigger id="add-member" data-testid="select-add-member">
                  <SelectValue placeholder="Select a user" />
                </SelectTrigger>
                <SelectContent>
                  {addable.map((u) => (
                    <SelectItem key={u.id} value={String(u.id)}>{u.name ?? u.email}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={add} disabled={!addUserId} data-testid="button-add-member">Add</Button>
          </div>

          <ul className="space-y-1.5">
            {membersQ.data?.length === 0 && (
              <li className="text-xs text-muted-foreground">No members yet.</li>
            )}
            {membersQ.data?.map((m) => (
              <li key={m.user_id} className="flex items-center justify-between gap-2 text-sm border rounded-md px-3 py-1.5">
                <span>
                  {m.name}
                  <span className="text-xs text-muted-foreground ml-1.5">{m.email}</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => remove(m.user_id)}
                  data-testid={`button-remove-member-${m.user_id}`}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
