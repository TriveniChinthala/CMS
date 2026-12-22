import { Link, useParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { Card } from "@/components/ui/card";
import { ExportJobStatus } from "@/components/documents/DocumentBulkToolbar";

/**
 * Landing page for an export's completion notification: live status and the
 * download button for one documents export job (owner / export admin only,
 * enforced by GET /api/documents/bulk/export/:id/status).
 */
export default function ExportStatusPage() {
  const { id } = useParams<{ id: string }>();
  const jobId = Number(id);
  return (
    <div className="p-8 max-w-xl">
      <Link to="/app/bulk-jobs" className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mb-2">
        <ArrowLeft className="h-3.5 w-3.5" /> Bulk job history
      </Link>
      <h1 className="text-2xl font-semibold mb-4">Document export #{jobId}</h1>
      <Card className="p-5">
        {Number.isInteger(jobId) && jobId > 0 ? <ExportJobStatus jobId={jobId} /> : <p className="text-sm">Invalid export id.</p>}
      </Card>
    </div>
  );
}
