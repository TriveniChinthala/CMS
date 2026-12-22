import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost, apiPatch, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertTriangle, CheckCircle2, Copy, Loader2, Plus, Send, Trash2, Webhook, XCircle,
} from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

/**
 * Admin > Webhooks — Roadmap #16.
 *
 * Mirrors the MCP API Keys screen (pages/settings/ai-connections.tsx): the
 * credential is displayed ONCE, in a warning card, immediately after creation,
 * and is masked forever afterwards because the server never returns it again.
 * That is not a UI convention for its own sake — it is the only shape the
 * server's contract allows, and the two screens agree on it deliberately.
 *
 * The difference from an API key is the direction of trust. An MCP key lets an
 * external client call US; a webhook secret lets an external endpoint verify
 * that a request claiming to come from us really did. So this screen also shows
 * the delivery log and offers a test send — questions an inbound credential
 * never raises.
 */

interface WebhookRow {
  id: number;
  name: string;
  url: string;
  event_types: string[];
  is_active: boolean;
  created_by: number;
  created_at: string;
  updated_at: string | null;
}

interface EventTypeOption {
  key: string;
  label: string;
  trigger: string;
}

interface DeliveryRow {
  id: number;
  webhook_id: number;
  event_type: string;
  payload: unknown;
  response_status: number | null;
  attempt_count: number;
  delivered_at: string | null;
  last_error: string | null;
  created_at: string;
}

interface TestOutcome {
  attempts: number;
  delivered: boolean;
  lastStatus: number | null;
  lastError: string | null;
}

