import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronDown, CircleCheck, CircleX, Link2, Loader2, AlertTriangle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface Diagnosis {
  ok: boolean;
  code: string;
  message: string;
  warnings: string[];
  document?: { title: string; documentNumber: string };
}

/** Paste a link from a doctor's email: the CMS says whether it opens and, if not, why. */
export function LinkChecker({
  defaultOpen = false,
  variant = "collapsible",
}: Readonly<{
  defaultOpen?: boolean;
  variant?: "collapsible" | "panel";
}> = {}) {
  const [open, setOpen] = useState(defaultOpen);
  const [url, setUrl] = useState("");
  const check = useMutation({
    mutationFn: (u: string) =>
      apiFetch<Diagnosis>("/api/admin/crm-email-templates/check-link", { method: "POST", body: JSON.stringify({ url: u.trim() }) }),
  });
  const result = check.data;

  const checkerBody = (
    <div className="space-y-3">
      <form
        className="flex flex-col sm:flex-row gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) check.mutate(url);
        }}
      >
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://cmsbeta.sciagen.ai/v/…"
          aria-label="Link from the email"
          className="font-mono text-xs h-9"
          data-testid="input-check-link"
        />
        <Button type="submit" size="sm" disabled={!url.trim() || check.isPending} data-testid="button-check-link" className="h-9 px-4 shrink-0">
          {check.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1.5" /> : null} Check link
        </Button>
      </form>
      {check.isError && <p className="text-xs text-destructive" role="alert">Could not check the link. {(check.error as Error).message}</p>}
      {result && (
        <div
          className={`rounded-lg border p-3 text-sm flex gap-2.5 ${result.ok ? "border-emerald-300 bg-emerald-50 dark:bg-emerald-950/20" : "border-rose-300 bg-rose-50 dark:bg-rose-950/20"}`}
          role="status"
          data-testid="link-check-result"
          data-code={result.code}
        >
          {result.ok ? <CircleCheck className="h-4 w-4 mt-0.5 shrink-0 text-emerald-600" /> : <CircleX className="h-4 w-4 mt-0.5 shrink-0 text-rose-600" />}
          <div className="min-w-0 space-y-1">
            <p className="break-words text-xs font-medium">{result.message}</p>
            {result.document && <p className="text-xs text-muted-foreground">{result.document.title} · {result.document.documentNumber}</p>}
            {result.warnings.map((w) => (
              <p key={w} className="text-xs text-amber-700 flex gap-1"><AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />{w}</p>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  if (variant === "panel") {
    return (
      <div className="rounded-lg border bg-card p-4 space-y-3" data-testid="link-checker">
        <div className="space-y-0.5">
          <div className="text-sm font-medium flex items-center gap-2">
            <Link2 className="h-4 w-4 text-indigo-600" />
            <span>Check a doctor&apos;s view link</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Paste a link from an Approved Email to diagnose whether it opens for a recipient and surface any expiry or approval warnings.
          </p>
        </div>
        {checkerBody}
      </div>
    );
  }

  return (
    <Card className={open ? "p-3 space-y-3" : "px-3 py-2"} data-testid="link-checker">
      <button
        type="button" onClick={() => setOpen(!open)} aria-expanded={open} data-testid="toggle-link-checker"
        className="w-full text-left flex items-center gap-2"
      >
        <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${open ? "" : "-rotate-90"}`} />
        <span className="min-w-0 flex flex-wrap items-baseline gap-x-3">
          <span className="text-sm font-semibold flex items-center gap-1.5"><Link2 className="h-4 w-4 text-indigo-600" /> Check a link from an email</span>
          <span className="block text-[11px] text-muted-foreground truncate">
            A doctor's link does not open? Paste it here to see why.
          </span>
        </span>
      </button>
      {open && checkerBody}
    </Card>
  );
}
