import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Plug, Mail, Cloud, KeyRound } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";

interface IntegrationTenant {
  id: number;
  name: string;
  display_name: string | null;
  slug: string;
  status: string;
  crm: {
    token_name: string;
    enabled: boolean;
    complete: boolean;
    updated_at: string | null;
  };
  anthropic: { enabled: boolean; complete: boolean; has_api_key: boolean; model: string | null; updated_at: string | null; };
}

function StatusBadge({ complete, enabled }: { complete: boolean; enabled: boolean }) {
  if (enabled && complete) {
    return (
      <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700">
        Connected
      </Badge>
    );
  }
  if (complete) {
    return (
      <Badge variant="outline" className="border-amber-200 bg-amber-50 text-amber-700">
        Configured (disabled)
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="border-border text-muted-foreground">
      Not configured
    </Badge>
  );
}

export default function PlatformIntegrationsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tenantId, setTenantId] = useState<number | null>(() => {
    const raw = Number(searchParams.get("tenantId"));
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  });

  const listQ = useQuery({
    queryKey: ["platform", "integrations"],
    queryFn: () => apiFetch<{ tenants: IntegrationTenant[] }>("/api/platform/integrations"),
  });

  const tenants = listQ.data?.tenants ?? [];
  const selected = useMemo(
    () => tenants.find((t) => t.id === tenantId) ?? tenants[0] ?? null,
    [tenants, tenantId],
  );

  useEffect(() => {
    if (!tenantId && tenants[0]) {
      setTenantId(tenants[0].id);
      setSearchParams({ tenantId: String(tenants[0].id) }, { replace: true });
    }
  }, [tenantId, tenants, setSearchParams]);

  const emailQ = useQuery({
    queryKey: ["platform", "tenant", selected?.id, "email-config-summary"],
    enabled: Boolean(selected?.id),
    queryFn: () =>
      apiFetch<{
        email_provider: "none" | "ses" | "smtp" | "microsoft_graph";
        mail_from: string;
        ses_complete: boolean;
        smtp_complete: boolean;
        microsoft_graph_complete: boolean;
      }>(`/api/platform/tenants/${selected!.id}/email-config/summary`),
  });

  const emailLabel =
    emailQ.data?.email_provider === "ses"
      ? "Amazon SES"
      : emailQ.data?.email_provider === "smtp"
        ? "SMTP"
        : emailQ.data?.email_provider === "microsoft_graph"
          ? "Outlook / M365"
          : "File-drop only";
  const emailConfigured =
    emailQ.data?.email_provider === "ses"
      ? emailQ.data.ses_complete
      : emailQ.data?.email_provider === "smtp"
        ? emailQ.data.smtp_complete
        : emailQ.data?.email_provider === "microsoft_graph"
          ? emailQ.data.microsoft_graph_complete
          : false;

  return (
    <div className="max-w-4xl mx-auto px-8 py-8 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Plug className="h-5 w-5 text-primary" /> Integrations
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Per-tenant external connections. CRM OAuth is configured here;
          email settings stay on the existing Email Configuration page.
        </p>
      </div>

      <div className="max-w-sm space-y-1.5">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Tenant</div>
        {listQ.isLoading ? (
          <Skeleton className="h-9 w-full" />
        ) : (
          <Select
            value={selected ? String(selected.id) : ""}
            onValueChange={(v) => {
              const id = Number(v);
              setTenantId(id);
              setSearchParams({ tenantId: String(id) });
            }}
          >
            <SelectTrigger data-testid="select-integrations-tenant">
              <SelectValue placeholder="Select a tenant" />
            </SelectTrigger>
            <SelectContent>
              {tenants.map((t) => (
                <SelectItem key={t.id} value={String(t.id)}>
                  {t.display_name || t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {!selected ? (
        <p className="text-sm text-muted-foreground">No tenants yet.</p>
      ) : (
        <div className="space-y-4">
          <Card className="p-6">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="rounded-md bg-primary/10 p-2 text-primary">
                  <Cloud className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-foreground">CRM</h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    OAuth client-credentials used to send approved documents for distribution.
                  </p>
                  <div className="mt-2">
                    <StatusBadge complete={selected.crm.complete} enabled={selected.crm.enabled} />
                  </div>
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                data-testid="button-configure-salesforce"
                onClick={() => navigate(`/platform-admin/integrations/${selected.id}/salesforce`)}
              >
                Configure <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </Card>

          <Card className="p-6">
            <div className="flex items-start justify-between gap-4"><div className="flex items-start gap-3"><div className="rounded-md bg-primary/10 p-2 text-primary"><KeyRound className="h-4 w-4" /></div><div><h2 className="text-sm font-semibold text-foreground">Anthropic AI</h2><p className="text-xs text-muted-foreground mt-1">Tenant-specific key for AI-assisted content and DAM features.</p><div className="mt-2"><StatusBadge complete={selected.anthropic.complete} enabled={selected.anthropic.enabled} /></div></div></div><Button variant="outline" size="sm" className="gap-1.5" onClick={() => navigate(`/platform-admin/integrations/${selected.id}/anthropic`)}>Configure <ChevronRight className="h-3.5 w-3.5" /></Button></div>
          </Card>
          
          <Card className="p-6">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="rounded-md bg-primary/10 p-2 text-primary">
                  <Mail className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Email</h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    {emailQ.isLoading ? "Loading…" : `${emailLabel}${emailConfigured ? " — complete" : ""}`}
                  </p>
                </div>
              </div>
              <Button asChild variant="outline" size="sm" className="gap-1.5">
                <Link to={`/platform-admin/tenants/${selected.id}/email-configuration`}>
                  Open <ChevronRight className="h-3.5 w-3.5" />
                </Link>
              </Button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
