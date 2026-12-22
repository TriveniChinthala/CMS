import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Plus, Trash2, Loader2, Info, CalendarDays, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { apiFetch, apiPost, apiDelete } from "@/lib/api";
import { cn } from "@/lib/utils";
import { toAlpha3 } from "@/lib/iso-countries";
import { useConfirm } from "@/hooks/use-confirm";

interface CalendarSummary {
  id: number;
  country_code: string;
  country_name: string;
  work_week_pattern: string;
  alternating_saturday_pattern: string | null;
  updated_at: string;
  holiday_count: number;
}

interface Holiday {
  id: number;
  country_calendar_id: number;
  holiday_date: string;
  label: string;
}

interface ReferenceCountry {
  id: number;
  country_code: string;
  country_name: string | null;
}

interface CalendarDetail extends Omit<CalendarSummary, "holiday_count"> {
  holidays: Holiday[];
}

const DAYS: { key: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"; label: string }[] = [
  { key: "mon", label: "Mon" },
  { key: "tue", label: "Tue" },
  { key: "wed", label: "Wed" },
  { key: "thu", label: "Thu" },
  { key: "fri", label: "Fri" },
  { key: "sat", label: "Sat" },
  { key: "sun", label: "Sun" },
];

type WorkWeek = Record<typeof DAYS[number]["key"], boolean>;

function parseWorkWeek(raw: string): WorkWeek {
  try {
    const obj = JSON.parse(raw) as Partial<WorkWeek>;
    return {
      mon: !!obj.mon, tue: !!obj.tue, wed: !!obj.wed, thu: !!obj.thu,
      fri: !!obj.fri, sat: !!obj.sat, sun: !!obj.sun,
    };
  } catch {
    return { mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: false };
  }
}

function summarizeWeek(raw: string): string {
  const w = parseWorkWeek(raw);
  return DAYS.filter((d) => w[d.key]).map((d) => d.label).join(", ") || "-";
}

// -------------------- LIST PAGE --------------------

type PickerCountry = { code: string; name: string };

