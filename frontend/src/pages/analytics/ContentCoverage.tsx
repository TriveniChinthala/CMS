import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Grid3x3, CheckCircle2, Clock, XCircle, AlertTriangle, Recycle } from "lucide-react";

/**
 * Innovation Feature 5 — Content Coverage Map.
 *
 * Deliberately built on the same matrix pattern as pages/TranslationCoverage.tsx
 * (sticky first column, one square per market, click-through on a cell) rather
 * than a new visualisation: the two pages answer adjacent questions and users
 * should not have to learn two grids.
 */

type GapType = "covered" | "no_content" | "expired_only" | "draft_only";

interface CoverageCell {
  country_code: string;
  gap_type: GapType;
  document_id: number | null;
  nearest_match: {
    document_id: number; document_number: string; title: string; country_code: string;
  } | null;
}
interface CoverageRow {
  brand_id: number; brand_name: string;
  document_type_id: number; content_type_label: string;
  cells: CoverageCell[];
}
interface GapReport {
  countries: string[];
  matrix: CoverageRow[];
  summary: {
    total_cells: number; covered: number; no_content: number;
    expired_only: number; draft_only: number; coverage_pct: number;
  };
}

interface ReuseReport {
  documents_created: number;
  documents_reused: number;
  reuse_rate_pct: number;
  by_type: Array<{ reuse_type: string; count: number }>;
  suggestions: {
    total: number; accepted: number; dismissed: number;
    outstanding: number; acceptance_rate_pct: number;
  };
}

const CELL_STYLE: Record<GapType, string> = {
  covered: "bg-emerald-500 text-white border-emerald-600",
  draft_only: "bg-amber-500 text-white border-amber-600",
  expired_only: "bg-orange-500 text-white border-orange-600",
  no_content: "bg-background text-muted-foreground border-dashed border-border",
};
const CELL_ICON: Record<GapType, string> = {
  covered: "✓", draft_only: "…", expired_only: "!", no_content: "",
};
const CELL_TITLE: Record<GapType, string> = {
  covered: "Approved content in market",
  draft_only: "Only unapproved drafts in this market",
  expired_only: "Only expired content in this market",
  no_content: "No content at all in this market",
};

