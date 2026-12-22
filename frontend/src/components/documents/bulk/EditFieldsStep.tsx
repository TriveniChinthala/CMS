import { useQuery } from "@tanstack/react-query";
import { Eraser, Loader2, Pencil, Undo2 } from "lucide-react";
import { apiFetch, apiPost } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  FieldInput,
  renderReviewValue,
  type FieldDef,
} from "@/components/documents/DocumentFieldRenderer";
import { cn } from "@/lib/utils";

export interface EditableFieldsReport {
  object_types: Array<{ id: number; name: string | null; count: number }>;
  fields: Array<Omit<FieldDef, "id"> & { slug: string }>;
  excluded_not_shared: string[];
  excluded_not_bulk_editable: string[];
}

export type FieldEdit = { mode: "set"; value: unknown } | { mode: "clear" };

export interface EditFieldsValue {
  edits: Record<string, FieldEdit>;
  /** undefined = keep; null = Common (no division); number = that division. */
  division: number | null | undefined;
  changeReason: string;
}

export const EMPTY_EDIT_FIELDS: EditFieldsValue = { edits: {}, division: undefined, changeReason: "" };

export function hasDataEdits(v: EditFieldsValue): boolean {
  return Object.keys(v.edits).length > 0;
}

export function editFieldsValid(v: EditFieldsValue): boolean {
  const data = hasDataEdits(v);
  if (!data && v.division === undefined) return false;
  if (data && !v.changeReason.trim()) return false;
  for (const e of Object.values(v.edits)) {
    if (e.mode === "set") {
      const x = e.value;
      if (x == null || x === "" || (Array.isArray(x) && x.length === 0)) return false; // "set to empty" is Clear
    }
  }
  return true;
}

/** The request body for POST /api/documents/bulk/update. */
export function buildUpdates(v: EditFieldsValue): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (hasDataEdits(v)) {
    const set: Record<string, unknown> = {};
    const clear: string[] = [];
    for (const [slug, e] of Object.entries(v.edits)) {
      if (e.mode === "set") set[slug] = e.value; else clear.push(slug);
    }
    out.data_patch = { set, clear };
    out.change_reason = v.changeReason.trim();
  }
  if (v.division !== undefined) out.division_id = v.division;
  return out;
}

/**
 * Edit Fields (Veeva parity). Only fields common to every selected
 * document's content type — and not dependent pickers — are offered
 * (POST /bulk/editable-fields). Per field: pencil = set a new value (replaces
 * the old one on every document), eraser = clear it, revert = leave it alone.
 * Everything not touched is left exactly as it is on each document: the edit
 * is sent as a merge patch, never as a whole-data replacement.
 */
