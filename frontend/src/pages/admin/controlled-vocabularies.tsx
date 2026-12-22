import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookMarked, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { apiDelete, apiFetch, apiPatch, apiPost } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";

/**
 * Controlled vocabularies — Roadmap #23.
 *
 * Admin-managed picklist values shared across metadata fields, so that the
 * tenant's terminology is governed in one place instead of being copy-pasted
 * into each field's own configuration.
 *
 * Note the deliberate absence of a "delete value" action. Documents store the
 * selected VALUE STRING in their data, not a foreign key, so deleting a value
 * would strip the label off every document that already selected it. Retiring
 * (Deactivate) removes it from what new documents are offered while keeping it
 * displayable on historical ones — see the backend service for the full
 * reasoning.
 */

interface Vocabulary {
  id: number;
  name: string;
  slug: string;
  created_at: string;
  value_count: number | string;
  active_value_count: number | string;
}

interface VocabularyValue {
  id: number;
  vocabulary_id: number;
  value: string;
  label: string;
  order_index: number;
  is_active: number;
}

interface CapableField {
  id: number;
  object_type_id: number;
  object_type_name: string;
  name: string;
  slug: string;
  field_type: string;
  vocabulary_id: number | null;
  inline_option_count: number;
}

const BASE = "/api/admin/controlled-vocabularies";
const NO_VOCAB = "__none__";

