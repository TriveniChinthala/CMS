import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import Select, {
  components,
  type MenuListProps,
  type StylesConfig,
} from "react-select";
import { Loader2, ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Checkbox } from "@/components/ui/checkbox";
import { apiPost, apiPut } from "@/lib/api";
import {
  ISO_ALPHA3_OPTIONS,
  isoOptionForCode,
  isValidAlpha3,
  toAlpha3,
  toAsciiCountryName,
  type IsoCountryOption,
} from "@/lib/iso-countries";

export interface Country {
  id: number;
  country_code: string;
  country_name: string | null;
  is_home: boolean;
  /** M13 — set when this row stores a non-canonical spelling (e.g. "IN" for "IND"). */
  alias_of?: string | null;
}

const schema = z.object({
  country_code: z
    .string()
    .trim()
    .toUpperCase()
    .length(3, "Select a standard ISO 3166-1 alpha-3 country code")
    .refine(isValidAlpha3, "Select a standard ISO 3166-1 alpha-3 country code"),
  country_name: z.string().optional(),
  is_home: z.boolean().default(false),
});
type FormData = z.infer<typeof schema>;

function toForm(item?: Country): FormData {
  const code = toAlpha3(item?.country_code);
  const iso = isoOptionForCode(code);
  const rawName = item?.country_name ?? iso?.name ?? "";
  return {
    country_code: code,
    country_name: rawName ? toAsciiCountryName(rawName) : "",
    is_home: item?.is_home ?? false,
  };
}

function optionBackgroundColor(state: { isSelected: boolean; isFocused: boolean }): string {
  if (state.isSelected) return "hsl(var(--primary))";
  if (state.isFocused) return "hsl(var(--accent))";
  return "transparent";
}

const countrySelectStyles: StylesConfig<IsoCountryOption, false> = {
  control: (base, state) => ({
    ...base,
    minHeight: 36,
    borderRadius: 6,
    borderColor: state.isFocused ? "hsl(var(--ring))" : "hsl(var(--input))",
    boxShadow: state.isFocused ? "0 0 0 1px hsl(var(--ring))" : "none",
    backgroundColor: "hsl(var(--background))",
    "&:hover": { borderColor: "hsl(var(--ring))" },
  }),
  menu: (base) => ({
    ...base,
    backgroundColor: "hsl(var(--popover))",
    border: "1px solid hsl(var(--border))",
    borderRadius: 6,
    overflow: "hidden",
    zIndex: 9999,
  }),
  option: (base, state) => ({
    ...base,
    fontSize: 13,
    backgroundColor: optionBackgroundColor(state),
    color: state.isSelected ? "hsl(var(--primary-foreground))" : "hsl(var(--foreground))",
    cursor: "pointer",
  }),
  singleValue: (base) => ({ ...base, fontSize: 14, color: "hsl(var(--foreground))" }),
  input: (base) => ({ ...base, color: "hsl(var(--foreground))" }),
  placeholder: (base) => ({ ...base, color: "hsl(var(--muted-foreground))", fontSize: 14 }),
  indicatorSeparator: () => ({ display: "none" }),
  menuList: (base) => ({
    ...base,
    maxHeight: "min(14rem, 36dvh)",
    overscrollBehavior: "contain",
    // Native scrollbar clicks blur the input and close the menu; use custom buttons instead.
    scrollbarWidth: "none",
    msOverflowStyle: "none",
    "&::-webkit-scrollbar": { display: "none", width: 0, height: 0 },
  }),
};

/**
 * Native OS scrollbar arrows/thumb blur react-select and close the menu.
 * Hide that scrollbar and scroll with buttons that call preventDefault.
 */