function fmt(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export default function WebhooksAdmin() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [logFor, setLogFor] = useState<WebhookRow | null>(null);
  const [testing, setTesting] = useState<number | null>(null);

  const listQ = useQuery({
    queryKey: ["admin-webhooks"],
    queryFn: () => apiFetch<{ webhooks: WebhookRow[] }>("/api/admin/webhooks"),
  });

  // The catalogue is served from the server's own EventType registry, so a new
  // notification event becomes subscribable here with no change to this file.
  const eventsQ = useQuery({
    queryKey: ["admin-webhook-event-types"],
    queryFn: () => apiFetch<{ eventTypes: EventTypeOption[] }>("/api/admin/webhooks/event-types"),
  });

  const deliveriesQ = useQuery({
    queryKey: ["admin-webhook-deliveries", logFor?.id],
    queryFn: () =>
      apiFetch<{ deliveries: DeliveryRow[] }>(`/api/admin/webhooks/${logFor!.id}/deliveries`),
    enabled: logFor != null,
    refetchInterval: logFor ? 5000 : false,
  });

  function onError(e: Error) {
    toast({ title: "Webhook action failed", description: e.message, variant: "destructive" });
  }

  function resetForm() {
    setName("");
    setUrl("");
    setChosen([]);
  }

  const createMut = useMutation({
    mutationFn: () =>
      apiPost<{ webhook: WebhookRow; secret: string }>("/api/admin/webhooks", {
        name: name.trim(),
        url: url.trim(),
        event_types: chosen,
      }),
    onSuccess: (data) => {
      setNewSecret(data.secret);
      setCreateOpen(false);
      resetForm();
      void qc.invalidateQueries({ queryKey: ["admin-webhooks"] });
    },
    onError,
  });

  const toggleActiveMut = useMutation({
    mutationFn: (v: { id: number; is_active: boolean }) =>
      apiPatch(`/api/admin/webhooks/${v.id}`, { is_active: v.is_active }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-webhooks"] }),
    onError,
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/webhooks/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-webhooks"] }),
    onError,
  });

  const testMut = useMutation({
    mutationFn: (id: number) => apiPost<{ outcome: TestOutcome }>(`/api/admin/webhooks/${id}/test`, {}),
    onSuccess: (data, id) => {
      setTesting(null);
      void qc.invalidateQueries({ queryKey: ["admin-webhook-deliveries", id] });
      toast(
        data.outcome.delivered
          ? {
              title: "Test delivered",
              description: `The endpoint answered ${data.outcome.lastStatus} on attempt ${data.outcome.attempts}.`,
            }
          : {
              title: "Test failed",
              description:
                data.outcome.lastError ??
                `No success after ${data.outcome.attempts} attempts.`,
              variant: "destructive",
            },
      );
    },
    onError: (e: Error) => { setTesting(null); onError(e); },
  });

  const webhooks = listQ.data?.webhooks ?? [];
  const eventTypes = eventsQ.data?.eventTypes ?? [];

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      {dialog}

      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Webhook className="h-5 w-5" /> Webhooks
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Notify an external system whenever something happens in this tenant — a stage transition,
          an approval, an SLA breach. Every delivery is signed with this webhook's secret
          (<span className="font-mono text-xs">X-Webhook-Signature: sha256=…</span>) so the receiving
          endpoint can verify the request really came from here. A slow or unreachable endpoint never
          delays or blocks the action that triggered it.
        </p>
      </div>

      <div>
        <Button onClick={() => { resetForm(); setCreateOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New webhook
        </Button>
      </div>

      {/* Shown once, immediately after creation — the server will not return it
          again. Same contract, and same warning card, as the MCP API key screen. */}
      {newSecret && (
        <Card className="p-4 border-amber-500/50 bg-amber-50 dark:bg-amber-950/30 space-y-2">
          <p className="text-sm font-medium">
            Copy this signing secret now — it will not be shown again.
          </p>
          <p className="text-xs text-muted-foreground">
            Configure it on the receiving endpoint. It verifies the HMAC-SHA256 signature we send
            with every delivery; without it the endpoint cannot tell our requests from anyone else's.
          </p>
          <div className="flex gap-2">
            <Input readOnly value={newSecret} className="font-mono text-xs" />
            <Button
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(newSecret);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              <Copy className="h-4 w-4 mr-1" /> {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setNewSecret(null)}>Done</Button>
        </Card>
      )}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Endpoint</TableHead>
              <TableHead>Events</TableHead>
              <TableHead>Secret</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-44" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {webhooks.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="text-sm text-muted-foreground">
                  {listQ.isLoading ? "Loading…" : "No webhooks configured yet."}
                </TableCell>
              </TableRow>
            )}
            {webhooks.map((w) => (
              <TableRow key={w.id}>
                <TableCell className="font-medium">{w.name}</TableCell>
                <TableCell className="font-mono text-xs max-w-[18rem] truncate" title={w.url}>
                  {w.url}
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1 max-w-[16rem]">
                    {w.event_types.map((e) => (
                      <Badge key={e} variant="secondary" className="text-[10px] font-normal">
                        {eventTypes.find((t) => t.key === e)?.label ?? e}
                      </Badge>
                    ))}
                  </div>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">
                  {/* Masked, always. The server has no endpoint that returns it. */}
                  whsec_••••••••
                </TableCell>
                <TableCell>
                  {w.is_active ? <Badge>Active</Badge> : <Badge variant="secondary">Paused</Badge>}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="gap-1 px-2"
                      disabled={testing === w.id}
                      onClick={() => { setTesting(w.id); testMut.mutate(w.id); }}
                    >
                      {testing === w.id
                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        : <Send className="h-3.5 w-3.5" />}
                      Test
                    </Button>
                    <Button size="sm" variant="ghost" className="px-2" onClick={() => setLogFor(w)}>
                      Log
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="px-2"
                      onClick={() => toggleActiveMut.mutate({ id: w.id, is_active: !w.is_active })}
                    >
                      {w.is_active ? "Pause" : "Resume"}
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Delete ${w.name}`}
                      onClick={() =>
                        confirm({
                          title: "Delete webhook",
                          description: `"${w.name}" will stop receiving events, and its delivery history will be deleted with it. To stop delivery but keep the history, use Pause instead.`,
                          confirmLabel: "Delete",
                          variant: "destructive",
                        }).then((ok) => { if (ok) deleteMut.mutate(w.id); })
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      {/* ------------------------------------------------------------------ */}
      {/* Create                                                              */}
      {/* ------------------------------------------------------------------ */}
      <Dialog open={createOpen} onOpenChange={(o) => { if (!o) { setCreateOpen(false); resetForm(); } }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New webhook</DialogTitle>
            <DialogDescription>
              We will POST a signed JSON body to this URL whenever one of the chosen events happens.
              The signing secret is generated for you and shown once, on the next screen.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="wh-name">Name</Label>
              <Input
                id="wh-name"
                placeholder="e.g. Approval sync"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-url">Endpoint URL</Label>
              <Input
                id="wh-url"
                placeholder="https://hooks.example.com/sciagen"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Must be https and resolve to a public address — a host on a private or loopback
                range is refused.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label>Events</Label>
              <div className="max-h-56 overflow-y-auto rounded border p-2 space-y-1">
                {eventTypes.map((t) => (
                  <label key={t.key} className="flex items-start gap-2 text-sm cursor-pointer py-0.5">
                    <Checkbox
                      className="mt-0.5"
                      checked={chosen.includes(t.key)}
                      onCheckedChange={() =>
                        setChosen((prev) =>
                          prev.includes(t.key) ? prev.filter((k) => k !== t.key) : [...prev, t.key],
                        )
                      }
                    />
                    <span className="flex-1">
                      <span className="block">{t.label}</span>
                      <span className="block text-xs text-muted-foreground">{t.trigger}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => { setCreateOpen(false); resetForm(); }}>Cancel</Button>
            <Button
              disabled={!name.trim() || !url.trim() || chosen.length === 0 || createMut.isPending}
              onClick={() => createMut.mutate()}
            >
              {createMut.isPending && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              Create webhook
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------------------------ */}
      {/* Delivery log — one row per ATTEMPT, so a retry is visible as a retry */}
      {/* ------------------------------------------------------------------ */}
      <Dialog open={logFor != null} onOpenChange={(o) => { if (!o) setLogFor(null); }}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Delivery log — {logFor?.name}</DialogTitle>
            <DialogDescription>
              Every attempt, newest first, including retries. A row with no status never reached the
              endpoint at all (DNS, refused or timed out); the reason is in Detail.
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-96 overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Attempt</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Detail</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(deliveriesQ.data?.deliveries ?? []).length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-sm text-muted-foreground">
                      {deliveriesQ.isLoading ? "Loading…" : "No deliveries yet."}
                    </TableCell>
                  </TableRow>
                )}
                {(deliveriesQ.data?.deliveries ?? []).map((d) => (
                  <TableRow key={d.id}>
                    <TableCell className="whitespace-nowrap text-xs">{fmt(d.created_at)}</TableCell>
                    <TableCell className="text-xs font-mono">{d.event_type}</TableCell>
                    <TableCell className="text-xs">#{d.attempt_count}</TableCell>
                    <TableCell>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 text-xs",
                          d.delivered_at ? "text-emerald-700" : "text-rose-700",
                        )}
                      >
                        {d.delivered_at
                          ? <CheckCircle2 className="h-3.5 w-3.5" />
                          : d.response_status === null
                            ? <AlertTriangle className="h-3.5 w-3.5" />
                            : <XCircle className="h-3.5 w-3.5" />}
                        {d.response_status ?? "no response"}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-[18rem] truncate"
                      title={d.last_error ?? undefined}>
                      {d.last_error ?? "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setLogFor(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
