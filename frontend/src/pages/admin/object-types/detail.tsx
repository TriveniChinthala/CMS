import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, Plus, Pencil, Trash2, ChevronUp, ChevronDown, Loader2, AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Tabs, TabsList, TabsTrigger, TabsContent,
} from "@/components/ui/tabs";
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel,
  SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";
import {
  FIELD_TYPE_GROUPS, labelForFieldType,
  DEFAULT_CONFIG, NO_CONFIG_TYPES, NO_CONFIG_SOURCE_LABEL,
} from "@/lib/field-types";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

interface ObjectType {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
  id_prefix: string;
  default_expiry_months: number;
  description: string | null;
}

interface FieldDef {
  id: number;
  object_type_id: number;
  name: string;
  slug: string;
  field_type: string;
  required: boolean;
  order_index: number;
  config_json: Record<string, unknown>;
}

export default function ObjectTypeDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const objectTypeId = Number(id);

  const { data: ot, isLoading: otLoading } = useQuery({
    queryKey: ["object-type", objectTypeId],
    queryFn: () => apiFetch<ObjectType>(`/api/admin/object-types/${objectTypeId}`),
    enabled: Number.isFinite(objectTypeId),
  });

  if (otLoading) return <div className="p-8 text-sm text-muted-foreground">Loading…</div>;
  if (!ot) return <div className="p-8 text-sm text-destructive">Content type not found.</div>;

  return (
    <div className="p-8 max-w-4xl">
      <Link to="/app/admin/object-types" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mb-3">
        <ArrowLeft className="h-3.5 w-3.5" /> Back to Content Types
      </Link>
      <div className="mb-6">
        <h1 className="text-xl font-bold text-foreground">{ot.name}</h1>
        <p className="text-sm text-muted-foreground mt-0.5 font-mono">{ot.slug}</p>
      </div>

      <Tabs defaultValue="properties">
        <TabsList>
          <TabsTrigger value="properties">Properties</TabsTrigger>
          <TabsTrigger value="fields">Fields</TabsTrigger>
        </TabsList>
        <TabsContent value="properties" className="mt-6">
          <PropertiesTab ot={ot} onSaved={() => {
            qc.invalidateQueries({ queryKey: ["object-type", objectTypeId] });
            qc.invalidateQueries({ queryKey: ["object-types"] });
          }} onDeleted={() => navigate("/app/admin/object-types")} />
        </TabsContent>
        <TabsContent value="fields" className="mt-6">
          <FieldsTab objectTypeId={objectTypeId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function PropertiesTab({ ot, onSaved, onDeleted }: { ot: ObjectType; onSaved: () => void; onDeleted: () => void }) {
  const { confirm, dialog } = useConfirm();
  const [name, setName] = useState(ot.name);
  const [slug, setSlug] = useState(ot.slug);
  const [slugEditable, setSlugEditable] = useState(false);
  const [icon, setIcon] = useState(ot.icon ?? "");
  const [idPrefix, setIdPrefix] = useState(ot.id_prefix);
  const [defaultExpiry, setDefaultExpiry] = useState(String(ot.default_expiry_months));
  const [description, setDescription] = useState(ot.description ?? "");
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => apiPut(`/api/admin/object-types/${ot.id}`, {
      name, slug: slugEditable ? slug : undefined, icon: icon || null,
      id_prefix: idPrefix, default_expiry_months: parseInt(defaultExpiry, 10) || 24,
      description: description || null,
    }),
    onSuccess: () => { setError(null); setSlugEditable(false); onSaved(); },
    onError: (e: Error) => setError(e.message),
  });

  const del = useMutation({
    mutationFn: () => apiDelete(`/api/admin/object-types/${ot.id}`),
    onSuccess: onDeleted,
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-4 max-w-xl">
      <div>
        <label className="text-xs font-medium text-foreground">Name</label>
        <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1" />
      </div>

      <div>
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-foreground">Slug</label>
          <Button size="sm" variant="ghost" className="h-6 text-xs"
            onClick={() => setSlugEditable((v) => !v)}>
            {slugEditable ? "Cancel edit" : "Edit slug"}
          </Button>
        </div>
        <Input value={slug} onChange={(e) => setSlug(e.target.value)} readOnly={!slugEditable} className="mt-1 font-mono" />
        {slugEditable && (
          <p className="text-xs text-amber-600 dark:text-amber-400 mt-1 flex items-center gap-1">
            <AlertTriangle className="h-3 w-3" /> Changing slug may break existing references.
          </p>
        )}
      </div>

      <div>
        <label className="text-xs font-medium text-foreground">Icon</label>
        <Input value={icon} onChange={(e) => setIcon(e.target.value)} placeholder="Lucide icon name, e.g. FileText" className="mt-1" />
      </div>

      <div>
        <label className="text-xs font-medium text-foreground">ID Prefix</label>
        <Input value={idPrefix} onChange={(e) => setIdPrefix(e.target.value)} className="mt-1" />
      </div>

      <div>
        <label className="text-xs font-medium text-foreground">Default Expiry (months)</label>
        <Input type="number" value={defaultExpiry} onChange={(e) => setDefaultExpiry(e.target.value)} className="mt-1" />
      </div>

      <div>
        <label className="text-xs font-medium text-foreground">Description</label>
        <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} className="mt-1" />
      </div>

      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="flex items-center justify-between pt-2 border-t border-border">
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive"
          onClick={async () => { if (await confirm({ title: `Delete content type "${ot.name}"?`, confirmLabel: "Delete" })) del.mutate(); }}>
          <Trash2 className="h-3.5 w-3.5 mr-1.5" /> Delete content type
        </Button>
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
        </Button>
      </div>
      {dialog}
    </div>
  );
}

