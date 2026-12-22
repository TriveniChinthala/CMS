import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search, Shield, Beaker, AlertTriangle, FileText, Link2, ChevronRight, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { PaginationBar, PAGE_SIZE_OPTIONS } from "@/components/PaginationBar";
import { ClaimExtractFromSourceDialog } from "@/components/documents/ClaimExtractFromSourceDialog";
import { SortableHead, type SortDir } from "@/components/admin/reference-table";

interface ClaimRow {
  id: number;
  name: string | null;
  claim_text: string;
  claim_type: "efficacy" | "safety" | "patient_population" | "mechanism" | "comparative";
  brand_id: number | null;
  molecule_id: number | null;
  brand_name: string | null;
  molecule_name: string | null;
  approval_status: "draft" | "under_review" | "approved" | "withdrawn" | "expired";
  approved_at: string | null;
  expires_at: string | null;
  pi_link_count: number;
  pairing_count: number;
  document_usage_count: number;
  approved_by_name: string | null;
  version: number;
}

interface ClaimsPage {
  claims: ClaimRow[];
  total: number;
  page: number;
  per_page: number;
}

const STATUS_CLASSES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700 border-slate-200",
  under_review: "bg-blue-100 text-blue-800 border-blue-200",
  approved: "bg-green-100 text-green-800 border-green-200",
  withdrawn: "bg-red-100 text-red-800 border-red-200",
  expired: "bg-amber-100 text-amber-900 border-amber-200",
};

const TYPE_CLASSES: Record<string, string> = {
  efficacy: "bg-indigo-100 text-indigo-800 border-indigo-200",
  safety: "bg-rose-100 text-rose-800 border-rose-200",
  patient_population: "bg-teal-100 text-teal-800 border-teal-200",
  mechanism: "bg-purple-100 text-purple-800 border-purple-200",
  comparative: "bg-slate-100 text-slate-700 border-slate-200",
};

