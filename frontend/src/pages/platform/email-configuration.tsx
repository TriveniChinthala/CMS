import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  Mail,
  Server,
  Loader2,
  Check,
  Plug,
  Cloud,
  MailX,
  Building2,
  Lock,
  ChevronLeft,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { fetchTenant } from "@/lib/platform";

interface SesConfig {
  region: string;
  has_access_key_id: boolean;
  has_secret_access_key: boolean;
  enabled: boolean;
  updated_at: string | null;
}

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  has_username: boolean;
  has_password: boolean;
  enabled: boolean;
  updated_at: string | null;
}

interface MsGraphConfig {
  has_azure_tenant_id: boolean;
  has_client_id: boolean;
  has_client_secret: boolean;
  enabled: boolean;
  updated_at: string | null;
}

type EmailProvider = "none" | "ses" | "smtp" | "microsoft_graph";

interface EmailConfigData {
  email_provider: EmailProvider;
  mail_from: string;
  support_request_email: string;
  ses: SesConfig | null;
  smtp: SmtpConfig | null;
  microsoft_graph: MsGraphConfig | null;
  ses_complete: boolean;
  smtp_complete: boolean;
  microsoft_graph_complete: boolean;
  regions: string[];
}

function Toggle({
  checked,
  onChange,
  testId,
}: {
  checked: boolean;
  onChange: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={onChange}
      className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 ${
        checked ? "bg-primary" : "bg-muted"
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow ring-0 transition-transform ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  );
}

function MessageBox({
  msg,
}: {
  msg: { kind: "ok" | "err"; text: string } | null;
}) {
  if (!msg) return null;
  return (
    <div
      className={`rounded-md border px-3 py-2 text-xs ${
        msg.kind === "ok"
          ? "border-emerald-300 bg-emerald-50 text-emerald-800"
          : "border-destructive/40 bg-destructive/10 text-destructive"
      }`}
    >
      {msg.text}
    </div>
  );
}

function unlockErrorMessage(code: string): string {
  if (code === "invalid_credentials") return "Incorrect password. Try again.";
  if (code === "rate_limited") return "Too many attempts. Wait a minute and try again.";
  if (code === "password_required") return "Password is required.";
  return "Could not verify password.";
}

function storedPlaceholder(hasStored: boolean, fresh: string) {
  return hasStored ? "•••••••• (stored — re-enter to replace)" : fresh;
}

const EMPTY_SES: SesConfig = {
  region: "",
  has_access_key_id: false,
  has_secret_access_key: false,
  enabled: false,
  updated_at: null,
};

const EMPTY_SMTP: SmtpConfig = {
  host: "",
  port: 587,
  secure: false,
  has_username: false,
  has_password: false,
  updated_at: null,
  enabled: false,
};

const EMPTY_MS_GRAPH: MsGraphConfig = {
  has_azure_tenant_id: false,
  has_client_id: false,
  has_client_secret: false,
  enabled: false,
  updated_at: null,
};

export default function PlatformEmailConfigurationPage() {
  const { id } = useParams();
  const tenantId = Number(id);
  const apiBase = `/api/platform/tenants/${tenantId}/email-config`;

  const [tenantName, setTenantName] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [password, setPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);

  const [data, setData] = useState<EmailConfigData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [mailFrom, setMailFrom] = useState("");
  const [supportEmail, setSupportEmail] = useState("");
  const [savingShared, setSavingShared] = useState(false);
  const [sharedMsg, setSharedMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [switching, setSwitching] = useState(false);

  const [ses, setSes] = useState<SesConfig>(EMPTY_SES);
  const [sesAccessKey, setSesAccessKey] = useState("");
  const [sesSecret, setSesSecret] = useState("");
  const [savingSes, setSavingSes] = useState(false);
  const [testingSes, setTestingSes] = useState(false);
  const [sesMsg, setSesMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [smtp, setSmtp] = useState<SmtpConfig>(EMPTY_SMTP);
  const [smtpUsername, setSmtpUsername] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [savingSmtp, setSavingSmtp] = useState(false);
  const [testingSmtp, setTestingSmtp] = useState(false);
  const [smtpMsg, setSmtpMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [msGraph, setMsGraph] = useState<MsGraphConfig>(EMPTY_MS_GRAPH);
  const [msAzureTenantId, setMsAzureTenantId] = useState("");
  const [msClientId, setMsClientId] = useState("");
  const [msGraphSecret, setMsGraphSecret] = useState("");
  const [savingMsGraph, setSavingMsGraph] = useState(false);
  const [testingMsGraph, setTestingMsGraph] = useState(false);
  const [msGraphMsg, setMsGraphMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const applyConfig = (d: EmailConfigData) => {
    setData(d);
    setMailFrom(d.mail_from ?? "");
    setSupportEmail(d.support_request_email ?? "");
    setSes(d.ses ?? EMPTY_SES);
    setSmtp(d.smtp ?? EMPTY_SMTP);
    setMsGraph(d.microsoft_graph ?? EMPTY_MS_GRAPH);
    setSesAccessKey("");
    setSesSecret("");
    setSmtpUsername("");
    setSmtpPassword("");
    setMsAzureTenantId("");
    setMsClientId("");
    setMsGraphSecret("");
  };

  const lockPage = (reason?: string) => {
    setUnlocked(false);
    setData(null);
    setPassword("");
    setGateError(reason ?? null);
  };

  const loadConfig = async () => {
    setLoading(true);
    setError(null);
    try {
      const d = await apiFetch<EmailConfigData>(apiBase);
      applyConfig(d);
      setUnlocked(true);
      setPassword("");
      setGateError(null);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "password_required") {
        lockPage();
      } else {
        setError("Failed to load email configuration.");
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!Number.isInteger(tenantId) || tenantId <= 0) return;
    fetchTenant(tenantId)
      .then((d) => setTenantName(d.tenant.display_name || d.tenant.name))
      .catch(() => setTenantName(null));
    void loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  const handleLocked = (e: unknown) => {
    const err = e as Error & { code?: string };
    if (err.code === "password_required") {
      lockPage("Session expired. Re-enter your password to continue.");
      return true;
    }
    return false;
  };

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setGateError(null);
    setUnlocking(true);
    try {
      await apiFetch("/api/platform/email-config/unlock", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      await loadConfig();
    } catch (err) {
      const ex = err as Error & { code?: string };
      setGateError(unlockErrorMessage(ex.code ?? ex.message));
    } finally {
      setUnlocking(false);
    }
  };

  const saveShared = async () => {
    if (!data) return;
    setSharedMsg(null);
    setSavingShared(true);
    try {
      const updated = await apiFetch<EmailConfigData>(apiBase, {
        method: "PUT",
        body: JSON.stringify({
          mail_from: mailFrom.trim(),
          support_request_email: supportEmail.trim(),
        }),
      });
      applyConfig(updated);
      setSharedMsg({ kind: "ok", text: "Saved." });
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setSharedMsg({
        kind: "err",
        text:
          code === "invalid_mail_from"
            ? "Enter a valid From email address."
            : code === "invalid_support_request_email"
              ? "Enter a valid support inbox email."
              : "Failed to save.",
      });
    } finally {
      setSavingShared(false);
    }
  };

  const switchProvider = async (provider: EmailProvider) => {
    if (!data || data.email_provider === provider) return;
    setSwitching(true);
    setSharedMsg(null);
    try {
      const updated = await apiFetch<EmailConfigData>(apiBase, {
        method: "PUT",
        body: JSON.stringify({ email_provider: provider }),
      });
      applyConfig(updated);
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setSharedMsg({
        kind: "err",
        text:
          code === "ses_config_incomplete_or_not_enabled"
            ? "Save and enable the SES configuration before switching to SES."
            : code === "smtp_config_incomplete_or_not_enabled"
              ? "Save and enable the SMTP configuration before switching to SMTP."
              : code === "microsoft_graph_config_incomplete_or_not_enabled"
                ? "Save and enable Microsoft Graph before switching to Outlook / M365."
                : "Failed to switch provider.",
      });
    } finally {
      setSwitching(false);
    }
  };

  const saveSes = async () => {
    setSesMsg(null);
    setSavingSes(true);
    try {
      const body: Record<string, unknown> = {
        region: ses.region,
        enabled: ses.enabled,
      };
      if (sesAccessKey) body.access_key_id = sesAccessKey;
      if (sesSecret) body.secret_access_key = sesSecret;
      const res = await apiFetch<{ ok: boolean; ses: SesConfig; ses_complete: boolean }>(
        `${apiBase}/ses`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      setSes(res.ses ?? EMPTY_SES);
      setSesAccessKey("");
      setSesSecret("");
      setData((d) => (d ? { ...d, ses: res.ses, ses_complete: res.ses_complete } : d));
      setSesMsg({ kind: "ok", text: "SES configuration saved. Credentials are stored and hidden." });
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setSesMsg({
        kind: "err",
        text: code === "invalid_region" ? "Select a valid AWS region." : "Failed to save SES configuration.",
      });
    } finally {
      setSavingSes(false);
    }
  };

  const testSes = async () => {
    setSesMsg(null);
    setTestingSes(true);
    try {
      const body: Record<string, unknown> = { region: ses.region };
      if (sesAccessKey) body.access_key_id = sesAccessKey;
      if (sesSecret) body.secret_access_key = sesSecret;
      const r = await apiFetch<{ ok: boolean; error?: string }>(`${apiBase}/ses/test`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setSesMsg(
        r.ok
          ? { kind: "ok", text: "Connection OK — AWS SES is reachable." }
          : { kind: "err", text: `Connection failed: ${r.error ?? "unknown error"}` },
      );
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setSesMsg({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Enter region, access key ID and secret key first."
            : `Connection test failed${code ? ` (${code})` : ""}.`,
      });
    } finally {
      setTestingSes(false);
    }
  };

  const saveSmtp = async () => {
    setSmtpMsg(null);
    setSavingSmtp(true);
    try {
      const body: Record<string, unknown> = {
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        enabled: smtp.enabled,
      };
      if (smtpUsername) body.username = smtpUsername;
      if (smtpPassword) body.password = smtpPassword;
      const res = await apiFetch<{ ok: boolean; smtp: SmtpConfig; smtp_complete: boolean }>(
        `${apiBase}/smtp`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      setSmtp(res.smtp ?? EMPTY_SMTP);
      setSmtpUsername("");
      setSmtpPassword("");
      setData((d) => (d ? { ...d, smtp: res.smtp, smtp_complete: res.smtp_complete } : d));
      setSmtpMsg({ kind: "ok", text: "SMTP configuration saved. Credentials are stored and hidden." });
    } catch (e) {
      if (handleLocked(e)) return;
      setSmtpMsg({ kind: "err", text: "Failed to save SMTP configuration." });
    } finally {
      setSavingSmtp(false);
    }
  };

  const testSmtp = async () => {
    setSmtpMsg(null);
    setTestingSmtp(true);
    try {
      const body: Record<string, unknown> = {
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
      };
      if (smtpUsername) body.username = smtpUsername;
      if (smtpPassword) body.password = smtpPassword;
      const r = await apiFetch<{ ok: boolean; error?: string }>(`${apiBase}/smtp/test`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setSmtpMsg(
        r.ok
          ? { kind: "ok", text: "Connection OK — SMTP server is reachable." }
          : { kind: "err", text: `Connection failed: ${r.error ?? "unknown error"}` },
      );
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setSmtpMsg({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Enter host, username and password first."
            : `Connection test failed${code ? ` (${code})` : ""}.`,
      });
    } finally {
      setTestingSmtp(false);
    }
  };

  const saveMsGraph = async () => {
    setMsGraphMsg(null);
    setSavingMsGraph(true);
    try {
      const body: Record<string, unknown> = { enabled: msGraph.enabled };
      if (msAzureTenantId) body.azure_tenant_id = msAzureTenantId;
      if (msClientId) body.client_id = msClientId;
      if (msGraphSecret) body.client_secret = msGraphSecret;
      const res = await apiFetch<{
        ok: boolean;
        microsoft_graph: MsGraphConfig;
        microsoft_graph_complete: boolean;
      }>(`${apiBase}/microsoft-graph`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setMsGraph(res.microsoft_graph ?? EMPTY_MS_GRAPH);
      setMsAzureTenantId("");
      setMsClientId("");
      setMsGraphSecret("");
      setData((d) =>
        d
          ? {
              ...d,
              microsoft_graph: res.microsoft_graph,
              microsoft_graph_complete: res.microsoft_graph_complete,
            }
          : d,
      );
      setMsGraphMsg({
        kind: "ok",
        text: "Microsoft Graph configuration saved. Credentials are stored and hidden.",
      });
    } catch (e) {
      if (handleLocked(e)) return;
      setMsGraphMsg({ kind: "err", text: "Failed to save Microsoft Graph configuration." });
    } finally {
      setSavingMsGraph(false);
    }
  };

  const testMsGraph = async () => {
    setMsGraphMsg(null);
    setTestingMsGraph(true);
    try {
      const body: Record<string, unknown> = {};
      if (msAzureTenantId) body.azure_tenant_id = msAzureTenantId;
      if (msClientId) body.client_id = msClientId;
      if (msGraphSecret) body.client_secret = msGraphSecret;
      const r = await apiFetch<{ ok: boolean; error?: string }>(`${apiBase}/microsoft-graph/test`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setMsGraphMsg(
        r.ok
          ? { kind: "ok", text: "Connection OK — OAuth token acquired from Microsoft." }
          : { kind: "err", text: `Connection failed: ${r.error ?? "unknown error"}` },
      );
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? (e instanceof Error ? e.message : "");
      setMsGraphMsg({
        kind: "err",
        text:
          code === "incomplete_config"
            ? "Enter Tenant ID, Client ID and Client Secret first."
            : `Connection test failed${code ? ` (${code})` : ""}.`,
      });
    } finally {
      setTestingMsGraph(false);
    }
  };

  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    return (
      <div className="max-w-6xl mx-auto px-8 py-8 text-sm text-destructive">Invalid tenant.</div>
    );
  }

  const sesReady =
    ses.enabled &&
    ses.region &&
    (ses.has_access_key_id || sesAccessKey) &&
    (ses.has_secret_access_key || sesSecret);
  const smtpReady =
    smtp.enabled &&
    smtp.host &&
    (smtp.has_username || smtpUsername) &&
    (smtp.has_password || smtpPassword);
  const msGraphReady =
    msGraph.enabled &&
    (msGraph.has_azure_tenant_id || msAzureTenantId) &&
    (msGraph.has_client_id || msClientId) &&
    (msGraph.has_client_secret || msGraphSecret);

  return (
    <div className="max-w-6xl mx-auto px-8 py-8 space-y-6">
      <Button asChild variant="ghost" size="sm" className="gap-1 -ml-2">
        <Link to={`/platform-admin/tenants/${tenantId}`}>
          <ChevronLeft className="h-4 w-4" /> Back to tenant
        </Link>
      </Button>

      <div>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Mail className="h-5 w-5 text-primary" /> Email Configuration
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Super Admin only. Isolated to {tenantName ? <strong>{tenantName}</strong> : "this tenant"}.
          Credentials are write-only — after save they are never shown again.
        </p>
      </div>

      {!unlocked && loading && (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking access…
        </div>
      )}

      {!unlocked && !loading && error && (
        <div className="text-sm text-destructive">{error}</div>
      )}

      {!unlocked && !loading && !error && (
        <Card className="p-6 max-w-lg space-y-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md bg-primary/10 p-2 text-primary">
              <Lock className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">Confirm your password</h2>
              <p className="text-xs text-muted-foreground mt-1">
                Re-enter your Super Admin password to view or change this tenant&apos;s email
                configuration.
              </p>
            </div>
          </div>
          <form onSubmit={(e) => void unlock(e)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="email-config-gate-password">Password</Label>
              <Input
                id="email-config-gate-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                data-testid="input-email-config-gate-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={unlocking || loading}
              />
            </div>
            {gateError && (
              <p className="text-xs text-destructive" data-testid="text-email-config-gate-error">
                {gateError}
              </p>
            )}
            <Button
              type="submit"
              data-testid="button-email-config-gate-unlock"
              disabled={unlocking || loading || !password}
              className="gap-2"
            >
              {unlocking || loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Lock className="h-4 w-4" />
              )}
              Continue
            </Button>
          </form>
        </Card>
      )}

      {unlocked && loading && (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading email configuration…
        </div>
      )}

      {unlocked && !loading && (error || !data) && (
        <div className="text-sm text-destructive">{error ?? "Failed to load."}</div>
      )}

      {unlocked && !loading && data && (
        <>
          <Card className="p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Delivery Provider</h2>
              <p className="text-xs text-muted-foreground mt-1 max-w-lg">
                Choose how emails leave this tenant. Only one provider is active at a time. You
                must save and enable a provider&apos;s configuration before switching to it.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(
                [
                  {
                    id: "none" as const,
                    Icon: MailX,
                    label: "File-drop only",
                    desc: "Emails are written to disk for preview — nothing is sent.",
                  },
                  {
                    id: "ses" as const,
                    Icon: Cloud,
                    label: "Amazon SES",
                    desc: "Send via AWS SESv2 API using this tenant's credentials.",
                  },
                  {
                    id: "smtp" as const,
                    Icon: Server,
                    label: "SMTP",
                    desc: "Any SMTP relay with username/password (SendGrid, SES SMTP, Mailgun).",
                  },
                  {
                    id: "microsoft_graph" as const,
                    Icon: Building2,
                    label: "Outlook / M365",
                    desc: "Microsoft Graph OAuth — required for modern Outlook / Microsoft 365.",
                  },
                ] as const
              ).map(({ id, Icon, label, desc }) => (
                <button
                  key={id}
                  type="button"
                  data-testid={`radio-email-provider-${id}`}
                  onClick={() => switchProvider(id)}
                  disabled={switching}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    data.email_provider === id
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Icon className="h-4 w-4" />
                    {label}
                    {data.email_provider === id && (
                      <Check className="h-4 w-4 text-primary ml-auto" />
                    )}
                  </span>
                  <p className="text-xs text-muted-foreground mt-1">{desc}</p>
                </button>
              ))}
            </div>

            <MessageBox msg={sharedMsg} />
          </Card>

          <Card className="p-5 space-y-4">
            <h2 className="text-sm font-semibold text-foreground">Email Addresses</h2>
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">From address (mail_from)</label>
                <Input
                  type="email"
                  data-testid="input-mail-from"
                  placeholder="noreply@yourcompany.com"
                  value={mailFrom}
                  onChange={(e) => setMailFrom(e.target.value)}
                />
                <p className="text-[11px] text-muted-foreground">
                  All notification emails will use this as the sender. Required when SES, SMTP, or
                  Outlook / M365 is active.
                </p>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">
                  Support / request inbox email
                </label>
                <Input
                  type="email"
                  data-testid="input-support-request-email"
                  placeholder="support@yourcompany.com"
                  value={supportEmail}
                  onChange={(e) => setSupportEmail(e.target.value)}
                />
              </div>
            </div>
            <Button
              size="sm"
              onClick={saveShared}
              disabled={savingShared}
              className="gap-2"
              data-testid="button-shared-save"
            >
              {savingShared ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Save Addresses
            </Button>
          </Card>

          <Card className="p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Cloud className="h-4 w-4 text-primary" /> Amazon SES (API)
              </h2>
              <p className="text-xs text-muted-foreground mt-1 max-w-lg">
                Access key ID and secret are write-only. After save the fields clear — re-enter
                only when replacing them.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">Region</label>
                <select
                  data-testid="select-ses-region"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
                  value={ses.region}
                  onChange={(e) => setSes({ ...ses, region: e.target.value })}
                >
                  <option value="">Select a region…</option>
                  {(data.regions ?? []).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">Access key ID</label>
                <Input
                  data-testid="input-ses-access-key"
                  type="password"
                  autoComplete="off"
                  placeholder={storedPlaceholder(ses.has_access_key_id, "AKIA…")}
                  value={sesAccessKey}
                  onChange={(e) => setSesAccessKey(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Secret access key</label>
                <Input
                  data-testid="input-ses-secret-key"
                  type="password"
                  autoComplete="new-password"
                  placeholder={storedPlaceholder(ses.has_secret_access_key, "Secret access key")}
                  value={sesSecret}
                  onChange={(e) => setSesSecret(e.target.value)}
                />
                <p className="text-[11px] text-muted-foreground">
                  Stored encrypted and never shown again. IAM user needs{" "}
                  <code className="text-foreground/80">ses:SendEmail</code> and{" "}
                  <code className="text-foreground/80">ses:GetAccount</code>.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-4 justify-between pt-1">
              <div>
                <span className="text-sm font-medium">Enable SES configuration</span>
                <p className="text-xs text-muted-foreground max-w-sm">
                  Must be enabled before you can switch the provider to Amazon SES.
                </p>
              </div>
              <Toggle
                testId="toggle-ses-enabled"
                checked={ses.enabled}
                onChange={() => setSes({ ...ses, enabled: !ses.enabled })}
              />
            </div>
            <MessageBox msg={sesMsg} />
            <div className="flex items-center gap-3">
              <Button data-testid="button-ses-save" size="sm" onClick={saveSes} disabled={savingSes} className="gap-2">
                {savingSes ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                Save SES Configuration
              </Button>
              <Button
                data-testid="button-ses-test"
                size="sm"
                variant="outline"
                onClick={testSes}
                disabled={
                  testingSes ||
                  !ses.region ||
                  !(ses.has_access_key_id || sesAccessKey) ||
                  !(ses.has_secret_access_key || sesSecret)
                }
                className="gap-2"
              >
                {testingSes ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
                Test Connection
              </Button>
              {!sesReady && data.email_provider !== "ses" && (
                <span className="text-xs text-muted-foreground">Complete and enable the config to use SES.</span>
              )}
            </div>
          </Card>

          <Card className="p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Server className="h-4 w-4 text-primary" /> SMTP
              </h2>
              <p className="text-xs text-muted-foreground mt-1 max-w-lg">
                Username and password are write-only. After save the fields clear.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Host</label>
                <Input
                  data-testid="input-smtp-host"
                  placeholder="smtp.example.com"
                  value={smtp.host}
                  onChange={(e) => setSmtp({ ...smtp, host: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">Port</label>
                <Input
                  data-testid="input-smtp-port"
                  type="number"
                  placeholder="587"
                  value={smtp.port}
                  onChange={(e) => setSmtp({ ...smtp, port: Number(e.target.value) || 587 })}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">Username</label>
                <Input
                  data-testid="input-smtp-username"
                  type="password"
                  autoComplete="off"
                  placeholder={storedPlaceholder(smtp.has_username, "smtp-user@example.com")}
                  value={smtpUsername}
                  onChange={(e) => setSmtpUsername(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Password</label>
                <Input
                  data-testid="input-smtp-password"
                  type="password"
                  autoComplete="new-password"
                  placeholder={storedPlaceholder(smtp.has_password, "Password")}
                  value={smtpPassword}
                  onChange={(e) => setSmtpPassword(e.target.value)}
                />
              </div>
            </div>
            <div className="flex items-start gap-4 justify-between pt-1">
              <div>
                <span className="text-sm font-medium">Use TLS / SSL</span>
                <p className="text-xs text-muted-foreground">
                  Enable for port 465 (SMTPS). Leave off for port 587 (STARTTLS).
                </p>
              </div>
              <Toggle
                testId="toggle-smtp-secure"
                checked={smtp.secure}
                onChange={() => setSmtp({ ...smtp, secure: !smtp.secure })}
              />
            </div>
            <div className="flex items-start gap-4 justify-between">
              <div>
                <span className="text-sm font-medium">Enable SMTP configuration</span>
                <p className="text-xs text-muted-foreground max-w-sm">
                  Must be enabled before you can switch the provider to SMTP.
                </p>
              </div>
              <Toggle
                testId="toggle-smtp-enabled"
                checked={smtp.enabled}
                onChange={() => setSmtp({ ...smtp, enabled: !smtp.enabled })}
              />
            </div>
            <MessageBox msg={smtpMsg} />
            <div className="flex items-center gap-3">
              <Button data-testid="button-smtp-save" size="sm" onClick={saveSmtp} disabled={savingSmtp} className="gap-2">
                {savingSmtp ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                Save SMTP Configuration
              </Button>
              <Button
                data-testid="button-smtp-test"
                size="sm"
                variant="outline"
                onClick={testSmtp}
                disabled={
                  testingSmtp ||
                  !smtp.host ||
                  !(smtp.has_username || smtpUsername) ||
                  !(smtp.has_password || smtpPassword)
                }
                className="gap-2"
              >
                {testingSmtp ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
                Test Connection
              </Button>
              {!smtpReady && data.email_provider !== "smtp" && (
                <span className="text-xs text-muted-foreground">Complete and enable the config to use SMTP.</span>
              )}
            </div>
          </Card>

          <Card className="p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
                <Building2 className="h-4 w-4 text-primary" /> Outlook / Microsoft 365 (Graph API)
              </h2>
              <p className="text-xs text-muted-foreground mt-1 max-w-lg">
                Directory ID, client ID, and client secret are write-only. After save the fields
                clear.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Directory (tenant) ID</label>
                <Input
                  data-testid="input-ms-tenant-id"
                  type="password"
                  autoComplete="off"
                  placeholder={storedPlaceholder(
                    msGraph.has_azure_tenant_id,
                    "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
                  )}
                  value={msAzureTenantId}
                  onChange={(e) => setMsAzureTenantId(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Application (client) ID</label>
                <Input
                  data-testid="input-ms-client-id"
                  type="password"
                  autoComplete="off"
                  placeholder={storedPlaceholder(
                    msGraph.has_client_id,
                    "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
                  )}
                  value={msClientId}
                  onChange={(e) => setMsClientId(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-xs font-medium text-foreground">Client secret</label>
                <Input
                  data-testid="input-ms-client-secret"
                  type="password"
                  autoComplete="new-password"
                  placeholder={storedPlaceholder(msGraph.has_client_secret, "Client secret value")}
                  value={msGraphSecret}
                  onChange={(e) => setMsGraphSecret(e.target.value)}
                />
              </div>
            </div>
            <div className="flex items-start gap-4 justify-between">
              <div>
                <span className="text-sm font-medium">Enable Microsoft Graph configuration</span>
                <p className="text-xs text-muted-foreground max-w-sm">
                  Must be enabled before you can switch the provider to Outlook / M365.
                </p>
              </div>
              <Toggle
                testId="toggle-ms-graph-enabled"
                checked={msGraph.enabled}
                onChange={() => setMsGraph({ ...msGraph, enabled: !msGraph.enabled })}
              />
            </div>
            <MessageBox msg={msGraphMsg} />
            <div className="flex items-center gap-3 flex-wrap">
              <Button
                data-testid="button-ms-graph-save"
                size="sm"
                onClick={saveMsGraph}
                disabled={savingMsGraph}
                className="gap-2"
              >
                {savingMsGraph ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                Save Microsoft Graph
              </Button>
              <Button
                data-testid="button-ms-graph-test"
                size="sm"
                variant="outline"
                onClick={testMsGraph}
                disabled={
                  testingMsGraph ||
                  !(msGraph.has_azure_tenant_id || msAzureTenantId) ||
                  !(msGraph.has_client_id || msClientId) ||
                  !(msGraph.has_client_secret || msGraphSecret)
                }
                className="gap-2"
              >
                {testingMsGraph ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
                Test Connection
              </Button>
              {!msGraphReady && data.email_provider !== "microsoft_graph" && (
                <span className="text-xs text-muted-foreground">
                  Complete and enable the config to use Outlook / M365.
                </span>
              )}
            </div>
          </Card>

          <div className="rounded-md border bg-muted/30 px-4 py-3 text-xs text-muted-foreground flex items-center gap-2 flex-wrap">
            <span className="font-medium text-foreground">Active provider:</span>
            {data.email_provider === "none" && <span>File-drop only (no emails sent)</span>}
            {data.email_provider === "ses" && (
              <span className="text-emerald-700 font-medium">
                Amazon SES{data.mail_from ? ` · from: ${data.mail_from}` : ""}
              </span>
            )}
            {data.email_provider === "smtp" && (
              <span className="text-emerald-700 font-medium">
                SMTP ({smtp.host || "—"})
                {data.mail_from ? ` · from: ${data.mail_from}` : ""}
              </span>
            )}
            {data.email_provider === "microsoft_graph" && (
              <span className="text-emerald-700 font-medium">
                Outlook / Microsoft Graph
                {data.mail_from ? ` · from: ${data.mail_from}` : ""}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
