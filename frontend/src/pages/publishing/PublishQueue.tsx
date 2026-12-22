import { useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Send, Clock, FileText, Mail, Globe2 } from "lucide-react";
import { PublishDialog } from "@/components/publishing/PublishDialog";
import { useAuth } from "@/context/AuthContext";
import { menuItemShown } from "@/lib/tenantMenu";
import { cn } from "@/lib/utils";
import DistributionPage, { resolveCrmTab, useCrmPublishingAccess } from "@/pages/distribution/index";

import { PUBLISH_CONTENT_PATH, crmPublishLink } from "@/lib/publishContentLinks";

interface PendingRow {
  document_id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  content_type: string | null;
  approved_at: string | null;
  approval_code: string | null;
  expires_at: string | null;
  days_since_approval: number | null;
  /** An Approved Email's review document: published to the CRM from CRM Publishing only. */
  is_crm_email?: boolean;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

/**
 * The publish-content workspace: approved material that has not reached anyone.
 *
 * Opens the SAME publish dialog the document page uses rather than a reduced
 * one, so the ten-check gate, the per-channel verdicts and the warning
 * acknowledgements are identical wherever publishing is started from. A
 * "quick publish" that skipped any of that would be a second, weaker path to
 * the same real-world act.
 */
export default function PublishContentPage() {
  const { tenant } = useAuth();
  const { canAccessClm, canAccessEmail } = useCrmPublishingAccess();
  const canQueue = menuItemShown(PUBLISH_CONTENT_PATH, tenant?.enabled_menu_items);
  const [searchParams, setSearchParams] = useSearchParams();
  const raw = searchParams.get("tab");
  const crmTabs = [canAccessClm && "clm", canAccessEmail && "email"].filter(Boolean) as Array<"clm" | "email">;
  const tab: "queue" | "clm" | "email" =
    crmTabs.length > 0 && (raw === "clm" || raw === "email" || raw === "crm" || !canQueue)
      ? resolveCrmTab(raw, canAccessClm, canAccessEmail)
      : "queue";
  // Switching tabs starts the new one clean (each tab keeps its own filters and selection in the URL).
  const go = (next: "queue" | "clm" | "email") => setSearchParams(next === "queue" ? {} : { tab: next }, { replace: true });

  if (!canQueue && crmTabs.length === 0) {
    return <div className="p-8 text-sm text-muted-foreground">Publish Content is not available to you.</div>;
  }
  const subtitle = tab === "queue"
    ? "Approved material with nothing live and nothing scheduled: Head Office mass email, website, portal, print and social. Rep-sent Approved Emails and CLM go out on the CRM tabs."
    : "Approved material for Salesforce: CLM content for the iPad and Approved Emails, pushed to the CRM.";
  const tabs: Array<{ id: "queue" | "clm" | "email"; label: string; icon: ReactNode }> = [
    ...(canQueue ? [{ id: "queue" as const, label: "Ready to publish", icon: <Globe2 className="h-4 w-4" /> }] : []),
    ...(canAccessClm ? [{ id: "clm" as const, label: "CRM · CLM", icon: <FileText className="h-4 w-4" /> }] : []),
    ...(canAccessEmail ? [{ id: "email" as const, label: "CRM · Approved Email", icon: <Mail className="h-4 w-4" /> }] : []),
  ];

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-3 sm:p-5 lg:p-6" data-testid="publish-content-page">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2" data-testid="text-page-title">
          <Clock className="h-5 w-5" /> Publish Content
        </h1>
        <p className="text-sm text-muted-foreground mt-1">{subtitle}</p>
      </div>
      {tabs.length > 1 && (
        <div role="tablist" aria-label="Publish Content" className="flex items-center gap-1 border-b" data-testid="publish-content-tabs">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => tab !== t.id && go(t.id)}
              data-testid={`tab-publish-${t.id}`}
              className={cn(
                "-mb-px inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors",
                tab === t.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.icon}<span>{t.label}</span>
            </button>
          ))}
        </div>
      )}
      {tab === "queue" ? <ReadyToPublishTab canSendToCrm={canAccessClm} /> : <DistributionPage embedded />}
    </div>
  );
}

/**
 * Ready to publish: approved material that has not reached anyone, released to the CMS's own channels.
 * (The CRM tabs are the Salesforce push; an email or CLM row here hands over to them.)
 */
