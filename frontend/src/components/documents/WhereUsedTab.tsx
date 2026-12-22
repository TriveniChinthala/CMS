import { useState, useMemo } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Search, Download, FileText, Tag, Pill, BookOpen, ExternalLink } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface WhereUsedDocRow {
  id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  current_stage_name: string | null;
  match_type?: string;
}

interface WhereUsedClaimRow {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
}

interface WhereUsedResult {
  summary: { referencing: number; claims: number; metadata: number; therapyArea: number };
  referencingDocuments: WhereUsedDocRow[];
  linkedClaims: WhereUsedClaimRow[];
  metadataCrossRefs: WhereUsedDocRow[];
  therapyAreaCrossRefs: WhereUsedDocRow[];
}

const CLAIM_STATUS_CLASS: Record<string, string> = {
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  draft: "bg-slate-50 text-slate-700 border-slate-200",
  withdrawn: "bg-red-50 text-red-700 border-red-200",
  pending: "bg-amber-50 text-amber-700 border-amber-200",
};

const MATCH_TYPE_CLASS: Record<string, string> = {
  SKU: "bg-indigo-50 text-indigo-700 border-indigo-200",
  Brand: "bg-sky-50 text-sky-700 border-sky-200",
  Molecule: "bg-violet-50 text-violet-700 border-violet-200",
};

function DocLink({ doc }: { doc: WhereUsedDocRow }) {
  return (
    <Link
      to={`/app/documents/${doc.id}`}
      className="flex items-start gap-2 px-3 py-2.5 rounded-md border hover:border-primary hover:bg-muted/50 transition-colors group"
      onClick={(e) => e.stopPropagation()}
    >
      <FileText className="h-4 w-4 mt-0.5 text-muted-foreground flex-shrink-0 group-hover:text-primary" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono text-xs text-muted-foreground">{doc.document_number}</span>
          {doc.match_type && (
            <span className={cn("text-[10px] px-1.5 py-0.5 rounded border font-medium", MATCH_TYPE_CLASS[doc.match_type] ?? "bg-muted text-foreground border-border")}>
              {doc.match_type}
            </span>
          )}
          {doc.current_stage_name && (
            <span className="text-[10px] px-1.5 py-0.5 rounded border bg-muted text-muted-foreground">
              {doc.current_stage_name}
            </span>
          )}
        </div>
        <div className="text-sm font-medium mt-0.5 truncate">{doc.title}</div>
        {doc.brand_name && (
          <div className="text-xs text-muted-foreground mt-0.5">{doc.brand_name}</div>
        )}
      </div>
      <ExternalLink className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/50 group-hover:text-primary mt-0.5" />
    </Link>
  );
}

function ClaimRow({ claim }: { claim: WhereUsedClaimRow }) {
  const statusClass = CLAIM_STATUS_CLASS[claim.approval_status] ?? "bg-muted text-foreground border-border";
  return (
    <Link
      to={`/app/admin/claims/${claim.id}`}
      className="flex items-start gap-2 px-3 py-2.5 rounded-md border bg-card hover:border-primary hover:bg-muted/50 transition-colors group"
      onClick={(e) => e.stopPropagation()}
    >
      <BookOpen className="h-4 w-4 mt-0.5 text-muted-foreground flex-shrink-0 group-hover:text-primary" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono text-xs text-muted-foreground">CLAIM-{claim.id}</span>
          <span className="text-[10px] px-1.5 py-0.5 rounded border bg-slate-50 text-slate-600 border-slate-200">
            {claim.claim_type}
          </span>
          <span className={cn("text-[10px] px-1.5 py-0.5 rounded border font-medium capitalize", statusClass)}>
            {claim.approval_status}
          </span>
        </div>
        <div className="text-sm mt-0.5 line-clamp-2">{claim.claim_text}</div>
      </div>
      <ExternalLink className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/50 group-hover:text-primary mt-0.5" />
    </Link>
  );
}

function SectionHeader({ icon, title, count }: { icon: React.ReactNode; title: string; count: number }) {
  return (
    <div className="flex items-center gap-2 mb-2">
      <span className="text-muted-foreground">{icon}</span>
      <h3 className="font-medium text-sm">{title}</h3>
      <span className="ml-auto text-xs text-muted-foreground font-mono px-1.5 py-0.5 rounded bg-muted border">{count}</span>
    </div>
  );
}

function useFilter<T>(items: T[], filterFn: (item: T, q: string) => boolean) {
  const [q, setQ] = useState("");
  const filtered = useMemo(() => {
    if (!q.trim()) return items;
    return items.filter((i) => filterFn(i, q.toLowerCase()));
  }, [items, q, filterFn]);
  return { q, setQ, filtered };
}

