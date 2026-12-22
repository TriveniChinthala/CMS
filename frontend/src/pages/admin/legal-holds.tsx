import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Gavel, Plus, Unlock, X } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import {
  HOLD_REMOVAL_CASCADE_NOTE, HoldRemovalPasswordField, HoldRemovalReasonField, holdRemovalReasonValid,
} from "@/components/documents/bulk/LegalHoldStep";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";

interface LegalHold {
  id: number;
  name: string;
  description: string | null;
  reason: string;
  status: string;
  placed_at: string;
  placed_by_name: string | null;
  released_at: string | null;
  release_notes: string | null;
  item_count: number;
}

interface HoldItem {
  id: number;
  item_type: string;
  item_id: number;
  label: string | null;
}

export default function LegalHoldsPage() {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [form, setForm] = useState({ name: "", reason: "", description: "" });
  const [newItem, setNewItem] = useState({ item_type: "asset", item_id: "" });
  const [releaseNotes, setReleaseNotes] = useState("");
  const [releasing, setReleasing] = useState<LegalHold | null>(null);
  // M6: removing an item asks for a reason and the admin's password.
  const [removing, setRemoving] = useState<HoldItem | null>(null);
  const [removeReason, setRemoveReason] = useState("");
  const [removePassword, setRemovePassword] = useState("");
  const [removeError, setRemoveError] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ["legal-holds"],
    queryFn: () => apiFetch<{ holds: LegalHold[] }>("/api/admin/legal-holds"),
  });

  const detail = useQuery({
    queryKey: ["legal-hold", openId],
    queryFn: () => apiFetch<{ hold: LegalHold; items: HoldItem[] }>(`/api/admin/legal-holds/${openId}`),
    enabled: openId != null,
  });

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["legal-holds"] });
    void qc.invalidateQueries({ queryKey: ["legal-hold", openId] });
  }

  const create = useMutation({
    mutationFn: () => apiPost("/api/admin/legal-holds", form),
    onSuccess: () => {
      refresh();
      setCreating(false);
      setForm({ name: "", reason: "", description: "" });
      toast({ title: "Legal hold placed" });
    },
    onError: (e: Error) => toast({ title: "Could not create", description: e.message, variant: "destructive" }),
  });

  // Several ids at once — comma, space or newline separated — sent as one
  // items[] request (the endpoint already accepts a list and cascades each).
  const parsedIds = Array.from(new Set(
    newItem.item_id.split(/[\s,;]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0),
  ));
  const addItem = useMutation({
    mutationFn: () =>
      apiPost<{ added: number; cascade_added: number }>(`/api/admin/legal-holds/${openId}/items`, {
        items: parsedIds.map((id) => ({ item_type: newItem.item_type, item_id: id })),
      }),
    onSuccess: (r) => {
      refresh();
      setNewItem({ item_type: "asset", item_id: "" });
      toast({
        title: `${r.added} item${r.added === 1 ? "" : "s"} added to hold`,
        description: r.cascade_added > 0 ? `${r.cascade_added} related document(s) added by cascade.` : undefined,
      });
    },
    onError: (e: Error) => toast({ title: "Could not add", description: e.message, variant: "destructive" }),
  });

  function closeRemove() {
    setRemoving(null);
    setRemoveReason("");
    setRemovePassword("");
    setRemoveError(null);
  }

  const removeItem = useMutation({
    mutationFn: (itemId: number) =>
      apiFetch<{ removed: number; cascade_released: number }>(`/api/admin/legal-holds/${openId}/items/${itemId}`, {
        method: "DELETE",
        body: JSON.stringify({ reason: removeReason.trim(), password: removePassword }),
      }),
    onSuccess: (r) => {
      refresh();
      closeRemove();
      toast({
        title: "Removed from hold",
        description: r.cascade_released > 0
          ? `${r.cascade_released} linked document(s) added automatically with it were released too.`
          : undefined,
      });
    },
    onError: (e: Error) => {
      // The password is never kept after an attempt.
      setRemovePassword("");
      setRemoveError(e.message);
    },
  });

  const release = useMutation({
    mutationFn: (id: number) => apiPost(`/api/admin/legal-holds/${id}/release`, { release_notes: releaseNotes }),
    onSuccess: () => {
      refresh();
      setReleasing(null);
      setReleaseNotes("");
      toast({ title: "Legal hold released" });
    },
  });

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Gavel className="h-5 w-5" /> Legal Holds
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Preserve documents and assets for litigation or investigation. Held items cannot be deleted or archived.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4 mr-1" /> New hold
        </Button>
      </div>

      <Card className="p-0 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="text-left px-3 py-2 font-medium">Name</th>
              <th className="text-left px-3 py-2 font-medium">Reason</th>
              <th className="text-left px-3 py-2 font-medium">Status</th>
              <th className="text-left px-3 py-2 font-medium">Items</th>
              <th className="text-left px-3 py-2 font-medium">Placed by</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {list.data?.holds.map((h) => (
              <tr key={h.id} className="border-t hover:bg-muted/40">
                <td className="px-3 py-2 font-medium cursor-pointer" onClick={() => setOpenId(h.id)}>{h.name}</td>
                <td className="px-3 py-2 text-muted-foreground">{h.reason}</td>
                <td className="px-3 py-2">
                  <Badge
                    variant="outline"
                    className={h.status === "active" ? "bg-red-100 text-red-800 border-red-200" : ""}
                  >
                    {h.status}
                  </Badge>
                </td>
                <td className="px-3 py-2">{h.item_count}</td>
                <td className="px-3 py-2 text-muted-foreground">{h.placed_by_name ?? "—"}</td>
                <td className="px-3 py-2 text-right">
                  <Button size="sm" variant="ghost" onClick={() => setOpenId(h.id)}>Manage</Button>
                  {h.status === "active" && (
                    <Button size="sm" variant="ghost" onClick={() => setReleasing(h)}>
                      <Unlock className="h-3.5 w-3.5 mr-1" /> Release
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {list.data?.holds.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">No legal holds.</td></tr>
            )}
          </tbody>
        </table>
      </Card>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader><DialogTitle>New legal hold</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="lh-name" className="text-xs">Name</Label>
              <Input id="lh-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="lh-reason" className="text-xs">Reason</Label>
              <Input id="lh-reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="lh-desc" className="text-xs">Description</Label>
              <Textarea id="lh-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreating(false)}>Cancel</Button>
            <Button disabled={!form.name.trim() || !form.reason.trim()} onClick={() => create.mutate()}>Place hold</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={openId != null} onOpenChange={(o) => !o && setOpenId(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{detail.data?.hold.name ?? "Hold"}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{detail.data?.hold.description}</p>
            <div className="space-y-1.5 max-h-60 overflow-y-auto">
              {detail.data?.items.map((i) => (
                <div key={i.id} className="flex items-center gap-2 border rounded px-2.5 py-1.5 text-sm">
                  <Badge variant="secondary" className="text-[10px]">{i.item_type}</Badge>
                  <span className="flex-1 truncate">{i.label ?? `#${i.item_id}`}</span>
                  {detail.data?.hold.status === "active" && (
                    <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => { setRemoveError(null); setRemoving(i); }}
                      aria-label="Remove from hold" data-testid={`button-remove-hold-item-${i.id}`}>
                      <X className="h-3 w-3" />
                    </Button>
                  )}
                </div>
              ))}
              {detail.data?.items.length === 0 && (
                <p className="text-sm text-muted-foreground">No items held yet.</p>
              )}
            </div>
            {detail.data?.hold.status === "active" && (
              <div className="flex gap-2">
                <select
                  className="h-9 rounded-md border bg-background px-2 text-sm"
                  value={newItem.item_type}
                  onChange={(e) => setNewItem({ ...newItem, item_type: e.target.value })}
                >
                  <option value="asset">Asset</option>
                  <option value="document">Document</option>
                </select>
                <Input
                  placeholder="ID(s), e.g. 12, 15, 18"
                  value={newItem.item_id}
                  onChange={(e) => setNewItem({ ...newItem, item_id: e.target.value })}
                />
                <Button disabled={parsedIds.length === 0 || addItem.isPending} onClick={() => addItem.mutate()}>
                  Add{parsedIds.length > 1 ? ` ${parsedIds.length}` : ""}
                </Button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={removing != null} onOpenChange={(o) => !o && closeRemove()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.label ?? `#${removing?.item_id ?? ""}`} from the hold</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-amber-800">
              This ends its preservation under “{detail.data?.hold.name}” and is audited.
              {removing?.item_type === "document" ? ` ${HOLD_REMOVAL_CASCADE_NOTE}` : ""}
            </p>
            <HoldRemovalReasonField id="lh-remove-reason" value={removeReason} onChange={setRemoveReason} />
            <HoldRemovalPasswordField
              id="lh-remove-password"
              value={removePassword}
              onChange={(v) => { setRemovePassword(v); setRemoveError(null); }}
              error={removeError}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeRemove}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={!holdRemovalReasonValid(removeReason) || !removePassword || removeItem.isPending}
              onClick={() => removing && removeItem.mutate(removing.id)}
              data-testid="button-confirm-remove-hold-item"
            >
              Remove from hold
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={releasing != null} onOpenChange={(o) => !o && setReleasing(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Release “{releasing?.name}”</DialogTitle></DialogHeader>
          <Textarea
            placeholder="Release notes (why the hold is being lifted)"
            value={releaseNotes}
            onChange={(e) => setReleaseNotes(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setReleasing(null)}>Cancel</Button>
            <Button onClick={() => release.mutate(releasing!.id)}>Release hold</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
