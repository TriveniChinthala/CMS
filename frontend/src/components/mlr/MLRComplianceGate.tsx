import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, CheckCircle2 } from "lucide-react";

interface MlrSummary {
  total_applicable: number;
  checked: number;
  failed: number;
  not_checked: number;
}

// CMS-289 MLR compliance gate, summary side. The gate itself is enforced by
// the server on transition (stages.requires_mlr_checklist_complete) and shown
// by the transition precheck; this card only tells the reviewer where the
// checklist stands.
export default function MLRComplianceGate({ documentId }: { documentId: number }) {
  const summaryQ = useQuery({
    queryKey: ["mlr-summary", documentId],
    queryFn: () => apiFetch<MlrSummary>(`/api/documents/${documentId}/mlr-summary`),
  });

  if (summaryQ.isLoading || !summaryQ.data) return null;
  const s = summaryQ.data;

  if (s.not_checked === 0 && s.failed === 0) {
    return (
      <Card className="p-3 flex items-center gap-2 text-sm border-green-500/40 bg-green-50 dark:bg-green-950/20">
        <CheckCircle2 className="h-4 w-4 text-green-600" />
        MLR Checklist: {s.checked} of {s.total_applicable} applicable items checked. No failures.
      </Card>
    );
  }

  return (
    <Card className="p-3 space-y-2 text-sm border-amber-500/50 bg-amber-50 dark:bg-amber-950/20">
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 text-amber-600" />
        <span>MLR Checklist: {s.checked} of {s.total_applicable} items checked.</span>
        {s.failed > 0 && <Badge variant="destructive">{s.failed} failed</Badge>}
        {s.not_checked > 0 && <Badge variant="secondary">{s.not_checked} unchecked</Badge>}
      </div>
      {s.not_checked > 0 && (
        <p className="text-xs text-muted-foreground">
          Stages with the MLR checklist gate on will not let this document move forward until every item for that
          stage is checked.
        </p>
      )}
    </Card>
  );
}
