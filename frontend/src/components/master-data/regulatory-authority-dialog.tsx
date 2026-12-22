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
import { SearchableSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPut } from "@/lib/api";

interface Country {
  id: number;
  country_code: string;
  country_name: string | null;
}

export interface RegAuth {
  id: number;
  name: string;
  country_code: string | null;
  framework: string | null;
  region: string | null;
}

const schema = z.object({
  name: z.string().min(1, "Name is required"),
  country_code: z.string().optional(),
  framework: z.string().optional(),
  region: z.string().optional(),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: RegAuth): FormData {
  return {
    name: item?.name ?? "",
    country_code: item?.country_code ?? "",
    framework: item?.framework ?? "",
    region: item?.region ?? "",
  };
}

export interface RegulatoryAuthorityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: RegAuth | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function RegulatoryAuthorityDialog({
  open, onOpenChange, editing = null, onSaved,
}: RegulatoryAuthorityDialogProps) {
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  // Same query key / fn as the Regulatory Authorities screen, so the react-query cache is shared.
  const { data: countries = [] } = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
  });

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  useEffect(() => {
    if (open) { form.reset(toForm(editing ?? undefined)); setServerError(null); }
  }, [open, editing]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["regulatory-authorities"] });

  const saveMutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = {
        name: data.name,
        country_code: data.country_code || null,
        framework: data.framework || null,
        region: data.region || null,
      };
      return editing
        ? apiPut(`/api/admin/reference/regulatory-authorities/${editing.id}`, payload)
        : apiPost("/api/admin/reference/regulatory-authorities", payload);
    },
    onSuccess: () => { invalidate(); onOpenChange(false); onSaved?.(); },
    onError: (e: Error) => setServerError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Authority" : "New Regulatory Authority"}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
            <FormField control={form.control} name="name" render={({ field }) => (
              <FormItem>
                <FormLabel>Name <span className="text-destructive">*</span></FormLabel>
                <FormControl><Input placeholder="e.g. Food and Drug Administration" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <div className="grid grid-cols-2 gap-4">
              <FormField control={form.control} name="country_code" render={({ field }) => {
                const selected = (field.value ?? "").toUpperCase();
                const inRegistry = countries.some(
                  (c) => c.country_code.toUpperCase() === selected,
                );
                const countryOptions = [
                  ...(selected && !inRegistry
                    ? [{ value: selected, label: `${selected} (not in registry)` }]
                    : []),
                  ...countries.map((c) => {
                    const code = c.country_code.toUpperCase();
                    return {
                      value: code,
                      label: c.country_name ? `${code} — ${c.country_name}` : code,
                      keywords: c.country_name ?? "",
                    };
                  }),
                ];
                return (
                  <FormItem>
                    <FormLabel>Country Code</FormLabel>
                    <FormControl>
                      <SearchableSelect
                        value={selected}
                        onChange={field.onChange}
                        options={countryOptions}
                        placeholder="Select country"
                        searchPlaceholder="Search country…"
                        emptyLabel="No countries found."
                        noneLabel="No country"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                );
              }} />
              <FormField control={form.control} name="region" render={({ field }) => (
                <FormItem>
                  <FormLabel>Region</FormLabel>
                  <FormControl><Input placeholder="e.g. Americas" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
            </div>
            <FormField control={form.control} name="framework" render={({ field }) => (
              <FormItem>
                <FormLabel>Regulatory Framework</FormLabel>
                <FormControl><Input placeholder="e.g. ICH, EU CTD, ASEAN" {...field} /></FormControl>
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
