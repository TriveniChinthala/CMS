import { useCallback, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { FileText, Mail, Plus, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import {
  useSalesforceConnection,
  isSalesforceConnected,
  isGlobalCrmConnected,
  hasSalesforceStatus,
} from "@/hooks/use-salesforce-connection";
import { useCrmEmailAccess, useCrmFunctions } from "@/lib/crm-email-feature";
import { menuItemShown } from "@/lib/tenantMenu";
import { ClmDistributionTab } from "./ClmDistributionTab";
import { EmailDistributionTab } from "./EmailDistributionTab";

function CrmConnectionFlag({ connected }: Readonly<{ connected: boolean }>) {
  return (
    <div
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-2 rounded-full border px-3 text-xs font-medium",
        connected
          ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300"
          : "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300",
      )}
      title={connected ? "CRM is connected" : "CRM is not connected"}
      data-testid="crm-connection-status"
    >
      <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
        {connected && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />}
        <span className={cn("relative inline-flex h-2 w-2 rounded-full", connected ? "bg-emerald-500" : "bg-amber-500")} />
      </span>
      <span className="opacity-75">CRM</span>
      <span className="font-semibold" data-testid="badge-crm-status">
        {connected ? "Connected" : "Not connected"}
      </span>
    </div>
  );
}

function ChannelTab({
  active, onClick, icon, label, count, testId,
}: Readonly<{ active: boolean; onClick: () => void; icon: React.ReactNode; label: string; count: number | null; testId: string }>) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "-mb-px inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors",
        active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {icon}
      <span>{label}</span>
      {count != null && (
        <span className={cn(
          "rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
          active ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
        )}>
          {count}
        </span>
      )}
    </button>
  );
}

/** Who may use the CRM side of Publish Content: CLM (tenant admins, CRM distribution on) and Email (admins, reviewers). */
export function useCrmPublishingAccess(): { canAccessClm: boolean; canAccessEmail: boolean; isTenantAdmin: boolean; isReviewer: boolean } {
  const { user, userType, tenant } = useAuth();
  const isTenantAdmin = userType === "admin" || (user?.roles ?? []).includes("tenant-admin");
  const crmFunctions = useCrmFunctions();
  const { isReviewer } = useCrmEmailAccess();
  return {
    // The tenant menu setting keeps its old key: "/app/distribution" still switches CRM (CLM) publishing on or off.
    canAccessClm: isTenantAdmin && crmFunctions.distribution && menuItemShown("/app/distribution", tenant?.enabled_menu_items),
    canAccessEmail: crmFunctions.email_template && (isTenantAdmin || isReviewer),
    isTenantAdmin,
    isReviewer,
  };
}

/** The CRM tab a ?tab= value opens: the one asked for when allowed, else CLM, else Email. */
export function resolveCrmTab(raw: string | null, canAccessClm: boolean, canAccessEmail: boolean): "clm" | "email" {
  if (raw === "email" && canAccessEmail) return "email";
  if (raw === "clm" && canAccessClm) return "clm";
  return canAccessClm ? "clm" : "email";
}

/**
 * CRM publishing (CLM Distribution and Email Distribution, the Salesforce push). It lives inside Publish Content
 * (pages/publishing/PublishQueue.tsx) as its CRM tabs: `embedded` drops this page's own title and channel tabs,
 * which Publish Content provides.
 */