export default function ContentCoveragePage() {
  const navigate = useNavigate();
  const [selected, setSelected] = useState<{ row: CoverageRow; cell: CoverageCell } | null>(null);

  const gapsQ = useQuery({
    queryKey: ["analytics", "content-gaps"],
    queryFn: () => apiFetch<GapReport>("/api/analytics/content-gaps"),
  });
  const reuseQ = useQuery({
    queryKey: ["analytics", "content-reuse"],
    queryFn: () => apiFetch<ReuseReport>("/api/analytics/content-reuse"),
  });

  const data = gapsQ.data;
  const countries = data?.countries ?? [];

  return (
    <div className="p-8 space-y-5">
      <div>
        <h1 className="text-2xl font-semibold flex items-center gap-2">
          <Grid3x3 className="h-6 w-6" /> Content Coverage
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Where each brand and format has approved content, and where it does not. Rows come from
          combinations the tenant already works in, not every possible brand × format pair.
        </p>
      </div>

      {gapsQ.isLoading && <Skeleton className="h-48 w-full" />}

      {data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <Stat icon={<Grid3x3 className="h-4 w-4" />} label="Coverage" value={`${data.summary.coverage_pct}%`} />
            <Stat icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />} label="Covered" value={data.summary.covered} />
            <Stat icon={<Clock className="h-4 w-4 text-amber-600" />} label="Draft only" value={data.summary.draft_only} />
            <Stat icon={<AlertTriangle className="h-4 w-4 text-orange-600" />} label="Expired only" value={data.summary.expired_only} />
            <Stat icon={<XCircle className="h-4 w-4 text-muted-foreground" />} label="No content" value={data.summary.no_content} />
          </div>

          {reuseQ.data && (
            <Card className="p-4">
              <h2 className="font-medium text-sm flex items-center gap-2">
                <Recycle className="h-4 w-4" /> Content Reuse
              </h2>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-3">
                <Metric
                  label="Reuse rate"
                  value={`${reuseQ.data.reuse_rate_pct}%`}
                  sub={`${reuseQ.data.documents_reused} of ${reuseQ.data.documents_created} documents created in the last year`}
                />
                <Metric
                  label="Suggestions accepted"
                  value={reuseQ.data.suggestions.accepted}
                  sub={`${reuseQ.data.suggestions.acceptance_rate_pct}% of ${reuseQ.data.suggestions.total} suggestions`}
                />
                <Metric
                  label="Outstanding"
                  value={reuseQ.data.suggestions.outstanding}
                  sub="suggestions nobody has acted on yet"
                />
                <div>
                  <div className="text-xs text-muted-foreground">By type</div>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {reuseQ.data.by_type.length === 0
                      ? <span className="text-xs text-muted-foreground">—</span>
                      : reuseQ.data.by_type.map((t) => (
                        <Badge key={t.reuse_type} variant="secondary" className="text-[10px]">
                          {t.reuse_type.replace(/_/g, " ")} {t.count}
                        </Badge>
                      ))}
                  </div>
                </div>
              </div>
            </Card>
          )}

          <Card className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="text-left px-3 py-2 font-medium sticky left-0 bg-muted/50 min-w-[220px]">
                    Brand / Format
                  </th>
                  {countries.map((c) => (
                    <th key={c} className="text-center px-3 py-2 font-medium min-w-[70px]">{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.matrix.length === 0 ? (
                  <tr>
                    <td colSpan={countries.length + 1} className="text-center text-muted-foreground py-10">
                      No brand / format combinations yet. Create a document with a brand and a
                      document type and the map will populate.
                    </td>
                  </tr>
                ) : data.matrix.map((row) => (
                  <tr key={`${row.brand_id}-${row.document_type_id}`} className="border-t">
                    <td className="px-3 py-2 sticky left-0 bg-background">
                      <div className="font-medium">{row.brand_name}</div>
                      <div className="text-xs text-muted-foreground">{row.content_type_label}</div>
                    </td>
                    {row.cells.map((cell) => (
                      <td key={cell.country_code} className="px-1.5 py-1.5 text-center">
                        <button
                          className={`w-9 h-9 rounded flex items-center justify-center text-xs border ${CELL_STYLE[cell.gap_type]}`}
                          title={`${CELL_TITLE[cell.gap_type]} — ${row.brand_name} / ${row.content_type_label} / ${cell.country_code}`}
                          onClick={() => {
                            if (cell.gap_type === "covered" && cell.document_id) {
                              navigate(`/app/documents/${cell.document_id}`);
                            } else {
                              setSelected({ row, cell });
                            }
                          }}
                        >
                          {CELL_ICON[cell.gap_type]}
                        </button>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
            {(Object.keys(CELL_STYLE) as GapType[]).map((k) => (
              <span key={k} className="inline-flex items-center gap-1.5">
                <span className={`inline-block w-3.5 h-3.5 rounded border ${CELL_STYLE[k]}`} />
                {CELL_TITLE[k]}
              </span>
            ))}
          </div>
        </>
      )}

      {selected && (
        <GapDialog
          row={selected.row}
          cell={selected.cell}
          onClose={() => setSelected(null)}
          onCreate={() => {
            // Prefill the creation wizard from the nearest approved version so
            // the author starts from real approved content, not a blank page.
            const params = new URLSearchParams({
              brand_id: String(selected.row.brand_id),
              document_type_id: String(selected.row.document_type_id),
              country: selected.cell.country_code,
            });
            if (selected.cell.nearest_match) {
              params.set("reuse_from", String(selected.cell.nearest_match.document_id));
            }
            navigate(`/app/documents/new?${params.toString()}`);
          }}
        />
      )}
    </div>
  );
}

function GapDialog({
  row, cell, onClose, onCreate,
}: {
  row: CoverageRow; cell: CoverageCell; onClose: () => void; onCreate: () => void;
}) {
  const navigate = useNavigate();
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{row.brand_name} · {row.content_type_label} · {cell.country_code}</DialogTitle>
          <DialogDescription>{CELL_TITLE[cell.gap_type]}.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {cell.document_id && cell.gap_type !== "covered" && (
            <p className="text-muted-foreground">
              There is an existing{" "}
              {cell.gap_type === "expired_only" ? "expired" : "unapproved"} document in this market.{" "}
              <button className="underline" onClick={() => navigate(`/app/documents/${cell.document_id}`)}>
                Open it
              </button>{" "}
              to see whether it can be revived rather than replaced.
            </p>
          )}
          {cell.nearest_match ? (
            <div className="rounded border p-3">
              <div className="text-xs text-muted-foreground mb-1">Nearest approved version</div>
              <div className="font-mono text-xs">{cell.nearest_match.document_number}</div>
              <div className="font-medium">{cell.nearest_match.title}</div>
              <div className="text-xs text-muted-foreground">
                Approved for {cell.nearest_match.country_code}
              </div>
            </div>
          ) : (
            <p className="text-muted-foreground">
              No approved version of this brand and format exists in any market — this one has to be
              authored from scratch.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          {cell.nearest_match && (
            <Button variant="outline" onClick={() => navigate(`/app/documents/${cell.nearest_match!.document_id}`)}>
              View nearest
            </Button>
          )}
          <Button onClick={onCreate}>
            {cell.nearest_match ? "Create from nearest version" : "Create document"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: React.ReactNode }) {
  return (
    <Card className="p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{icon} {label}</div>
      <div className="text-xl font-semibold mt-1">{value}</div>
    </Card>
  );
}

function Metric({ label, value, sub }: { label: string; value: React.ReactNode; sub: string }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold">{value}</div>
      <div className="text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}
