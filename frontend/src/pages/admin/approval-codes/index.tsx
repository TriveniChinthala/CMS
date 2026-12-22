import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Trash2, Loader2, KeyRound, Star, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";

interface Template {
  id: number;
  object_type_id: number;
  name: string;
  template_string: string;
  is_default: boolean;
  sequence_counter: number;
  created_at: string;
}

interface ObjectType {
  id: number;
  name: string;
  slug: string;
  id_prefix: string;
}

const PLACEHOLDERS = [
  "{TENANT_PREFIX}", "{MOLECULE:3}", "{BRAND:3}", "{COUNTRY:3}",
  "{ASSET_TYPE:2}", "{QTR}", "{YY}", "{YYYY}", "{MM}",
  "{AUDIENCE:1}", "{CHANNEL:1}", "{SEQ:4}",
];

const SAMPLE_CONTEXT = {
  tenant: { id_prefix: "HET" },
  molecule: { inn_name: "Empagliflozin" },
  country: "MYN",
  audience: "HCP-Specialist",
  channel: "Field",
  asset_type: "VA",
  brand: { name: "Glycomet" },
};

export default function ApprovalCodesPage() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Template | null>(null);
  const [name, setName] = useState("");
  const [objectTypeId, setObjectTypeId] = useState<string>("");
  const [templateString, setTemplateString] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string>("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const { data: templates = [], isLoading } = useQuery({
    queryKey: ["approval-code-templates"],
    queryFn: () => apiFetch<Template[]>("/api/admin/approval-code-templates"),
  });

  const { data: objectTypes = [] } = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectType[]>("/api/admin/object-types"),
  });

  const otById = useMemo(() => {
    const m = new Map<number, ObjectType>();
    for (const o of objectTypes) m.set(o.id, o);
    return m;
  }, [objectTypes]);

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setObjectTypeId(editing ? String(editing.object_type_id) : (objectTypes[0] ? String(objectTypes[0].id) : ""));
      setTemplateString(editing?.template_string ?? "MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}");
      setIsDefault(editing?.is_default ?? false);
      setError(null);
      setPreview("");
      setPreviewError(null);
    }
  }, [open, editing, objectTypes]);

  // Debounced live preview
  useEffect(() => {
    if (!open || !editing || !templateString.trim()) {
      setPreview("");
      return;
    }
    const handle = setTimeout(async () => {
      try {
        const r = await apiPost<{ code: string }>(
          `/api/admin/approval-code-templates/${editing.id}/preview`,
          { template_string: templateString, sampleContext: SAMPLE_CONTEXT },
        );
        setPreview(r.code);
        setPreviewError(null);
      } catch (e) {
        setPreview("");
        setPreviewError((e as Error).message);
      }
    }, 300);
    return () => clearTimeout(handle);
  }, [templateString, open, editing]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["approval-code-templates"] });

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name,
        object_type_id: Number(objectTypeId),
        template_string: templateString,
        is_default: isDefault,
      };
      return editing
        ? apiPut(`/api/admin/approval-code-templates/${editing.id}`, body)
        : apiPost("/api/admin/approval-code-templates", body);
    },
    onSuccess: () => { invalidate(); setOpen(false); },
    onError: (e: Error) => setError(e.message),
  });

  const del = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/approval-code-templates/${id}`),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const insertPlaceholder = (placeholder: string) => {
    const el = inputRef.current;
    if (!el) {
      setTemplateString((s) => s + placeholder);
      return;
    }
    const start = el.selectionStart ?? templateString.length;
    const end = el.selectionEnd ?? templateString.length;
    const next = templateString.slice(0, start) + placeholder + templateString.slice(end);
    setTemplateString(next);
    setTimeout(() => {
      el.focus();
      const pos = start + placeholder.length;
      el.setSelectionRange(pos, pos);
    }, 0);
  };

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Approval Codes</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Define how unique approval codes are generated when documents are approved.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5"
          data-testid="new-template-btn">
          <Plus className="h-4 w-4" /> New Template
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Content Type</TableHead>
              <TableHead>Template</TableHead>
              <TableHead className="w-24">Default</TableHead>
              <TableHead className="w-28">Counter</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">Loading…</TableCell></TableRow>
            ) : templates.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">No templates yet.</TableCell></TableRow>
            ) : templates.map((t) => (
              <TableRow key={t.id} data-testid={`template-row-${t.id}`}>
                <TableCell className="font-medium">
                  <span className="inline-flex items-center gap-2">
                    <KeyRound className="h-3.5 w-3.5 text-muted-foreground" /> {t.name}
                  </span>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">{otById.get(t.object_type_id)?.name ?? "-"}</TableCell>
                <TableCell className="font-mono text-xs">{t.template_string}</TableCell>
                <TableCell>
                  {t.is_default ? (
                    <Badge variant="default" className="gap-1 bg-emerald-600 hover:bg-emerald-600">
                      <CheckCircle2 className="h-3 w-3" /> default
                    </Badge>
                  ) : <span className="text-xs text-muted-foreground">{"-"}</span>}
                </TableCell>
                <TableCell className="text-sm font-mono">{t.sequence_counter}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{t.created_at?.split(" ")[0]}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7"
                      data-testid={`edit-template-${t.id}`}
                      onClick={() => { setEditing(t); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={async () => { if (await confirm({ title: `Delete template "${t.name}"?`, confirmLabel: "Delete" })) del.mutate(t.id); }}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Approval Code Template" : "New Approval Code Template"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
                <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1"
                  placeholder="e.g. Hetero Promotional Code" data-testid="input-name" />
              </div>
              <div>
                <label className="text-xs font-medium">Content Type <span className="text-destructive">*</span></label>
                <Select value={objectTypeId} onValueChange={setObjectTypeId} disabled={!!editing}>
                  <SelectTrigger className="mt-1" data-testid="select-object-type"><SelectValue placeholder="Select…" /></SelectTrigger>
                  <SelectContent>
                    {objectTypes.map((o) => (
                      <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div>
              <label className="text-xs font-medium">Template String <span className="text-destructive">*</span></label>
              <Input
                ref={inputRef}
                value={templateString}
                onChange={(e) => setTemplateString(e.target.value)}
                className="mt-1 font-mono text-sm"
                placeholder="MED-{MOLECULE:3}-{COUNTRY:3}-{QTR}-{YY}-{SEQ:4}"
                data-testid="input-template-string"
              />
              <div className="mt-2 flex flex-wrap gap-1.5" data-testid="placeholder-palette">
                {PLACEHOLDERS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => insertPlaceholder(p)}
                    className="px-2 py-0.5 rounded border border-border bg-muted/60 hover:bg-muted text-[11px] font-mono text-foreground transition"
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            {editing && (
              <div className="rounded-md border border-border bg-muted/40 p-3" data-testid="live-preview">
                <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Live preview</div>
                {previewError ? (
                  <div className="font-mono text-sm text-destructive">{previewError}</div>
                ) : preview ? (
                  <div className="font-mono text-lg font-semibold text-foreground" data-testid="preview-output">{preview}</div>
                ) : (
                  <div className="text-xs text-muted-foreground">…</div>
                )}
                <div className="text-[10px] text-muted-foreground mt-1">
                  Sample: HET / Empagliflozin / MYN / Q2 / current-sequence + 1 - does NOT increment counter.
                </div>
              </div>
            )}

            <label className="inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)}
                data-testid="input-is-default" />
              <Star className="h-3.5 w-3.5 text-emerald-600" />
              Set as default for this object type
            </label>

            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => save.mutate()}
              disabled={!name.trim() || !templateString.trim() || !objectTypeId || save.isPending}
              data-testid="save-template-btn">
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
