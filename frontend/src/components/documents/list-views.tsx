import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Columns3, Check, ChevronDown, GripVertical, Pencil, Star, Trash2, Plus, Save,
} from "lucide-react";
import { apiFetch, apiPost, apiPut, apiDelete } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Popover, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useProductsEnabled } from "@/hooks/use-products-enabled";

/* ------------------------------------------------------------------ */
/* Column registry                                                     */
/* ------------------------------------------------------------------ */

export interface ColumnDef {
  key: string;
  label: string;
  defaultVisible: boolean;
  defaultWidth: number;
  sortable: boolean;
  /** Row field used for sorting (defaults to key). */
  sortKey?: string;
}

export const MIN_COL_WIDTH = 60;

export const COLUMN_REGISTRY: readonly ColumnDef[] = [
  { key: "document_number",     label: "Document #",         defaultVisible: true, defaultWidth: 140, sortable: true },
  { key: "title",               label: "Title",              defaultVisible: true, defaultWidth: 200, sortable: true },
  { key: "content_type",        label: "Content Type",       defaultVisible: true, defaultWidth: 130, sortable: true },
  // F17 — data classification. Off by default: it matters to compliance and to
  // records management, not to everyone scanning the list every day.
  { key: "classification",      label: "Classification",     defaultVisible: false, defaultWidth: 140, sortable: true },
  { key: "document_type_label", label: "Document Type",      defaultVisible: true, defaultWidth: 160, sortable: true },
  { key: "brand_name",          label: "Brand",              defaultVisible: true, defaultWidth: 110, sortable: true },
  { key: "molecule_name",       label: "Molecule",           defaultVisible: true, defaultWidth: 120, sortable: true },
  { key: "therapy_area_name",   label: "Therapy Area",       defaultVisible: true, defaultWidth: 130, sortable: true },
  { key: "sku_code",            label: "SKU",                defaultVisible: true, defaultWidth: 100, sortable: true },
  // Migration 155 — the product row a document holds. Off by default so existing lists do not change.
  { key: "product_name",        label: "Product",            defaultVisible: false, defaultWidth: 140, sortable: true },
  { key: "target_country",      label: "Country",            defaultVisible: true, defaultWidth: 90,  sortable: true },
  { key: "division_name",       label: "Division",           defaultVisible: true, defaultWidth: 120, sortable: false },
  { key: "methods_of_delivery", label: "Method of Delivery", defaultVisible: true, defaultWidth: 150, sortable: false },
  { key: "metadata",            label: "Metadata",           defaultVisible: true, defaultWidth: 220, sortable: false },
  { key: "priority",            label: "Priority",           defaultVisible: true, defaultWidth: 100, sortable: true },
  // Innovation Feature 1 — auto-computed compliance risk band.
  { key: "compliance_risk",     label: "Risk",               defaultVisible: true, defaultWidth: 110, sortable: true },
  { key: "current_stage_name",  label: "Stage",              defaultVisible: true, defaultWidth: 150, sortable: true },
  { key: "sla",                 label: "SLA",                defaultVisible: true, defaultWidth: 90,  sortable: true },
  { key: "created_by_name",     label: "Created By",         defaultVisible: true, defaultWidth: 130, sortable: true },
  { key: "created_at",          label: "Created Date",       defaultVisible: true, defaultWidth: 110, sortable: true },
  { key: "expires_in",          label: "Expires In",         defaultVisible: true, defaultWidth: 100, sortable: false },
  // Publishing (migration 091). NOT sortable: the server computes the badge in
  // TypeScript from a rollup of publication_records, so there is no single
  // column to ORDER BY — and a sort that silently ordered by something else
  // would be worse than none. The Publishing dashboard is where this is
  // filtered and sorted properly.
  { key: "publishing",          label: "Publishing",         defaultVisible: true, defaultWidth: 150, sortable: false },
];

