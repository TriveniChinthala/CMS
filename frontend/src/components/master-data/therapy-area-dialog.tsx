import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";

// The create / edit dialog of Reference Data > Therapy Areas. Shared by that screen and the Master Data hub.

export interface TherapyArea {
  id: number;
  name: string;
  parent_id: number | null;
  status: string;
}

const schema = z.object({
  name: z.string().min(1, "Name is required"),
  parent_id: z.string().optional(),
  status: z.string().min(1),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: TherapyArea, defaults?: { parent_id?: number | null }): FormData {
  const parent = item ? item.parent_id : defaults?.parent_id ?? null;
  return { name: item?.name ?? "", parent_id: parent != null ? String(parent) : "", status: item?.status ?? "active" };
}

export interface TherapyAreaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The therapy area being edited; null/undefined = create. */
  editing?: TherapyArea | null;
  /** Called after a successful save, after the dialog has closed itself and refreshed the list. */
  onSaved?: () => void;
  /** Values a new therapy area starts with (the hub's "Add sub-area" gives its parent). */
  defaults?: { parent_id?: number | null };
  /** Keep the parent as given in `defaults`: it cannot be changed. */
  lockParent?: boolean;
}

export function TherapyAreaDialog({ open, onOpenChange, editing = null, onSaved, defaults, lockParent }: TherapyAreaDialogProps) {
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  const { data: areas = [] } = useQuery({
    queryKey: ["therapy-areas"],
    queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas"),
  });

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  useEffect(() => {
    if (open) { form.reset(toForm(editing ?? undefined, defaults)); setServerError(null); }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = { name: data.name, parent_id: data.parent_id ? parseInt(data.parent_id, 10) : null, status: data.status };
      return editing
        ? apiPut(`/api/admin/reference/therapy-areas/${editing.id}`, payload)
        : apiPost("/api/admin/reference/therapy-areas", payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["therapy-areas"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setServerError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(96vw,36rem)] overflow-hidden sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Therapy Area" : "New Therapy Area"}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
            <FormField control={form.control} name="name" render={({ field }) => (
              <FormItem>
                <FormLabel>Name <span className="text-destructive">*</span></FormLabel>
                <FormControl><Input placeholder="e.g. Diabetes" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="parent_id" render={({ field }) => (
              <FormItem>
                <FormLabel>Parent Therapy Area</FormLabel>
                <FormControl>
                  <SearchableSelect
                    value={field.value ? String(field.value) : ""}
                    onChange={field.onChange}
                    options={activeOnly(areas, editing?.parent_id)
                      .filter((a) => a.id !== editing?.id)
                      .map((a) => ({ value: String(a.id), label: a.name }))}
                    placeholder="None (top-level)"
                    searchPlaceholder="Search therapy area…"
                    emptyLabel="No therapy areas found."
                    noneLabel={lockParent ? undefined : "None (top-level)"}
                    disabled={lockParent && !editing}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="status" render={({ field }) => (
              <FormItem>
                <FormLabel>Status</FormLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <FormControl><SelectTrigger><SelectValue /></SelectTrigger></FormControl>
                  <SelectContent>
                    <SelectItem value="active">Active</SelectItem>
                    <SelectItem value="inactive">Inactive</SelectItem>
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )} />
            {serverError && <p className="text-xs text-destructive">{serverError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={!form.formState.isValid || saveMutation.isPending}>
                {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
