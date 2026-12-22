import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ViewerSection, type ViewerDocument } from "@/components/documents/MultiDocumentViewer";
import { binderDetailKey, fetchBinderDetail, sectionLabel } from "@/components/binders/binderApi";

interface ViewerPage {
  items: Array<ViewerDocument & { binder_id: number }>;
  total: number;
  page: number;
  per_page: number;
}

/**
 * Binder "View all documents" (Veeva): every readable document of a binder or
 * section — with or without its subsections — in outline order, 25 per page,
 * rendered with the cart's read-only multi-document viewer sections (files via
 * the gated GET /api/assets/:id/file).
 */
export default function BinderViewerPage() {
  const params = useParams();
  const binderId = Number(params.id);
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const page = Math.max(1, Number(sp.get("page")) || 1);
  const includeDescendants = sp.get("include_descendants") !== "false";

  const detail = useQuery({ queryKey: binderDetailKey(binderId), queryFn: () => fetchBinderDetail(binderId) });
  const q = useQuery({
    queryKey: ["document-binders", "viewer", binderId, page, includeDescendants],
    queryFn: () => apiFetch<ViewerPage>(`/api/document-binders/${binderId}/viewer?page=${page}&include_descendants=${includeDescendants}`),
  });
  const data = q.data;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.per_page)) : 1;
  const set = (next: Record<string, string>) => setSp({ page: String(page), include_descendants: String(includeDescendants), ...next });
  const showNumbers = detail.data?.show_section_numbers ?? true;

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <div className="sticky top-0 z-10 bg-background/95 backdrop-blur py-2 mb-4 flex flex-wrap items-center gap-2 border-b">
        <Button variant="ghost" size="sm" onClick={() => navigate(`/app/binders/${binderId}`)} data-testid="button-back-to-binder">
          <ArrowLeft className="h-4 w-4 mr-1" /> Back to binder
        </Button>
        <span className="text-sm font-medium truncate max-w-[40%]">{detail.data ? sectionLabel(detail.data.binder, showNumbers) : ""}</span>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Checkbox checked={includeDescendants} onCheckedChange={(c) => set({ include_descendants: String(!!c), page: "1" })} />
          Include subsections
        </label>
        <span className="text-sm text-muted-foreground flex-1 text-right">
          {data ? `Page ${page} of ${totalPages} · ${data.total} document${data.total === 1 ? "" : "s"}` : ""}
        </span>
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => set({ page: String(page - 1) })}>
          <ChevronLeft className="h-4 w-4" /> Previous
        </Button>
        <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => set({ page: String(page + 1) })}>
          Next <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
      {q.isLoading && <p className="text-muted-foreground">Loading…</p>}
      {q.isError && <p className="text-muted-foreground">This binder does not exist or you cannot open it.</p>}
      {data && data.items.length === 0 && <p className="text-muted-foreground">No documents to show.</p>}
      <div className="space-y-6">
        {(data?.items ?? []).map((it, i) => (
          <ViewerSection
            key={`${it.binder_id}-${it.document_id}`}
            item={it}
            index={(page - 1) * (data?.per_page ?? 25) + i + 1}
            total={data?.total ?? 0}
            idPrefix="binder-viewer-doc"
          />
        ))}
      </div>
    </div>
  );
}