const STATIC_REGISTRY_BY_KEY = new Map(COLUMN_REGISTRY.map((c) => [c.key, c]));

/* ------------------------------------------------------------------ */
/* Common field list - tenant-admin master config drives the registry  */
/* ------------------------------------------------------------------ */

interface CommonFieldEntry {
  key: string;                 // "builtin:<k>" or "field:<slug>"
  kind: "builtin" | "field";
  label: string;
  list: { columnKey: string; defaultWidth: number; sortable: boolean } | null;
  apv: boolean;
  field_type?: string;
  options?: Record<string, string>;
  slug?: string;
}

export interface CommonFieldConfig {
  is_default: boolean;
  fields: CommonFieldEntry[];
}

/**
 * Fetch the tenant's common field list and build the effective column
 * registry for the Documents list. Falls back to the static COLUMN_REGISTRY
 * while loading or on error, so the list never renders without columns.
 */
export function useCommonFieldRegistry(): {
  registry: readonly ColumnDef[];
  customFields: CommonFieldEntry[];
} {
  const productsOn = useProductsEnabled();
  const q = useQuery({
    queryKey: ["common-field-config"],
    queryFn: () => apiFetch<CommonFieldConfig>("/api/me/common-field-config"),
    staleTime: 60_000,
  });
  return useMemo(() => {
    const fields = q.data?.fields;
    // The Product column (migration 155) exists only while the tenant's product master is on (platform admin).
    const without = (reg: readonly ColumnDef[]) => (productsOn ? reg : reg.filter((c) => c.key !== "product_name"));
    if (!fields || fields.length === 0) {
      return { registry: without(COLUMN_REGISTRY), customFields: [] };
    }
    const registry: ColumnDef[] = [];
    const customFields: CommonFieldEntry[] = [];
    for (const f of fields) {
      if (!f.list) continue;
      // Legacy: ignore updated_at list column if an old backend/config still sends it.
      if (f.list.columnKey === "updated_at") continue;
      registry.push({
        key: f.list.columnKey,
        label: f.list.columnKey === "created_at" ? "Created Date" : f.label,
        defaultVisible: true,
        defaultWidth: f.list.defaultWidth,
        sortable: STATIC_REGISTRY_BY_KEY.get(f.list.columnKey)?.sortable ?? f.list.sortable,
      });
      if (f.kind === "field") customFields.push(f);
    }
    return {
      registry: without(registry.length > 0 ? registry : COLUMN_REGISTRY),
      customFields,
    };
  }, [q.data, productsOn]);
}

function byKey(registry: readonly ColumnDef[]): Map<string, ColumnDef> {
  return registry === COLUMN_REGISTRY
    ? STATIC_REGISTRY_BY_KEY
    : new Map(registry.map((c) => [c.key, c]));
}

export function columnDef(key: string, registry: readonly ColumnDef[] = COLUMN_REGISTRY): ColumnDef | undefined {
  return byKey(registry).get(key);
}

export interface ViewSort { key: string; dir: "asc" | "desc" }
export interface ViewConfig {
  columns: string[];
  widths: Record<string, number>;
  sort: ViewSort | null;
}

export function defaultViewConfig(registry: readonly ColumnDef[] = COLUMN_REGISTRY): ViewConfig {
  return {
    columns: registry.filter((c) => c.defaultVisible).map((c) => c.key),
    widths: {},
    sort: { key: "created_at", dir: "desc" },
  };
}

