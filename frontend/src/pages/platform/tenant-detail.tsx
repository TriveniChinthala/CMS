import { useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft, ChevronRight, Pencil, Power, PowerOff, Users, FileText, Loader2, Mail, User as UserIcon, LogIn, Tag, Plug,
} from "lucide-react";
import {
  fetchTenant, setTenantStatus, tenantLogoUrl, fetchTenantUsers, impersonateTenantUser,
  type PlatformTenant, type TenantUser,
} from "@/lib/platform";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import TenantFormModal from "./TenantFormModal";
import { TenantLogAccessCard } from "./TenantLogAccessCard";
import { CrmEmailConnectionCard } from "./crm-email-connection-card";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm text-foreground">{children}</dd>
    </div>
  );
}

function Swatch({ color }: { color: string | null }) {
  if (!color) return <span className="text-sm text-muted-foreground">{"-"}</span>;
  return (
    <div className="flex items-center gap-2">
      <span className="h-5 w-5 rounded border border-border" style={{ backgroundColor: color }} />
      <code className="text-xs">{color}</code>
    </div>
  );
}

function EmailConfigCard({ tenantId }: { tenantId: number }) {
  const { data, isLoading } = useQuery({
    queryKey: ["platform", "tenant", tenantId, "email-config-summary"],
    queryFn: () =>
      apiFetch<{
        email_provider: "none" | "ses" | "smtp" | "microsoft_graph";
        mail_from: string;
        ses_complete: boolean;
        smtp_complete: boolean;
        microsoft_graph_complete: boolean;
      }>(`/api/platform/tenants/${tenantId}/email-config/summary`),
  });

  const providerLabel =
    data?.email_provider === "ses"
      ? "Amazon SES"
      : data?.email_provider === "smtp"
        ? "SMTP"
        : data?.email_provider === "microsoft_graph"
          ? "Outlook / M365"
          : "File-drop only";

  return (
    <Card className="p-6 mt-4">
      <h2 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
        <Mail className="h-4 w-4" />
        Email Configuration
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        Super Admin only. Isolated to this tenant. Opening the page requires your Super Admin
        password. Credentials are write-only after save.
      </p>
      {isLoading ? (
        <Skeleton className="h-10 w-full" />
      ) : (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
          <Field label="Active provider">{providerLabel}</Field>
          <Field label="From address">
            {data?.mail_from || <span className="text-muted-foreground">Not set</span>}
          </Field>
        </dl>
      )}
      <Button asChild variant="outline" size="sm" className="gap-1.5" data-testid="button-open-email-config">
        <Link to={`/platform-admin/tenants/${tenantId}/email-configuration`}>
          Open Email Configuration <ChevronRight className="h-3.5 w-3.5" />
        </Link>
      </Button>
    </Card>
  );
}

function CrmConfigCard({ tenantId }: { tenantId: number }) {
  const { data, isLoading } = useQuery({
    queryKey: ["platform", "tenant", tenantId, "crm-oauth-summary"],
    queryFn: () =>
      apiFetch<{
        token_name: string;
        enabled: boolean;
        complete: boolean;
        updated_at: string | null;
      }>(`/api/platform/tenants/${tenantId}/crm-oauth/summary`),
  });

  const status =
    data?.enabled && data.complete
      ? "Connected"
      : data?.complete
        ? "Configured (disabled)"
        : "Not configured";

  return (
    <Card className="p-6 mt-4">
      <h2 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
        <Plug className="h-4 w-4" />
        CRM
      </h2>
      <p className="text-xs text-muted-foreground mb-4">
        Super Admin only. OAuth client-credentials for Send for Distribution.
      </p>
      {isLoading ? (
        <Skeleton className="h-10 w-full" />
      ) : (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
          <Field label="Status">{status}</Field>
          <Field label="Token name">
            {data?.token_name || <span className="text-muted-foreground">CRM</span>}
          </Field>
        </dl>
      )}
      <Button asChild variant="outline" size="sm" className="gap-1.5" data-testid="button-open-crm-oauth">
        <Link to={`/platform-admin/integrations/${tenantId}/salesforce`}>
          Configure CRM <ChevronRight className="h-3.5 w-3.5" />
        </Link>
      </Button>
    </Card>
  );
}

