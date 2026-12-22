import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, ListChecks, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";

/**
 * M2 — the Bulk Upload dialog's "Download template" action and its list of
 * valid values per manifest column, for the chosen content type.
 *
 * Both come from the server (GET /api/documents/bulk/upload/template and
 * /valid-values), built from the same rules the importer applies, so what is
 * shown here is exactly what an upload accepts — including the labels the UI
 * shows elsewhere (e.g. "Promotional" for a content type), listed under
 * "also accepted".
 */

interface ObjectTypeMini { id: number; name: string }

interface ValidValuesColumn {
  column: string;
  label: string;
  required: boolean;
  multi: boolean;
  format?: string;
  values?: Array<{ value: string; also?: string[] }>;
  total?: number;
  truncated?: boolean;
}

interface ValidValues {
  object_type: { id: number; name: string };
  columns: ValidValuesColumn[];
}

export function BulkUploadTemplatePanel() {
  const objectTypes = useQuery({
    queryKey: ["object-types"],
    queryFn: () => apiFetch<ObjectTypeMini[]>("/api/object-types"),
  });
  const [objectTypeId, setObjectTypeId] = useState<number | null>(null);
  const [showValues, setShowValues] = useState(false);

  useEffect(() => {
    const first = objectTypes.data?.[0];
    if (objectTypeId === null && first) setObjectTypeId(first.id);
  }, [objectTypes.data, objectTypeId]);

  const validValues = useQuery({
    queryKey: ["bulk-upload-valid-values", objectTypeId],
    queryFn: () => apiFetch<ValidValues>(`/api/documents/bulk/upload/valid-values?object_type_id=${objectTypeId}`),
    enabled: showValues && objectTypeId !== null,
  });

  if (objectTypes.isLoading) {
    return <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" /> Loading content types…</p>;
  }
  const types = objectTypes.data ?? [];
  if (types.length === 0) return null;

  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-2.5" data-testid="bulk-upload-template-panel">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1 flex-1 min-w-[10rem]">
          <label className="text-xs font-medium" htmlFor="bulk-template-type">Template for content type</label>
          <select
            id="bulk-template-type"
            className="block w-full rounded-md border bg-background px-2 py-1 text-sm"
            value={objectTypeId ?? ""}
            onChange={(e) => setObjectTypeId(Number(e.target.value))}
            data-testid="bulk-upload-template-type"
          >
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
        <Button asChild size="sm" variant="outline" className="gap-1.5">
          <a
            href={`/api/documents/bulk/upload/template?object_type_id=${objectTypeId ?? ""}`}
            download
            data-testid="bulk-upload-download-template"
          >
            <Download className="h-3.5 w-3.5" /> Download template
          </a>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="gap-1.5"
          onClick={() => setShowValues((v) => !v)}
          data-testid="bulk-upload-toggle-valid-values"
        >
          <ListChecks className="h-3.5 w-3.5" /> {showValues ? "Hide valid values" : "Valid values"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        The template has every column this content type uses, with required ones marked
        <span className="font-mono"> *</span>, and one example row to replace.
      </p>

      {showValues && (
        <div className="max-h-64 overflow-y-auto rounded border bg-background text-xs" data-testid="bulk-upload-valid-values">
          {validValues.isLoading && (
            <p className="p-2 text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" /> Loading…</p>
          )}
          {validValues.isError && <p className="p-2 text-red-700">{(validValues.error as Error).message}</p>}
          {validValues.data && (
            <table className="w-full">
              <tbody>
                {validValues.data.columns.map((c) => (
                  <tr key={c.column} className="border-b last:border-0 align-top">
                    <td className="p-1.5 font-mono whitespace-nowrap">
                      {c.column}{c.required && <span className="text-red-600">*</span>}
                    </td>
                    <td className="p-1.5">
                      {c.values ? (
                        c.values.length === 0 ? <span className="text-muted-foreground">none configured</span> : (
                          <>
                            {c.values.map((v, i) => (
                              <span key={`${v.value}-${i}`}>
                                {i > 0 && ", "}
                                {v.value}
                                {v.also && v.also.length > 0 && (
                                  <span className="text-muted-foreground"> ({v.also.join(", ")})</span>
                                )}
                              </span>
                            ))}
                            {c.truncated && <span className="text-muted-foreground"> … and {(c.total ?? 0) - c.values.length} more</span>}
                          </>
                        )
                      ) : (
                        <span className="text-muted-foreground">{c.format ?? "text"}</span>
                      )}
                      {c.multi && <span className="text-muted-foreground"> — several allowed, separated by ;</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {validValues.data && (
            <p className="p-1.5 text-muted-foreground border-t">
              Values in brackets are also accepted. Matching ignores letter case and surrounding spaces.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