export default function DistributionPage({ embedded = false }: Readonly<{ embedded?: boolean }>) {
  const { tenant } = useAuth();
  const { canAccessClm, canAccessEmail, isTenantAdmin, isReviewer } = useCrmPublishingAccess();

  const [searchParams, setSearchParams] = useSearchParams();
  const patchParams = useCallback(
    (changes: Record<string, string[] | string | null>) =>
      setSearchParams(
        (p) => {
          const n = new URLSearchParams(p);
          for (const [key, value] of Object.entries(changes)) {
            n.delete(key);
            for (const v of Array.isArray(value) ? value : value ? [value] : []) {
              n.append(key, v);
            }
          }
          return n;
        },
        { replace: true },
      ),
    [setSearchParams],
  );

  const activeTab = resolveCrmTab(searchParams.get("tab"), canAccessClm, canAccessEmail);

  const switchTab = (next: "clm" | "email") => {
    if (next === activeTab) return;
    if (next === "clm") {
      patchParams({
        tab: "clm",
        status: null,
        brand: null,
        product: null,
        type: null,
        q: null,
        lifecycleId: null,
        draft: null,
      });
    } else {
      patchParams({ tab: "email", documentId: null });
    }
  };

  const crmQ = useSalesforceConnection(isTenantAdmin);
  const salesforceStatusKnown = hasSalesforceStatus(crmQ.data) || crmQ.isError;
  const salesforceConnected = isSalesforceConnected(crmQ.data);
  const globalCrmStatusKnown = isTenantAdmin
    ? salesforceStatusKnown || typeof tenant?.crm_connected === "boolean"
    : typeof tenant?.crm_connected === "boolean";
  let globalCrmConnected = Boolean(tenant?.crm_connected);
  if (isTenantAdmin && crmQ.isError) globalCrmConnected = false;
  else if (isTenantAdmin && hasSalesforceStatus(crmQ.data)) globalCrmConnected = isGlobalCrmConnected(crmQ.data);

  const [clmCount, setClmCount] = useState<number | null>(null);
  const [emailCount, setEmailCount] = useState<number | null>(null);
  const [emailToolsOpen, setEmailToolsOpen] = useState(false);
  const [emailCreateOpen, setEmailCreateOpen] = useState(false);

  if (!canAccessClm && !canAccessEmail) {
    return (
      <div className="mx-auto max-w-3xl p-4 text-sm text-muted-foreground sm:p-6">
        Publishing to the CRM is available to Tenant Admins and CRM Email Publishers only.
      </div>
    );
  }

  let subtitle: string;
  if (activeTab === "clm") {
    subtitle = "Publish approved CLM documents to the CRM. Reps and doctors receive them from the CRM.";
  } else if (isReviewer && !isTenantAdmin) {
    subtitle = "Review, verify and publish approved email templates to the CRM.";
  } else {
    subtitle = "Publish MLR-approved emails to the CRM. Emails are designed under Content Creation → Templates.";
  }

  return (
    <div className={embedded ? "flex min-h-0 flex-1 flex-col gap-3 sm:gap-4" : "flex h-full min-h-0 flex-col gap-3 p-3 sm:gap-4 sm:p-5 lg:p-6"} data-testid="crm-publishing-page">
      <header className={cn("shrink-0 rounded-xl border bg-card shadow-sm", embedded && "pb-3")}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 pt-4 sm:px-5">
          {embedded ? (
            <p className="min-w-0 flex-1 text-sm text-muted-foreground" data-testid="text-crm-subtitle">{subtitle}</p>
          ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
              <Send className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl font-semibold leading-tight tracking-tight text-foreground" data-testid="text-page-title">
                CRM Publishing
              </h1>
              <p className="text-sm text-muted-foreground">{subtitle}</p>
            </div>
          </div>
          )}

          {/* Global CRM signal + contextual actions per tab */}
          <div className="flex flex-wrap items-center gap-2">
            {globalCrmStatusKnown && <CrmConnectionFlag connected={globalCrmConnected} />}
            {activeTab === "clm" && canAccessClm && (
              <Button asChild size="sm" className="h-9 gap-1.5" data-testid="button-create-document">
                <Link to="/app/documents/new">
                  <Plus className="h-4 w-4" /> Create document
                </Link>
              </Button>
            )}
            {activeTab === "email" && canAccessEmail && isTenantAdmin && (
              <Button asChild type="button" variant="outline" size="sm" className="h-9 gap-1.5" data-testid="button-design-email">
                <Link to="/app/templates?tab=email">
                  <Mail className="h-4 w-4" /> Design emails
                </Link>
              </Button>
            )}
          </div>
        </div>

        {/* Channel switcher: CLM Distribution | Email Distribution (Publish Content has its own when embedded) */}
        {!embedded && <div
          role="tablist"
          aria-label="CRM Publishing channels"
          className="mt-3 flex items-center gap-1 border-t px-2 sm:px-3"
          data-testid="crm-publishing-tabs"
        >
          {canAccessClm && canAccessEmail ? (
            <>
              <ChannelTab active={activeTab === "clm"} onClick={() => switchTab("clm")} testId="tab-crm-clm"
                icon={<FileText className="h-4 w-4" />} label="CLM Distribution" count={clmCount} />
              <ChannelTab active={activeTab === "email"} onClick={() => switchTab("email")} testId="tab-crm-email"
                icon={<Mail className="h-4 w-4" />} label="Email Distribution" count={emailCount} />
            </>
          ) : (
            <ChannelTab active onClick={() => undefined} testId={canAccessClm ? "tab-crm-clm" : "tab-crm-email"}
              icon={canAccessClm ? <FileText className="h-4 w-4" /> : <Mail className="h-4 w-4" />}
              label={canAccessClm ? "CLM Distribution" : "Email Distribution"}
              count={canAccessClm ? clmCount : emailCount} />
          )}
        </div>}
      </header>

      {activeTab === "clm" && canAccessClm && (
        <ClmDistributionTab
          isTenantAdmin={isTenantAdmin}
          salesforceConnected={salesforceConnected}
          salesforceStatusKnown={salesforceStatusKnown}
          canAccessEmail={canAccessEmail}
          searchParams={searchParams}
          patchParams={patchParams}
          onCountChange={setClmCount}
        />
      )}

      {activeTab === "email" && canAccessEmail && (
        <EmailDistributionTab
          isTenantAdmin={isTenantAdmin}
          reviewerOnly={isReviewer}
          searchParams={searchParams}
          patchParams={patchParams}
          toolsOpen={emailToolsOpen}
          onToolsOpenChange={setEmailToolsOpen}
          createOpen={emailCreateOpen}
          onCreateOpenChange={setEmailCreateOpen}
          onGoToClm={canAccessClm ? () => switchTab("clm") : undefined}
          onCountChange={setEmailCount}
          stage="publish"
        />
      )}
    </div>
  );
}