function IsoCountryMenuList(props: MenuListProps<IsoCountryOption, false>) {
  const listRef = useRef<HTMLDivElement | null>(null);

  const keepMenuOpen = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const scrollBy = (delta: number) => {
    const el = listRef.current;
    if (el) el.scrollTop += delta;
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (el.scrollHeight <= el.clientHeight) return;
      event.preventDefault();
      el.scrollTop += event.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div className="flex flex-col" onMouseDown={keepMenuOpen}>
      <button
        type="button"
        tabIndex={-1}
        aria-label="Scroll country list up"
        className="flex shrink-0 items-center justify-center border-b border-border py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        onMouseDown={keepMenuOpen}
        onClick={(event) => {
          keepMenuOpen(event);
          scrollBy(-80);
        }}
      >
        <ChevronUp className="h-4 w-4" />
      </button>
      <components.MenuList
        {...props}
        innerRef={(node) => {
          listRef.current = node;
          const innerRef = props.innerRef;
          if (typeof innerRef === "function") innerRef(node);
          else if (innerRef) innerRef.current = node;
        }}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Scroll country list down"
        className="flex shrink-0 items-center justify-center border-t border-border py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        onMouseDown={keepMenuOpen}
        onClick={(event) => {
          keepMenuOpen(event);
          scrollBy(80);
        }}
      >
        <ChevronDown className="h-4 w-4" />
      </button>
    </div>
  );
}

export interface CountryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: Country | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function CountryDialog({ open, onOpenChange, editing, onSaved }: CountryDialogProps) {
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: toForm(),
  });

  useEffect(() => {
    if (open) { form.reset(toForm(editing ?? undefined)); setServerError(null); }
  }, [open, editing]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["countries"] });
    qc.invalidateQueries({ queryKey: ["ref", "countries"] });
  };

  const saveMutation = useMutation({
    mutationFn: (data: FormData) => {
      const payload = {
        country_code: data.country_code.trim().toUpperCase(),
        country_name: data.country_name?.trim()
          ? toAsciiCountryName(data.country_name.trim())
          : null,
        is_home: data.is_home,
      };
      return editing
        ? apiPut(`/api/admin/reference/countries/${editing.id}`, payload)
        : apiPost("/api/admin/reference/countries", payload);
    },
    onSuccess: () => { invalidate(); onOpenChange(false); onSaved?.(); },
    onError: (e: Error) => setServerError(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md overflow-visible p-0">
        <div className="p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Country" : "New Country"}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit((d) => saveMutation.mutate(d))} className="space-y-4">
            <FormField control={form.control} name="country_code" render={({ field }) => {
              const selected = isoOptionForCode(field.value);
              return (
                <FormItem>
                  <FormLabel>Country Code <span className="text-destructive">*</span></FormLabel>
                  <Select<IsoCountryOption, false>
                    classNamePrefix="iso-country"
                    inputId="country-code-select"
                    options={ISO_ALPHA3_OPTIONS}
                    value={selected}
                    onChange={(opt) => {
                      field.onChange(opt?.value ?? "");
                      if (opt) {
                        form.setValue("country_name", opt.name, { shouldValidate: true, shouldDirty: true });
                      }
                    }}
                    onBlur={field.onBlur}
                    placeholder="Search by name or code…"
                    isClearable
                    isSearchable
                    menuPosition="absolute"
                    menuShouldBlockScroll={false}
                    blurInputOnSelect
                    components={{ MenuList: IsoCountryMenuList }}
                    styles={countrySelectStyles}
                    filterOption={(option, raw) => {
                      const q = raw.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        option.data.value.toLowerCase().includes(q) ||
                        option.data.name.toLowerCase().includes(q) ||
                        option.data.label.toLowerCase().includes(q)
                      );
                    }}
                    noOptionsMessage={() => "No matching ISO country"}
                  />
                  <p className="text-xs text-muted-foreground">ISO 3166-1 alpha-3 (searchable standard codes)</p>
                  <FormMessage />
                </FormItem>
              );
            }} />
            <FormField control={form.control} name="country_name" render={({ field }) => (
              <FormItem>
                <FormLabel>Country Name</FormLabel>
                <FormControl><Input placeholder="Auto-filled from ISO list" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="is_home" render={({ field }) => (
              <FormItem className="flex items-center gap-2 space-y-0">
                <FormControl><Checkbox checked={field.value} onCheckedChange={field.onChange} /></FormControl>
                <FormLabel className="font-normal cursor-pointer">Home country</FormLabel>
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
        </div>
      </DialogContent>
    </Dialog>
  );
}
