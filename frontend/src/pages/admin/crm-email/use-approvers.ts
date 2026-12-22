import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

export interface CrmApprover {
  id: number;
  name: string | null;
  email: string;
}

export const approverLabel = (a: Pick<CrmApprover, "name" | "email">) => (a.name ? `${a.name} (${a.email})` : a.email);

/**
 * The users a tenant admin can assign a submission to: roles that hold the CRM Email Approver
 * permission, plus tenant admins. `excludeSelf` leaves out the caller while they are the submitter.
 */
export function useCrmApprovers(enabled: boolean, excludeSelf = false) {
  return useQuery({
    queryKey: ["/api/admin/crm-email-templates/approvers", excludeSelf],
    queryFn: () => apiFetch<{ rows: CrmApprover[] }>(`/api/admin/crm-email-templates/approvers${excludeSelf ? "?excludeSelf=1" : ""}`),
    enabled,
    staleTime: 30_000,
  });
}