function AddCalendarCountryPicker({
  loading,
  hasReferenceCountries,
  availableCountries,
  selectedCountry,
  newCountryCode,
  countryPickerOpen,
  onPickerOpenChange,
  onSelectCountry,
}: {
  readonly loading: boolean;
  readonly hasReferenceCountries: boolean;
  readonly availableCountries: PickerCountry[];
  readonly selectedCountry: PickerCountry | undefined;
  readonly newCountryCode: string;
  readonly countryPickerOpen: boolean;
  readonly onPickerOpenChange: (open: boolean) => void;
  readonly onSelectCountry: (code: string) => void;
}) {
  if (loading) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading countries…
      </p>
    );
  }
  if (!hasReferenceCountries) {
    return (
      <p className="text-sm text-muted-foreground">
        No countries in Reference Data. Add them under{" "}
        <Link to="/app/admin/reference/countries" className="text-primary underline-offset-4 hover:underline">
          Reference Data → Countries
        </Link>{" "}
        first.
      </p>
    );
  }
  if (availableCountries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Every country in Reference Data already has a calendar.
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      <Label htmlFor="cal-country">Country</Label>
      <Popover open={countryPickerOpen} onOpenChange={onPickerOpenChange}>
        <PopoverTrigger asChild>
          <Button
            id="cal-country"
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={countryPickerOpen}
            className="w-full justify-between font-normal"
            data-testid="select-new-calendar-country"
          >
            <span className={cn("truncate", !newCountryCode && "text-muted-foreground")}>
              {selectedCountry
                ? `${selectedCountry.name} (${selectedCountry.code})`
                : "Select a country…"}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
          <Command>
            <CommandInput placeholder="Search country…" />
            <CommandList>
              <CommandEmpty>No countries found.</CommandEmpty>
              <CommandGroup>
                {availableCountries.map((c) => (
                  <CommandItem
                    key={c.code}
                    value={`${c.name} ${c.code}`}
                    onSelect={() => onSelectCountry(c.code)}
                  >
                    <Check className={cn("h-4 w-4", newCountryCode === c.code ? "opacity-100" : "opacity-0")} />
                    {c.name} <span className="text-muted-foreground">({c.code})</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

function CalendarList({ onEdit }: { onEdit: (cal: CalendarSummary) => void }) {
  const qc = useQueryClient();
  const { data: calendars = [], isLoading, isError, error } = useQuery({
    queryKey: ["country-calendars"],
    queryFn: () => apiFetch<CalendarSummary[]>("/api/admin/calendars"),
  });

  const { data: refCountries = [], isLoading: countriesLoading } = useQuery({
    queryKey: ["countries"],
    queryFn: () => apiFetch<ReferenceCountry[]>("/api/admin/reference/countries"),
  });

  // Only countries already in Reference Data can get a calendar. Match both
  // the stored code and its alpha-3 form so an older alpha-2 calendar (IN)
  // still counts as covering the in-scope alpha-3 country (IND).
  const existingCodes = new Set(
    calendars.flatMap((c) => {
      const raw = c.country_code.trim().toUpperCase();
      const alpha3 = toAlpha3(raw);
      return alpha3 && alpha3 !== raw ? [raw, alpha3] : [raw];
    }),
  );
  const availableCountries = refCountries
    .map((c) => ({
      code: c.country_code.trim().toUpperCase(),
      name: (c.country_name ?? c.country_code).trim() || c.country_code,
    }))
    .filter((c) => {
      const alpha3 = toAlpha3(c.code);
      return !existingCodes.has(c.code) && !(alpha3 && existingCodes.has(alpha3));
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  const [addOpen, setAddOpen] = useState(false);
  const [countryPickerOpen, setCountryPickerOpen] = useState(false);
  const [newCountryCode, setNewCountryCode] = useState("");
  const [addError, setAddError] = useState<string | null>(null);

  const selectedCountry = availableCountries.find((c) => c.code === newCountryCode);

  const createCalendar = useMutation({
    mutationFn: () => {
      const country = availableCountries.find((c) => c.code === newCountryCode);
      return apiPost<CalendarSummary>("/api/admin/calendars", {
        country_code: newCountryCode,
        country_name: country?.name ?? newCountryCode,
      });
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ["country-calendars"] });
      setAddOpen(false);
      setNewCountryCode("");
      onEdit(created);
    },
    onError: (e: Error) => setAddError(e.message),
  });

  return (
    <div className="p-8">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <CalendarDays className="h-5 w-5 text-primary" />
            <h1 className="text-xl font-bold text-foreground">Country Calendars</h1>
          </div>
          <p className="text-sm text-muted-foreground">
            Per-country work-week patterns and holiday lists for SLA calculations.
          </p>
        </div>
        <Button
          size="sm"
          className="gap-1.5 shrink-0"
          onClick={() => { setAddError(null); setNewCountryCode(""); setAddOpen(true); }}
          data-testid="btn-add-calendar"
        >
          <Plus className="h-4 w-4" /> Add Calendar
        </Button>
      </div>

      {/* Demo-slice status banner - visible promise in product, not just verbal */}
      <div className="mb-6 flex gap-3 rounded-md border border-amber-200 bg-amber-50 p-4">
        <Info className="h-5 w-5 flex-shrink-0 text-amber-600 mt-0.5" />
        <div className="text-sm">
          <p className="font-medium text-amber-900">Pilot week 1 rollout</p>
          <p className="text-amber-800 mt-0.5">
            Calendars configured here are applied to SLA calculations in pilot week 1.
            Demo configurations shown.
          </p>
        </div>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-24">Code</TableHead>
              <TableHead>Country</TableHead>
              <TableHead>Work Week</TableHead>
              <TableHead className="w-32">Special Rules</TableHead>
              <TableHead className="w-24 text-center">Holidays</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-8 text-muted-foreground text-sm">
                  Loading…
                </TableCell>
              </TableRow>
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-8 text-sm">
                  <p className="text-destructive">
                    Failed to load calendars: {error instanceof Error ? error.message : "Unknown error"}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-2"
                    onClick={() => qc.invalidateQueries({ queryKey: ["country-calendars"] })}
                  >
                    Retry
                  </Button>
                </TableCell>
              </TableRow>
            ) : calendars.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-8 text-muted-foreground text-sm">
                  No calendars configured.
                </TableCell>
              </TableRow>
            ) : calendars.map((c) => (
              <TableRow key={c.id}>
                <TableCell className="font-mono font-semibold text-sm">{c.country_code}</TableCell>
                <TableCell className="font-medium">{c.country_name}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {summarizeWeek(c.work_week_pattern)}
                </TableCell>
                <TableCell>
                  {c.alternating_saturday_pattern === "second_fourth_off" ? (
                    <Badge variant="secondary" className="text-xs">2nd/4th Sat off</Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">{"-"}</span>
                  )}
                </TableCell>
                <TableCell className="text-center">
                  <Badge variant="outline">{c.holiday_count}</Badge>
                </TableCell>
                <TableCell>
                  <Button size="sm" variant="ghost" onClick={() => onEdit(c)}>
                    Edit
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Calendar</DialogTitle>
            <DialogDescription>
              Pick a country from Reference Data to create a work-week and holiday calendar for it.
              You'll configure the days and holidays right after.
            </DialogDescription>
          </DialogHeader>
          <AddCalendarCountryPicker
            loading={countriesLoading}
            hasReferenceCountries={refCountries.length > 0}
            availableCountries={availableCountries}
            selectedCountry={selectedCountry}
            newCountryCode={newCountryCode}
            countryPickerOpen={countryPickerOpen}
            onPickerOpenChange={setCountryPickerOpen}
            onSelectCountry={(code) => {
              setNewCountryCode(code);
              setCountryPickerOpen(false);
              setAddError(null);
            }}
          />
          {addError && <p className="text-sm text-destructive">{addError}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button
              disabled={!newCountryCode || createCalendar.isPending}
              onClick={() => createCalendar.mutate()}
              data-testid="btn-confirm-add-calendar"
            >
              {createCalendar.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// -------------------- EDIT PAGE --------------------

function CalendarEdit({ calendarId, onBack }: { calendarId: number; onBack: () => void }) {
  const { confirm, dialog } = useConfirm();
  const qc = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newDate, setNewDate] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [localWeek, setLocalWeek] = useState<WorkWeek | null>(null);
  const [localAlt, setLocalAlt] = useState<string>("none");

  const { data: cal, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["country-calendars", calendarId],
    queryFn: () => apiFetch<CalendarDetail>(`/api/admin/calendars/${calendarId}`),
  });

  useEffect(() => {
    if (cal && localWeek === null) {
      setLocalWeek(parseWorkWeek(cal.work_week_pattern));
      setLocalAlt(cal.alternating_saturday_pattern ?? "none");
    }
  }, [cal, localWeek]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["country-calendars"] });
    qc.invalidateQueries({ queryKey: ["country-calendars", calendarId] });
  };

  const savePattern = useMutation({
    mutationFn: () =>
      apiFetch(`/api/admin/calendars/${calendarId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          work_week_pattern: localWeek,
          alternating_saturday_pattern: localAlt === "none" ? null : localAlt,
        }),
      }),
    onSuccess: () => { invalidate(); setServerError(null); },
    onError: (e: Error) => setServerError(e.message),
  });

  const addHoliday = useMutation({
    mutationFn: () =>
      apiPost(`/api/admin/calendars/${calendarId}/holidays`, {
        holiday_date: newDate,
        label: newLabel,
      }),
    onSuccess: () => {
      invalidate();
      setAddOpen(false);
      setNewDate("");
      setNewLabel("");
      setServerError(null);
    },
    onError: (e: Error) => setServerError(e.message),
  });

  const deleteHoliday = useMutation({
    mutationFn: (hid: number) =>
      apiDelete(`/api/admin/calendars/${calendarId}/holidays/${hid}`),
    onSuccess: invalidate,
  });

  if (isError) {
    return (
      <div className="p-8 max-w-4xl">
        <Button variant="ghost" size="sm" onClick={onBack} className="mb-4 gap-1 -ml-2">
          <ArrowLeft className="h-4 w-4" /> Back to Calendars
        </Button>
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-6">
          <p className="text-sm font-medium text-destructive mb-2">Failed to load calendar</p>
          <p className="text-sm text-muted-foreground mb-4">
            {error instanceof Error ? error.message : "Unknown error"}
          </p>
          <Button size="sm" variant="outline" onClick={() => refetch()}>Retry</Button>
        </div>
      </div>
    );
  }

  if (isLoading || !cal || !localWeek) {
    return (
      <div className="p-8 flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading calendar…
      </div>
    );
  }

  const dirty =
    JSON.stringify(localWeek) !== JSON.stringify(parseWorkWeek(cal.work_week_pattern)) ||
    (localAlt === "none" ? null : localAlt) !== cal.alternating_saturday_pattern;

  return (
    <div className="p-8 max-w-4xl">
      <Button variant="ghost" size="sm" onClick={onBack} className="mb-4 gap-1 -ml-2">
        <ArrowLeft className="h-4 w-4" /> Back to Calendars
      </Button>

      <div className="mb-6">
        <div className="flex items-center gap-3 mb-2">
          <h1 className="text-xl font-bold text-foreground">{cal.country_name}</h1>
          <Badge variant="outline" className="font-mono text-xs">{cal.country_code}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          Configure work week and holidays for SLA calculation. Pilot week 1 rollout.
        </p>
      </div>

      {/* Work week + special rules */}
      <div className="rounded-md border border-border bg-card p-6 mb-6">
        <h2 className="text-sm font-semibold text-foreground mb-4">Work Week</h2>
        <div className="flex flex-wrap gap-3 mb-6">
          {DAYS.map((d) => (
            <label
              key={d.key}
              className="flex items-center gap-2 px-3 py-2 rounded-md border border-border bg-background cursor-pointer hover:bg-muted/40"
            >
              <Checkbox
                checked={localWeek[d.key]}
                onCheckedChange={(v) => setLocalWeek({ ...localWeek, [d.key]: !!v })}
              />
              <span className="text-sm font-medium">{d.label}</span>
            </label>
          ))}
        </div>

        <h2 className="text-sm font-semibold text-foreground mb-3">Special Saturday Pattern</h2>
        <Select value={localAlt} onValueChange={setLocalAlt}>
          <SelectTrigger className="w-72">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">None - standard pattern</SelectItem>
            <SelectItem value="second_fourth_off">2nd &amp; 4th Saturday off (India style)</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground mt-2">
          When set, overrides the Saturday work-week setting on those weeks of the month.
        </p>

        <div className="flex items-center gap-2 mt-6">
          <Button
            size="sm"
            disabled={!dirty || savePattern.isPending}
            onClick={() => savePattern.mutate()}
          >
            {savePattern.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save Work Week"}
          </Button>
          {dirty && <span className="text-xs text-amber-600">Unsaved changes</span>}
        </div>
      </div>

      {/* Holidays */}
      <div className="rounded-md border border-border bg-card p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-foreground">
            Holidays <span className="text-muted-foreground font-normal">({cal.holidays.length})</span>
          </h2>
          <Button size="sm" onClick={() => setAddOpen(true)} className="gap-1.5">
            <Plus className="h-4 w-4" /> Add Holiday
          </Button>
        </div>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-40">Date</TableHead>
              <TableHead>Label</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {cal.holidays.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="text-center py-6 text-muted-foreground text-sm">
                  No holidays configured.
                </TableCell>
              </TableRow>
            ) : cal.holidays.map((h) => (
              <TableRow key={h.id}>
                <TableCell className="font-mono text-sm">{h.holiday_date}</TableCell>
                <TableCell>{h.label}</TableCell>
                <TableCell>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 text-destructive hover:text-destructive"
                    onClick={async () => {
                      if (await confirm({ title: `Delete "${h.label}" (${h.holiday_date})?`, confirmLabel: "Delete" })) {
                        deleteHoliday.mutate(h.id);
                      }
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

      {serverError && (
        <p className="text-sm text-destructive mt-4">{serverError}</p>
      )}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Holiday</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label htmlFor="hol-date">Date</Label>
              <Input
                id="hol-date"
                type="date"
                value={newDate}
                onChange={(e) => setNewDate(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="hol-label">Label</Label>
              <Input
                id="hol-label"
                placeholder="e.g. Republic Day"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button
              disabled={!newDate || !newLabel.trim() || addHoliday.isPending}
              onClick={() => addHoliday.mutate()}
            >
              {addHoliday.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialog}
    </div>
  );
}

// -------------------- OUTER SWITCHER --------------------

export default function CalendarsPage() {
  const [editingId, setEditingId] = useState<number | null>(null);
  if (editingId !== null) {
    return <CalendarEdit calendarId={editingId} onBack={() => setEditingId(null)} />;
  }
  return <CalendarList onEdit={(c) => setEditingId(c.id)} />;
}
