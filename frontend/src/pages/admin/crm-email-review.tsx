import { Navigate, useParams } from "react-router-dom";
import { CrmEmailTab } from "./crm-email-templates";
import { useCrmEmailAccess } from "@/lib/crm-email-feature";

/**
 * The review page of one Approved Email template (route /app/admin/crm-email-templates/review/:id): the template, its
 * preview, CRM details and history on the left; the MLR route, the reviewer's panel (approve / send back), the final
 * approver's actions and the review history on the right. A page, not a popup, so it has the whole screen.
 */
export default function CrmEmailReviewPage() {
  const { id } = useParams();
  const { isReviewer } = useCrmEmailAccess();
  const lifecycleId = Number(id);
  if (!Number.isInteger(lifecycleId) || lifecycleId <= 0) return <Navigate to="/app/publishing/queue?tab=email" replace />;
  return (
    <div className="mx-auto w-full max-w-[1600px] p-4 sm:p-6">
      <CrmEmailTab detailPageId={lifecycleId} reviewerOnly={isReviewer} />
    </div>
  );
}