function TenantUsersCard({ tenantId, tenantName, tenantActive }: {
  tenantId: number; tenantName: string; tenantActive: boolean;
}) {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { refresh } = useAuth();
  const [confirmUser, setConfirmUser] = useState<TenantUser | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["platform", "tenant", tenantId, "users"],
    queryFn: () => fetchTenantUsers(tenantId),
  });

  const impersonateMut = useMutation({
    mutationFn: (userId: number) => impersonateTenantUser(tenantId, userId),
    onSuccess: async () => {
      await refresh();
      navigate("/app");
    },
    onError: (e: Error) => {
      toast({
        title: "Could not log in as this user",
        description: e.message === "tenant_inactive" ? "Tenant is disabled."
          : e.message === "user_disabled" ? "User account is disabled."
          : undefined,
        variant: "destructive",
      });
      setConfirmUser(null);
    },
  });

  const users = data?.users ?? [];

  return (
    <Card className="p-6 mt-4">
      <h2 className="text-sm font-semibold text-foreground mb-1">Users</h2>
      <p className="text-xs text-muted-foreground mb-4">
        Log in to this tenant as any active user. Your actions will be recorded under that user's account.
      </p>
      {isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : users.length === 0 ? (
        <p className="text-sm text-muted-foreground">No users in this tenant.</p>
      ) : (
        <ul className="divide-y divide-border">
          {users.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground truncate">{u.name}</span>
                  {u.status !== "active" && (
                    <Badge variant="outline" className="border-rose-200 bg-rose-50 text-rose-700 text-[10px]">Disabled</Badge>
                  )}
                </div>
                <div className="text-xs text-muted-foreground truncate">
                  {u.email}{u.roles ? `  |  ${u.roles}` : ""}
                </div>
              </div>
              <Button
                variant="outline" size="sm" className="gap-1.5 shrink-0"
                disabled={u.status !== "active" || !tenantActive || impersonateMut.isPending}
                onClick={() => setConfirmUser(u)}
                data-testid={`button-impersonate-${u.id}`}
              >
                <LogIn className="h-3.5 w-3.5" /> Log in as
              </Button>
            </li>
          ))}
        </ul>
      )}

      <AlertDialog open={!!confirmUser} onOpenChange={(o) => { if (!o) setConfirmUser(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Log in as {confirmUser?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              You will enter "{tenantName}" as {confirmUser?.email}. Anything you do will be attributed
              to this user. A banner with an Exit button will let you return to the platform admin.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-confirm-impersonate"
              onClick={() => confirmUser && impersonateMut.mutate(confirmUser.id)}
            >
              {impersonateMut.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Log in as user
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

export default function TenantDetail() {
  const { id } = useParams();
  const tenantId = Number(id);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();

  const [editOpen, setEditOpen] = useState(false);
  const [confirmStatus, setConfirmStatus] = useState(false);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["platform", "tenant", tenantId],
    queryFn: () => fetchTenant(tenantId),
    enabled: Number.isInteger(tenantId) && tenantId > 0,
  });

  const statusMutation = useMutation({
    mutationFn: (status: "active" | "inactive") => setTenantStatus(tenantId, status),
    onSuccess: (_d, status) => {
      qc.invalidateQueries({ queryKey: ["platform"] });
      toast({ title: status === "active" ? "Tenant enabled" : "Tenant disabled" });
      setConfirmStatus(false);
    },
    onError: () => toast({ title: "Failed to update status", variant: "destructive" }),
  });

  if (isLoading) {
    return (
      <div className="max-w-4xl mx-auto px-8 py-8 space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="max-w-4xl mx-auto px-8 py-8">
        <Button variant="ghost" size="sm" className="gap-1 mb-4" onClick={() => navigate("/platform-admin/tenants")}>
          <ChevronLeft className="h-4 w-4" /> Back to Tenants
        </Button>
        <Card className="p-10 text-center text-sm text-destructive">Tenant not found.</Card>
      </div>
    );
  }

  const t: PlatformTenant = data.tenant;
  const logo = tenantLogoUrl(t);
  const active = t.status === "active";

  return (
    <div className="max-w-4xl mx-auto px-8 py-8">
      <Button asChild variant="ghost" size="sm" className="gap-1 mb-4 -ml-2">
        <Link to="/platform-admin/tenants"><ChevronLeft className="h-4 w-4" /> Back to Tenants</Link>
      </Button>

      <div className="flex items-start justify-between mb-6">
        <div className="flex items-center gap-4">
          {logo ? (
            <img src={logo} alt={t.name} className="h-14 w-14 rounded-lg object-contain border border-border bg-white" />
          ) : (
            <div className="h-14 w-14 rounded-lg flex items-center justify-center text-white text-xl font-semibold"
              style={{ backgroundColor: t.primary_color ?? "#030460" }}>
              {t.name.charAt(0).toUpperCase()}
            </div>
          )}
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight text-foreground">{t.name}</h1>
              <Badge variant="outline" className={active
                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                : "border-rose-200 bg-rose-50 text-rose-700"}>
                {active ? "Active" : "Inactive"}
              </Badge>
            </div>
            <code className="text-xs text-muted-foreground">{t.slug}</code>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="gap-2" data-testid="button-edit" onClick={() => setEditOpen(true)}>
            <Pencil className="h-4 w-4" /> Edit
          </Button>
          <Button variant="outline" size="sm" className="gap-2" data-testid="button-toggle-status"
            onClick={() => setConfirmStatus(true)}>
            {active ? <PowerOff className="h-4 w-4 text-rose-600" /> : <Power className="h-4 w-4 text-emerald-600" />}
            {active ? "Disable" : "Enable"}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
        <Card className="p-4 flex items-center gap-3">
          <span className="h-10 w-10 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center">
            <Users className="h-5 w-5" />
          </span>
          <div>
            <div className="text-2xl font-bold tabular-nums">
              {t.user_count ?? 0}{t.max_users != null && <span className="text-muted-foreground font-normal"> / {t.max_users}</span>}
            </div>
            <div className="text-xs text-muted-foreground">Users</div>
          </div>
        </Card>
        <Card className="p-4 flex items-center gap-3">
          <span className="h-10 w-10 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
            <FileText className="h-5 w-5" />
          </span>
          <div>
            <div className="text-2xl font-bold tabular-nums">{t.document_count ?? 0}</div>
            <div className="text-xs text-muted-foreground">Documents</div>
          </div>
        </Card>
      </div>

      <Card className="p-6 mb-4">
        <h2 className="text-sm font-semibold text-foreground mb-4">Tenant Information</h2>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Name">{t.name}</Field>
          <Field label="Display Name">{t.display_name ?? t.name}</Field>
          <Field label="Slug">{t.slug}</Field>
          <Field label="Status">{active ? "Active" : "Inactive"}</Field>
          <Field label="Created Date">
            {new Date(t.created_at).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}
          </Field>
          {t.updated_at && (
            <Field label="Last Updated">
              {new Date(t.updated_at).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}
            </Field>
          )}
        </dl>
      </Card>

      <Card className="p-6 mb-4">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Tag className="h-4 w-4" />
            Application version
          </h2>
          <Button asChild variant="outline" size="sm">
            <Link to="/platform-admin/app-version">Manage in App Version</Link>
          </Button>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Shown to tenant users">
            <span className="font-medium tabular-nums">
              {data.app_version?.effective?.display_label ?? "—"}
            </span>
            {data.app_version?.effective?.scope === "platform" && (
              <span className="ml-2 text-xs text-muted-foreground">(platform default)</span>
            )}
            {data.app_version?.assigned?.assignment_mode && (
              <Badge variant="outline" className="ml-2 text-[10px]">
                {data.app_version.assigned.assignment_mode}
              </Badge>
            )}
          </Field>
          <Field label="Assignment">
            {data.app_version?.assigned
              ? (data.app_version.assigned.notes || "Assigned by Super Admin")
              : "Uses platform system version"}
          </Field>
        </dl>
        <p className="text-xs text-muted-foreground mt-3">
          Assignment history for this tenant is isolated. Open{" "}
          <Link to="/platform-admin/app-version" className="underline hover:text-foreground">
            App Version
          </Link>{" "}
          → History on this tenant&apos;s row to review it.
        </p>
      </Card>

      <TenantLogAccessCard tenantId={t.id} />

      <Card className="p-6 mb-4">
        <h2 className="text-sm font-semibold text-foreground mb-4">Branding</h2>
        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Field label="Primary Color"><Swatch color={t.primary_color} /></Field>
          <Field label="Secondary Color"><Swatch color={t.secondary_color} /></Field>
          <Field label="Tagline">{t.tagline || <span className="text-muted-foreground">{"-"}</span>}</Field>
        </dl>
      </Card>

      <Card className="p-6">
        <h2 className="text-sm font-semibold text-foreground mb-4">Admin Information</h2>
        {data.admin ? (
          <Separator className="hidden" />
        ) : null}
        {data.admin ? (
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Admin Name">
              <span className="inline-flex items-center gap-2"><UserIcon className="h-4 w-4 text-muted-foreground" />{data.admin.name ?? "-"}</span>
            </Field>
            <Field label="Admin Email">
              <span className="inline-flex items-center gap-2"><Mail className="h-4 w-4 text-muted-foreground" />{data.admin.email}</span>
            </Field>
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">No tenant admin account on record.</p>
        )}
      </Card>

      <EmailConfigCard tenantId={t.id} />

      <CrmConfigCard tenantId={t.id} />
      <CrmEmailConnectionCard tenantId={t.id} />

      <TenantUsersCard tenantId={t.id} tenantName={t.name} tenantActive={active} />

      <TenantFormModal open={editOpen} onClose={() => setEditOpen(false)} tenant={t} />

      <AlertDialog open={confirmStatus} onOpenChange={setConfirmStatus}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{active ? "Disable tenant?" : "Enable tenant?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {active
                ? `Users of "${t.name}" will no longer be able to sign in until re-enabled.`
                : `"${t.name}" users will be able to sign in again.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction data-testid="button-confirm-status"
              onClick={() => statusMutation.mutate(active ? "inactive" : "active")}>
              {statusMutation.isPending && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              {active ? "Disable" : "Enable"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
