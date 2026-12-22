import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableMultiSelect } from "@/components/ui/searchable-select";
import { apiFetch, apiPost, apiPatch } from "@/lib/api";
import { toAlpha3 } from "@/lib/iso-countries";

export interface Language {
  id: number;
  slug: string;
  name: string;
  country_association: "common" | "country-specific";
  countries_json: string | null;
  status: string;
  sort_order: number;
  doc_count: number;
}

interface Country {
  id: number;
  country_code: string;
  country_name: string | null;
}

function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function parseLanguageCountryCodes(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Map legacy ISO alpha-2 codes (IN) onto alpha-3 (IND) and drop duplicates. */
export function normalizeCountryCodes(raw: unknown, configured?: Set<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of parseLanguageCountryCodes(raw)) {
    const upper = String(item).trim().toUpperCase();
    if (!upper) continue;
    const alpha3 = toAlpha3(upper);
    const resolved = configured && configured.size > 0
      ? (configured.has(upper) ? upper : configured.has(alpha3) ? alpha3 : alpha3)
      : (alpha3 || upper);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

export interface LanguageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The record being edited; null/undefined = create. */
  editing?: Language | null;
  /** Called after a successful save, after the dialog has closed itself and invalidated the list query. */
  onSaved?: () => void;
}

export function LanguageDialog({ open, onOpenChange, editing, onSaved }: LanguageDialogProps) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [status, setStatus] = useState("active");
  const [association, setAssociation] = useState<"common" | "country-specific">("common");
  const [countryCodes, setCountryCodes] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);

  const countriesQuery = useQuery({
    queryKey: ["admin", "countries"],
    queryFn: () => apiFetch<Country[]>("/api/admin/reference/countries"),
    enabled: open,
  });
  const countries = countriesQuery.data ?? [];

  const invalidate = () => qc.invalidateQueries({ queryKey: ["admin", "languages"] });

  const configuredCountryCodes = new Set(countries.map((country) => country.country_code.toUpperCase()));

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? "");
    setSlug(editing?.slug ?? "");
    setStatus(editing?.status ?? "active");
    setAssociation(editing?.country_association ?? "common");
    setCountryCodes(normalizeCountryCodes(
      editing?.countries_json,
      countriesQuery.isSuccess ? configuredCountryCodes : undefined,
    ));
    setServerError(null);
  }, [open, editing, countriesQuery.isSuccess]);

  function buildPayload() {
    return {
      name: name.trim(),
      slug: slug.trim(),
      status,
      country_association: association,
      countries_json: association === "country-specific"
        ? (() => {
            const codes = normalizeCountryCodes(countryCodes, configuredCountryCodes);
            return codes.length > 0 ? JSON.stringify(codes) : null;
          })()
        : null,
    };
  }

  const saveMutation = useMutation({
    mutationFn: (payload: ReturnType<typeof buildPayload>) =>
      editing
        ? apiPatch(`/api/admin/reference/languages/${editing.id}`, payload)
        : apiPost("/api/admin/reference/languages", payload),
    onSuccess: () => { invalidate(); onOpenChange(false); onSaved?.(); },
    onError: (e: Error) => setServerError(e.message),
  });

  const unavailableCountryCodes = countriesQuery.isSuccess
    ? countryCodes.filter((code) => !configuredCountryCodes.has(code))
    : [];
  const isValid = name.trim().length > 0
    && slug.trim().length > 0
    && (association === "common" || (
      countriesQuery.isSuccess
      && countryCodes.length > 0
      && unavailableCountryCodes.length === 0
    ));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Language" : "Add Language"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <label className="text-xs font-medium">Name <span className="text-destructive">*</span></label>
            <Input
              className="mt-1"
              value={name}
              onChange={(e) => {
                const next = e.target.value;
                setName(next);
                if (!editing) setSlug(slugify(next));
              }}
              placeholder="e.g. English"
              autoFocus
            />
          </div>
          <div>
            <label className="text-xs font-medium">Slug <span className="text-destructive">*</span></label>
            <Input
              className="mt-1 font-mono text-sm"
              value={slug}
              placeholder="e.g. english"
              readOnly
            />
            <p className="text-xs text-muted-foreground mt-1">
              {editing
                ? "Slugs are fixed after creation (used as stored field values)."
                : "Generated automatically from the language name."}
            </p>
          </div>
          <div>
            <label className="text-xs font-medium">Scope</label>
            <Select value={association} onValueChange={(v) => {
              setAssociation(v as "common" | "country-specific");
              setServerError(null);
            }}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="common">Common - always available</SelectItem>
                <SelectItem value="country-specific">Country-specific - shown only for selected countries</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {association === "country-specific" && (
            <div>
              <label className="text-xs font-medium">
                Country Codes <span className="text-destructive">*</span>
              </label>
              <SearchableMultiSelect
                values={countryCodes}
                onChange={(next) => {
                  setCountryCodes(next);
                  setServerError(null);
                }}
                options={countries.map((country) => {
                  const code = country.country_code.toUpperCase();
                  return {
                    value: code,
                    label: country.country_name ? `${code} - ${country.country_name}` : code,
                    keywords: country.country_name ?? "",
                  };
                })}
                placeholder={countriesQuery.isLoading ? "Loading countries..." : "Select country codes"}
                searchPlaceholder="Search code or country name..."
                emptyLabel="No countries found."
                selectedSummary={() => countryCodes.join(", ")}
                disabled={countriesQuery.isLoading || countriesQuery.isError}
                triggerClassName="mt-1"
              />
              {countriesQuery.isError && (
                <p className="mt-1 text-xs text-destructive">Unable to load Country Reference Data. Please try again.</p>
              )}
              {countriesQuery.isSuccess && countries.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">No countries are configured in Country Reference Data.</p>
              )}
              {unavailableCountryCodes.length > 0 && (
                <p className="mt-1 text-xs text-amber-700">
                  Unavailable saved codes: {unavailableCountryCodes.join(", ")}. Remove them before saving.
                </p>
              )}
              {countryCodes.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">Select at least one country for a country-specific language.</p>
              )}
            </div>
          )}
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
            onClick={() => saveMutation.mutate(buildPayload())}
            disabled={!isValid || saveMutation.isPending}
          >
            {saveMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
