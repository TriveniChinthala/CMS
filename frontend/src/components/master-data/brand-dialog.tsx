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
import { SearchableSelect, SearchableMultiSelect } from "@/components/ui/searchable-select";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiPost, apiPut } from "@/lib/api";
import { activeOnly } from "@/lib/reference-status";

// The create / edit dialog of Reference Data > Brands. Shared by that screen and the Master Data hub.
//
// A brand is the main record of the hierarchy: Brand → Molecule → Therapy Area. Its therapy area and molecule are
// required (the therapy area narrows the molecule list; the molecule is what is stored). A tenant with the product master
// on (platform admin) can give each product its own molecule and therapy area as well; the brand keeps its own.

export interface Brand {
  id: number;
  name: string;
  status: string;
  launch_year: number | null;
  registered_countries: string[];
  molecule_id: number | null;
  molecule_name: string | null;
}

interface Molecule {
  id: number;
  inn_name: string;
  therapy_area_id: number | null;
  therapy_area_name: string | null;
  status?: string;
}

interface TherapyArea {
  id: number;
  name: string;
  status?: string;
}

interface Country {
  id: number;
  country_code: string;
  country_name: string | null;
  is_home: boolean;
}

const schema = z.object({
  name: z.string().min(1, "Name is required"),
  therapy_area_id: z.string().min(1, "Therapy Area is required"),
  molecule_id: z.string().min(1, "Molecule is required"),
  status: z.string().min(1),
  launch_year: z.string().optional(),
  registered_countries: z.array(z.string()).default([]),
});
type FormData = z.infer<typeof schema>;

export interface BrandDefaults {
  therapy_area_id?: number | null;
  molecule_id?: number | null;
}
export interface BrandLocks { therapyArea?: boolean; molecule?: boolean }

function toForm(item?: Brand, molecules: Molecule[] = [], defaults?: BrandDefaults): FormData {
  const moleculeId = item ? item.molecule_id : defaults?.molecule_id ?? null;
  const molecule = moleculeId != null ? molecules.find((m) => m.id === moleculeId) : undefined;
  const therapyAreaId = molecule?.therapy_area_id ?? (item ? null : defaults?.therapy_area_id ?? null);
  return {
    name: item?.name ?? "",
    therapy_area_id: therapyAreaId != null ? String(therapyAreaId) : "",
    molecule_id: moleculeId != null ? String(moleculeId) : "",
    status: item?.status ?? "active",
    launch_year: item?.launch_year != null ? String(item.launch_year) : "",
    registered_countries: item?.registered_countries ?? [],
  };
}

function toPayload(data: FormData) {
  return {
    name: data.name,
    molecule_id: Number(data.molecule_id),
    status: data.status,
    launch_year: data.launch_year ? parseInt(data.launch_year, 10) : null,
    registered_countries: data.registered_countries
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  };
}

export interface BrandDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The brand being edited; null/undefined = create. */
  editing?: Brand | null;
  /** Called after a successful save, after the dialog has closed itself and refreshed the list. */
  onSaved?: () => void;
  /** Values a new brand starts with (the hub's "Add brand" under a molecule gives its molecule and therapy area). */
  defaults?: BrandDefaults;
  /** Keep the therapy area or the molecule as given in `defaults`: it cannot be changed. */
  lock?: BrandLocks;
}

