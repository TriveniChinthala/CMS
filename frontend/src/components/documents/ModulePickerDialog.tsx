import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import { useDebounced } from "@/hooks/use-debounced";

// ---------------------------------------------------------------------------
// Approved-module picker for the CRM Email Builder (Roadmap #96 / #97).
//
// Separate from TextAssetPickerDialog, which does the same job for the DESIGN
// EDITOR, because the two answer different questions with the same data:
// that one returns the snippet's TEXT for insertion into a Fabric canvas zone,
// this one returns the module's ID for assembly into an ordered composition.
// Sharing a component would have meant a picker with two incompatible onPick
// contracts and a flag to choose between them.
//
// ONLY APPROVED MODULES ARE OFFERED, filtered server-side by `status=approved`
// rather than in the browser: a draft module must never be visible as something
// an author could drop into material. The server refuses to assemble a
// non-approved module as well, so this narrows the choice rather than being the
// control.
// ---------------------------------------------------------------------------

/** Shared with EmailBuilderTab so the two cannot label a type differently. */
export const MODULE_TYPE_LABELS: Record<string, string> = {
  headline: "Headline",
  copy_block: "Copy block",
  cta: "Call to action",
  boilerplate: "Boilerplate",
  image: "Image",
  claim_block: "Claim",
};

interface ModuleRow {
  id: number;
  name: string;
  asset_type: string;
  content: string;
  module_payload: Record<string, unknown>;
  approval_status: string;
  usage_count: number;
  document_count: number;
}

interface LocalizationRow {
  id: number;
  source_asset_id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  localized_name: string;
  localized_content: string;
  requires_update: boolean;
}

export function ModulePickerDialog({
  open, onOpenChange, onPick, targetCountry = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Receives the module's library id — the composition stores ids, not text. */
  onPick: (moduleId: number) => void;
  /**
   * The document's market, from the caller (migration 095). When set, a module
   * that has copy APPROVED FOR THIS COUNTRY is shown in that copy rather than
   * in the English source.
   */
  targetCountry?: string | null;
}) {
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  // The box itself stays bound to `search` for instant feedback; the query
  // only reacts once typing pauses, so a full-speed typist fires one request
  // instead of one per keystroke against a library-wide search endpoint.
  const debouncedSearch = useDebounced(search, 300);

  const modulesQ = useQuery({
    queryKey: ["text-assets", "module-picker", typeFilter, debouncedSearch],
    queryFn: () => {
      const params = new URLSearchParams({ status: "approved" });
      if (typeFilter) params.set("asset_type", typeFilter);
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
      return apiFetch<ModuleRow[]>(`/api/admin/text-assets?${params.toString()}`);
    },
    enabled: open,
  });

  /**
   * Every APPROVED localization for this market, in ONE request.
   *
   * Not one request per module: the list above is already the whole approved
   * library, and asking "does this one have a Brazilian version?" per row would
   * make opening the picker scale with library size. The endpoint returns the
   * market's localizations and the merge happens here.
   *
   * ONLY 'approved' ROWS COME BACK, by the endpoint's own filter. A draft
   * translation must never be offered for insertion for exactly the reason a
   * draft module is not — and the server would refuse to assemble it anyway.
   */
  const localizationsQ = useQuery({
    queryKey: ["text-assets", "localizations-by-country", targetCountry],
    queryFn: () => apiFetch<{ localizations: LocalizationRow[] }>(
      `/api/admin/text-assets/localizations/by-country?country=${encodeURIComponent(targetCountry!)}`,
    ),
    enabled: open && !!targetCountry,
  });

  const localizationBySource = new Map<number, LocalizationRow>();
  for (const l of localizationsQ.data?.localizations ?? []) {
    // First wins. A module can hold more than one localization for a country
    // when a market is genuinely multilingual; the picker shows one, and the
    // ordering the endpoint returns (by language code) makes which one stable
    // rather than arbitrary.
    if (!localizationBySource.has(l.source_asset_id)) {
      localizationBySource.set(l.source_asset_id, l);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-testid="dialog-module-picker">
        <DialogHeader>
          <DialogTitle>Add an approved module</DialogTitle>
          <DialogDescription>
            Only approved modules can be assembled into an email. Adding one
            records where it was used.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Search modules…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-7 text-xs"
              data-testid="input-module-search"
            />
          </div>
          <select
            className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            data-testid="select-module-type"
          >
            <option value="">All types</option>
            {Object.entries(MODULE_TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>

        <div className="max-h-[24rem] overflow-y-auto space-y-2">
          {modulesQ.isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : (modulesQ.data ?? []).length === 0 ? (
            <p
              className="text-sm text-muted-foreground italic p-4 text-center"
              data-testid="modules-empty"
            >
              No approved modules match. Modules must clear review before they
              can be assembled.
            </p>
          ) : (
            (modulesQ.data ?? []).map((m) => {
              const src = typeof m.module_payload?.src === "string"
                ? (m.module_payload.src as string)
                : null;
              // Prefer the market's approved copy; FALL BACK to the source when
              // there is none. Hiding a module that has no localization would
              // be the wrong reduction — an approved global module is perfectly
              // usable in any market, and the absence of a translation is not a
              // reason to make it unreachable.
              const loc = localizationBySource.get(m.id);
              return (
                <div
                  key={m.id}
                  className="rounded-md border border-border bg-card p-3 flex items-start gap-3"
                  data-testid={`module-option-${m.id}`}
                >
                  {src && (
                    <img
                      src={src}
                      alt=""
                      className="h-12 w-12 rounded object-cover border border-border shrink-0"
                    />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className="text-sm font-medium">
                        {loc ? loc.localized_name : m.name}
                      </span>
                      <Badge variant="outline" className="text-[10px]">
                        {MODULE_TYPE_LABELS[m.asset_type] ?? m.asset_type}
                      </Badge>
                      {loc && (
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-blue-100 text-blue-800 border-blue-200"
                          data-testid={`module-localized-${m.id}`}
                        >
                          {loc.target_language_label} · {loc.target_country_code}
                        </Badge>
                      )}
                      {/* The drift flag from migration 095: the source module
                          has moved on and nobody has revisited this
                          translation. Surfaced HERE, at the moment of choosing,
                          because that is when it can still change a decision. */}
                      {loc?.requires_update && (
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-amber-100 text-amber-900 border-amber-200"
                          data-testid={`module-localization-stale-${m.id}`}
                        >
                          source updated
                        </Badge>
                      )}
                      {m.usage_count > 0 && (
                        <span className="text-[10px] text-muted-foreground">
                          used {m.usage_count}×
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground whitespace-pre-wrap line-clamp-3">
                      {loc ? loc.localized_content : m.content}
                    </div>
                    {/* The source stays visible when a localization is shown.
                        A reviewer choosing a Portuguese block still needs to
                        know what it is a translation OF, and showing only the
                        translation would make the two libraries feel like one
                        library of unrelated blocks. */}
                    {loc && (
                      <div className="text-[11px] text-muted-foreground/70 italic mt-1 line-clamp-2">
                        Source: {m.content}
                      </div>
                    )}
                  </div>
                  <Button
                    size="sm"
                    className="h-7 text-xs shrink-0"
                    onClick={() => onPick(m.id)}
                    data-testid={`btn-add-module-${m.id}`}
                  >
                    Add
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