export function EditFieldsStep({
  ids,
  value,
  onChange,
}: {
  ids: number[];
  value: EditFieldsValue;
  onChange: (v: EditFieldsValue) => void;
}) {
  const fieldsQ = useQuery({
    queryKey: ["bulk-editable-fields", ids.join(",")],
    queryFn: () => apiPost<EditableFieldsReport>("/api/documents/bulk/editable-fields", { document_ids: ids }),
    enabled: ids.length > 0,
  });
  const divisionsQ = useQuery({
    queryKey: ["divisions"],
    queryFn: () => apiFetch<Array<{ id: number; name: string; status: string }>>("/api/divisions"),
  });
  const report = fieldsQ.data;
  const fields: FieldDef[] = (report?.fields ?? []).map((f, i) => ({ ...f, id: i + 1 }) as FieldDef);
  const allValues = Object.fromEntries(
    Object.entries(value.edits).filter(([, e]) => e.mode === "set").map(([k, e]) => [k, (e as { value: unknown }).value]),
  );

  function setEdit(slug: string, edit: FieldEdit | null) {
    const edits = { ...value.edits };
    if (edit) edits[slug] = edit; else delete edits[slug];
    onChange({ ...value, edits });
  }

  if (fieldsQ.isLoading) {
    return <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Loader2 className="h-4 w-4 animate-spin" /> Finding the fields shared by the selection…</p>;
  }
  if (fieldsQ.isError) return <p className="text-sm text-red-700">{(fieldsQ.error as Error).message}</p>;

  return (
    <div className="space-y-4">
      {report && report.object_types.length > 1 && (
        <p className="text-xs text-amber-800">
          The selection spans {report.object_types.length} content types
          ({report.object_types.map((o) => `${o.name ?? o.id}: ${o.count}`).join(", ")}); only the fields they all
          share are offered. Narrow the selection to one content type to edit its other fields.
        </p>
      )}

      {/* Division — administrative metadata, not versioned content. */}
      <FieldRow
        label="Division"
        state={value.division === undefined ? "keep" : "set"}
        summary={value.division === undefined ? null
          : value.division === null ? "Common (no division)"
            : (divisionsQ.data ?? []).find((d) => d.id === value.division)?.name ?? String(value.division)}
        onEdit={() => onChange({ ...value, division: value.division ?? null })}
        onRevert={() => onChange({ ...value, division: undefined })}
      >
        {value.division !== undefined && (
          <select
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={value.division === null ? "none" : String(value.division)}
            onChange={(e) => onChange({ ...value, division: e.target.value === "none" ? null : Number(e.target.value) })}
            aria-label="New division"
          >
            <option value="none">Common (no division)</option>
            {(divisionsQ.data ?? []).filter((d) => d.status === "active").map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
        )}
      </FieldRow>

      {fields.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No document fields can be edited in bulk for this selection.
        </p>
      ) : fields.map((f) => {
        const edit = value.edits[f.slug];
        return (
          <FieldRow
            key={f.slug}
            label={f.name}
            state={!edit ? "keep" : edit.mode}
            summary={!edit ? null : edit.mode === "clear" ? "Cleared on every document" : renderReviewValue(f, edit.value)}
            onEdit={() => setEdit(f.slug, { mode: "set", value: edit?.mode === "set" ? edit.value : undefined })}
            // Required fields cannot be cleared: the backend refuses to empty
            // a required value (it would fail on every document that has one).
            onClear={f.required ? undefined : () => setEdit(f.slug, { mode: "clear" })}
            required={f.required}
            onRevert={() => setEdit(f.slug, null)}
          >
            {edit?.mode === "set" && (
              <FieldInput
                field={f}
                value={edit.value}
                onChange={(v) => setEdit(f.slug, { mode: "set", value: v })}
                allValues={allValues}
                allFields={fields}
              />
            )}
          </FieldRow>
        );
      })}

      {fields.some((f) => f.required) && (
        <p className="text-xs text-muted-foreground">
          <span className="text-red-600">*</span> Required fields can be changed but not cleared.
        </p>
      )}

      {report && (report.excluded_not_bulk_editable.length > 0) && (
        <p className="text-xs text-muted-foreground">
          Not editable in bulk (they depend on another field): {report.excluded_not_bulk_editable.join(", ")}.
        </p>
      )}

      {hasDataEdits(value) && (
        <div className="space-y-1.5">
          <Label htmlFor="bulk-change-reason">Reason for change <span className="text-red-600">*</span></Label>
          <Textarea
            id="bulk-change-reason"
            rows={2}
            value={value.changeReason}
            onChange={(e) => onChange({ ...value, changeReason: e.target.value })}
            placeholder="Recorded on the new version of every document"
          />
          <p className="text-xs text-muted-foreground">
            Field edits create a new minor version and are only possible on documents you created that are
            still in their Draft stage; any other document is left unchanged and listed in the result.
          </p>
        </div>
      )}
    </div>
  );
}

function FieldRow({
  label, state, summary, onEdit, onClear, onRevert, required, children,
}: {
  label: string;
  required?: boolean;
  state: "keep" | "set" | "clear";
  summary: string | null;
  onEdit: () => void;
  onClear?: () => void;
  onRevert: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className={cn("rounded border px-3 py-2 space-y-2", state !== "keep" && "border-primary/50 bg-primary/5")}>
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium flex-1">
          {label}
          {required && (
            <span className="text-red-600" title="Required — can be changed but not cleared"> *</span>
          )}
        </span>
        <span className="text-xs text-muted-foreground truncate max-w-[45%]">
          {state === "keep" ? "No change" : state === "clear" ? "Will be cleared" : summary ? `→ ${summary}` : "Enter a value"}
        </span>
        {state !== "set" && (
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Edit ${label}`} onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        )}
        {onClear && state !== "clear" && (
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Clear ${label}`} onClick={onClear}>
            <Eraser className="h-3.5 w-3.5" />
          </Button>
        )}
        {state !== "keep" && (
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label={`Revert ${label}`} onClick={onRevert}>
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
      {children}
    </div>
  );
}

/** Diff-style confirmation of an Edit Fields change. */
export function EditFieldsSummary({ value, report, divisionName }: {
  value: EditFieldsValue;
  report: EditableFieldsReport | undefined;
  divisionName: (id: number | null) => string;
}) {
  const fields = (report?.fields ?? []).map((f, i) => ({ ...f, id: i + 1 }) as FieldDef);
  const rows: Array<{ label: string; change: string }> = [];
  if (value.division !== undefined) rows.push({ label: "Division", change: divisionName(value.division) });
  for (const [slug, e] of Object.entries(value.edits)) {
    const f = fields.find((x) => x.slug === slug);
    rows.push({
      label: f?.name ?? slug,
      change: e.mode === "clear" ? "(cleared)" : f ? renderReviewValue(f, e.value) : String(e.value),
    });
  }
  return (
    <div className="space-y-2">
      <table className="w-full text-sm border rounded" data-testid="bulk-edit-diff">
        <thead className="bg-muted/50"><tr><th className="text-left p-1.5">Field</th><th className="text-left p-1.5">New value on every document</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="border-t"><td className="p-1.5">{r.label}</td><td className="p-1.5 font-medium">{r.change}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">All other fields keep each document&apos;s own value.</p>
      {hasDataEdits(value) && <p className="text-xs">Reason: <i>{value.changeReason}</i></p>}
    </div>
  );
}
