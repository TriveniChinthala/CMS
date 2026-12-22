import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArchiveRestore, ExternalLink, FolderPlus, LayoutGrid, Library, List, Loader2, MoreHorizontal, Pencil, Search, Trash2,
} from "lucide-react";
import { apiDelete, apiFetch, apiPatch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PaginationBar } from "@/components/PaginationBar";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { NewBinderDialog } from "@/components/binders/NewBinderDialog";
import { SectionNameDialog } from "@/components/binders/BinderDialogs";
import { LifecycleBadge, VisibilityBadge } from "@/components/binders/BinderBadges";
import type { BinderListItem, BinderListResponse } from "@/components/binders/binderApi";

type View = "table" | "cards";
const VIEW_KEY = "binders.listView";
const PAGE_SIZE = 20;

interface BrandRow { id: number; name: string }

function fmt(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

/**
 * Binder list page (/app/binders): every top-level binder the caller can see,
 * with search (binder and section names), filters, sort, a table/card toggle
 * (remembered in localStorage, like the binder page's outline/compact switch)
 * and paging (20). Counts and thumbnails come from the server already
 * filtered by the caller's own read access.
 */
export default function BindersPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user } = useAuth();
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");

  const [view, setView] = useState<View>(() => {
    try { return window.localStorage.getItem(VIEW_KEY) === "cards" ? "cards" : "table"; } catch { return "table"; }
  });
  useEffect(() => { try { window.localStorage.setItem(VIEW_KEY, view); } catch { /* ignore */ } }, [view]);

  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  const [status, setStatus] = useState("all");
  const [brand, setBrand] = useState("");
  const [creator, setCreator] = useState("");
  const [hasDocs, setHasDocs] = useState("all");
  const [sort, setSort] = useState("name_asc");
  // Archived binders (migration 113) are left out unless asked for.
  const [showArchived, setShowArchived] = useState(false);
  const [page, setPage] = useState(1);
  useEffect(() => { setPage(1); }, [q, status, brand, creator, hasDocs, sort, showArchived]);

  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<BinderListItem | null>(null);
  const [deleting, setDeleting] = useState<BinderListItem | null>(null);
  const [busy, setBusy] = useState(false);

  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (status !== "all") params.set("status", status);
  if (brand) params.set("brand_id", brand);
  if (creator) params.set("created_by", creator);
  if (hasDocs !== "all") params.set("has_documents", hasDocs);
  if (showArchived) params.set("include_archived", "1");
  params.set("sort", sort);
  params.set("page", String(page));
  params.set("page_size", String(PAGE_SIZE));
  const qs = params.toString();

  const listQ = useQuery({
    queryKey: ["document-binders", "list", qs],
    queryFn: () => apiFetch<BinderListResponse>(`/api/document-binders/list?${qs}`),
    placeholderData: (prev) => prev,
  });
  const brandsQ = useQuery({
    queryKey: ["ref", "brands"],
    queryFn: () => apiFetch<BrandRow[]>("/api/admin/reference/brands"),
  });

  const rows = listQ.data?.binders ?? [];
  const total = listQ.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  function refresh() { void qc.invalidateQueries({ queryKey: ["document-binders"] }); }

  async function run(fn: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(true);
    try {
      await fn();
      toast({ title: done });
      refresh();
      return true;
    } catch (e) {
      toast({ title: "Binder action failed", description: (e as Error).message, variant: "destructive" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Delete is only offered when the binder looks empty and is unlocked; the
  // server's own refusal rules (hidden members, locked versions, compliance
  // package, planned slots) still decide, and a refusal is shown as-is.
  const canDelete = (b: BinderListItem) =>
    !isViewOnly && b.can_manage === true && b.locked_at === null && b.lifecycle_status !== "archived" && b.section_count === 0 && (b.document_count ?? 0) === 0;
  // An archived binder is read-only until restored.
  // can_manage comes from the server (owner, tenant admin or binders.manage).
  const canEdit = (b: BinderListItem) => !isViewOnly && b.can_manage === true && b.locked_at === null && b.lifecycle_status !== "archived";

  const select = (id: string, label: string, value: string, set: (v: string) => void, options: Array<[string, string]>) => (
    <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {label}
      <select
        id={id}
        className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
        value={value}
        onChange={(e) => set(e.target.value)}
        data-testid={id}
      >
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );

  function thumb(b: BinderListItem, size: string) {
    return (
      <div className={cn("rounded-md border bg-muted/40 flex items-center justify-center overflow-hidden shrink-0", size)}>
        {b.thumbnail?.asset_id && b.thumbnail.mime_type?.startsWith("image/")
          ? <img src={`/api/assets/${b.thumbnail.asset_id}/file`} alt="" className="h-full w-full object-cover" />
          : <Library className="h-1/2 w-1/2 text-muted-foreground" />}
      </div>
    );
  }

  function actions(b: BinderListItem) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Actions for ${b.name}`} data-testid={`binder-actions-${b.id}`}>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onSelect={() => navigate(`/app/binders/${b.id}`)}>
            <ExternalLink className="mr-2 h-3.5 w-3.5" /> Open
          </DropdownMenuItem>
          {canEdit(b) && (
            <DropdownMenuItem onSelect={() => setRenaming(b)} data-testid={`binder-edit-${b.id}`}>
              <Pencil className="mr-2 h-3.5 w-3.5" /> Edit name
            </DropdownMenuItem>
          )}
          {b.lifecycle_status === "archived" && !isViewOnly && b.can_manage === true && (
            <DropdownMenuItem onSelect={() => void run(() => apiPatch(`/api/document-binders/${b.id}/restore`, {}), "Binder restored")} data-testid={`binder-restore-${b.id}`}>
              <ArchiveRestore className="mr-2 h-3.5 w-3.5" /> Restore
            </DropdownMenuItem>
          )}
          {canDelete(b) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => setDeleting(b)} data-testid={`binder-delete-${b.id}`}>
                <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold flex items-center gap-2"><Library className="h-6 w-6" /> Binders</h1>
        <div className="flex-1" />
        {!isViewOnly && (
          <Button onClick={() => setCreating(true)} data-testid="button-new-binder">
            <FolderPlus className="h-4 w-4 mr-1" /> New Binder
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="relative w-72">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-8 h-9"
            placeholder="Search binders and sections…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search binders"
            data-testid="input-binder-list-search"
          />
        </div>
        {select("filter-binder-status", "Lock status", status, setStatus, [["all", "All"], ["unlocked", "Unlocked"], ["locked", "Locked"]])}
        {select("filter-binder-brand", "Brand", brand, setBrand, [["", "All brands"], ...(brandsQ.data ?? []).map((b): [string, string] => [String(b.id), b.name])])}
        {select("filter-binder-creator", "Created by", creator, setCreator, [["", "Anyone"], ...(listQ.data?.creators ?? []).map((c): [string, string] => [String(c.id), c.name])])}
        {select("filter-binder-has-docs", "Documents", hasDocs, setHasDocs, [["all", "All"], ["with", "With documents"], ["empty", "Empty"]])}
        {select("sort-binders", "Sort", sort, setSort, [["name_asc", "Name A–Z"], ["name_desc", "Name Z–A"], ["last_modified", "Last modified"], ["created", "Created date"]])}
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground h-9">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} data-testid="toggle-binder-show-archived" />
          Show archived
        </label>
        <div className="flex-1" />
        {listQ.isFetching && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground mb-2.5" />}
        <div className="inline-flex rounded-md border bg-card p-0.5" role="group" aria-label="View">
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")} className={cn("inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded", view === "table" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")} data-testid="button-binder-view-table">
            <List className="h-3.5 w-3.5" /> Table
          </button>
          <button type="button" aria-pressed={view === "cards"} onClick={() => setView("cards")} className={cn("inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded", view === "cards" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")} data-testid="button-binder-view-cards">
            <LayoutGrid className="h-3.5 w-3.5" /> Cards
          </button>
        </div>
      </div>

      {listQ.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading binders…</p>
      ) : listQ.isError ? (
        <p className="text-sm text-destructive">Binders could not be loaded: {(listQ.error as Error).message}</p>
      ) : rows.length === 0 ? (
        <p className="rounded-md border bg-card p-6 text-sm text-muted-foreground" data-testid="binder-list-empty">
          {q || status !== "all" || brand || creator || hasDocs !== "all"
            ? "No binders match these filters."
            : "No binders yet. Create one to start filing documents."}
        </p>
      ) : view === "table" ? (
        <div className="rounded-md border bg-card overflow-x-auto" data-testid="binder-list-table">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="text-left p-2">Name</th>
                <th className="text-left p-2">Brand</th>
                <th className="text-right p-2">Sections</th>
                <th className="text-right p-2">Documents</th>
                <th className="text-left p-2">Status</th>
                <th className="text-left p-2">Last modified</th>
                <th className="w-10" />
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id} className="border-t hover:bg-muted/30" data-testid={`binder-row-${b.id}`}>
                  <td className="p-2">
                    <Link to={`/app/binders/${b.id}`} className="flex items-center gap-2 hover:underline font-medium">
                      {thumb(b, "h-8 w-8")}
                      <span className="truncate max-w-[340px]">{b.name}</span>
                    </Link>
                    {b.created_by_name && <div className="text-[11px] text-muted-foreground pl-10">by {b.created_by_name}</div>}
                  </td>
                  <td className="p-2">
                    {b.brand_name
                      ? <span className="px-1.5 py-0.5 rounded border bg-muted/50 text-xs">{b.brand_name}</span>
                      : <span className="text-xs text-muted-foreground">—</span>}
                  </td>
                  <td className="p-2 text-right tabular-nums">{b.section_count}</td>
                  <td className="p-2 text-right tabular-nums" data-testid={`binder-doc-count-${b.id}`}>{b.document_count ?? "—"}</td>
                  <td className="p-2"><div className="flex flex-wrap gap-1"><LifecycleBadge status={b.lifecycle_status} /><VisibilityBadge scope={b.visibility_scope} /></div></td>
                  <td className="p-2 text-xs text-muted-foreground whitespace-nowrap">{fmt(b.last_modified_at)}</td>
                  <td className="p-2">{actions(b)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-testid="binder-list-cards">
          {rows.map((b) => (
            <div key={b.id} className="rounded-md border bg-card p-3 flex gap-3 hover:bg-muted/30" data-testid={`binder-card-${b.id}`}>
              <Link to={`/app/binders/${b.id}`}>{thumb(b, "h-16 w-16")}</Link>
              <div className="min-w-0 flex-1 space-y-1">
                <Link to={`/app/binders/${b.id}`} className="block font-medium truncate hover:underline">{b.name}</Link>
                <div className="text-xs text-muted-foreground">
                  {b.document_count ?? "—"} document{b.document_count === 1 ? "" : "s"} · {b.section_count} section{b.section_count === 1 ? "" : "s"}
                </div>
                <div className="flex flex-wrap gap-1">
                  <LifecycleBadge status={b.lifecycle_status} />
                  <VisibilityBadge scope={b.visibility_scope} />
                  {b.brand_name && <span className="px-1.5 py-0.5 rounded border bg-muted/50 text-[10px]">{b.brand_name}</span>}
                </div>
              </div>
              <div>{actions(b)}</div>
            </div>
          ))}
        </div>
      )}

      <PaginationBar
        page={page}
        totalPages={totalPages}
        pageSize={PAGE_SIZE}
        totalItems={total}
        onPage={setPage}
        onPageSize={() => undefined}
        pageSizeOptions={[PAGE_SIZE]}
        noun="binder"
        testIdPrefix="binders"
      />

      <NewBinderDialog
        open={creating}
        parentId={null}
        parentName={null}
        onOpenChange={setCreating}
        onCreated={(b) => { setCreating(false); refresh(); navigate(`/app/binders/${b.id}`); }}
        onError={(e) => toast({ title: "Binder action failed", description: e.message, variant: "destructive" })}
      />
      <SectionNameDialog
        open={renaming !== null}
        title="Rename binder"
        initialName={renaming?.name ?? ""}
        askNumber={false}
        submitLabel="Save"
        busy={busy}
        onCancel={() => setRenaming(null)}
        onSubmit={(v) => {
          if (!renaming) return;
          void run(() => apiPatch(`/api/document-binders/${renaming.id}`, { name: v.name }), "Binder renamed").then((ok) => { if (ok) setRenaming(null); });
        }}
      />
      {deleting && (
        <SectionNameDialog
          open
          title={`Delete "${deleting.name}"?`}
          description="Only an empty, unlocked binder can be deleted; the server refuses otherwise. Deleting a binder never deletes a document. Type the name to confirm."
          askNumber={false}
          submitLabel="Delete"
          busy={busy}
          onCancel={() => setDeleting(null)}
          onSubmit={(v) => {
            if (v.name !== deleting.name) { toast({ title: "The name does not match", variant: "destructive" }); return; }
            void run(() => apiDelete(`/api/document-binders/${deleting.id}`), "Binder deleted").then((ok) => { if (ok) setDeleting(null); });
          }}
        />
      )}
    </div>
  );
}
