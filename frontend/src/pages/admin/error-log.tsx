import { Navigate } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import { LogsBrowser, ERROR_COLUMNS } from "@/components/logs/LogsBrowser";

export default function TenantErrorLogPage() {
  const { tenantLogs, user } = useAuth();
  const isTenantAdmin = (user?.roles ?? []).includes("tenant-admin");
  if (!tenantLogs?.error.enabled || (!tenantLogs.error.can_view && !isTenantAdmin)) {
    return <Navigate to="/app/tasks" replace />;
  }
  return (
    <LogsBrowser
      kind="error"
      title="Error Log"
      description="Only this tenant’s failed logins and errors. Stack traces are not included."
      listUrl="/api/admin/error-log"
      columns={ERROR_COLUMNS.filter((c) =>
        tenantLogs.error.fields.includes(c.key)
        || c.key === "occurred_at"
        || c.key === "severity"
        || c.key === "error_code"
        || c.key === "message"
      )}
    />
  );
}