export default function ControlledVocabularies() {
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState<Vocabulary | null>(null);

  const vocabQ = useQuery({
    queryKey: ["admin-controlled-vocabularies"],
    queryFn: () => apiFetch<{ vocabularies: Vocabulary[] }>(BASE),
  });

  const refresh = () =>
    void qc.invalidateQueries({ queryKey: ["admin-controlled-vocabularies"] });

  const onError = (e: Error) =>
    toast({ title: "Something went wrong", description: e.message, variant: "destructive" });

  const deleteMut = useMutation({
    mutationFn: (id: number) => apiDelete(`${BASE}/${id}`),
    onSuccess: () => {
      toast({
        title: "Vocabulary deleted",
        description: "Fields that referenced it fall back to their own inline options.",
      });
      refresh();
    },
    onError,
  });

  const rows = vocabQ.data?.vocabularies ?? [];

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-semibold">Controlled Vocabularies</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Shared picklists for metadata fields. Point a select field at a vocabulary and it
            offers these values instead of its own inline list, so terminology stays consistent
            across every content type.
          </p>
        </div>
        <Button onClick={() => setCreating(true)} data-testid="button-new-vocabulary">
          <Plus className="h-3.5 w-3.5 mr-1.5" /> New Vocabulary
        </Button>
      </div>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Vocabulary</TableHead>
                <TableHead>Slug</TableHead>
                <TableHead className="text-right">Active values</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {vocabQ.isLoading && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!vocabQ.isLoading && rows.length === 0 && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  <BookMarked className="inline h-3.5 w-3.5 mr-1.5" />
                  No vocabularies yet. Existing fields keep using their own inline options.
                </TableCell></TableRow>
              )}
              {rows.map((v) => (
                <TableRow key={v.id} data-testid={`row-vocabulary-${v.id}`}>
                  <TableCell className="font-medium text-sm">{v.name}</TableCell>
                  <TableCell className="text-xs text-muted-foreground font-mono">{v.slug}</TableCell>
                  <TableCell className="text-right text-sm">{Number(v.active_value_count)}</TableCell>
                  <TableCell className="text-right text-sm text-muted-foreground">
                    {Number(v.value_count)}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button variant="ghost" size="sm" onClick={() => setManaging(v)}>
                      Values
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${v.name}`}
                      onClick={() => {
                        void confirm({
                          title: `Delete "${v.name}"?`,
                          description:
                            "Any field pointing at this vocabulary falls back to its own inline options. Documents that already selected one of these values keep the stored value, but will show it unlabelled.",
                          confirmLabel: "Delete",
                        }).then((ok) => { if (ok) deleteMut.mutate(v.id); });
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      <FieldAssignments vocabularies={rows} />

      {creating && (
        <CreateVocabularyDialog onClose={() => setCreating(false)} onDone={() => { setCreating(false); refresh(); }} />
      )}
      {managing && (
        <ValuesDialog vocabulary={managing} onClose={() => { setManaging(null); refresh(); }} />
      )}
      {dialog}
    </div>
  );
}

function CreateVocabularyDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mut = useMutation({
    mutationFn: () => apiPost<{ vocabulary: Vocabulary }>(BASE, { name: name.trim() }),
    onSuccess: () => { toast({ title: "Vocabulary created" }); onDone(); },
    onError: (e: Error & { code?: string }) => {
      setError(e.code === "name_taken" ? "A vocabulary with that name already exists." : e.message);
    },
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>New Vocabulary</DialogTitle>
          <DialogDescription>
            A named list of terms that metadata fields across every content type can share.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="vocab-name">Name</Label>
          <Input
            id="vocab-name"
            value={name}
            onChange={(e) => { setName(e.target.value); setError(null); }}
            placeholder="e.g. Target Audience"
            data-testid="input-vocabulary-name"
          />
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mut.isPending}>Cancel</Button>
          <Button
            onClick={() => mut.mutate()}
            disabled={!name.trim() || mut.isPending}
            data-testid="button-create-vocabulary"
          >
            {mut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ValuesDialog({ vocabulary, onClose }: { vocabulary: Vocabulary; onClose: () => void }) {
  const qc = useQueryClient();
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);

  const key = ["admin-controlled-vocabularies", vocabulary.id];
  const valuesQ = useQuery({
    queryKey: key,
    queryFn: () =>
      apiFetch<{ vocabulary: Vocabulary; values: VocabularyValue[] }>(`${BASE}/${vocabulary.id}`),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: key });

  const addMut = useMutation({
    mutationFn: () =>
      apiPost<{ value: VocabularyValue }>(`${BASE}/${vocabulary.id}/values`, {
        value: value.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
      }),
    onSuccess: () => { setValue(""); setLabel(""); setError(null); refresh(); },
    onError: (e: Error & { code?: string }) => {
      setError(e.code === "value_taken" ? "That value already exists in this vocabulary." : e.message);
    },
  });

  const toggleMut = useMutation({
    mutationFn: (row: VocabularyValue) =>
      apiPatch<{ value: VocabularyValue }>(
        `${BASE}/${vocabulary.id}/values/${row.id}`,
        { is_active: row.is_active !== 1 },
      ),
    onSuccess: refresh,
    onError: (e: Error) =>
      toast({ title: "Could not update value", description: e.message, variant: "destructive" }),
  });

  const rows = valuesQ.data?.values ?? [];

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{vocabulary.name} — Values</DialogTitle>
          <DialogDescription>
            Retired values stay on this list and keep their label on documents that already
            selected them, but are not offered on new ones.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5 min-w-[160px] flex-1">
            <Label htmlFor="value-value">Value (stored)</Label>
            <Input
              id="value-value"
              value={value}
              onChange={(e) => { setValue(e.target.value); setError(null); }}
              placeholder="hcp"
              data-testid="input-value-value"
            />
          </div>
          <div className="space-y-1.5 min-w-[200px] flex-1">
            <Label htmlFor="value-label">Label (displayed)</Label>
            <Input
              id="value-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Healthcare Professional"
              data-testid="input-value-label"
            />
          </div>
          <Button
            onClick={() => addMut.mutate()}
            disabled={!value.trim() || addMut.isPending}
            data-testid="button-add-value"
          >
            {addMut.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <><Plus className="h-3.5 w-3.5 mr-1.5" />Add</>}
          </Button>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}

        <div className="max-h-[340px] overflow-y-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Value</TableHead>
                <TableHead>Label</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {valuesQ.isLoading && (
                <TableRow><TableCell colSpan={4} className="py-6 text-sm text-muted-foreground">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!valuesQ.isLoading && rows.length === 0 && (
                <TableRow><TableCell colSpan={4} className="py-6 text-sm text-muted-foreground">
                  No values yet.
                </TableCell></TableRow>
              )}
              {rows.map((r) => (
                <TableRow key={r.id} data-testid={`row-value-${r.id}`}>
                  <TableCell className="font-mono text-xs">{r.value}</TableCell>
                  <TableCell className="text-sm">{r.label}</TableCell>
                  <TableCell className="text-xs">
                    {r.is_active === 1
                      ? <span className="text-emerald-700">Active</span>
                      : <span className="text-muted-foreground">Retired</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={toggleMut.isPending}
                      onClick={() => toggleMut.mutate(r)}
                    >
                      {r.is_active === 1 ? "Retire" : "Restore"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Which metadata fields resolve their options from a vocabulary.
 *
 * Attachment is managed here rather than in the field editor under Content
 * Types: that editor writes config_json from typed controls (an options
 * textarea, a choices textarea) and has no surface for an arbitrary key, and
 * "which fields should use this list?" is the more natural direction for an
 * admin governing terminology.
 */
function FieldAssignments({ vocabularies }: { vocabularies: Vocabulary[] }) {
  const qc = useQueryClient();

  const fieldsQ = useQuery({
    queryKey: ["admin-controlled-vocabularies", "fields"],
    queryFn: () => apiFetch<{ fields: CapableField[] }>(`${BASE}/fields`),
  });

  const assignMut = useMutation({
    mutationFn: (args: { fieldId: number; vocabularyId: number | null }) =>
      apiPatch<{ field: CapableField }>(`${BASE}/fields/${args.fieldId}`, {
        vocabulary_id: args.vocabularyId,
      }),
    onSuccess: (data) => {
      toast({
        title: data.field?.vocabulary_id == null ? "Field detached" : "Field attached",
        description:
          data.field?.vocabulary_id == null
            ? "This field is back to its own inline options."
            : "This field now offers the vocabulary's active values.",
      });
      void qc.invalidateQueries({ queryKey: ["admin-controlled-vocabularies", "fields"] });
    },
    onError: (e: Error) =>
      toast({ title: "Could not update field", description: e.message, variant: "destructive" }),
  });

  const fields = fieldsQ.data?.fields ?? [];

  return (
    <div className="mt-8">
      <h2 className="text-lg font-semibold">Field Assignments</h2>
      <p className="text-sm text-muted-foreground mt-1 mb-3">
        Select-type metadata fields across every content type. A field with a vocabulary offers
        that vocabulary's active values; a field without one keeps its own inline options,
        exactly as before.
      </p>

      <Card className="p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Content Type</TableHead>
                <TableHead>Field</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="text-right">Inline options</TableHead>
                <TableHead>Vocabulary</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fieldsQ.isLoading && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  <Loader2 className="inline h-3.5 w-3.5 mr-1.5 animate-spin" />Loading…
                </TableCell></TableRow>
              )}
              {!fieldsQ.isLoading && fields.length === 0 && (
                <TableRow><TableCell colSpan={5} className="py-6 text-sm text-muted-foreground">
                  No select-type fields are configured in this tenant.
                </TableCell></TableRow>
              )}
              {fields.map((f) => (
                <TableRow key={f.id} data-testid={`row-field-${f.id}`}>
                  <TableCell className="text-sm">{f.object_type_name}</TableCell>
                  <TableCell className="text-sm font-medium">{f.name}</TableCell>
                  <TableCell className="text-xs font-mono text-muted-foreground">
                    {f.field_type}
                  </TableCell>
                  <TableCell
                    className={
                      f.vocabulary_id != null && f.inline_option_count > 0
                        ? "text-right text-xs text-muted-foreground line-through"
                        : "text-right text-xs text-muted-foreground"
                    }
                    title={
                      f.vocabulary_id != null && f.inline_option_count > 0
                        ? "Kept but not used while a vocabulary is attached — detaching restores them."
                        : undefined
                    }
                  >
                    {f.inline_option_count}
                  </TableCell>
                  <TableCell>
                    <Select
                      value={f.vocabulary_id != null ? String(f.vocabulary_id) : NO_VOCAB}
                      onValueChange={(v) =>
                        assignMut.mutate({
                          fieldId: f.id,
                          vocabularyId: v === NO_VOCAB ? null : Number(v),
                        })
                      }
                      disabled={assignMut.isPending}
                    >
                      <SelectTrigger className="h-8 w-[220px]" data-testid={`select-field-vocab-${f.id}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NO_VOCAB}>Inline options (default)</SelectItem>
                        {vocabularies.map((v) => (
                          <SelectItem key={v.id} value={String(v.id)}>{v.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}
