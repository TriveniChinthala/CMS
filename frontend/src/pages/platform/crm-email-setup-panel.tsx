import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AlertTriangle, Check, Copy } from "lucide-react";

export interface CrmConnectionInfo {
  baseUrl: string;
  logPath: string;
  logUrl: string;
  pingUrl: string;
  pingCurl: string;
  viewLinksUrl: string;
  viewLinksSampleRequest: Record<string, unknown>;
  authHeader: string;
  requiredScope: string;
  baseUrlReachableFromSalesforce: boolean;
  sampleRequest: Record<string, unknown>;
  sampleCurl: string;
  responses: Array<{ status: number; error: string | null; meaning: string }>;
}

export function CopyField({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1 min-w-0">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="flex items-start gap-2">
        <code
          className={`flex-1 min-w-0 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs break-all whitespace-pre-wrap ${mono ? "font-mono" : ""}`}
        >
          {value}
        </code>
        <Button
          type="button"
          size="icon"
          variant="outline"
          className="shrink-0 h-8 w-8"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </div>
    </div>
  );
}

/** What the Salesforce admin needs: Named Credential values, header, sample request, response codes. */
export function CrmEmailSetupPanel({ info }: { info: CrmConnectionInfo }) {
  return (
    <div className="space-y-4">
      {!info.baseUrlReachableFromSalesforce && (
        <div className="flex gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/20 p-2.5 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>
            <span className="font-mono break-all">{info.baseUrl}</span> cannot be reached from Salesforce (it is local,
            private or not HTTPS). Expose the CMS through a public HTTPS address (a tunnel or the real host) and set{" "}
            <span className="font-mono">PUBLIC_BASE_URL</span> on the server.
          </span>
        </div>
      )}

      <section className="space-y-3">
        <h3 className="text-sm font-semibold">1. Salesforce Named Credential</h3>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <CopyField label="URL (base)" value={info.baseUrl} />
          <CopyField label="Header (External Credential)" value={info.authHeader} />
          <CopyField label="Apex callout path" value={`callout:Sciagen_CMS${info.logPath}`} />
          <CopyField label="Full email-log endpoint" value={info.logUrl} />
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed">
          One URL for the whole deployment; each tenant's key identifies the tenant. Create the key on the{" "}
          <strong>API keys</strong> tab (scope{" "}
          <Badge variant="outline" className="font-mono text-[10px]">
            {info.requiredScope}
          </Badge>
          ); it is shown only once.
        </p>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold">2. Test the connection (nothing is logged)</h3>
        <CopyField label="Ping URL" value={info.pingUrl} />
        <CopyField label="curl" value={info.pingCurl} />
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold">3. Report each email that was sent</h3>
        <p className="text-xs text-muted-foreground leading-relaxed">
          The CMS does not send emails: Salesforce and the iPad send them with their own mail settings. After each
          email, Apex posts one entry (or up to 50 in <span className="font-mono">{"{ entries: [...] }"}</span>) saying
          which template was used and whether it was queued, sent or failed. Re-posting the same{" "}
          <span className="font-mono">requestId</span> updates the entry. The doctor's address is stored masked.
        </p>
        <CopyField label="Body (POST, JSON) — one email" value={JSON.stringify(info.sampleRequest, null, 2)} />
        <CopyField label="curl" value={info.sampleCurl} />
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold">4. Links for attached documents (no storage URLs in emails)</h3>
        <p className="text-xs text-muted-foreground leading-relaxed">
          Before building an email with attached documents, Apex asks the CMS for one view-only link per document and
          puts <em>those</em> in the email. The doctor opens them inside the CMS (no download, no storage address); the
          CMS re-checks on every open that the document is still approved, current and unexpired, and records the
          views next to the email in the Email log. Only documents on the template's allow-list can be linked.
          The link opens the document straight away, with no code or login, so treat it like the email itself:
          it works until it expires (90 days by default; send <span className="font-mono">expiresInDays</span> to
          shorten it) or is recalled. To recall an email, POST its <span className="font-mono">requestId</span> to{" "}
          <span className="font-mono">/api/integrations/crm/view-links/revoke</span>.
        </p>
        <CopyField label="POST URL" value={info.viewLinksUrl} />
        <CopyField label="Body (JSON)" value={JSON.stringify(info.viewLinksSampleRequest, null, 2)} />
      </section>

      <section className="space-y-1">
        <h3 className="text-sm font-semibold">Responses</h3>
        <ul className="space-y-1.5 text-xs">
          {info.responses.map((r) => (
            <li key={r.status} className="flex flex-col sm:flex-row sm:gap-3">
              <span className="font-mono font-semibold sm:w-10 shrink-0">{r.status}</span>
              <span className="min-w-0 break-words">
                {r.error && <span className="font-mono text-muted-foreground">{r.error} — </span>}
                {r.meaning}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