/** Drop unknown column keys (registry may evolve after a view was saved). */
export function sanitizeConfig(cfg: ViewConfig, registry: readonly ColumnDef[] = COLUMN_REGISTRY): ViewConfig {
  const map = byKey(registry);
  // Drop legacy "updated_at" if a saved view still references it after that
  // column was removed from the product.
  const columns = cfg.columns.filter((k) => k !== "updated_at" && map.has(k));
  const widths: Record<string, number> = {};
  for (const [k, v] of Object.entries(cfg.widths ?? {})) {
    if (k === "updated_at") continue;
    if (map.has(k) && Number.isFinite(v)) widths[k] = Math.max(MIN_COL_WIDTH, Math.round(v));
  }
  const sort = cfg.sort && cfg.sort.key !== "updated_at" && map.get(cfg.sort.key)?.sortable
    ? cfg.sort
    : defaultViewConfig(registry).sort;
  return { columns: columns.length > 0 ? columns : defaultViewConfig(registry).columns, widths, sort };
}

export function configsEqual(a: ViewConfig, b: ViewConfig, registry: readonly ColumnDef[] = COLUMN_REGISTRY): boolean {
  return JSON.stringify(sanitizeConfig(a, registry)) === JSON.stringify(sanitizeConfig(b, registry));
}

/* ------------------------------------------------------------------ */
/* Saved views - server state                                          */
/* ------------------------------------------------------------------ */

export interface SavedView {
  id: number;
  name: string;
  config: ViewConfig;
  is_default: boolean;
  created_at: string;
}

const VIEWS_KEY = ["document-views"];

export function useDocumentViews() {
  const qc = useQueryClient();
  const viewsQ = useQuery({
    queryKey: VIEWS_KEY,
    queryFn: () => apiFetch<SavedView[]>("/api/me/document-views"),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: VIEWS_KEY });

  const create = useMutation({
    mutationFn: (p: { name: string; config: ViewConfig }) =>
      apiPost<SavedView>("/api/me/document-views", p),
    onSuccess: (created) => {
      qc.setQueryData<SavedView[]>(VIEWS_KEY, (prev) => [...(prev ?? []), created]);
      void invalidate();
    },
  });
  const update = useMutation({
    mutationFn: (p: { id: number; name?: string; config?: ViewConfig }) =>
      apiPut<SavedView>(`/api/me/document-views/${p.id}`, { name: p.name, config: p.config }),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiDelete(`/api/me/document-views/${id}`),
    onSuccess: invalidate,
  });
  const setDefault = useMutation({
    mutationFn: (p: { id: number; is_default: boolean }) =>
      apiPut<SavedView>(`/api/me/document-views/${p.id}/default`, { is_default: p.is_default }),
    onSuccess: (saved) => {
      qc.setQueryData<SavedView[]>(VIEWS_KEY, (prev) =>
        (prev ?? []).map((v) =>
          v.id === saved.id ? saved : { ...v, is_default: saved.is_default ? false : v.is_default },
        ),
      );
      void invalidate();
    },
  });

  return { viewsQ, views: viewsQ.data ?? [], create, update, remove, setDefault };
}

/* ------------------------------------------------------------------ */
/* Column chooser popover (show/hide + drag reorder)                   */
/* ------------------------------------------------------------------ */