function ReadyToPublishTab({ canSendToCrm }: Readonly<{ canSendToCrm: boolean }>) {
  const [filter, setFilter] = useState("");
  const [publishing, setPublishing] = useState<PendingRow | null>(null);

  const q = useQuery({
    queryKey: ["analytics", "publishing", "pending"],
    queryFn: () => apiFetch<{ documents: PendingRow[] }>("/api/analytics/publishing/pending?limit=200"),
  });

  const needle = filter.trim().toLowerCase();
  const rows = (q.data?.documents ?? []).filter((r) =>
    needle.length === 0
    || r.document_number.toLowerCase().includes(needle)
    || r.title.toLowerCase().includes(needle)
    || (r.brand_name ?? "").toLowerCase().includes(needle));

  return (
    <div className="space-y-6">

      <Input
        placeholder="Filter by number, title or brand…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        className="max-w-sm"
      />

      <Card>
        {q.isLoading && <div className="p-4 text-sm text-muted-foreground">Loading…</div>}
        {q.isError && (
          <div className="p-4 text-sm text-destructive">
            Could not load the queue: {(q.error as Error).message}
          </div>
        )}
        {!q.isLoading && rows.length === 0 && (
          <div className="p-6 text-sm text-muted-foreground text-center">
            {needle
              ? "Nothing matches that filter."
              : "Nothing waiting — every approved document is in market or scheduled."}
          </div>
        )}
        {rows.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Document</TableHead>
                <TableHead className="hidden md:table-cell">Brand</TableHead>
                <TableHead className="hidden lg:table-cell">Type</TableHead>
                <TableHead className="hidden md:table-cell">Approval</TableHead>
                <TableHead>Waiting</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.document_id} data-testid={`pending-${r.document_id}`}>
                  <TableCell>
                    <Link
                      to={`/app/documents/${r.document_id}`}
                      className="font-medium hover:underline"
                    >
                      {r.document_number}
                    </Link>
                    <div className="text-xs text-muted-foreground truncate max-w-xs">{r.title}</div>
                  </TableCell>
                  <TableCell className="hidden md:table-cell text-sm">{r.brand_name ?? "—"}</TableCell>
                  <TableCell className="hidden lg:table-cell text-sm">{r.content_type ?? "—"}</TableCell>
                  <TableCell className="hidden md:table-cell">
                    <div className="text-xs font-mono">{r.approval_code ?? "—"}</div>
                    <div className="text-xs text-muted-foreground">
                      expires {fmtDate(r.expires_at)}
                    </div>
                  </TableCell>
                  <TableCell>
                    {r.days_since_approval != null && (
                      <Badge
                        variant="outline"
                        className={r.days_since_approval > 30
                          ? "text-[10px] border-amber-500 text-amber-700"
                          : "text-[10px]"}
                      >
                        {r.days_since_approval}d
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      {/* An Approved Email has one way out: the CRM publish checklist in CRM Publishing -> Email. The
                          generic publisher is hidden for it, as on its document page. */}
                      {r.is_crm_email ? (
                        <Button size="sm" asChild data-testid={`publish-to-crm-${r.document_id}`}>
                          <Link to={crmPublishLink("email", { documentId: r.document_id, publish: 1 })}>
                            <Send className="h-3.5 w-3.5 mr-1.5" /> Publish to CRM
                          </Link>
                        </Button>
                      ) : (<>
                      {/* The Salesforce push for this document, from the same row (CRM Publishing -> CLM). */}
                      {canSendToCrm && (
                        <Button size="sm" variant="outline" asChild data-testid={`send-to-crm-${r.document_id}`}>
                          <Link to={crmPublishLink("clm", { documentId: r.document_id })}>Send to CRM</Link>
                        </Button>
                      )}
                      <Button size="sm" onClick={() => setPublishing(r)}>
                        <Send className="h-3.5 w-3.5 mr-1.5" /> Publish
                      </Button>
                      </>)}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {publishing && (
        <PublishDialog
          open
          onOpenChange={(o) => { if (!o) setPublishing(null); }}
          documentId={publishing.document_id}
          documentNumber={publishing.document_number}
        />
      )}
    </div>
  );
}
