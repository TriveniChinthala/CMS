import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import {
  HoverCard, HoverCardContent, HoverCardTrigger,
} from "@/components/ui/hover-card";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { cn } from "@/lib/utils";

export interface BrandMini {
  id: number;
  name: string;
}

export interface Division {
  id: number;
  name: string;
  slug: string;
  status: string;
  business_unit_id: number | null;
  business_unit_name: string | null;
  usage: number;
  doc_count: number;
  user_count: number;
  brand_count: number;
  brand_ids: number[];
  brands: BrandMini[];
}

interface BusinessUnitOption {
  id: number;
  name: string;
  status: string;
}

interface BrandOption {
  id: number;
  name: string;
  status: string;
}

function BrandMultiSelect({
  brands,
  selectedIds,
  onChange,
  brandLinkedDivisions,
  editingDivisionId,
}: {
  brands: BrandOption[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
  /** brandId → division names already linked to that brand */
  brandLinkedDivisions: Map<number, { id: number; name: string }[]>;
  editingDivisionId?: number | null;
}) {
  const [open, setOpen] = useState(false);
  const selected = useMemo(
    () => brands.filter((b) => selectedIds.includes(b.id)),
    [brands, selectedIds],
  );
  const toggle = (id: number) => {
    onChange(
      selectedIds.includes(id)
        ? selectedIds.filter((x) => x !== id)
        : [...selectedIds, id],
    );
  };

  return (
    <div className="space-y-2">
      <Popover modal open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className="mt-1 w-full justify-between font-normal"
            data-testid="select-division-brands"
          >
            <span className={cn("truncate", selected.length === 0 && "text-muted-foreground")}>
              {selected.length === 0
                ? "Search and select brands…"
                : `${selected.length} brand${selected.length === 1 ? "" : "s"} selected`}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="z-[100] w-[--radix-popover-trigger-width] max-w-[calc(100vw-2rem)] p-0"
          align="start"
          collisionPadding={12}
          onWheel={(e) => e.stopPropagation()}
        >
          <Command>
            <CommandInput placeholder="Search brand…" />
            <CommandList className="cms-scrollbar max-h-[min(16rem,40dvh)]">
              <CommandEmpty>No brands found.</CommandEmpty>
              <CommandGroup>
                {brands.map((b) => {
                  const checked = selectedIds.includes(b.id);
                  const linked = brandLinkedDivisions.get(b.id) ?? [];
                  const otherLinked = linked.filter((d) => d.id !== editingDivisionId);
                  const linkedHere = editingDivisionId != null
                    && linked.some((d) => d.id === editingDivisionId);

                  return (
                    <HoverCard key={b.id} openDelay={100} closeDelay={60}>
                      <HoverCardTrigger asChild>
                        <CommandItem
                          value={b.name}
                          onSelect={() => toggle(b.id)}
                          className="cursor-pointer"
                        >
                          <Check className={cn("h-4 w-4 shrink-0", checked ? "opacity-100" : "opacity-0")} />
                          <span className="truncate flex-1">{b.name}</span>
                          {b.status !== "active" && (
                            <span className="text-[10px] text-muted-foreground">inactive</span>
                          )}
                          {linked.length > 0 && (
                            <span
                              className={cn(
                                "ml-1 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums",
                                otherLinked.length > 0
                                  ? "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200"
                                  : "bg-muted text-muted-foreground",
                              )}
                            >
                              {linked.length}
                            </span>
                          )}
                        </CommandItem>
                      </HoverCardTrigger>
                      <HoverCardContent
                        side="right"
                        align="start"
                        sideOffset={10}
                        collisionPadding={12}
                        className="z-[120] w-60 border-border/80 bg-popover p-0 shadow-lg"
                      >
                        <div className="border-b border-border/60 bg-muted/40 px-3 py-2">
                          <p className="text-xs font-semibold text-foreground truncate">{b.name}</p>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            {linked.length === 0
                              ? "Not linked to any division yet"
                              : `Linked to ${linked.length} division${linked.length === 1 ? "" : "s"}`}
                          </p>
                        </div>
                        {linked.length > 0 ? (
                          <ul className="cms-scrollbar max-h-40 overflow-y-auto p-2 space-y-1">
                            {linked.map((d) => {
                              const isCurrent = d.id === editingDivisionId;
                              return (
                                <li
                                  key={d.id}
                                  className={cn(
                                    "rounded-md px-2 py-1.5 text-sm",
                                    isCurrent
                                      ? "bg-primary/10 text-foreground font-medium"
                                      : "text-muted-foreground hover:bg-muted/60",
                                  )}
                                >
                                  {d.name}
                                  {isCurrent && (
                                    <span className="ml-1.5 text-[10px] font-normal text-primary">
                                      this division
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <p className="px-3 py-3 text-xs text-muted-foreground">
                            Safe to link — no existing division assignment.
                          </p>
                        )}
                        {otherLinked.length > 0 && !linkedHere && (
                          <p className="border-t border-border/60 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400">
                            Already used on other divisions.
                          </p>
                        )}
                      </HoverCardContent>
                    </HoverCard>
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selected.map((b) => (
            <Badge key={b.id} variant="secondary" className="gap-1 pr-1 font-normal">
              <span className="truncate max-w-[10rem]">{b.name}</span>
              <button
                type="button"
                className="rounded-sm p-0.5 hover:bg-muted"
                aria-label={`Remove ${b.name}`}
                onClick={() => toggle(b.id)}
              >
                <X className="h-3 w-3" />
              </button>
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

export interface DivisionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: Division | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function DivisionDialog({ open, onOpenChange, editing = null, onSaved }: DivisionDialogProps) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [status, setStatus] = useState("active");
  const [businessUnitId, setBusinessUnitId] = useState<string>("");
  const [brandIds, setBrandIds] = useState<number[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);

  // Same query keys / fns as the Divisions screen, so the react-query cache is shared.
  const { data: divisions = [] } = useQuery({
    queryKey: ["admin", "divisions"],
    queryFn: () => apiFetch<Division[]>("/api/admin/reference/divisions"),
  });

  const { data: businessUnits = [] } = useQuery({
    queryKey: ["admin", "business-units"],
    queryFn: () => apiFetch<BusinessUnitOption[]>("/api/admin/reference/business-units"),
  });

  const { data: allBrands = [] } = useQuery({
    queryKey: ["admin", "brands"],
    queryFn: () => apiFetch<BrandOption[]>("/api/admin/reference/brands"),
  });

  // Prefer active brands; keep already-linked inactive ones selectable while editing.
  const selectableBrands = useMemo(() => {
    const linked = new Set(editing?.brand_ids ?? []);
    return allBrands
      .filter((b) => b.status === "active" || linked.has(b.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allBrands, editing?.brand_ids]);

  /** brandId → divisions already linked (for hover info in the brand picker). */
  const brandLinkedDivisions = useMemo(() => {
    const map = new Map<number, { id: number; name: string }[]>();
    for (const d of divisions) {
      for (const b of d.brands ?? []) {
        const list = map.get(b.id) ?? [];
        if (!list.some((x) => x.id === d.id)) {
          list.push({ id: d.id, name: d.name });
        }
        map.set(b.id, list);
      }
    }
    for (const [, list] of map) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    return map;
  }, [divisions]);

  const selectableBusinessUnits = (currentId: number | null) =>
    businessUnits.filter((b) => b.status === "active" || b.id === currentId);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "divisions"] });

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? "");
      setStatus(editing?.status ?? "active");
      setBusinessUnitId(editing?.business_unit_id ? String(editing.business_unit_id) : "");
      setBrandIds(editing?.brand_ids ?? []);
      setServerError(null);
    }
  }, [open, editing]);

  const saveMutation = useMutation({
    mutationFn: (payload: {
      name: string;
      status: string;
      business_unit_id: number;
      brand_ids: number[];
    }) =>
      editing
        ? apiPatch(`/api/admin/reference/divisions/${editing.id}`, payload)
        : apiPost("/api/admin/reference/divisions", payload),
    onSuccess: () => { invalidate(); onOpenChange(false); onSaved?.(); },
    onError: (e: Error) => setServerError(e.message),
  });

  const isValid = name.trim().length > 0 && businessUnitId !== "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Division" : "Add Division"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input
              className="mt-1"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Biopharma"
              autoFocus
            />
          </div>
          <div>
            <label className="text-xs font-medium">Business Unit <span className="text-destructive">*</span></label>
            <SearchableSelect
              value={businessUnitId}
              onChange={setBusinessUnitId}
              options={selectableBusinessUnits(editing?.business_unit_id ?? null).map((b) => ({
                value: String(b.id),
                label: b.status === "inactive" ? `${b.name} (inactive)` : b.name,
                keywords: b.name,
              }))}
              placeholder="Select a business unit"
              searchPlaceholder="Search business unit…"
              emptyLabel="No business units found."
              triggerClassName="mt-1"
              testId="select-division-bu"
            />
          </div>
          <div>
            <label className="text-xs font-medium">Brand</label>
            <BrandMultiSelect
              brands={selectableBrands}
              selectedIds={brandIds}
              onChange={setBrandIds}
              brandLinkedDivisions={brandLinkedDivisions}
              editingDivisionId={editing?.id ?? null}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Hover a brand to see which divisions already use it. Linked brands appear in document create for this division.
            </p>
          </div>
          <div>
            <label className="text-xs font-medium">Status</label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {serverError && <p className="text-xs text-destructive">{serverError}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            onClick={() => saveMutation.mutate({
              name: name.trim(),
              status,
              business_unit_id: Number(businessUnitId),
              brand_ids: brandIds,
            })}
            disabled={!isValid || saveMutation.isPending}
          >
            {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
