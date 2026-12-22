import { Navigate } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import { LogsBrowser, AUDIT_COLUMNS } from "@/components/logs/LogsBrowser";

export default function TenantAuditLogPage() {
  const { tenantLogs, user } = useAuth();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");
  if (!tenantLogs?.audit.enabled) return <Navigate to="/app/tasks" replace />;
  if (!tenantLogs.audit.can_view && !isTenantAdmin) return <Navigate to="/app/tasks" replace />;
  return (
    <LogsBrowser
      kind="audit"
      title="Audit Log"
      description="Only this tenant’s users and actions, including workflow (forward, send back, withdraw) with old stage → new stage."
      listUrl="/api/admin/audit-log"
      exportUrl="/api/admin/audit-log/export"
      canExport={tenantLogs.audit.can_export}
      columns={AUDIT_COLUMNS.filter((c) => tenantLogs.audit.fields.includes(c.key) || c.key === "occurred_at" || c.key === "change_summary" || c.key === "reason")}
    />
  );
}
