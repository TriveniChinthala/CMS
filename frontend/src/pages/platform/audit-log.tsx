import { LogsBrowser, AUDIT_COLUMNS } from "@/components/logs/LogsBrowser";

export default function PlatformAuditLogPage() {
  return (
    <LogsBrowser
      kind="audit"
      title="Audit Log"
      description="All tenant and platform actions. Read-only. Viewing and exporting are themselves recorded."
      listUrl="/api/platform/audit-log"
      exportUrl="/api/platform/audit-log/export"
      canExport
      columns={AUDIT_COLUMNS}
    />
  );
}