export function WhereUsedTab({ documentId, documentNumber }: { documentId: number; documentNumber: string }) {
  const q = useQuery({
    queryKey: ["document", documentId, "where-used"],
    queryFn: () => apiFetch<WhereUsedResult>(`/api/documents/${documentId}/where-used`),
    staleTime: 14 * 60 * 1000,
  });

  const refSearch = useFilter(q.data?.referencingDocuments ?? [], (d, s) =>
    d.document_number.toLowerCase().includes(s) || d.title.toLowerCase().includes(s),
  );
  const claimSearch = useFilter(q.data?.linkedClaims ?? [], (c, s) =>
    c.claim_text.toLowerCase().includes(s) || c.claim_type.toLowerCase().includes(s),
  );
  const metaSearch = useFilter(q.data?.metadataCrossRefs ?? [], (d, s) =>
    d.document_number.toLowerCase().includes(s) || d.title.toLowerCase().includes(s) || (d.match_type ?? "").toLowerCase().includes(s),
  );
  const taSearch = useFilter(q.data?.therapyAreaCrossRefs ?? [], (d, s) =>
    d.document_number.toLowerCase().includes(s) || d.title.toLowerCase().includes(s),
  );

  const handleExport = () => {
    const url = `/api/documents/${documentId}/where-used?format=csv`;
    const a = document.createElement("a");
    a.href = url;
    a.download = `where-used-${documentNumber}.csv`;
    a.click();
  };

  if (q.isLoading) {
    return (
      <div className="space-y-4 animate-pulse">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="rounded-md border p-4 space-y-2">
            <div className="h-4 bg-muted rounded w-1/3" />
            <div className="h-8 bg-muted rounded" />
          </div>
        ))}
      </div>
    );
  }

  if (q.isError) {
    return (
      <div className="py-8 text-center text-sm text-destructive">
        Failed to load cross-reference data.
      </div>
    );
  }

  const data = q.data!;
  const { summary } = data;
  const total = summary.referencing + summary.claims + summary.metadata + summary.therapyArea;

  return (
    <div className="space-y-6">
      {/* Summary line + Export */}
      <div className="flex items-center justify-between gap-4 rounded-md border bg-muted/30 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          Referenced in{" "}
          <strong className="text-foreground">{summary.referencing}</strong>{" "}
          {summary.referencing === 1 ? "document" : "documents"}, linked to{" "}
          <strong className="text-foreground">{summary.claims}</strong>{" "}
          {summary.claims === 1 ? "claim" : "claims"}, shares metadata with{" "}
          <strong className="text-foreground">{summary.metadata + summary.therapyArea}</strong>{" "}
          other {(summary.metadata + summary.therapyArea) === 1 ? "document" : "documents"}
          {total === 0 ? " - no cross-references found yet." : "."}
        </p>
        <Button variant="outline" size="sm" onClick={handleExport} className="gap-1.5 flex-shrink-0">
          <Download className="h-3.5 w-3.5" />
          Export CSV
        </Button>
      </div>

      {/* Section 1: Documents Referencing This One */}
      <div className="rounded-md border p-4 space-y-3">
        <SectionHeader
          icon={<FileText className="h-4 w-4" />}
          title="Documents Referencing This One"
          count={summary.referencing}
        />
        {summary.referencing > 0 && (
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filter…"
              className="pl-8 h-8 text-sm"
              value={refSearch.q}
              onChange={(e) => refSearch.setQ(e.target.value)}
            />
          </div>
        )}
        {refSearch.filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2 text-center">
            {summary.referencing === 0
              ? "No documents reference this one yet."
              : "No results match your filter."}
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {refSearch.filtered.map((d) => <DocLink key={d.id} doc={d} />)}
          </div>
        )}
      </div>

      {/* Section 2: Claims Linked */}
      <div className="rounded-md border p-4 space-y-3">
        <SectionHeader
          icon={<BookOpen className="h-4 w-4" />}
          title="Claims Linked"
          count={summary.claims}
        />
        {summary.claims > 0 && (
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filter by claim text or type…"
              className="pl-8 h-8 text-sm"
              value={claimSearch.q}
              onChange={(e) => claimSearch.setQ(e.target.value)}
            />
          </div>
        )}
        {claimSearch.filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2 text-center">
            {summary.claims === 0
              ? "No claims are linked to this document."
              : "No results match your filter."}
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {claimSearch.filtered.map((c) => <ClaimRow key={c.id} claim={c} />)}
          </div>
        )}
      </div>

      {/* Section 3: SKU / Brand / Molecule Cross-References */}
      <div className="rounded-md border p-4 space-y-3">
        <SectionHeader
          icon={<Tag className="h-4 w-4" />}
          title="SKU / Brand / Molecule Cross-References"
          count={summary.metadata}
        />
        {summary.metadata > 0 && (
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filter by #, title, or match type…"
              className="pl-8 h-8 text-sm"
              value={metaSearch.q}
              onChange={(e) => metaSearch.setQ(e.target.value)}
            />
          </div>
        )}
        {metaSearch.filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2 text-center">
            {summary.metadata === 0
              ? "No SKU, Brand, or Molecule matches found."
              : "No results match your filter."}
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {metaSearch.filtered.map((d) => <DocLink key={d.id} doc={d} />)}
          </div>
        )}
      </div>

      {/* Section 4: Therapy Area Cross-References */}
      <div className="rounded-md border p-4 space-y-3">
        <SectionHeader
          icon={<Pill className="h-4 w-4" />}
          title="Therapy Area Cross-References"
          count={summary.therapyArea}
        />
        {summary.therapyArea > 0 && (
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              placeholder="Filter by # or title…"
              className="pl-8 h-8 text-sm"
              value={taSearch.q}
              onChange={(e) => taSearch.setQ(e.target.value)}
            />
          </div>
        )}
        {taSearch.filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2 text-center">
            {summary.therapyArea === 0
              ? "No therapy area matches found."
              : "No results match your filter."}
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {taSearch.filtered.map((d) => <DocLink key={d.id} doc={d} />)}
          </div>
        )}
      </div>
    </div>
  );
}
