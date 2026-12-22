import { Label } from "@/components/ui/label";

export interface ExportOptionsValue {
  viewable: boolean;
  source: boolean;
  metadataCsv: boolean;
  auditCsv: boolean;
  auditPdf: boolean;
  auditCombined: boolean;
  versions: "latest" | "all";
  naming: "document_number" | "title" | "brand" | "country";
  mirrorBinder: boolean;
  /** Binder exports only: which versions' files ship. */
  binderVersions: "follow_binding" | "all_major" | "all_major_minor";
}

export const DEFAULT_EXPORT_OPTIONS: ExportOptionsValue = {
  viewable: true,
  source: false,
  metadataCsv: true,
  auditCsv: false,
  auditPdf: false,
  auditCombined: false,
  versions: "latest",
  naming: "document_number",
  mirrorBinder: true,
  binderVersions: "follow_binding",
};

export function exportOptionsValid(v: ExportOptionsValue): boolean {
  return v.viewable || v.source || v.metadataCsv || v.auditCsv || v.auditPdf;
}

/** Body for POST /api/documents/bulk/export. */
export function exportRequestBody(ids: number[], v: ExportOptionsValue, binderId: number | null): Record<string, unknown> {
  return {
    document_ids: ids,
    artifacts: {
      viewable: v.viewable,
      source: v.source,
      metadata_csv: v.metadataCsv,
      audit_csv: v.auditCsv,
      audit_pdf: v.auditPdf,
      audit_combined: v.auditCombined,
    },
    versions: v.versions,
    naming: v.naming,
    // From a binder, its version bindings always apply; the folder mirror is
    // a separate choice.
    ...(binderId != null ? { binder_id: binderId, mirror_folders: v.mirrorBinder, binder_versions: v.binderVersions } : {}),
  };
}

export function describeExport(v: ExportOptionsValue, fromBinder = false): string {
  const parts = [
    v.viewable && "viewable renditions",
    v.source && "source files",
    v.metadataCsv && "metadata CSV",
    v.auditCsv && `audit trail CSV${v.auditCombined ? " (combined)" : ""}`,
    v.auditPdf && `audit trail PDF${v.auditCombined ? " (combined)" : ""}`,
  ].filter(Boolean);
  const versions = fromBinder
    ? ({ follow_binding: "bound version where bound, latest otherwise", all_major: "every approved version", all_major_minor: "every version" } as const)[v.binderVersions]
    : v.versions === "all" ? "all versions" : "latest version";
  return `${parts.join(", ")}; ${versions}; files named by ${v.naming.replace("_", " ")}`;
}

/**
 * Export options (Veeva "Document Export"): which artifacts, which versions,
 * how files are named, and — from a binder — whether its folder hierarchy is
 * mirrored. The server applies every download rule regardless of what is
 * ticked here (approved documents ship watermarked only; restricted source
 * files need an approval; expired documents' files are skipped).
 */
export function ExportOptionsStep({
  value,
  onChange,
  binderName,
}: {
  value: ExportOptionsValue;
  onChange: (v: ExportOptionsValue) => void;
  binderName?: string | null;
}) {
  const set = (patch: Partial<ExportOptionsValue>) => onChange({ ...value, ...patch });
  const box = (key: keyof ExportOptionsValue, label: React.ReactNode, hint?: string) => (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1" checked={value[key] as boolean} onChange={(e) => set({ [key]: e.target.checked } as Partial<ExportOptionsValue>)} />
      <span>{label}{hint && <span className="block text-xs text-muted-foreground">{hint}</span>}</span>
    </label>
  );
  return (
    <div className="space-y-4" data-testid="export-options">
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium mb-1">Artifacts</legend>
        {box("viewable", <b>Viewable renditions</b>, "What the viewer shows — PDF rendition for Office files. Approved documents ship their watermarked copy.")}
        {box("source", <b>Source files</b>, "Original uploads. Approved documents still ship only their watermarked copy; restricted source files need an approved source-download request, otherwise they are skipped and listed.")}
        {box("metadataCsv", <b>Document fields</b>, "metadata.csv — one row per document.")}
        {box("auditCsv", <b>Audit trail (CSV)</b>)}
        {box("auditPdf", <b>Audit trail (PDF)</b>)}
        {(value.auditCsv || value.auditPdf) && (
          <div className="pl-6">{box("auditCombined", "One combined audit file instead of one per document")}</div>
        )}
      </fieldset>
      <div className="grid grid-cols-2 gap-3">
        {binderName ? (
          <div className="space-y-1">
            <Label htmlFor="export-binder-versions">Versions</Label>
            <select
              id="export-binder-versions"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={value.binderVersions}
              onChange={(e) => set({ binderVersions: e.target.value as ExportOptionsValue["binderVersions"] })}
              data-testid="export-binder-versions"
            >
              <option value="follow_binding">Follow binding (bound version, else latest)</option>
              <option value="all_major">All approved (major) versions</option>
              <option value="all_major_minor">All major and minor versions</option>
            </select>
          </div>
        ) : (
          <div className="space-y-1">
            <Label htmlFor="export-versions">Versions</Label>
            <select
              id="export-versions"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={value.versions}
              onChange={(e) => set({ versions: e.target.value as ExportOptionsValue["versions"] })}
            >
              <option value="latest">Latest version</option>
              <option value="all">All versions (+ versions.csv)</option>
            </select>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="export-naming">Name files by</Label>
          <select
            id="export-naming"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={value.naming}
            onChange={(e) => set({ naming: e.target.value as ExportOptionsValue["naming"] })}
          >
            <option value="document_number">Document number</option>
            <option value="title">Title</option>
            <option value="brand">Brand (+ number)</option>
            <option value="country">Country (+ number)</option>
          </select>
        </div>
      </div>
      {binderName && box("mirrorBinder", <>Mirror the <b>{binderName}</b> binder&apos;s folders</>, "Folders named by binder, nesting preserved.")}
      <p className="text-xs text-muted-foreground">
        Characters &lt; &gt; : &quot; / \ | ? * are removed from names and paths are kept under 230 characters.
        Limits: 5 GB of files and 50,000 files per export. A summary of everything included or skipped is added
        as export-summary.csv.
      </p>
    </div>
  );
}
