import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Plus, Pencil, Trash2, Loader2, Boxes } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Form, FormControl, FormField, FormItem, FormLabel, FormMessage,
} from "@/components/ui/form";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  HoverCard, HoverCardContent, HoverCardTrigger,
} from "@/components/ui/hover-card";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";

interface DocumentTypeMini {
  id: number;
  type_label: string;
  category: string | null;
}

interface ObjectType {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
  id_prefix: string;
  default_expiry_months: number;
  description: string | null;
  /** The content type of the documents created under it; null = not classified (treated as promotional). */
  content_type_flag: "promotional" | "non_promotional" | null;
  field_count: number;
  created_at: string;
  document_type_ids: number[];
  document_types: DocumentTypeMini[];
}

interface DocumentTypeOption {
  id: number;
  type_label: string;
  category: string | null;
  is_active: number;
}

const UNCATEGORIZED = "Uncategorized";

// CMS-210: which Document Types (content_taxonomy) may be picked on the New
// Document form once this Content Type is selected — configured by category
// (e.g. "Material"), not by hand-picking individual document types.
function CategoryMultiSelect({
  options,
  selectedIds,
  onChange,
}: {
  options: DocumentTypeOption[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
}) {
  const categories = useMemo(() => {
    const m = new Map<string, DocumentTypeOption[]>();
    for (const o of options) {
      const key = o.category ?? UNCATEGORIZED;
      const list = m.get(key) ?? [];
      list.push(o);
      m.set(key, list);
    }
    return Array.from(m.entries())
      .map(([category, types]) => ({ category, types }))
      .sort((a, b) => a.category.localeCompare(b.category));
  }, [options]);

  const selectedSet = new Set(selectedIds);
  const toggleCategory = (types: DocumentTypeOption[], nextChecked: boolean) => {
    const ids = types.map((t) => t.id);
    onChange(
      nextChecked
        ? Array.from(new Set([...selectedIds, ...ids]))
        : selectedIds.filter((id) => !ids.includes(id)),
    );
  };

  return (
    <div className="mt-1 space-y-1.5 rounded-md border border-input p-2">
      {categories.length === 0 ? (
        <p className="px-1 py-1 text-xs text-muted-foreground">No document types defined yet.</p>
      ) : categories.map(({ category, types }) => {
        const selectedCount = types.filter((t) => selectedSet.has(t.id)).length;
        const state: boolean | "indeterminate" =
          selectedCount === 0 ? false : selectedCount === types.length ? true : "indeterminate";
        return (
          <label key={category} className="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-muted/50">
            <Checkbox
              checked={state}
              onCheckedChange={(next) => toggleCategory(types, next !== false)}
            />
            <span className="font-medium">{category}</span>
            <span className="text-xs text-muted-foreground">
              ({selectedCount}/{types.length})
            </span>
          </label>
        );
      })}
    </div>
  );
}

function DocumentTypesCell({ objectType }: { objectType: ObjectType }) {
  const byCategory = useMemo(() => {
    const m = new Map<string, DocumentTypeMini[]>();
    for (const d of objectType.document_types ?? []) {
      const key = d.category ?? UNCATEGORIZED;
      const list = m.get(key) ?? [];
      list.push(d);
      m.set(key, list);
    }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [objectType.document_types]);

  if (byCategory.length === 0) {
    return <span className="text-xs text-muted-foreground">None configured</span>;
  }

  return (
    <HoverCard openDelay={120} closeDelay={80}>
      <HoverCardTrigger asChild>
        <div className="flex flex-wrap gap-1 cursor-default">
          {byCategory.map(([category]) => (
            <Badge key={category} variant="secondary" className="font-normal">{category}</Badge>
          ))}
        </div>
      </HoverCardTrigger>
      <HoverCardContent align="start" className="z-[60] w-64 p-3">
        <p className="mb-2 text-xs font-semibold text-foreground">
          Document types for {objectType.name}
        </p>
        <div className="cms-scrollbar max-h-56 space-y-2 overflow-y-auto text-sm">
          {byCategory.map(([category, types]) => (
            <div key={category}>
              <p className="text-xs font-medium text-muted-foreground">{category}</p>
              <ul className="ml-2">
                {types.map((t) => <li key={t.id}>{t.type_label}</li>)}
              </ul>
            </div>
          ))}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

const schema = z.object({
  name: z.string().min(1, "Name is required"),
  slug: z.string().optional(),
  icon: z.string().optional(),
  id_prefix: z.string().min(1, "ID prefix is required"),
  default_expiry_months: z.string().optional(),
  description: z.string().optional(),
  content_type_flag: z.enum(["", "promotional", "non_promotional"]),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: ObjectType): FormData {
  return {
    name: item?.name ?? "",
    slug: item?.slug ?? "",
    icon: item?.icon ?? "",
    id_prefix: item?.id_prefix ?? "",
    default_expiry_months: item?.default_expiry_months != null ? String(item.default_expiry_months) : "24",
    description: item?.description ?? "",
    content_type_flag: item?.content_type_flag ?? "",
  };
}

function toPayload(data: FormData) {
  return {
    name: data.name,
    slug: data.slug || undefined,
    icon: data.icon || null,
    id_prefix: data.id_prefix,
    default_expiry_months: data.default_expiry_months ? parseInt(data.default_expiry_months, 10) : 24,
    description: data.description || null,
    content_type_flag: data.content_type_flag || null,
  };
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function ObjectTypes() {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ObjectType | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [documentTypeIds, setDocumentTypeIds] = useState<number[]>([]);

  const { data: items = [], isLoading } = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectType[]>("/api/admin/object-types"),
  });

  const { data: documentTypeOptions = [] } = useQuery({
    queryKey: ["admin", "content-types-all"],
    queryFn: () => apiFetch<DocumentTypeOption[]>("/api/admin/reference/content-types"),
  });

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  useEffect(() => {
    if (open) {
      form.reset(toForm(editing ?? undefined));
      setDocumentTypeIds(editing?.document_type_ids ?? []);
      setServerError(null);
    }
  }, [open, editing]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["object-types"] });

  const saveMutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = { ...toPayload(data), document_type_ids: documentTypeIds };
      return editing
        ? apiPut(`/api/admin/object-types/${editing.id}`, payload)
        : apiPost("/api/admin/object-types", payload);
    },
    onSuccess: () => { invalidate(); setOpen(false); },
    onError: (e: Error) => setServerError(e.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/admin/object-types/${id}`),
    onSuccess: invalidate,
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const onDelete = async (o: ObjectType) => {
    if (await confirm({ title: `Delete content type "${o.name}" and all ${o.field_count} field(s)?`, confirmLabel: "Delete" })) {
      deleteMutation.mutate(o.id);
    }
  };

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Content Types</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Define the content types your tenant captures and the fields each one has.
          </p>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }} className="gap-1.5">
          <Plus className="h-4 w-4" /> New Content Type
        </Button>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Slug</TableHead>
              <TableHead>ID Prefix</TableHead>
              <TableHead>Fields</TableHead>
              <TableHead>Classification</TableHead>
              <TableHead>Document Types</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">Loading…</TableCell></TableRow>
            ) : items.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">No content types yet. Click + New Content Type to add one.</TableCell></TableRow>
            ) : items.map((o) => (
              <TableRow key={o.id}>
                <TableCell className="font-medium">
                  <Link to={`/app/admin/object-types/${o.id}`} className="inline-flex items-center gap-2 text-primary hover:underline">
                    <Boxes className="h-3.5 w-3.5" />
                    {o.name}
                  </Link>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground font-mono">{o.slug}</TableCell>
                <TableCell className="text-sm font-mono">{o.id_prefix}</TableCell>
                <TableCell className="text-sm">{o.field_count}</TableCell>
                <TableCell>
                  {o.content_type_flag === "non_promotional" ? <Badge variant="outline" className="font-normal">Non-promotional</Badge>
                    : o.content_type_flag === "promotional" ? <Badge variant="outline" className="font-normal">Promotional</Badge>
                      : <span className="text-xs text-muted-foreground" title="Documents created under it count as promotional. Set it with the pencil.">Not classified</span>}
                </TableCell>
                <TableCell><DocumentTypesCell objectType={o} /></TableCell>
                <TableCell className="text-sm text-muted-foreground">{fmtDate(o.created_at)}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-1 justify-end">
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => { setEditing(o); setOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive hover:text-destructive" onClick={() => onDelete(o)}>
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
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Content Type" : "New Content Type"}</DialogTitle>
          </DialogHeader>
          <Form {...form}>
            <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
              <FormField control={form.control} name="name" render={({ field }) => (
                <FormItem>
                  <FormLabel>Name <span className="text-destructive">*</span></FormLabel>
                  <FormControl><Input placeholder="e.g. Promotional Material" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="slug" render={({ field }) => (
                <FormItem>
                  <FormLabel>Slug</FormLabel>
                  <FormControl><Input placeholder={editing ? "" : "auto-generated from name"} {...field} /></FormControl>
                  <p className="text-xs text-muted-foreground">Leave blank to auto-generate. Lowercase letters, numbers and dashes only.</p>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="id_prefix" render={({ field }) => (
                <FormItem>
                  <FormLabel>ID Prefix <span className="text-destructive">*</span></FormLabel>
                  <FormControl><Input placeholder="e.g. HET" {...field} /></FormControl>
                  <p className="text-xs text-muted-foreground">Used to generate document numbers like HET-2026-0001.</p>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="icon" render={({ field }) => (
                <FormItem>
                  <FormLabel>Icon</FormLabel>
                  <FormControl><Input placeholder="Lucide icon name, e.g. FileText" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="default_expiry_months" render={({ field }) => (
                <FormItem>
                  <FormLabel>Default Expiry (months)</FormLabel>
                  <FormControl><Input type="number" placeholder="24" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="content_type_flag" render={({ field }) => (
                <FormItem>
                  <FormLabel>Content classification</FormLabel>
                  <Select value={field.value === "" ? "none" : field.value} onValueChange={(v) => field.onChange(v === "none" ? "" : v)}>
                    <FormControl><SelectTrigger data-testid="select-content-classification"><SelectValue /></SelectTrigger></FormControl>
                    <SelectContent>
                      <SelectItem value="promotional">Promotional</SelectItem>
                      <SelectItem value="non_promotional">Non-promotional</SelectItem>
                      <SelectItem value="none">Not classified (counts as promotional)</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    Every document created under this content type takes this classification. The document type chosen never changes it.
                  </p>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="description" render={({ field }) => (
                <FormItem>
                  <FormLabel>Description</FormLabel>
                  <FormControl><Textarea rows={3} placeholder="Optional" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <div>
                <label className="text-sm font-medium">Document Type Categories</label>
                <CategoryMultiSelect
                  options={documentTypeOptions}
                  selectedIds={documentTypeIds}
                  onChange={setDocumentTypeIds}
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  Checking a category allows every document type under it when creating a document of this content type.
                </p>
              </div>
              {serverError && <p className="text-xs text-destructive">{serverError}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
                <Button type="submit" disabled={!form.formState.isValid || saveMutation.isPending}>
                  {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}
