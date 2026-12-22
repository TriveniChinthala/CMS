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
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import type { TherapyArea } from "./therapy-area-dialog";
import { activeOnly } from "@/lib/reference-status";

// The create / edit dialog of Reference Data > Molecules. Shared by that screen and the Master Data hub.

export interface Molecule {
  id: number;
  inn_name: string;
  atc_code: string | null;
  therapy_area_id: number | null;
  therapy_area_name: string | null;
  status: string;
  therapeutic_class: string | null;
  route_of_administration: string | null;
  strengths: string[];
  is_combination: boolean;
  parent_molecule_ids: number[];
}

const schema = z.object({
  inn_name: z.string().min(1, "INN Name is required"),
  atc_code: z.string().optional(),
  therapy_area_id: z.string().optional(),
  status: z.string().min(1),
  therapeutic_class: z.string().optional(),
  route_of_administration: z.string().optional(),
  strengths: z.string().optional(),
  is_combination: z.boolean().default(false),
  parent_molecule_ids: z.string().optional(),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: Molecule, defaults?: { therapy_area_id?: number | null }): FormData {
  const therapyArea = item ? item.therapy_area_id : defaults?.therapy_area_id ?? null;
  return {
    inn_name: item?.inn_name ?? "",
    atc_code: item?.atc_code ?? "",
    therapy_area_id: therapyArea ? String(therapyArea) : "",
    status: item?.status ?? "active",
    therapeutic_class: item?.therapeutic_class ?? "",
    route_of_administration: item?.route_of_administration ?? "",
    strengths: item?.strengths?.join(", ") ?? "",
    is_combination: item?.is_combination ?? false,
    parent_molecule_ids: item?.parent_molecule_ids?.join(", ") ?? "",
  };
}

function toPayload(data: FormData) {
  return {
    inn_name: data.inn_name,
    atc_code: data.atc_code || null,
    therapy_area_id: data.therapy_area_id ? Number(data.therapy_area_id) : null,
    status: data.status,
    therapeutic_class: data.therapeutic_class || null,
    route_of_administration: data.route_of_administration || null,
    strengths: data.strengths ? data.strengths.split(",").map((s) => s.trim()).filter(Boolean) : [],
    is_combination: data.is_combination,
    parent_molecule_ids: data.parent_molecule_ids
      ? data.parent_molecule_ids.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n))
      : [],
  };
}

export interface MoleculeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The molecule being edited; null/undefined = create. */
  editing?: Molecule | null;
  /** Called after a successful save, after the dialog has closed itself and refreshed the list. */
  onSaved?: () => void;
  /** Values a new molecule starts with (the hub's "Add molecule" gives its therapy area). */
  defaults?: { therapy_area_id?: number | null };
  /** Keep the therapy area as given in `defaults`: it cannot be changed. */
  lockTherapyArea?: boolean;
}

export function MoleculeDialog({ open, onOpenChange, editing = null, onSaved, defaults, lockTherapyArea }: MoleculeDialogProps) {
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  const { data: allTherapyAreas = [], isLoading: isLoadingTherapyAreas } = useQuery({
    queryKey: ["therapy-areas"],
    queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas"),
  });
  // An inactive therapy area is not offered; the one the molecule already has stays, so the form can show it.
  const therapyAreas = activeOnly(allTherapyAreas, editing?.therapy_area_id);

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  useEffect(() => {
    if (open) { form.reset(toForm(editing ?? undefined, defaults)); setServerError(null); }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (data: FormData) =>
      editing
        ? apiPut(`/api/admin/reference/molecules/${editing.id}`, toPayload(data))
        : apiPost("/api/admin/reference/molecules", toPayload(data)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["molecules"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setServerError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(96vw,42rem)] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Molecule" : "New Molecule"}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
            <FormField control={form.control} name="inn_name" render={({ field }) => (
              <FormItem>
                <FormLabel>INN Name <span className="text-destructive">*</span></FormLabel>
                <FormControl><Input placeholder="e.g. Empagliflozin" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField control={form.control} name="atc_code" render={({ field }) => (
                <FormItem>
                  <FormLabel>ATC Code</FormLabel>
                  <FormControl><Input placeholder="e.g. A10BK03" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="route_of_administration" render={({ field }) => (
                <FormItem>
                  <FormLabel>Route of Administration</FormLabel>
                  <FormControl><Input placeholder="e.g. Oral" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
            </div>
            <FormField control={form.control} name="therapy_area_id" render={({ field }) => (
              <FormItem>
                <FormLabel>Therapeutic Area</FormLabel>
                <FormControl>
                  <SearchableSelect
                    value={field.value || ""}
                    onChange={field.onChange}
                    options={therapyAreas.map((area) => ({ value: String(area.id), label: area.name }))}
                    placeholder={isLoadingTherapyAreas ? "Loading therapy areas..." : "Select therapy area"}
                    searchPlaceholder="Search therapy area…"
                    emptyLabel="No therapy areas found."
                    noneLabel={lockTherapyArea && !editing ? undefined : "No therapeutic area"}
                    disabled={isLoadingTherapyAreas || (lockTherapyArea && !editing)}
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
            <FormField control={form.control} name="therapeutic_class" render={({ field }) => (
              <FormItem>
                <FormLabel>Therapeutic Class</FormLabel>
                <FormControl><Input placeholder="e.g. SGLT-2 Inhibitor" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="strengths" render={({ field }) => (
              <FormItem>
                <FormLabel>Strengths</FormLabel>
                <FormControl><Input placeholder="10mg, 25mg" {...field} /></FormControl>
                <p className="text-xs text-muted-foreground">Comma-separated values</p>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="is_combination" render={({ field }) => (
              <FormItem className="flex items-center gap-2 space-y-0">
                <FormControl>
                  <Checkbox checked={field.value} onCheckedChange={field.onChange} />
                </FormControl>
                <FormLabel className="font-normal cursor-pointer">Combination product</FormLabel>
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
