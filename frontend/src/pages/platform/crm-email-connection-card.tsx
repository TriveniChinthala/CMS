import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Mail } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useConfirm } from "@/hooks/use-confirm";
import { CrmConnectionStatusBadge } from "@/pages/admin/crm-connection-status";
import { CrmEmailSetupPanel } from "./crm-email-setup-panel";
import { HistoryPanel, KeysPanel, OverviewPanel, type PlatformCrmEmailConnection } from "./crm-email-connection-panels";

/**
 * Super-admin management of one tenant's Salesforce <-> CMS email connection:
 * state, send API keys, connection history and the Salesforce setup details,
 * plus the switch that turns CRM email sending on/off for the tenant.
 * Tenant admins never see this: they only author and manage templates.
 */
export function CrmEmailConnectionCard({ tenantId }: { tenantId: number }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const key = ["platform", "tenant", tenantId, "crm-email-connection"];

  const { data, isLoading, isError } = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<PlatformCrmEmailConnection>(`/api/platform/tenants/${tenantId}/crm-email-connection`),
    refetchInterval: 30_000,
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: key });
    qc.invalidateQueries({ queryKey: ["platform", "tenant", tenantId, "crm-email-events"] });
  };

  const toggle = useMutation({
    mutationFn: (vars: { enabled: boolean; reason?: string }) =>
      apiFetch(`/api/platform/tenants/${tenantId}/crm-email-connection`, { method: "PUT", body: JSON.stringify(vars) }),
    onSuccess: (_d, vars) => {
      refresh();
      toast({ title: vars.enabled ? "CRM email logging enabled" : "CRM email logging disabled" });
    },
    onError: (e: Error) => toast({ title: "Could not update", description: e.message, variant: "destructive" }),
  });

  const activeKeys = data?.sendKeys.filter((k) => !k.revokedAt).length ?? 0;

  return (
    <Card className="p-3 sm:p-6 mt-4" data-testid="crm-email-connection-card">
      {dialog}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold flex flex-wrap items-center gap-2">
            <Mail className="h-4 w-4 shrink-0" />
            CRM email send connection
            {data && <CrmConnectionStatusBadge status={data.status} />}
          </h2>
          <p className="text-xs text-muted-foreground mt-1">
            Super Admin only. Salesforce and the iPad send the approved emails themselves and report each one to this CMS
            (URL + bearer key), so you can see which templates are used. State and history come from those reports.
          </p>
        </div>
        {data && (
          <Button
            size="sm"
            variant={data.enabled ? "destructive" : "default"}
            disabled={toggle.isPending}
            className="shrink-0 w-full sm:w-auto"
            data-testid="button-toggle-crm-email"
            onClick={async () => {
              if (data.enabled) {
                const ok = await confirm({
                  title: "Disable CRM email logging",
                  description:
                    "Salesforce reports for this tenant will be refused immediately (403). Keys are not revoked and it can be switched back on at any time.",
                  confirmLabel: "Disable",
                });
                if (ok) toggle.mutate({ enabled: false, reason: "Disabled by platform administrator" });
              } else {
                toggle.mutate({ enabled: true });
              }
            }}
          >
            {data.enabled ? "Disable logging" : "Enable logging"}
          </Button>
        )}
      </div>

      {isLoading ? (
        <Skeleton className="h-40 w-full mt-4" />
      ) : isError || !data ? (
        <p className="text-xs text-destructive mt-4">Could not load the connection state.</p>
      ) : (
        <Tabs defaultValue="overview" className="mt-4">
          <TabsList className="w-full justify-start overflow-x-auto h-auto flex-wrap sm:flex-nowrap">
            <TabsTrigger value="overview" className="text-xs">Overview</TabsTrigger>
            <TabsTrigger value="keys" className="text-xs">API keys ({activeKeys})</TabsTrigger>
            <TabsTrigger value="history" className="text-xs">History</TabsTrigger>
            <TabsTrigger value="setup" className="text-xs">Setup</TabsTrigger>
          </TabsList>
          <TabsContent value="overview" className="pt-3"><OverviewPanel data={data} /></TabsContent>
          <TabsContent value="keys" className="pt-3">
            <KeysPanel tenantId={tenantId} keys={data.sendKeys} refresh={refresh} />
          </TabsContent>
          <TabsContent value="history" className="pt-3"><HistoryPanel tenantId={tenantId} /></TabsContent>
          <TabsContent value="setup" className="pt-3"><CrmEmailSetupPanel info={data.connection} /></TabsContent>
        </Tabs>
      )}
    </Card>
  );
}
