import { Navigate } from "react-router-dom";
import { useCrmEmailAccess, useCrmFunctions } from "@/lib/crm-email-feature";

/**
 * A page of a CRM function the platform admin has switched off is not there:
 * anyone who follows an old link or bookmark lands back on the documents list.
 * `authorOnly` pages (the template editor) are not for a CRM Email Approver, who only reviews:
 * they land back on the CRM Publishing Email Distribution tab.
 */
export function RequireCrmFunction({
  fn,
  authorOnly = false,
  children,
}: {
  fn: "distribution" | "email_template" | "any";
  authorOnly?: boolean;
  children: React.ReactNode;
}) {
  const functions = useCrmFunctions();
  const { isReviewer } = useCrmEmailAccess();
  const allowed = fn === "any" ? (functions.distribution || functions.email_template) : functions[fn];
  if (!allowed) return <Navigate to="/app/documents" replace />;
  if (authorOnly && isReviewer) return <Navigate to="/app/publishing/queue?tab=email" replace />;
  return <>{children}</>;
}