function FieldsTab({ objectTypeId }: { objectTypeId: number }) {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingField, setEditingField] = useState<FieldDef | null>(null);

  const { data: fields = [], isLoading } = useQuery({
    queryKey: ["fields", objectTypeId],
    queryFn: () => apiFetch<FieldDef[]>(`/api/admin/object-types/${objectTypeId}/fields`),
  });

  const reorder = useMutation({
    mutationFn: (items: Array<{ id: number; order_index: number }>) =>
      apiPut(`/api/admin/object-types/${objectTypeId}/fields/reorder`, items),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["fields", objectTypeId] }),
  });

  const del = useMutation({
    mutationFn: (fieldId: number) => apiDelete(`/api/admin/object-types/${objectTypeId}/fields/${fieldId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["fields", objectTypeId] }),
  });

  const move = (index: number, direction: -1 | 1) => {
    const next = index + direction;
    if (next < 0 || next >= fields.length) return;
    const reordered = [...fields];
    [reordered[index], reordered[next]] = [reordered[next], reordered[index]];
    reorder.mutate(reordered.map((f, i) => ({ id: f.id, order_index: i })));
  };

  const onDelete = async (f: FieldDef) => {
    if (await confirm({ title: `Delete field "${f.name}"?`, confirmLabel: "Delete" })) del.mutate(f.id);
  };

  return (
    <div>
      <div className="flex items-start justify-between mb-4">
        <p className="text-sm text-muted-foreground">
          Fields define what data each document of this type captures.
        </p>
        <Button size="sm" onClick={() => { setEditingField(null); setDialogOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> Add Field
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card divide-y divide-border">
        {isLoading ? (
          <div className="p-8 text-center text-sm text-muted-foreground">Loading…</div>
        ) : fields.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">No fields yet. Click + Add Field.</div>
        ) : fields.map((f, i) => (
          <div key={f.id} className="flex items-center gap-3 px-4 py-3" data-testid={`field-row-${f.slug}`}>
            <div className="flex flex-col">
              <Button size="icon" variant="ghost" className="h-5 w-5"
                disabled={i === 0 || reorder.isPending}
                onClick={() => move(i, -1)} aria-label={`Move ${f.name} up`}>
                <ChevronUp className="h-3.5 w-3.5" />
              </Button>
              <Button size="icon" variant="ghost" className="h-5 w-5"
                disabled={i === fields.length - 1 || reorder.isPending}
                onClick={() => move(i, 1)} aria-label={`Move ${f.name} down`}>
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-foreground">{f.name}</div>
              <div className="text-xs text-muted-foreground font-mono">{f.slug}</div>
            </div>
            <Badge variant="secondary" className="text-xs">{labelForFieldType(f.field_type)}</Badge>
            {f.required && <Badge variant="default" className="text-xs">required</Badge>}
            <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditingField(f); setDialogOpen(true); }}>
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" onClick={() => onDelete(f)}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>

      <FieldDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        objectTypeId={objectTypeId}
        editing={editingField}
        onSaved={() => {
          qc.invalidateQueries({ queryKey: ["fields", objectTypeId] });
          setDialogOpen(false);
        }}
      />
      {dialog}
    </div>
  );
}

function FieldDialog({
  open, onOpenChange, objectTypeId, editing, onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  objectTypeId: number;
  editing: FieldDef | null;
  onSaved: () => void;
}) {
  // The Product Picker field type exists only while the tenant's product master is on (platform admin).
  const productsOn = useProductsEnabled();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [fieldType, setFieldType] = useState<string>("text");
  const [required, setRequired] = useState(false);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);

  const { data: otherObjectTypes = [] } = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<Array<{ id: number; slug: string; name: string }>>("/api/admin/object-types"),
  });

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setSlug(editing?.slug ?? "");
      setFieldType(editing?.field_type ?? "text");
      setRequired(editing?.required ?? false);
      setConfig(editing?.config_json ?? { ...(DEFAULT_CONFIG.text ?? {}) });
      setError(null);
    }
  }, [open, editing]);

  // When the user changes field_type on create, seed a sensible default config.
  useEffect(() => {
    if (!open || editing) return;
    setConfig({ ...(DEFAULT_CONFIG[fieldType] ?? {}) });
  }, [fieldType, open, editing]);

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        name, slug: editing ? undefined : (slug || undefined),
        field_type: fieldType, required, config_json: config,
      };
      return editing
        ? apiPut(`/api/admin/object-types/${objectTypeId}/fields/${editing.id}`, payload)
        : apiPost(`/api/admin/object-types/${objectTypeId}/fields`, payload);
    },
    onSuccess: onSaved,
    onError: (e: Error) => setError(e.message),
  });

  const autoSlug = useMemo(
    () => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
    [name],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Field" : "Add Field"}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <label className="text-xs font-medium">Field Name <span className="text-destructive">*</span></label>
            <Input value={name} onChange={(e) => {
              setName(e.target.value);
              if (!editing) setSlug("");
            }} placeholder="e.g. Brand" className="mt-1" />
          </div>

          <div>
            <label className="text-xs font-medium">Slug</label>
            <Input
              value={editing ? editing.slug : (slug || autoSlug)}
              onChange={(e) => setSlug(e.target.value)}
              readOnly={!!editing}
              placeholder="auto-generated from name"
              className="mt-1 font-mono"
            />
            {editing && (
              <p className="text-xs text-muted-foreground mt-1">Slug cannot be changed after creation.</p>
            )}
          </div>

          <div>
            <label className="text-xs font-medium">Field Type</label>
            <Select value={fieldType} onValueChange={(v) => setFieldType(v)}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {FIELD_TYPE_GROUPS.map((g) => (
                  <SelectGroup key={g.label}>
                    <SelectLabel>{g.label}</SelectLabel>
                    {g.types.filter((t) => productsOn || t.value !== "product_picker" || t.value === fieldType).map((t) => (
                      <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
            <div>
              <div className="text-xs font-medium">Required</div>
              <div className="text-[11px] text-muted-foreground">Documents must have a value for this field.</div>
            </div>
            <Switch checked={required} onCheckedChange={setRequired} />
          </div>

          <FieldConfigEditor
            fieldType={fieldType}
            config={config}
            onChange={setConfig}
            otherObjectTypes={otherObjectTypes.filter((o) => o.id !== objectTypeId)}
          />

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={!name.trim() || save.isPending}>
            {save.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FieldConfigEditor({
  fieldType, config, onChange, otherObjectTypes,
}: {
  fieldType: string;
  config: Record<string, unknown>;
  onChange: (c: Record<string, unknown>) => void;
  otherObjectTypes: Array<{ id: number; slug: string; name: string }>;
}) {
  const set = (k: string, v: unknown) => onChange({ ...config, [k]: v });

  if (NO_CONFIG_TYPES.has(fieldType)) {
    return (
      <div className="rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
        This field resolves at render time from your tenant's {NO_CONFIG_SOURCE_LABEL[fieldType] ?? "data"}. No configuration needed.
      </div>
    );
  }

  if (fieldType === "text" || fieldType === "long_text") {
    return (
      <div>
        <label className="text-xs font-medium">Max Length</label>
        <Input type="number" value={String(config.maxLength ?? "")}
          onChange={(e) => set("maxLength", e.target.value ? parseInt(e.target.value, 10) : null)}
          className="mt-1" />
      </div>
    );
  }

  if (fieldType === "number") {
    return (
      <div className="grid grid-cols-3 gap-3">
        <div>
          <label className="text-xs font-medium">Min</label>
          <Input type="number" value={config.min == null ? "" : String(config.min)}
            onChange={(e) => set("min", e.target.value ? parseFloat(e.target.value) : null)}
            className="mt-1" />
        </div>
        <div>
          <label className="text-xs font-medium">Max</label>
          <Input type="number" value={config.max == null ? "" : String(config.max)}
            onChange={(e) => set("max", e.target.value ? parseFloat(e.target.value) : null)}
            className="mt-1" />
        </div>
        <div>
          <label className="text-xs font-medium">Step</label>
          <Input type="number" value={config.step == null ? "" : String(config.step)}
            onChange={(e) => set("step", e.target.value ? parseFloat(e.target.value) : null)}
            className="mt-1" />
        </div>
      </div>
    );
  }

  if (fieldType === "date") {
    return (
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-medium">Min Date</label>
          <Input type="date" value={typeof config.min === "string" ? config.min : ""}
            onChange={(e) => set("min", e.target.value || null)} className="mt-1" />
        </div>
        <div>
          <label className="text-xs font-medium">Max Date</label>
          <Input type="date" value={typeof config.max === "string" ? config.max : ""}
            onChange={(e) => set("max", e.target.value || null)} className="mt-1" />
        </div>
      </div>
    );
  }

  if (fieldType === "single_select" || fieldType === "multi_select") {
    const options = Array.isArray(config.options) ? (config.options as string[]) : [];
    return (
      <div>
        <label className="text-xs font-medium">Options</label>
        <Textarea
          rows={5}
          value={options.join("\n")}
          onChange={(e) => set("options", e.target.value.split("\n").map((s) => s.trim()).filter(Boolean))}
          placeholder="Enter options, one per line"
          className="mt-1 font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground mt-1">One option per line.</p>
      </div>
    );
  }

  if (fieldType === "audience_picker" || fieldType === "channel_picker") {
    const choices = Array.isArray(config.choices) ? (config.choices as string[]) : [];
    return (
      <div>
        <label className="text-xs font-medium">Choices</label>
        <Textarea
          rows={5}
          value={choices.join("\n")}
          onChange={(e) => set("choices", e.target.value.split("\n").map((s) => s.trim()).filter(Boolean))}
          placeholder="One choice per line"
          className="mt-1 font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground mt-1">
          Tenant-configurable. Edit or remove the pre-populated defaults as needed.
        </p>
      </div>
    );
  }

  if (fieldType === "lookup") {
    const target = typeof config.target_object_type_slug === "string" ? config.target_object_type_slug : "";
    return (
      <div>
        <label className="text-xs font-medium">Target Object Type</label>
        {otherObjectTypes.length === 0 ? (
          <p className="text-xs text-muted-foreground mt-1">
            No other object types exist yet. Create another one first.
          </p>
        ) : (
          <Select value={target} onValueChange={(v) => set("target_object_type_slug", v)}>
            <SelectTrigger className="mt-1"><SelectValue placeholder="Select object type" /></SelectTrigger>
            <SelectContent>
              {otherObjectTypes.map((o) => (
                <SelectItem key={o.id} value={o.slug}>{o.name} ({o.slug})</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    );
  }

  return null;
}
