import { LogsBrowser, ERROR_COLUMNS } from "@/components/logs/LogsBrowser";

export default function PlatformErrorLogPage() {
  return (
    <LogsBrowser
      kind="error"
      title="Error Log"
      description="Failed logins, 4xx/5xx API failures, crashes, and unhandled exceptions across all tenants."
      listUrl="/api/platform/error-log"
      exportUrl="/api/platform/error-log/export"
      canExport
      columns={ERROR_COLUMNS}
    />
  );
}