const PAGE_SIZE_KEY = "claims.pageSize";
function loadPageSize(): number {
  if (typeof window === "undefined") return 25;
  const saved = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
  return PAGE_SIZE_OPTIONS.includes(saved) ? saved : 25;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function ClaimsPage() {
  const { user } = useAuth();
  // CMS-132: view-only roles (Stakeholder) can browse but never author.
  const isViewOnly = (user?.roles ?? []).includes("stakeholder");
  // Harvest creates claims, so it needs the same role the API demands.
  const canHarvest = (user?.roles ?? []).some((r) => r === "tenant-admin" || r === "medical-reviewer");
  const [extractOpen, setExtractOpen] = useState(false);
  // Deep-link support: global search navigates here with ?search=<claim text>
  // so the library opens pre-filtered to the selected claim. Kept in sync so
  // picking another claim from global search while already on this page works.
  const [searchParams] = useSearchParams();
  const urlSearch = searchParams.get("search");
  const [search, setSearch] = useState(urlSearch ?? "");
  useEffect(() => {
    if (urlSearch !== null) setSearch(urlSearch);
  }, [urlSearch]);

  // Debounce the search box before it drives a request — sort/filters are
  // now applied server-side (CMS-163), so unlike a client-side filter this
  // one is a real network round-trip per change.
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  // CMS-163: sort lives in the column headers (like Documents), not a
  // separate dropdown. Empty sortKey = no column highlighted, backend falls
  // back to its own default (created_at desc) — see SORTABLE in
  // backend/src/routes/admin/claims.ts for the whitelisted column keys.
  const [sortKey, setSortKey] = useState("");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  function toggleSort(key: string) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  }
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(loadPageSize);
  useEffect(() => {
    try { window.localStorage.setItem(PAGE_SIZE_KEY, String(pageSize)); } catch { /* ignore */ }
  }, [pageSize]);

  // Any filter/search/sort change returns to page 1 — otherwise a narrower
  // filter can leave the user stranded past the last page.
  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, typeFilter, statusFilter, sortKey, sortDir]);

  const hasActiveFilter = debouncedSearch.trim() !== "" || typeFilter !== "all" || statusFilter !== "all";

  const claimsQ = useQuery({
    queryKey: ["admin", "claims", "list", statusFilter, typeFilter, debouncedSearch, sortKey, sortDir, page, pageSize],
    queryFn: () => {
      const params = new URLSearchParams();
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (typeFilter !== "all") params.set("claim_type", typeFilter);
      if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
      if (sortKey) { params.set("sort", sortKey); params.set("dir", sortDir); }
      params.set("page", String(page));
      params.set("per_page", String(pageSize));
      return apiFetch<ClaimsPage>(`/api/admin/claims?${params}`);
    },
  });

  const claims = claimsQ.data?.claims ?? [];
  const totalItems = claimsQ.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-foreground">Claims Library</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Approved factual statements about products - linked to PI sections, paired efficacy and safety.
          </p>
        </div>
        {!isViewOnly && (
          <div className="flex items-center gap-2">
            {canHarvest && (
              <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setExtractOpen(true)}
                data-testid="btn-extract-claims">
                <Sparkles className="h-4 w-4" /> Extract from source document
              </Button>
            )}
            <Link to="/app/admin/claims/new">
              <Button size="sm" className="gap-1.5" data-testid="btn-new-claim">
                <Plus className="h-4 w-4" /> New Claim
              </Button>
            </Link>
          </div>
        )}
      </div>
      {extractOpen && <ClaimExtractFromSourceDialog onClose={() => setExtractOpen(false)} />}

      <div className="flex items-center gap-3 mb-4">
        <div className="relative flex-1 max-w-md">
          <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Search claim text…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8"
            data-testid="input-search-claims"
          />
        </div>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-44" data-testid="select-type-filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Types</SelectItem>
            <SelectItem value="efficacy">Efficacy</SelectItem>
            <SelectItem value="safety">Safety</SelectItem>
            <SelectItem value="patient_population">Indication</SelectItem>
            <SelectItem value="mechanism">Mechanism of Action</SelectItem>
            <SelectItem value="comparative">Other</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-44" data-testid="select-status-filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Statuses</SelectItem>
            <SelectItem value="draft">Draft</SelectItem>
            <SelectItem value="under_review">Under Review</SelectItem>
            <SelectItem value="approved">Approved</SelectItem>
            <SelectItem value="withdrawn">Withdrawn</SelectItem>
            <SelectItem value="expired">Expired</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="rounded-md border border-border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Claim" columnKey="claim_text" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
              <SortableHead label="Type" columnKey="claim_type" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} className="w-32" />
              <SortableHead label="Product" columnKey="brand_name" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} className="w-44" />
              <SortableHead label="Status" columnKey="status" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} className="w-32" />
              <SortableHead label="Usage" columnKey="usage" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} className="w-32" />
              <SortableHead label="Expires" columnKey="expires_at" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} className="w-28" />
              <TableHead className="w-10"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {claimsQ.isLoading ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">Loading…</TableCell></TableRow>
            ) : claims.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground text-sm">
                {hasActiveFilter ? "No claims match your filters." : "No claims yet. Create your first claim to begin building your library."}
              </TableCell></TableRow>
            ) : claims.map((c) => (
              <TableRow key={c.id} data-testid={`claim-row-${c.id}`}>
                <TableCell>
                  <Link to={`/app/admin/claims/${c.id}`} className="block hover:text-primary">
                    {c.name && <div className="text-xs font-medium text-foreground mb-0.5">{c.name}</div>}
                    <div className="line-clamp-2 text-sm">{c.claim_text}</div>
                    <div className="flex items-center gap-3 mt-1 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1"><FileText className="h-3 w-3" />{c.pi_link_count} PI link{c.pi_link_count === 1 ? "" : "s"}</span>
                      {c.pairing_count > 0 && (
                        <span className="inline-flex items-center gap-1"><Link2 className="h-3 w-3" />{c.pairing_count} pairing{c.pairing_count === 1 ? "" : "s"}</span>
                      )}
                      <span>v{c.version}</span>
                    </div>
                  </Link>
                </TableCell>
                <TableCell>
                  <Badge variant="outline" className={TYPE_CLASSES[c.claim_type]}>
                    {c.claim_type === "efficacy" ? <Beaker className="h-3 w-3 mr-1" /> :
                     c.claim_type === "safety" ? <AlertTriangle className="h-3 w-3 mr-1" /> :
                     <Shield className="h-3 w-3 mr-1" />}
                    {c.claim_type}
                  </Badge>
                </TableCell>
                <TableCell>
                  <div className="text-xs">
                    {c.brand_name && <div className="font-medium">{c.brand_name}</div>}
                    {c.molecule_name && <div className="text-muted-foreground">{c.molecule_name}</div>}
                    {!c.brand_name && !c.molecule_name && <span className="text-muted-foreground">{"-"}</span>}
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant="outline" className={STATUS_CLASSES[c.approval_status]}>
                    {c.approval_status.replace("_", " ")}
                  </Badge>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {c.document_usage_count > 0 ? `${c.document_usage_count} doc${c.document_usage_count === 1 ? "" : "s"}` : "-"}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{fmtDate(c.expires_at)}</TableCell>
                <TableCell>
                  <Link to={`/app/admin/claims/${c.id}`}>
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  </Link>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <PaginationBar
          page={page}
          totalPages={totalPages}
          pageSize={pageSize}
          totalItems={totalItems}
          onPage={setPage}
          onPageSize={setPageSize}
          noun="claim"
          testIdPrefix="claims"
        />
      </div>
    </div>
  );
}
