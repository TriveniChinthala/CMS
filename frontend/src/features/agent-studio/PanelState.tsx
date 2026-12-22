import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
export function PanelState({
  loading,
  error,
  retry,
}: {
  loading?: boolean;
  error?: Error | null;
  retry?: () => void;
}) {
  if (loading)
    return (
      <div aria-label="Loading" className="space-y-3">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  if (error)
    return (
      <div
        role="alert"
        className="rounded border border-destructive p-3 text-sm"
      >
        <p>
          {(error as Error & { status?: number }).status === 403
            ? "You do not have permission to access this information."
            : error.message}
        </p>
        {retry && (
          <Button variant="outline" onClick={retry}>
            Retry
          </Button>
        )}
      </div>
    );
  return null;
}
export function JsonPreview({ value }: { value: unknown }) {
  return (
    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-3 text-xs">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
