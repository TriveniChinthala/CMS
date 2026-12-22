import { useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, Pencil, PenLine, Plus, Trash2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";

interface MeaningRow {
  id: number;
  slug: string;
  label: string;
  statement_text: string;
  sort_order: number;
  active: number;
}

type IntentKey = "approve" | "reject" | "acknowledge";
const INTENT_KEYS: IntentKey[] = ["approve", "reject", "acknowledge"];

// Tenant-admin management of e-signature meaning statements and the DISPLAY
// labels of the three fixed intents. Intents cannot be added or removed -
// approve/reject/acknowledge are workflow semantics (approve=forward,
// reject=send-back); only their labels are editable.
export function EsignMeaningsCard() {
  const { confirm, dialog } = useConfirm();
  const [meanings, setMeanings] = useState<MeaningRow[] | null>(null);
  const [labels, setLabels] = useState<Record<IntentKey, string> | null>(null);
  const [baselineLabels, setBaselineLabels] = useState<Record<IntentKey, string> | null>(null);
  const [savingLabels, setSavingLabels] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Meaning editor dialog
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<MeaningRow | null>(null);
  const [form, setForm] = useState({ slug: "", label: "", statement_text: "" });
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  async function reload() {
    const [m, l] = await Promise.all([
      apiFetch<{ meanings: MeaningRow[] }>("/api/admin/esign-meanings"),
      apiFetch<{ labels: Record<IntentKey, string> }>("/api/admin/esign-meanings/intent-labels"),
    ]);
    setMeanings(m.meanings);
    setLabels(l.labels);
    setBaselineLabels(l.labels);
  }
  useEffect(() => { reload().catch(() => setMessage({ kind: "err", text: "Failed to load e-signature settings" })); }, []);

  const labelsDirty = labels && baselineLabels
    && JSON.stringify(labels) !== JSON.stringify(baselineLabels);

  async function saveLabels() {
    if (!labels) return;
    setSavingLabels(true);
    setMessage(null);
    try {
      const r = await apiFetch<{ labels: Record<IntentKey, string> }>(
        "/api/admin/esign-meanings/intent-labels",
        { method: "PUT", body: JSON.stringify({ labels }) },
      );
      setLabels(r.labels);
      setBaselineLabels(r.labels);
      setMessage({ kind: "ok", text: "Intent labels saved" });
    } catch (e) {
      setMessage({ kind: "err", text: (e as Error).message });
    } finally {
      setSavingLabels(false);
    }
  }

  function openCreate() {
    setEditing(null);
    setForm({ slug: "", label: "", statement_text: "" });
    setDialogError(null);
    setDialogOpen(true);
  }
  function openEdit(m: MeaningRow) {
    setEditing(m);
    setForm({ slug: m.slug, label: m.label, statement_text: m.statement_text });
    setDialogError(null);
    setDialogOpen(true);
  }

  const autoSlug = form.label.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

  async function saveMeaning() {
    setDialogBusy(true);
    setDialogError(null);
    try {
      if (editing) {
        await apiFetch(`/api/admin/esign-meanings/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify({ label: form.label, statement_text: form.statement_text }),
        });
      } else {
        await apiFetch("/api/admin/esign-meanings", {
          method: "POST",
          body: JSON.stringify({
            slug: form.slug.trim() || autoSlug,
            label: form.label,
            statement_text: form.statement_text,
          }),
        });
      }
      setDialogOpen(false);
      await reload();
    } catch (e) {
      const msg = (e as Error).message;
      setDialogError(msg === "slug_exists" ? "A meaning with this key already exists." : msg);
    } finally {
      setDialogBusy(false);
    }
  }

  async function toggleActive(m: MeaningRow) {
    await apiFetch(`/api/admin/esign-meanings/${m.id}`, {
      method: "PUT",
      body: JSON.stringify({ active: m.active !== 1 }),
    });
    await reload();
  }

  async function remove(m: MeaningRow) {
    if (!(await confirm({
      title: `Delete meaning "${m.label}"?`,
      description: "Stages using it will fall back to defaults. Existing signatures are unaffected.",
      confirmLabel: "Delete",
    }))) return;
    await apiFetch(`/api/admin/esign-meanings/${m.id}`, { method: "DELETE" });
    await reload();
  }

  return (
    <Card className="p-5 space-y-4" data-testid="card-esign-meanings">
      <div>
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <PenLine className="h-4 w-4" /> E-Signature Meanings &amp; Intent Labels
        </h2>
        <p className="text-xs text-muted-foreground mt-1">
          Configure the meaning statements signers can choose, and the display labels for the
          three fixed intents. Intents cannot be added or removed - approve always moves
          forward, reject always sends back.
        </p>
      </div>

      {meanings === null || labels === null ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
        </div>
      ) : (
        <>
          {/* Meanings */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Meaning statements</div>
              <Button size="sm" variant="outline" onClick={openCreate} data-testid="button-add-meaning">
                <Plus className="h-3.5 w-3.5 mr-1" /> Add meaning
              </Button>
            </div>
            <div className="divide-y border rounded-md">
              {meanings.map((m) => (
                <div key={m.id} className="flex items-start gap-3 px-3 py-2.5">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium flex items-center gap-2">
                      {m.label}
                      <span className="font-mono text-[10px] text-muted-foreground">{m.slug}</span>
                      {m.active !== 1 && <Badge variant="secondary" className="text-[10px]">Inactive</Badge>}
                    </div>
                    <div className="text-xs text-muted-foreground italic truncate">"{m.statement_text}"</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Switch checked={m.active === 1} onCheckedChange={() => toggleActive(m)} />
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => openEdit(m)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive" onClick={() => remove(m)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Intent labels */}
          <div className="space-y-2">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Intent display labels</div>
            <div className="grid grid-cols-3 gap-3">
              {INTENT_KEYS.map((k) => (
                <div key={k}>
                  <label className="text-xs font-medium capitalize">
                    {k} <span className="text-muted-foreground font-normal">(fixed key)</span>
                  </label>
                  <Input
                    className="mt-1"
                    value={labels[k]}
                    maxLength={40}
                    onChange={(e) => setLabels({ ...labels, [k]: e.target.value })}
                    data-testid={`input-intent-label-${k}`}
                  />
                </div>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <Button size="sm" onClick={saveLabels} disabled={!labelsDirty || savingLabels} data-testid="button-save-intent-labels">
                {savingLabels && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                Save labels
              </Button>
              {message && (
                <span className={message.kind === "ok" ? "text-xs text-emerald-600" : "text-xs text-destructive"}>
                  {message.text}
                </span>
              )}
            </div>
          </div>
        </>
      )}

      <Dialog open={dialogOpen} onOpenChange={(o) => { if (!dialogBusy) setDialogOpen(o); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Meaning" : "Add Meaning"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium">Label *</label>
              <Input
                className="mt-1"
                value={form.label}
                maxLength={120}
                onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                placeholder="e.g. Quality Approval"
              />
            </div>
            {!editing && (
              <div>
                <label className="text-xs font-medium">Key</label>
                <Input
                  className="mt-1 font-mono"
                  value={form.slug || autoSlug}
                  onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
                  placeholder="auto-generated"
                />
              </div>
            )}
            <div>
              <label className="text-xs font-medium">Attestation statement *</label>
              <Textarea
                className="mt-1"
                rows={3}
                maxLength={500}
                value={form.statement_text}
                onChange={(e) => setForm((f) => ({ ...f, statement_text: e.target.value }))}
                placeholder='e.g. "I have reviewed and approve this content for quality standards"'
              />
              <p className="text-[11px] text-muted-foreground mt-1">
                This exact text is shown to the signer and stored verbatim on the signature record.
              </p>
            </div>
            {dialogError && <p className="text-xs text-destructive">{dialogError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={dialogBusy}>Cancel</Button>
            <Button
              onClick={saveMeaning}
              disabled={dialogBusy || !form.label.trim() || !form.statement_text.trim()}
              data-testid="button-save-meaning"
            >
              {dialogBusy && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
              {editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </Card>
  );
}
