import { useCrmFunctions } from "@/lib/crm-email-feature";
import React, { useEffect, useRef, useState } from "react";
import { Download, Upload, Loader2, CheckCircle2, AlertTriangle, FileJson, FileSpreadsheet, Table2, Info, Layers, ChevronsUpDown, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from "@/components/ui/command";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

interface ImportResult {
  inserted: Record<string, number>;
  reused: Record<string, number>;
  skipped: Record<string, number>;
  total: number;
}

interface MasterDataEntity {
  slug: string;
  label: string;
  note: string | null;
  /** Position in the recommended end-to-end import sequence. */
  step: number;
  summary: string;
  tooltip: string;
  requires: string[];
  recommended: boolean;
  /** True for the combined catalog workbook, which cannot round-trip as CSV. */
  multiSheet: boolean;
  columns: {
    column: string;
    header: string;
    required: boolean;
    isNaturalKey: boolean;
    fk: { refTable: string; refColumn: string } | null;
    jsonArray: boolean;
    allowedValues: string[] | null;
  }[];
}

interface MasterDataGroup {
  id: string;
  label: string;
  description: string;
  entries: MasterDataEntity[];
}

interface RowReport {
  rowNumber: number;
  action: "insert" | "update" | "error";
  key: string;
  errors: string[];
  /** Not blocking (the products sheet reports a launch date before the start date this way). */
  warnings?: string[];
  /** Present only for multi-sheet uploads. */
  sheet?: string;
}

interface SheetReport {
  sheet: string;
  label: string;
  present: boolean;
  totalRows: number;
  inserts: number;
  updates: number;
  errorRows: number;
  fatal: string | null;
}

interface ValidationReport {
  entity: string;
  totalRows: number;
  inserts: number;
  updates: number;
  errorRows: number;
  rows: RowReport[];
  sheets?: SheetReport[];
}

interface MasterDataImportSummary {
  entity: string;
  inserted: number;
  updated: number;
  total: number;
  tempPasswords?: { email: string; tempPassword: string }[];
  sheets?: { sheet: string; label: string; inserted: number; updated: number }[];
}

function InfoTip({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className={className ?? "text-muted-foreground hover:text-foreground"} aria-label="More information">
          <Info className="h-3.5 w-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm leading-relaxed">{children}</TooltipContent>
    </Tooltip>
  );
}

function normalizeEntity(e: Partial<MasterDataEntity> & Pick<MasterDataEntity, "slug" | "label">): MasterDataEntity {
  return {
    slug: e.slug,
    label: e.label,
    note: e.note ?? null,
    step: e.step ?? 0,
    summary: e.summary ?? "",
    tooltip: e.tooltip ?? e.note ?? "",
    requires: Array.isArray(e.requires) ? e.requires : [],
    recommended: e.recommended ?? false,
    multiSheet: e.multiSheet ?? e.slug === "product_catalog",
    columns: e.columns ?? [],
  };
}

function EntityPicker({
  groups,
  value,
  onChange,
  testId = "select-master-data-entity",
}: {
  groups: MasterDataGroup[];
  value: string;
  onChange: (slug: string) => void;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = groups.flatMap((g) => g.entries ?? []).find((e) => e.slug === value);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="mt-1 w-full justify-between font-normal"
          data-testid={testId}
        >
          <span className={cn("truncate", !selected && "text-muted-foreground")}>
            {selected ? selected.label : "Choose a template…"}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="z-[100] w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-1.5rem)] p-0"
        align="start"
        side="bottom"
        collisionPadding={12}
        onWheel={(e) => e.stopPropagation()}
      >
        <Command>
          <CommandInput placeholder="Search templates…" />
          <CommandList className="cms-scrollbar max-h-[min(16rem,40dvh)]">
            <CommandEmpty>No matching template.</CommandEmpty>
            {groups.map((g) => (
              <CommandGroup key={g.id} heading={g.label}>
                {(g.entries ?? []).map((e) => (
                  <CommandItem
                    key={e.slug}
                    value={`${e.slug} ${e.label} ${e.summary}`}
                    onSelect={() => {
                      onChange(e.slug);
                      setOpen(false);
                    }}
                    className="cursor-pointer"
                  >
                    <Check className={cn("h-4 w-4 shrink-0", value === e.slug ? "opacity-100" : "opacity-0")} />
                    <span className="min-w-0 flex-1 truncate">{e.label}</span>
                    {e.recommended && (
                      <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-indigo-700">
                        Recommended
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function csvCell(v: string): string {
  const escaped = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\n]/.test(escaped) ? `"${escaped.replace(/"/g, '""')}"` : escaped;
}

function downloadTempPasswords(rows: { email: string; tempPassword: string }[]) {
  const csv = ["Email,Temp Password", ...rows.map((r) => `${csvCell(r.email)},${csvCell(r.tempPassword)}`)].join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "new-user-temp-passwords.csv";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function MasterDataSection() {
  const [groups, setGroups] = useState<MasterDataGroup[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    void fetch("/api/admin/master-data/entities", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((b: { groups?: MasterDataGroup[]; entities?: MasterDataEntity[] }) => {
        if (Array.isArray(b.groups) && b.groups.length > 0) {
          setGroups(b.groups.map((g) => ({
            ...g,
            entries: (g.entries ?? []).map(normalizeEntity),
          })));
          return;
        }
        const flat = Array.isArray(b.entities) ? b.entities.map(normalizeEntity) : [];
        setGroups(flat.length > 0 ? [{ id: "all", label: "Entities", description: "", entries: flat }] : []);
      })
      .catch(() => setLoadError("Failed to load master-data entities."));
  }, []);

  return (
    <Tabs defaultValue="upload" className="space-y-3">
      <TabsList className="grid w-full grid-cols-2 sm:inline-flex sm:w-auto">
        <TabsTrigger value="upload" data-testid="tab-master-data-upload">Master Data Upload</TabsTrigger>
        <TabsTrigger value="import" data-testid="tab-master-data-import">Import Master Data</TabsTrigger>
      </TabsList>
      <TabsContent value="upload">
        <MasterDataCard mode="upload" groups={groups} loadError={loadError} />
      </TabsContent>
      <TabsContent value="import">
        <MasterDataCard mode="import" groups={groups} loadError={loadError} />
      </TabsContent>
    </Tabs>
  );
}

function MasterDataCard({
  mode,
  groups,
  loadError,
}: {
  mode: "upload" | "import";
  groups: MasterDataGroup[];
  loadError: string | null;
}) {
  const includeData = mode === "import";
  const [entity, setEntity] = useState<string>("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<"validate" | "import" | "template" | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [summary, setSummary] = useState<MasterDataImportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const selected = (groups ?? []).flatMap((g) => g.entries ?? []).find((e) => e.slug === entity);
  const displayError = error ?? loadError;

  function reset(clearFile: boolean) {
    setReport(null);
    setSummary(null);
    setError(null);
    if (clearFile) setFile(null);
  }

  async function handleTemplate(format: "xlsx" | "csv" = "xlsx") {
    if (!selected) return;
    setBusy("template");
    try {
      const qs = new URLSearchParams({ format });
      if (includeData) qs.set("include_data", "1");
      const res = await fetch(`/api/admin/master-data/${selected.slug}/template?${qs}`, { credentials: "include" });
      if (!res.ok) {
        setError("Template download failed.");
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${selected.slug}-${includeData ? "data" : "template"}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setBusy(null);
    }
  }

  async function postFile(step: "validate" | "import") {
    if (!selected || !file) return;
    setBusy(step);
    setError(null);
    if (step === "validate") {
      setReport(null);
      setSummary(null);
    }
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/admin/master-data/${selected.slug}/${step}`, {
        method: "POST",
        credentials: "include",
        body: form,
      });
      const body = await res.json().catch(() => ({}));
      if (step === "validate") {
        if (!res.ok) {
          setError(typeof body?.detail === "string" ? body.detail : (body?.error ?? res.statusText));
          return;
        }
        setReport(body as ValidationReport);
      } else {
        if (res.status === 422 && body?.report) {
          setReport(body.report as ValidationReport);
          setError("Import rejected - the file has blocking errors. Nothing was changed.");
          return;
        }
        if (!res.ok) {
          setError(typeof body?.detail === "string" ? body.detail : (body?.error ?? res.statusText));
          return;
        }
        setSummary(body as MasterDataImportSummary);
        setReport(null);
        setFile(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "request_failed");
    } finally {
      setBusy(null);
    }
  }

  const canImport = report != null && report.errorRows === 0 && report.totalRows > 0;
  const title = includeData ? "Import Master Data" : "Master Data Upload";
  const blurb = includeData
    ? "Download this tenant's current rows in the same advanced workbook — dropdowns, Reference Lists, and Notes. Click the filter arrow on a column header (Therapy Area, Brand, Status, …) to keep only the rows you want, then Validate and Import. Matching identities update; new ones insert."
    : "Download a blank template, fill it, upload it back. Dropdowns and Reference Lists still show this tenant's current values so you can pick an existing brand or type a new one. The data cells start empty. Validate first: it runs the real import and rolls it back.";

  return (
    <div className="rounded-lg border bg-card p-6 space-y-4">
      <div className="flex items-start gap-3">
        <div className={cn("rounded-md p-2", includeData ? "bg-emerald-50 text-emerald-600" : "bg-sky-50 text-sky-600")}>
          {includeData ? <Upload className="h-5 w-5" /> : <Table2 className="h-5 w-5" />}
        </div>
        <div className="flex-1">
          <h2 className="font-semibold">{title}</h2>
          <p className="text-sm text-muted-foreground mt-0.5">{blurb}</p>
        </div>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <div className="w-full min-w-0 sm:max-w-md sm:flex-1">
          <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            What do you want to load?
            <InfoTip>
              Search or pick a template. Groups follow import order: organizations and
              countries first, catalog next, users last. The Product Catalog bundle runs
              its five sheets in one transaction, so a therapy area on sheet 1 is available
              to a brand on sheet 3.
            </InfoTip>
          </label>
          <EntityPicker
            groups={groups}
            value={entity}
            testId={includeData ? "select-master-data-entity-import" : "select-master-data-entity"}
            onChange={(v) => {
              setEntity(v);
              reset(true);
            }}
          />
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Button
                variant="outline"
                onClick={() => void handleTemplate("xlsx")}
                disabled={!selected || busy != null}
                data-testid={includeData ? "button-download-data" : "button-download-template"}
              >
                {busy === "template" ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Download className="h-4 w-4 mr-2" />}
                Download (.xlsx)
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-sm leading-relaxed">
            {includeData
              ? "This tenant's current rows, plus dropdowns, column-header filters, a Reference Lists tab, and Notes. Filter in Excel, then upload the same file."
              : "Blank data cells with dropdowns, a Reference Lists tab of current values, and a Notes tab. Fill the example row — live tenant rows are not written into the sheet."}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Button
                variant="outline"
                onClick={() => void handleTemplate("csv")}
                disabled={!selected || busy != null || selected.multiSheet}
                data-testid={includeData ? "button-download-data-csv" : "button-download-template-csv"}
              >
                {busy === "template" ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Download className="h-4 w-4 mr-2" />}
                Download (.csv)
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-sm leading-relaxed">
            {selected?.multiSheet
              ? "Not available for the bundle — CSV holds a single sheet. Download the .xlsx, or pick one entity at a time."
              : includeData
                ? "Current rows as CSV. No dropdowns or column filters — use .xlsx when you want to filter by Therapy Area, Brand, or Status."
                : "Blank data rows only. CSV cannot carry dropdowns, column hints or the Notes tab."}
          </TooltipContent>
        </Tooltip>
      </div>

      {selected && (selected.tooltip || selected.note || (selected.requires?.length ?? 0) > 0) && (
        <div className="rounded border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950 space-y-1.5" data-testid="text-entity-note">
          {(selected.tooltip || selected.note) && (
            <div className="flex items-start gap-2">
              {selected.multiSheet && <Layers className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />}
              <span>{selected.tooltip || selected.note}</span>
            </div>
          )}
          {(selected.requires?.length ?? 0) > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">Load first:</span>
              {(selected.requires ?? []).map((r) => (
                <span key={r} className="rounded bg-white/70 px-1.5 py-0.5 font-medium">{r}</span>
              ))}
            </div>
          )}
          {includeData && (
            <div>
              After download, use the Excel filter on a column header (the arrow next to Therapy Area, Brand, Status, …) to keep only the rows you want, then upload that same file.
            </div>
          )}
        </div>
      )}

      {selected && (
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={fileInput}
            type="file"
            accept=".xlsx,.csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              setFile(f);
              reset(false);
              e.target.value = "";
            }}
          />
          <Button variant="outline" onClick={() => fileInput.current?.click()} disabled={busy != null} data-testid="button-choose-file">
            <FileSpreadsheet className="h-4 w-4 mr-2" />
            {file ? file.name : "Choose .xlsx / .csv…"}
          </Button>
          <Button
            onClick={() => void postFile("validate")}
            disabled={!file || busy != null}
            data-testid="button-validate"
          >
            {busy === "validate" ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            Validate
          </Button>
          <Button
            onClick={() => void postFile("import")}
            disabled={!canImport || busy != null}
            className="bg-indigo-600 hover:bg-indigo-700"
            data-testid="button-import"
          >
            {busy === "import" ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Upload className="h-4 w-4 mr-2" />}
            Import
          </Button>
          <span className="text-xs text-muted-foreground">Max 10 MB</span>
        </div>
      )}

      {displayError && (
        <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900 flex items-start gap-2" data-testid="text-master-data-error">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <div>{displayError}</div>
        </div>
      )}

      {report && (
        <div className="space-y-3" data-testid="section-validation-report">
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="rounded bg-muted px-2 py-1"><strong>{report.totalRows}</strong> rows</span>
            <span className="rounded bg-emerald-50 px-2 py-1 text-emerald-800"><strong>{report.inserts}</strong> will insert</span>
            <span className="rounded bg-sky-50 px-2 py-1 text-sky-800"><strong>{report.updates}</strong> will update</span>
            <span className={`rounded px-2 py-1 ${report.errorRows > 0 ? "bg-red-50 text-red-800" : "bg-muted text-muted-foreground"}`}>
              <strong>{report.errorRows}</strong> errors
            </span>
            {report.rows.some((r) => (r.warnings?.length ?? 0) > 0) && (
              <span className="rounded bg-amber-50 px-2 py-1 text-amber-800">
                <strong>{report.rows.filter((r) => (r.warnings?.length ?? 0) > 0).length}</strong> with warnings
              </span>
            )}
          </div>

          {report.sheets && report.sheets.length > 1 && (
            <div className="overflow-hidden rounded border" data-testid="table-sheet-summary">
              <table className="w-full text-xs">
                <thead className="bg-muted/60">
                  <tr className="text-left uppercase tracking-wide text-muted-foreground">
                    <th className="px-3 py-1.5">Sheet</th>
                    <th className="px-3 py-1.5 w-20">Rows</th>
                    <th className="px-3 py-1.5 w-20">Insert</th>
                    <th className="px-3 py-1.5 w-20">Update</th>
                    <th className="px-3 py-1.5 w-20">Errors</th>
                  </tr>
                </thead>
                <tbody>
                  {report.sheets.map((s) => (
                    <tr key={s.sheet} className={`border-t ${s.errorRows > 0 ? "bg-red-50" : ""}`}>
                      <td className="px-3 py-1.5">
                        {s.label}
                        {!s.present && <span className="ml-2 text-muted-foreground">not in file — skipped</span>}
                        {s.fatal && <div className="text-red-800">{s.fatal}</div>}
                      </td>
                      <td className="px-3 py-1.5 text-muted-foreground">{s.totalRows}</td>
                      <td className="px-3 py-1.5 text-emerald-700">{s.inserts}</td>
                      <td className="px-3 py-1.5 text-sky-700">{s.updates}</td>
                      <td className={`px-3 py-1.5 ${s.errorRows > 0 ? "text-red-700 font-medium" : "text-muted-foreground"}`}>{s.errorRows}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {report.rows.length > 0 && (
            <div className="max-h-64 overflow-y-auto rounded border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted/80 backdrop-blur">
                  <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                    {report.sheets && <th className="px-3 py-2 w-32">Sheet</th>}
                    <th className="px-3 py-2 w-14">Row</th>
                    <th className="px-3 py-2 w-24">Action</th>
                    <th className="px-3 py-2">Key</th>
                    <th className="px-3 py-2">Errors / warnings</th>
                  </tr>
                </thead>
                <tbody>
                  {report.rows.map((r, i) => (
                    <tr key={`${r.sheet ?? ""}-${r.rowNumber}-${i}`} className={`border-t ${r.action === "error" ? "bg-red-50" : ""}`}>
                      {report.sheets && <td className="px-3 py-1.5 text-muted-foreground">{r.sheet}</td>}
                      <td className="px-3 py-1.5 text-muted-foreground">{r.rowNumber}</td>
                      <td className="px-3 py-1.5">
                        <span className={
                          r.action === "insert"
                            ? "text-emerald-700 font-medium"
                            : r.action === "update"
                              ? "text-sky-700 font-medium"
                              : "text-red-700 font-medium"
                        }>
                          {r.action}
                        </span>
                      </td>
                      <td className="px-3 py-1.5">{r.key}</td>
                      <td className="px-3 py-1.5 text-xs">
                        <span className="text-red-800">{r.errors.join(" ")}</span>
                        {(r.warnings?.length ?? 0) > 0 && (
                          <span className="block text-amber-700">Warning: {r.warnings!.join(" ")}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {canImport && (
            <div className="text-xs text-muted-foreground">
              No blocking errors - click <strong>Import</strong> to apply.
            </div>
          )}
        </div>
      )}

      {summary && (
        <div className="space-y-2">
          <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 flex items-center gap-2" data-testid="text-import-summary">
            <CheckCircle2 className="h-4 w-4" />
            Imported {summary.total} rows - {summary.inserted} inserted, {summary.updated} updated.
          </div>
          {summary.sheets && summary.sheets.length > 1 && (
            <div className="flex flex-wrap gap-1.5 text-xs">
              {summary.sheets.map((s) => (
                <span key={s.sheet} className="rounded bg-muted px-2 py-1">
                  <span className="font-medium">{s.label}</span>
                  <span className="text-muted-foreground"> · {s.inserted} new, {s.updated} updated</span>
                </span>
              ))}
            </div>
          )}
          {summary.tempPasswords && summary.tempPasswords.length > 0 && (
            <div className="rounded border border-amber-200 bg-amber-50 p-3 space-y-2" data-testid="section-temp-passwords">
              <div className="text-sm font-medium text-amber-900">
                Temp passwords for {summary.tempPasswords.length} new user{summary.tempPasswords.length === 1 ? "" : "s"} -
                shown once, download and distribute securely. For SSO users this is a placeholder.
              </div>
              <div className="max-h-40 overflow-y-auto rounded border bg-white">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-muted/80">
                    <tr className="text-left text-muted-foreground">
                      <th className="px-3 py-1.5">Email</th>
                      <th className="px-3 py-1.5">Temp password</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.tempPasswords.map((r) => (
                      <tr key={r.email} className="border-t">
                        <td className="px-3 py-1.5">{r.email}</td>
                        <td className="px-3 py-1.5 font-mono">{r.tempPassword}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => downloadTempPasswords(summary.tempPasswords!)}
                data-testid="button-download-passwords"
              >
                <Download className="h-4 w-4 mr-2" />
                Download CSV
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function SolutionTemplatePage() {
  const emailOn = useCrmFunctions().email_template;
  const [mode, setMode] = useState<"structure" | "with_data">("with_data");
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function handleExport() {
    setExporting(true);
    try {
      const includeData = mode === "with_data" ? "true" : "false";
      const res = await fetch(
        `/api/admin/solution-template/export?include_data=${includeData}`,
        { credentials: "include" },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Export failed", description: err?.error ?? res.statusText, variant: "destructive" });
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get("Content-Disposition") ?? "";
      const fnMatch = /filename="([^"]+)"/.exec(cd);
      const filename = fnMatch?.[1] ?? "solution-template.json";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  }

  async function handleImportFile(file: File) {
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/admin/solution-template/import", {
        method: "POST",
        credentials: "include",
        body: form,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setImportError(typeof body?.detail === "string" ? body.detail : (body?.error ?? res.statusText));
        return;
      }
      setImportResult(body as ImportResult);
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "import_failed");
    } finally {
      setImporting(false);
    }
  }

  function summarize(label: string, m: Record<string, number>): React.ReactElement | null {
    const entries = Object.entries(m).filter(([, v]) => v > 0);
    if (entries.length === 0) return null;
    return (
      <div className="space-y-1">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
        <div className="flex flex-wrap gap-1.5">
          {entries.map(([k, v]) => (
            <span key={k} className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs">
              <span className="font-medium">{v}</span>
              <span className="text-muted-foreground">{k}</span>
            </span>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="container mx-auto max-w-4xl py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Solution Template</h1>
        <p className="text-muted-foreground text-sm mt-1">
          Copy this tenant's setup onto another tenant as one JSON file. Structure is the
          workflows and content model; add catalog data when you also want organizations,
          divisions, brands, SKUs, countries, and the claims library. Users, documents,
          files, e-signatures, and audit history never travel with the file.
        </p>
      </div>

      {/* Export card */}
      <div className="rounded-lg border bg-card p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="rounded-md bg-indigo-50 p-2 text-indigo-600">
            <Download className="h-5 w-5" />
          </div>
          <div className="flex-1">
            <h2 className="font-semibold">Export Template</h2>
            <p className="text-sm text-muted-foreground mt-0.5">
              Download a JSON file this tenant can hand to another. Import on the target
              remaps every id, so nothing from this tenant's database leaks across.
            </p>
          </div>
        </div>
        <div className="flex items-end gap-3">
          <div className="flex-1 max-w-xs">
            <label className="text-xs font-medium text-muted-foreground">Content</label>
            <Select value={mode} onValueChange={(v) => setMode(v as "structure" | "with_data")}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="with_data">Full tenant setup (recommended for copy)</SelectItem>
                <SelectItem value="structure">Structure only (workflows and content model)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button onClick={handleExport} disabled={exporting} className="bg-indigo-600 hover:bg-indigo-700">
            {exporting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Download className="h-4 w-4 mr-2" />}
            Export JSON
          </Button>
        </div>
        {mode === "with_data" ? (
          <div className="rounded border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950">
            <strong>Full tenant setup</strong> — workflows{" "}
            {emailOn
              ? "(document and CRM Email, with their document and email template states; CRM Email workflows arrive inactive and are activated after roles are staffed)"
              : "(with their document states)"}, roles, content types, document types,
            organizations, divisions (with brand links), therapy areas, molecules, brands, SKUs,
            countries, regulators, PI records, and the claims library. Users, documents, uploaded
            files, issued approval codes, and audit history are never included.
          </div>
        ) : (
          <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <strong>Structure only</strong> — roles, content types and fields, document types,
            lifecycles, stages, transitions, approval-code templates, e-sign meanings, languages,
            and methods of delivery. Catalog rows (brands, SKUs, divisions, claims) are omitted;
            load those with Master Data Upload or re-export as a full setup.
          </div>
        )}
      </div>

      {/* Import card */}
      <div className="rounded-lg border bg-card p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="rounded-md bg-emerald-50 p-2 text-emerald-600">
            <Upload className="h-5 w-5" />
          </div>
          <div className="flex-1">
            <h2 className="font-semibold">Import Template</h2>
            <p className="text-sm text-muted-foreground mt-0.5">
              Upload a JSON file exported from another tenant. Matching rows (role slug, brand
              name, therapy area name, …) are reused instead of duplicated. The whole file is
              one transaction — if anything fails, nothing is written.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImportFile(f);
              e.target.value = "";
            }}
          />
          <Button
            onClick={() => fileInput.current?.click()}
            disabled={importing}
            variant="outline"
          >
            {importing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <FileJson className="h-4 w-4 mr-2" />}
            Choose JSON file…
          </Button>
          <span className="text-xs text-muted-foreground">Max 10 MB</span>
        </div>

        {importError && (
          <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
            <div><strong>Import failed:</strong> {importError}</div>
          </div>
        )}

        {importResult && (
          <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-3 space-y-3 text-emerald-900">
            <div className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-4 w-4" />
              Imported {importResult.total} new rows
            </div>
            <div className="grid sm:grid-cols-3 gap-3 text-foreground">
              {summarize("Inserted", importResult.inserted)}
              {summarize("Reused (existing)", importResult.reused)}
              {summarize("Skipped (missing FK)", importResult.skipped)}
            </div>
          </div>
        )}
      </div>

      <MasterDataSection />
    </div>
  );
}
