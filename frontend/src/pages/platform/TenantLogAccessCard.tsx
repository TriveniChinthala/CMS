import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ScrollText } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, apiPut } from "@/lib/api";

interface FieldOpt { key: string; label: string; sensitive?: boolean }

interface LogAccess {
  audit_log_enabled: boolean;
  error_log_enabled: boolean;
  audit_log_export_enabled: boolean;
  audit_log_fields: string[];
  error_log_fields: string[];
  audit_field_options: FieldOpt[];
  error_field_options: FieldOpt[];
}

export function TenantLogAccessCard({ tenantId }: { tenantId: number }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["platform", "tenant", tenantId, "log-access"],
    queryFn: () => apiFetch<LogAccess>(`/api/platform/tenants/${tenantId}/log-access`),
  });
  const [draft, setDraft] = useState<LogAccess | null>(null);
  useEffect(() => { if (q.data) setDraft(q.data); }, [q.data]);

  const save = useMutation({
    mutationFn: (body: Partial<LogAccess>) =>
      apiPut<LogAccess>(`/api/platform/tenants/${tenantId}/log-access`, body),
    onSuccess: (data) => {
      setDraft(data);
      void qc.invalidateQueries({ queryKey: ["platform", "tenant", tenantId, "log-access"] });
      toast({ title: "Log access saved" });
    },
    onError: (e: Error) => toast({ title: "Could not save", description: e.message, variant: "destructive" }),
  });

  if (!draft) {
    return (
      <Card className="p-6 mb-4">
        <h2 className="text-sm font-semibold mb-2">Audit &amp; Error Log access</h2>
        <p className="text-sm text-muted-foreground">{q.isLoading ? "Loading…" : "Unable to load."}</p>
      </Card>
    );
  }

  const toggleField = (list: "audit_log_fields" | "error_log_fields", key: string) => {
    const cur = new Set(draft[list]);
    if (cur.has(key)) cur.delete(key); else cur.add(key);
    setDraft({ ...draft, [list]: [...cur] });
  };

  return (
    <Card className="p-6 mb-4">
      <h2 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
        <ScrollText className="h-4 w-4" />
        Audit &amp; Error Log access
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        Off by default. While off, tenants see no Audit Log or Error Log — including in Roles.
        After you enable a log, the tenant admin can open it immediately and can grant view
        permission to other roles. You choose which fields those users may see.
      </p>

      <div className="space-y-6">
        <section>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">Allow tenant Audit Log</div>
              <div className="text-xs text-muted-foreground">This tenant’s own actions only</div>
            </div>
            <Switch
              checked={draft.audit_log_enabled}
              onCheckedChange={(v) => setDraft({ ...draft, audit_log_enabled: v })}
            />
          </div>
          {draft.audit_log_enabled && (
            <div className="mt-3 pl-1 space-y-3">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={draft.audit_log_export_enabled}
                  onCheckedChange={(v) => setDraft({ ...draft, audit_log_export_enabled: v === true })}
                />
                Allow export (CSV / Excel)
              </label>
              <div className="text-xs font-medium text-muted-foreground">Visible fields</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {draft.audit_field_options.map((o) => (
                  <label key={o.key} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={draft.audit_log_fields.includes(o.key)}
                      onCheckedChange={() => toggleField("audit_log_fields", o.key)}
                    />
                    {o.label}
                    {o.sensitive ? <span className="text-[10px] text-amber-700">sensitive</span> : null}
                  </label>
                ))}
              </div>
            </div>
          )}
        </section>

        <section>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">Allow tenant Error Log</div>
              <div className="text-xs text-muted-foreground">No stack traces are ever shown to tenants</div>
            </div>
            <Switch
              checked={draft.error_log_enabled}
              onCheckedChange={(v) => setDraft({ ...draft, error_log_enabled: v })}
            />
          </div>
          {draft.error_log_enabled && (
            <div className="mt-3 pl-1">
              <div className="text-xs font-medium text-muted-foreground mb-1.5">Visible fields</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {draft.error_field_options.map((o) => (
                  <label key={o.key} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={draft.error_log_fields.includes(o.key)}
                      onCheckedChange={() => toggleField("error_log_fields", o.key)}
                    />
                    {o.label}
                  </label>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link to={`/platform-admin/audit-log?tenant_id=${tenantId}`}>
              <ScrollText className="h-3.5 w-3.5" /> View Audit Log
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link to={`/platform-admin/error-log?tenant_id=${tenantId}`}>
              <AlertCircle className="h-3.5 w-3.5" /> View Error Log
            </Link>
          </Button>
        </div>
        <Button size="sm" disabled={save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? "Saving…" : "Save log access"}
        </Button>
      </div>
    </Card>
  );
}
