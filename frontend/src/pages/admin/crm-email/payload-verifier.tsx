import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, CircleCheck, CircleX, Loader2, ShieldCheck } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";

interface Check {
  key: string;
  label: string;
  status: "ok" | "fail" | "warn";
  message: string;
}

/**
 * Checks the payload that was sent for a published template and everything it points to (file, hash, documents,
 * order, preview links, Salesforce's answer). All green means the CMS side is right: a document missing on the
 * doctor's side is then lost in Salesforce or on the iPad.
 */
export function PayloadVerifier({ lifecycleId }: { lifecycleId: number }) {
  const run = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean; checks: Check[] }>(`/api/admin/crm-email-templates/${lifecycleId}/verify-payload`),
  });
  const result = run.data;

  return (
    <div className="space-y-2" data-testid="payload-verifier">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold flex items-center gap-1.5"><ShieldCheck className="h-4 w-4 text-indigo-600" /> Check what was sent</div>
          <p className="text-[11px] text-muted-foreground">Verifies the request body, the template file and its hash, the documents and their order, each preview link and Salesforce&apos;s answer.</p>
        </div>
        <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={run.isPending} onClick={() => run.mutate()} data-testid="button-verify-payload">
          {run.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : null} Check
        </Button>
      </div>
      {run.isError && <p className="text-xs text-destructive" role="alert">Could not check. {(run.error as Error).message}</p>}
      {result && (
        <div className="space-y-1.5" data-testid="payload-verdict" data-ok={result.ok}>
          <p className={`text-xs font-medium ${result.ok ? "text-emerald-700" : "text-rose-700"}`}>
            {result.ok ? "The CMS side is right. If an attachment is still missing for the doctor, look at Salesforce or the iPad." : "The CMS side has a problem, listed below."}
          </p>
          {result.checks.map((c) => (
            <div
              key={c.key}
              data-status={c.status}
              className={`flex gap-2 rounded-md border p-2 text-xs ${c.status === "fail" ? "border-rose-300 bg-rose-50 dark:bg-rose-950/20" : c.status === "warn" ? "border-amber-300 bg-amber-50 dark:bg-amber-950/20" : "border-border"}`}
            >
              {c.status === "fail" ? <CircleX className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" /> : c.status === "warn" ? <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" /> : <CircleCheck className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />}
              <div className="min-w-0">
                <div className="font-medium">{c.label}</div>
                <div className="text-muted-foreground break-words">{c.message}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
