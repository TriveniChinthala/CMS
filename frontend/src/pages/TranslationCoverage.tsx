import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Map, CheckCircle2, RotateCw, Clock, PauseCircle, XCircle } from "lucide-react";

interface CoverageCell {
  country_code: string; status: "approved" | "in_review" | "in_translation" | "pending" | "gap";
  document_id: number | null; translation_id: number | null;
}
interface CoverageRow {
  brand_id: number; brand_name: string; molecule_name: string | null;
  document_type_id: number | null; content_type_label: string | null;
  countries: CoverageCell[];
}
interface CoverageResponse {
  matrix: CoverageRow[];
  summary: {
    total_cells: number; approved: number; in_review: number; in_translation: number; pending: number; gap: number;
    coverage_pct: number; by_country: { code: string; coverage_pct: number }[];
  };
}

const CELL_STYLE: Record<string, string> = {
  approved: "bg-emerald-500 text-white",
  in_review: "bg-amber-500 text-white",
  in_translation: "bg-blue-500 text-white",
  pending: "bg-muted text-muted-foreground",
  gap: "bg-background text-muted-foreground border-dashed",
};
const CELL_ICON: Record<string, string> = { approved: "✓", in_review: "↻", in_translation: "⏳", pending: "⏸", gap: "" };

export default function TranslationCoveragePage() {
  const navigate = useNavigate();
  const [countryFilter, setCountryFilter] = useState<string[]>([]);

  const q = useQuery({
    queryKey: ["translation-coverage", countryFilter],
    queryFn: () => apiFetch<CoverageResponse>(
      `/api/analytics/translation-coverage${countryFilter.length ? `?${countryFilter.map((c) => `country_codes=${c}`).join("&")}` : ""}`,
    ),
  });

  const countries = q.data?.matrix[0]?.countries.map((c) => c.country_code) ?? [];

  return (
    <div className="p-8 space-y-6">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2"><Map className="h-5 w-5" /> Translation Coverage</h1>
        <p className="text-sm text-muted-foreground mt-1">Which products have approved, in-progress, or missing content in each market.</p>
      </div>

      {q.data && (
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          <SummaryCard icon={<Map className="h-4 w-4" />} label="Coverage" value={`${q.data.summary.coverage_pct}%`} />
          <SummaryCard icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />} label="Approved" value={q.data.summary.approved} />
          <SummaryCard icon={<RotateCw className="h-4 w-4 text-amber-600" />} label="In Review" value={q.data.summary.in_review} />
          <SummaryCard icon={<Clock className="h-4 w-4 text-blue-600" />} label="Translating" value={q.data.summary.in_translation} />
          <SummaryCard icon={<PauseCircle className="h-4 w-4 text-muted-foreground" />} label="Pending" value={q.data.summary.pending} />
          <SummaryCard icon={<XCircle className="h-4 w-4 text-muted-foreground" />} label="Gaps" value={q.data.summary.gap} />
        </div>
      )}

      <Card className="p-0 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="text-left px-3 py-2 font-medium sticky left-0 bg-muted/50">Product / Content Type</th>
              {countries.map((c) => <th key={c} className="text-center px-3 py-2 font-medium min-w-[70px]">{c}</th>)}
            </tr>
          </thead>
          <tbody>
            {q.data?.matrix.map((row) => (
              <tr key={`${row.brand_id}-${row.document_type_id}`} className="border-t">
                <td className="px-3 py-2 sticky left-0 bg-background">
                  <div className="font-medium">{row.brand_name}</div>
                  <div className="text-xs text-muted-foreground">{row.content_type_label ?? "—"}{row.molecule_name ? ` · ${row.molecule_name}` : ""}</div>
                </td>
                {row.countries.map((cell) => (
                  <td key={cell.country_code} className="px-1.5 py-1.5 text-center">
                    <button
                      className={`w-9 h-9 rounded flex items-center justify-center text-xs border ${CELL_STYLE[cell.status]} ${cell.document_id ? "cursor-pointer" : "cursor-default"}`}
                      title={cell.document_id ? `Open document (${cell.status.replace("_", " ")})` : cell.status === "gap" ? "No content — open a source document in this row to add a translation" : cell.status.replace("_", " ")}
                      onClick={() => { if (cell.document_id) navigate(`/app/documents/${cell.document_id}`); }}
                    >
                      {CELL_ICON[cell.status]}
                    </button>
                  </td>
                ))}
              </tr>
            ))}
            {q.data && q.data.matrix.length === 0 && (
              <tr><td colSpan={countries.length + 1} className="px-3 py-8 text-center text-muted-foreground">No brand-categorized documents yet.</td></tr>
            )}
          </tbody>
        </table>
      </Card>

      {q.data && q.data.summary.by_country.length > 0 && (
        <Card className="p-4 space-y-2">
          <p className="text-sm font-medium">Coverage by country</p>
          {q.data.summary.by_country.map((c) => (
            <div key={c.code} className="flex items-center gap-2">
              <span className="text-xs w-10 shrink-0">{c.code}</span>
              <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
                <div className="h-full bg-primary" style={{ width: `${c.coverage_pct}%` }} />
              </div>
              <span className="text-xs w-10 text-right shrink-0">{c.coverage_pct}%</span>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

function SummaryCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: string | number }) {
  return (
    <Card className="p-3 flex items-center gap-2">
      {icon}
      <div>
        <div className="text-lg font-semibold leading-none">{value}</div>
        <div className="text-xs text-muted-foreground">{label}</div>
      </div>
    </Card>
  );
}
