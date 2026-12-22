import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Mail, Plus, Trash2, UserPlus } from "lucide-react";

// ---------------------------------------------------------------------------
// Email Recipient Lists — Roadmap #102 ("...distribute compliant emails").
//
// SEPARATE from Admin > Distribution Lists (frontend/src/pages/admin/
// DistributionLists.tsx). That page manages the Publishing module's
// multi-channel distribution_lists (roles/countries/users, resolved at
// publish time) — this page manages email_distribution_lists, a flat list of
// named external addresses that only the Approved Email send path uses. The
// backend keeps these as two separate models on purpose (see
// routes/email-distribution.ts's header); this page mirrors that rather than
// merging them into one confusing screen.
//
// RECIPIENTS ARE ADDED AS A BATCH, because that is how an audience is
// actually built — a paste from a spreadsheet, not one address at a time.
// The server reports a per-address outcome (added / duplicate / invalid)
// rather than failing the whole paste over one bad row, and this screen
// surfaces exactly that rather than collapsing it into a single toast.
// ---------------------------------------------------------------------------

interface DistributionList {
  id: number;
  name: string;
  description: string | null;
  recipient_count?: number;
}

interface Recipient {
  id: number;
  list_id: number;
  email: string;
  display_name: string | null;
  created_at: string;
}

interface AddRecipientsResult {
  added: Recipient[];
  duplicates: string[];
  invalid: string[];
}

/** One entry per non-blank line: "email" or "Name <email>" or "email, Name". */
function parseRecipientPaste(raw: string): Array<{ email: string; display_name?: string }> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const angle = line.match(/^(.*)<([^>]+)>$/);
      if (angle) {
        return { email: angle[2].trim(), display_name: angle[1].trim() || undefined };
      }
      const [email, ...rest] = line.split(",").map((s) => s.trim());
      const display_name = rest.join(",").trim() || undefined;
      return { email, display_name };
    });
}

export default function EmailRecipientListsPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [paste, setPaste] = useState("");

  const listsQ = useQuery({
    queryKey: ["email-distribution-lists"],
    queryFn: () => apiFetch<{ lists: DistributionList[] }>("/api/email-distribution/lists"),
  });

  const detailQ = useQuery({
    queryKey: ["email-distribution-lists", selectedId],
    queryFn: () => apiFetch<DistributionList & { recipients: Recipient[] }>(
      `/api/email-distribution/lists/${selectedId}`,
    ),
    enabled: selectedId !== null,
  });

  function refreshLists() {
    void qc.invalidateQueries({ queryKey: ["email-distribution-lists"] });
  }

  const create = useMutation({
    mutationFn: () => apiPost<DistributionList>("/api/email-distribution/lists", {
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
    mutationFn: (id: number) => apiDelete(`/api/email-distribution/lists/${id}`),
    onSuccess: (_d, id) => { refreshLists(); if (selectedId === id) setSelectedId(null); },
    onError: (e: Error) => toast({ title: "Could not delete list", description: e.message, variant: "destructive" }),
  });

  const addRecipients = useMutation({
    mutationFn: () => apiPost<AddRecipientsResult>(
      `/api/email-distribution/lists/${selectedId}/recipients`,
      { recipients: parseRecipientPaste(paste) },
    ),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["email-distribution-lists", selectedId] });
      refreshLists();
      setPaste("");
      const parts = [`${result.added.length} added`];
      if (result.duplicates.length > 0) parts.push(`${result.duplicates.length} already on the list`);
      if (result.invalid.length > 0) parts.push(`${result.invalid.length} invalid`);
      toast({
        title: parts.join(" · "),
        description: result.invalid.length > 0 ? `Invalid: ${result.invalid.join(", ")}` : undefined,
        variant: result.added.length === 0 ? "destructive" : "default",
      });
    },
    onError: (e: Error) => toast({ title: "Could not add recipients", description: e.message, variant: "destructive" }),
  });

  const removeRecipient = useMutation({
    mutationFn: (recipientId: number) =>
      apiDelete(`/api/email-distribution/lists/${selectedId}/recipients/${recipientId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["email-distribution-lists", selectedId] });
      refreshLists();
    },
  });

  const lists = listsQ.data?.lists ?? [];
  const selected = lists.find((l) => l.id === selectedId) ?? null;
  const recipients = detailQ.data?.recipients ?? [];
  const pasteCount = parseRecipientPaste(paste).length;

  return (
    <div className="p-8 space-y-5 max-w-6xl mx-auto">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <Mail className="h-5 w-5" /> Email Recipient Lists
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Named audiences of external addresses for sending approved emails from the Email
            Builder. Paste a batch from a spreadsheet — each address is checked independently.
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
              No recipient lists yet.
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
              data-testid={`email-dist-list-${l.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-sm truncate">{l.name}</span>
                <Badge variant="secondary" className="text-[10px] flex-shrink-0">
                  {l.recipient_count ?? 0}
                </Badge>
              </div>
              {l.description && (
                <p className="text-xs text-muted-foreground mt-0.5 truncate">{l.description}</p>
              )}
            </button>
          ))}
        </Card>

        <Card className="p-4">
          {!selected && (
            <p className="text-sm text-muted-foreground">
              Select a list to manage its recipients.
            </p>
          )}

          {selected && (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="font-semibold">{selected.name}</h2>
                  {selected.description && (
                    <p className="text-xs text-muted-foreground mt-0.5">{selected.description}</p>
                  )}
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {recipients.length} recipient{recipients.length === 1 ? "" : "s"}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive flex-shrink-0"
                  onClick={() => remove.mutate(selected.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>

              <div className="rounded-md border p-3 space-y-2">
                <div className="text-xs font-medium flex items-center gap-1.5">
                  <UserPlus className="h-3.5 w-3.5" /> Add recipients
                </div>
                <Textarea
                  rows={4}
                  placeholder={"One per line:\njane.doe@hospital.example\nDr. Rao <rao@clinic.example>"}
                  value={paste}
                  onChange={(e) => setPaste(e.target.value)}
                />
                <div className="flex items-center justify-between">
                  <p className="text-xs text-muted-foreground">
                    {pasteCount > 0 ? `${pasteCount} address${pasteCount === 1 ? "" : "es"} ready to add` : "Name is optional — plain addresses work too."}
                  </p>
                  <Button
                    size="sm"
                    disabled={pasteCount === 0 || addRecipients.isPending}
                    onClick={() => addRecipients.mutate()}
                  >
                    Add {pasteCount > 0 ? pasteCount : ""}
                  </Button>
                </div>
              </div>

              <div className="rounded-md border divide-y max-h-96 overflow-auto">
                {detailQ.isLoading && (
                  <div className="p-3 text-sm text-muted-foreground">Loading recipients…</div>
                )}
                {!detailQ.isLoading && recipients.length === 0 && (
                  <div className="p-3 text-sm text-muted-foreground">No recipients yet.</div>
                )}
                {recipients.map((r) => (
                  <div key={r.id} className="p-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <span className="text-sm truncate block">{r.email}</span>
                      {r.display_name && (
                        <span className="text-xs text-muted-foreground truncate block">{r.display_name}</span>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive flex-shrink-0"
                      onClick={() => removeRecipient.mutate(r.id)}
                      aria-label="Remove recipient"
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
            <DialogTitle>New recipient list</DialogTitle>
            <DialogDescription>
              A named audience of external addresses you can send approved emails to.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="email-list-name">Name</Label>
              <Input id="email-list-name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="email-list-description">Description</Label>
              <Textarea
                id="email-list-description"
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