export function BrandDialog({ open, onOpenChange, editing = null, onSaved, defaults, lock }: BrandDialogProps) {
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  const { data: countries = [] } = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });
  const { data: allMolecules = [] } = useQuery({
    queryKey: ["molecules"],
    queryFn: () => apiFetch<Molecule[]>("/api/admin/reference/molecules"),
  });
  const { data: allTherapyAreas = [] } = useQuery({
    queryKey: ["therapy-areas"],
    queryFn: () => apiFetch<TherapyArea[]>("/api/admin/reference/therapy-areas"),
  });

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  const selectedTherapyAreaId = form.watch("therapy_area_id");
  const selectedMoleculeId = form.watch("molecule_id");
  // Inactive values are not offered; the one the brand already has stays selectable.
  const therapyAreas = activeOnly(allTherapyAreas, [selectedTherapyAreaId]);
  const molecules = activeOnly(allMolecules, [editing?.molecule_id, selectedMoleculeId]);
  const moleculesForTherapy = molecules.filter((m) => (selectedTherapyAreaId ? String(m.therapy_area_id) === selectedTherapyAreaId : false));
  const fixed = (k: keyof BrandLocks) => Boolean(lock?.[k] && !editing);

  useEffect(() => {
    if (open) { form.reset(toForm(editing ?? undefined, allMolecules, defaults)); setServerError(null); }
  }, [open, editing, allMolecules]);

  const saveMutation = useMutation({
    mutationFn: (data: FormData) =>
      editing
        ? apiPut(`/api/admin/reference/brands/${editing.id}`, toPayload(data))
        : apiPost("/api/admin/reference/brands", toPayload(data)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["brands"] });
      onOpenChange(false);
      onSaved?.();
    },
    onError: (e: Error) => setServerError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(96vw,42rem)] overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Brand" : "New Brand"}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
            <FormField control={form.control} name="name" render={({ field }) => (
              <FormItem>
                <FormLabel>Name <span className="text-destructive">*</span></FormLabel>
                <FormControl><Input placeholder="e.g. Empazox-L" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="therapy_area_id" render={({ field }) => (
              <FormItem>
                <FormLabel>Therapy Area <span className="text-destructive">*</span></FormLabel>
                <FormControl>
                  <SearchableSelect
                    value={field.value}
                    onChange={(value) => {
                      field.onChange(value);
                      form.setValue("molecule_id", "", { shouldValidate: true });
                    }}
                    options={therapyAreas.map((ta) => ({ value: String(ta.id), label: ta.name }))}
                    placeholder="Select a therapy area"
                    searchPlaceholder="Search therapy area…"
                    emptyLabel="No therapy areas found."
                    disabled={fixed("therapyArea")}
                    testId="select-brand-therapy-area"
                  />
                </FormControl>
                {therapyAreas.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No therapy areas available. Add one under Reference Data → Therapy Areas first.
                  </p>
                )}
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="molecule_id" render={({ field }) => (
              <FormItem>
                <FormLabel>Molecule <span className="text-destructive">*</span></FormLabel>
                <FormControl>
                  <SearchableSelect
                    value={field.value}
                    onChange={field.onChange}
                    options={moleculesForTherapy.map((molecule) => ({ value: String(molecule.id), label: molecule.inn_name }))}
                    placeholder={!selectedTherapyAreaId ? "Select a Therapy Area first" : "Select a molecule"}
                    searchPlaceholder="Search molecule…"
                    emptyLabel="No molecules found."
                    disabled={!selectedTherapyAreaId || fixed("molecule")}
                    testId="select-brand-molecule"
                  />
                </FormControl>
                {selectedTherapyAreaId && moleculesForTherapy.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No molecules for this Therapy Area. Add one under Reference Data → Molecules first.
                  </p>
                )}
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
                    <SelectItem value="discontinued">Discontinued</SelectItem>
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="launch_year" render={({ field }) => (
              <FormItem>
                <FormLabel>Launch Year</FormLabel>
                <FormControl><Input type="number" placeholder="e.g. 2024" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="registered_countries" render={({ field }) => {
              const selected = (field.value ?? []).map((code) => code.toUpperCase());
              const registryCodes = new Set(countries.map((c) => c.country_code.toUpperCase()));
              const legacyCodes = selected.filter((code) => !registryCodes.has(code));
              const countryOptions = [
                ...countries.map((c) => {
                  const code = c.country_code.toUpperCase();
                  return {
                    value: code,
                    label: c.country_name ? `${code} — ${c.country_name}` : code,
                    keywords: `${c.country_name ?? ""} ${c.is_home ? "home" : ""}`,
                    description: c.is_home
                      ? <Badge variant="secondary" className="text-[10px]">Home</Badge>
                      : undefined,
                  };
                }),
                ...legacyCodes.map((code) => ({
                  value: code,
                  label: `${code} (legacy — not in registry)`,
                  keywords: "legacy",
                })),
              ];
              return (
                <FormItem>
                  <FormLabel>Registered Countries</FormLabel>
                  {countries.length === 0 && legacyCodes.length === 0 ? (
                    <p className="text-xs text-muted-foreground rounded-md border border-dashed p-3">
                      No countries in the registry yet. Add countries under Reference Data → Countries first.
                    </p>
                  ) : (
                    <FormControl>
                      <SearchableMultiSelect
                        values={selected}
                        onChange={field.onChange}
                        options={countryOptions}
                        placeholder="Search and select countries…"
                        searchPlaceholder="Search country code or name…"
                        emptyLabel="No countries found."
                        selectedSummary={(count) =>
                          `${count} countr${count === 1 ? "y" : "ies"} selected`
                        }
                      />
                    </FormControl>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Select ISO 3166-1 alpha-3 codes from the countries registry
                    {selected.length > 0 && ` · Selected: ${selected.join(", ")}`}
                  </p>
                  <FormMessage />
                </FormItem>
              );
            }} />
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