export function ColumnChooser({
  config, onChange, registry = COLUMN_REGISTRY,
}: {
  config: ViewConfig;
  onChange: (next: ViewConfig) => void;
  registry?: readonly ColumnDef[];
}) {
  const visible = config.columns;
  const hidden = registry.filter((c) => !visible.includes(c.key));
  // Add a "Select all" checkbox that is checked if all columns are visible, unchecked if none are visible.
  const selectedCount = registry.filter((c) => visible.includes(c.key)).length;
  const allSelected = selectedCount === registry.length;
  const bulkChecked = allSelected ? true : "indeterminate";
  // Add a "Select all" checkbox that is checked if all columns are visible, unchecked if none are visible.
  const dragKey = useRef<string | null>(null);

  function toggle(key: string, on: boolean) {
    if (on) {
      onChange({ ...config, columns: [...visible, key] });
    } else {
      if (visible.length <= 1) return; // never allow zero columns
      onChange({ ...config, columns: visible.filter((k) => k !== key) });
    }
  }

  function reorder(from: string, to: string) {
    if (from === to) return;
    const next = visible.filter((k) => k !== from);
    const idx = next.indexOf(to);
    if (idx === -1) return;
    next.splice(idx, 0, from);
    onChange({ ...config, columns: next });
  }
  // Add a "Select all" checkbox that is checked if all columns are visible, unchecked if none are visible.
  function toggleAll(on: boolean) {
    if (on) {
      const existing = visible.filter((key) => registry.some((c) => c.key === key));
      const missing = registry.map((c) => c.key).filter((key) => !existing.includes(key));
      onChange({ ...config, columns: [...existing, ...missing] });
      return;
    }

    const fallback = visible.find((key) => registry.some((c) => c.key === key)) ?? registry[0]?.key;
    if (!fallback) return;
    onChange({ ...config, columns: [fallback] });
  }
  // Add a "Select all" checkbox that is checked if all columns are visible, unchecked if none are visible.
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5" data-testid="button-columns">
          <Columns3 className="h-3.5 w-3.5" /> Columns
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0">
        <div className="px-3 py-2 border-b">
          <div className="text-sm font-medium">Columns</div>
          <div className="text-xs text-muted-foreground">Check to show; drag to reorder.</div>
        </div>
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Checkbox
            id="col-select-all"
            checked={bulkChecked}
            onCheckedChange={(v) => toggleAll(v === true)}
            aria-label={allSelected ? "Unselect all columns" : "Select all columns"}
            data-testid="checkbox-columns-all"
          />
          <label htmlFor="col-select-all" className="text-sm flex-1 cursor-pointer select-none">
            Select all columns
          </label>
        </div>
        <div className="max-h-80 overflow-y-auto p-2 space-y-0.5">
          {visible.map((key) => {
            const def = columnDef(key, registry);
            if (!def) return null;
            return (
              <div
                key={key}
                draggable
                onDragStart={() => { dragKey.current = key; }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragKey.current) reorder(dragKey.current, key);
                  dragKey.current = null;
                }}
                className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-muted/60 cursor-grab active:cursor-grabbing"
                data-testid={`column-row-${key}`}
              >
                <GripVertical className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <Checkbox
                  id={`col-${key}`}
                  checked
                  onCheckedChange={(v) => toggle(key, v === true)}
                />
                <label htmlFor={`col-${key}`} className="text-sm flex-1 cursor-pointer select-none">
                  {def.label}
                </label>
              </div>
            );
          })}
          {hidden.length > 0 && (
            <>
              <div className="text-[11px] uppercase tracking-wide text-muted-foreground px-1.5 pt-2 pb-0.5">
                Hidden
              </div>
              {hidden.map((def) => (
                <div key={def.key} className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-muted/60">
                  <span className="w-3.5" />
                  <Checkbox
                    id={`col-${def.key}`}
                    checked={false}
                    onCheckedChange={(v) => toggle(def.key, v === true)}
                  />
                  <label htmlFor={`col-${def.key}`} className="text-sm flex-1 cursor-pointer select-none text-muted-foreground">
                    {def.label}
                  </label>
                </div>
              ))}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ------------------------------------------------------------------ */
/* Header drag-resize                                                  */
/* ------------------------------------------------------------------ */

export function useColumnResize(
  config: ViewConfig,
  onChange: (next: ViewConfig) => void,
  registry: readonly ColumnDef[] = COLUMN_REGISTRY,
) {
  const stateRef = useRef<{ key: string; startX: number; startW: number } | null>(null);
  const configRef = useRef(config);
  configRef.current = config;

  const onMouseDown = useCallback((key: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const def = columnDef(key, registry);
    const startW = configRef.current.widths[key] ?? def?.defaultWidth ?? 120;
    stateRef.current = { key, startX: e.clientX, startW };

    const onMove = (ev: MouseEvent) => {
      const s = stateRef.current;
      if (!s) return;
      const w = Math.max(MIN_COL_WIDTH, Math.round(s.startW + (ev.clientX - s.startX)));
      onChange({ ...configRef.current, widths: { ...configRef.current.widths, [s.key]: w } });
    };
    const onUp = () => {
      stateRef.current = null;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onChange, registry]);

  return onMouseDown;
}

export function ResizeHandle({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      onMouseDown={onMouseDown}
      onClick={(e) => e.stopPropagation()}
      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize select-none hover:bg-primary/30 active:bg-primary/50"
    />
  );
}

/* ------------------------------------------------------------------ */
/* Views dropdown + manage dialog                                      */
/* ------------------------------------------------------------------ */

export function ViewsMenu({
  views, activeViewId, dirty, config,
  onSelect, onResetDefault,
}: {
  views: SavedView[];
  activeViewId: number | null;
  dirty: boolean;
  config: ViewConfig;
  onSelect: (v: SavedView | null) => void;
  onResetDefault: () => void;
}) {
  const { create, update, remove, setDefault } = useDocumentViews();
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [renameId, setRenameId] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const active = views.find((v) => v.id === activeViewId) ?? null;

  async function saveAs() {
    const name = newName.trim();
    if (!name) return;
    setError(null);
    try {
      const created = await create.mutateAsync({ name, config });
      setSaveAsOpen(false);
      setNewName("");
      onSelect(created);
    } catch (e) {
      setError((e as Error).message === "name_taken" ? "A view with that name already exists." : "Could not save the view.");
    }
  }

  async function saveCurrent() {
    if (activeViewId === null) { setSaveAsOpen(true); return; }
    await update.mutateAsync({ id: activeViewId, config });
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="gap-1.5" data-testid="button-views">
            {active ? active.name : "Default view"}
            {dirty && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title="Unsaved changes" data-testid="dot-unsaved" />}
            <ChevronDown className="h-3.5 w-3.5 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel>Views</DropdownMenuLabel>
          <DropdownMenuItem onClick={() => onSelect(null)} className="gap-2">
            {activeViewId === null ? <Check className="h-3.5 w-3.5" /> : <span className="w-3.5" />}
            Default view
          </DropdownMenuItem>
          {views.map((v) => (
            <DropdownMenuItem key={v.id} onClick={() => onSelect(v)} className="gap-2">
              {v.id === activeViewId ? <Check className="h-3.5 w-3.5" /> : <span className="w-3.5" />}
              <span className="flex-1 truncate">{v.name}</span>
              {v.is_default && <Star className="h-3 w-3 text-amber-500 fill-amber-400" aria-label="Default" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!dirty || activeViewId === null} onClick={() => void saveCurrent()} className="gap-2">
            <Save className="h-3.5 w-3.5" /> Save
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => { setNewName(""); setError(null); setSaveAsOpen(true); }} className="gap-2">
            <Plus className="h-3.5 w-3.5" /> Save as new view…
          </DropdownMenuItem>
          <DropdownMenuItem disabled={views.length === 0} onClick={() => setManageOpen(true)} className="gap-2">
            <Pencil className="h-3.5 w-3.5" /> Manage views…
          </DropdownMenuItem>
          {dirty && (
            <DropdownMenuItem onClick={onResetDefault} className="gap-2 text-muted-foreground">
              Discard changes
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Save as new view */}
      <Dialog open={saveAsOpen} onOpenChange={setSaveAsOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Save as new view</DialogTitle>
            <DialogDescription>Saves the current columns, order, widths and sort as a personal view.</DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            placeholder="View name"
            value={newName}
            maxLength={60}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void saveAs(); }}
            data-testid="input-view-name"
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSaveAsOpen(false)}>Cancel</Button>
            <Button onClick={() => void saveAs()} disabled={!newName.trim() || create.isPending} data-testid="button-save-view">
              Save view
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manage views */}
      <Dialog open={manageOpen} onOpenChange={(o) => { setManageOpen(o); if (!o) setRenameId(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Manage views</DialogTitle>
            <DialogDescription>Rename, delete, or choose the view that loads by default.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1 max-h-72 overflow-y-auto">
            {views.map((v) => (
              <div key={v.id} className="flex items-center gap-2 rounded border px-2 py-1.5" data-testid={`manage-view-${v.id}`}>
                {renameId === v.id ? (
                  <Input
                    autoFocus
                    className="h-7 text-sm"
                    value={renameValue}
                    maxLength={60}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && renameValue.trim()) {
                        void update.mutateAsync({ id: v.id, name: renameValue.trim() }).then(() => setRenameId(null));
                      }
                      if (e.key === "Escape") setRenameId(null);
                    }}
                  />
                ) : (
                  <span className="flex-1 text-sm truncate">{v.name}</span>
                )}
                <button
                  type="button"
                  title={v.is_default ? "Unset default" : "Set as default"}
                  disabled={setDefault.isPending}
                  onClick={() => void setDefault.mutateAsync({ id: v.id, is_default: !v.is_default })}
                  className="p-1 rounded hover:bg-muted disabled:opacity-50"
                  data-testid={`star-view-${v.id}`}
                >
                  <Star className={cn("h-3.5 w-3.5", v.is_default ? "text-amber-500 fill-amber-400" : "text-muted-foreground")} />
                </button>
                <button
                  type="button"
                  title="Rename"
                  onClick={() => { setRenameId(v.id); setRenameValue(v.name); }}
                  className="p-1 rounded hover:bg-muted"
                >
                  <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                </button>
                <button
                  type="button"
                  title="Delete"
                  onClick={() => {
                    void remove.mutateAsync(v.id).then(() => {
                      if (v.id === activeViewId) onSelect(null);
                    });
                  }}
                  className="p-1 rounded hover:bg-muted"
                >
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                </button>
              </div>
            ))}
            {views.length === 0 && <p className="text-sm text-muted-foreground">No saved views yet.</p>}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Active-view state hook                                              */
/* ------------------------------------------------------------------ */

export function useActiveView(registry: readonly ColumnDef[] = COLUMN_REGISTRY) {
  const { viewsQ, views } = useDocumentViews();
  const [activeViewId, setActiveViewId] = useState<number | null>(null);
  const [config, setConfig] = useState<ViewConfig>(() => defaultViewConfig(registry));
  const appliedDefault = useRef(false);

  // Load the user's default view once on first data.
  useEffect(() => {
    if (appliedDefault.current || !viewsQ.isSuccess) return;
    appliedDefault.current = true;
    const def = views.find((v) => v.is_default);
    if (def) {
      setActiveViewId(def.id);
      setConfig(sanitizeConfig(def.config, registry));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewsQ.isSuccess, views]);

  // When no explicit view is active and the registry arrives/changes (common
  // field config fetch resolving), re-derive the default column set.
  const registryRef = useRef(registry);
  useEffect(() => {
    if (registryRef.current === registry) return;
    registryRef.current = registry;
    setConfig((prev) => {
      const wasDefault = activeViewId === null;
      return wasDefault ? defaultViewConfig(registry) : sanitizeConfig(prev, registry);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registry]);

  const activeView = useMemo(
    () => views.find((v) => v.id === activeViewId) ?? null,
    [views, activeViewId],
  );

  const baseline = activeView ? sanitizeConfig(activeView.config, registry) : defaultViewConfig(registry);
  const dirty = !configsEqual(config, baseline, registry);

  function selectView(v: SavedView | null) {
    setActiveViewId(v?.id ?? null);
    setConfig(v ? sanitizeConfig(v.config, registry) : defaultViewConfig(registry));
  }

  function resetToBaseline() {
    setConfig(baseline);
  }

  return { views, activeViewId, activeView, config, setConfig, dirty, selectView, resetToBaseline };
}
