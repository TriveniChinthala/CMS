import { FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  ChevronLeft, Cloud, Loader2, Lock, Plug, Plus, Trash2,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { fetchTenant } from "@/lib/platform";

interface PublicCrmOAuth {
  token_name: string;
  grant_type: string;
  access_token_url: string;
  has_client_id: boolean;
  has_client_secret: boolean;
  scope: string;
  client_auth: "basic" | "body";
  api_url: string;
  email_api_url?: string;
  endpoints?: Record<string, string>;
  enabled: boolean;
  functions?: { distribution: boolean; email_template: boolean };
  rich_templates_enabled?: boolean;
  html_import_enabled?: boolean;
  inline_document_links_enabled?: boolean;
  salesforce_preview_links_enabled?: boolean;
  complete: boolean;
  updated_at: string | null;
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

export default function PlatformSalesforceOAuthPage() {
  const { tenantId: tenantIdParam } = useParams();
  const tenantId = Number(tenantIdParam);
  const apiBase = `/api/platform/tenants/${tenantId}/crm-oauth`;

  const [tenantName, setTenantName] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [password, setPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [tokenName, setTokenName] = useState("CRM");
  const [accessTokenUrl, setAccessTokenUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [hasClientId, setHasClientId] = useState(false);
  const [hasClientSecret, setHasClientSecret] = useState(false);
  const [scope, setScope] = useState("");
  const [clientAuth, setClientAuth] = useState<"basic" | "body">("basic");
  const [apiUrl, setApiUrl] = useState("");
  const [emailApiUrl, setEmailApiUrl] = useState("");
  const [customEndpoints, setCustomEndpoints] = useState<Array<{ key: string; url: string }>>([]);
  const [enabled, setEnabled] = useState(false);
  // Per-function switches: a function that is off is hidden from the tenant and refused by the API.
  const [distributionOn, setDistributionOn] = useState(true);
  const [emailTemplateOn, setEmailTemplateOn] = useState(true);
  // Rep fields / attached documents (a schemaVersion 2 file): on by default; the platform admin can switch it off per tenant.
  const [richTemplatesOn, setRichTemplatesOn] = useState(true);
  // Pasted HTML in email designs (plan Phase 5): off until the tenant has had its security review.
  const [htmlImportOn, setHtmlImportOn] = useState(false);
  // Document preview links are written into the email body (on), or picked as attachments by reps (off).
  const [inlineLinksOn, setInlineLinksOn] = useState(true);
  const [previewLinksOn, setPreviewLinksOn] = useState(false);
  const [complete, setComplete] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const apply = (d: PublicCrmOAuth) => {
    setTokenName(d.token_name || "CRM");
    setAccessTokenUrl(d.access_token_url);
    setHasClientId(d.has_client_id);
    setHasClientSecret(d.has_client_secret);
    setClientId("");
    setClientSecret("");
    setScope(d.scope);
    setClientAuth(d.client_auth);
    setApiUrl(d.api_url);
    setEmailApiUrl(d.email_api_url || "");
    if (d.endpoints && typeof d.endpoints === "object") {
      const customs: Array<{ key: string; url: string }> = [];
      for (const [k, v] of Object.entries(d.endpoints)) {
        if (k !== "distribution" && k !== "email_template" && typeof v === "string" && v) {
          customs.push({ key: k, url: v });
        }
      }
      setCustomEndpoints(customs);
    } else {
      setCustomEndpoints([]);
    }
    setEnabled(d.enabled);
    setDistributionOn(d.functions?.distribution ?? true);
    setEmailTemplateOn(d.functions?.email_template ?? true);
    setRichTemplatesOn(d.rich_templates_enabled ?? true);
    setHtmlImportOn(d.html_import_enabled ?? false);
    setInlineLinksOn(d.inline_document_links_enabled ?? true);
    setPreviewLinksOn(d.salesforce_preview_links_enabled ?? false);
    setComplete(d.complete);
  };

  const lockPage = (reason?: string) => {
    setUnlocked(false);
    setPassword("");
    setGateError(reason ?? null);
  };

  const loadConfig = async () => {
    setLoading(true);
    setError(null);
    try {
      const d = await apiFetch<PublicCrmOAuth>(apiBase);
      apply(d);
      setUnlocked(true);
      setPassword("");
      setGateError(null);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "password_required") {
        lockPage();
      } else {
        setError(err.message || "Failed to load configuration.");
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

  const save = async () => {
    setMsg(null);
    setSaving(true);
    try {
      const endpointsMap: Record<string, string> = {};
      if (apiUrl.trim()) endpointsMap["distribution"] = apiUrl.trim();
      if (emailApiUrl.trim()) endpointsMap["email_template"] = emailApiUrl.trim();
      for (const ep of customEndpoints) {
        const k = ep.key.trim();
        const v = ep.url.trim();
        if (k && v) {
          endpointsMap[k] = v;
        }
      }

      const body: Record<string, unknown> = {
        token_name: tokenName.trim() || "CRM",
        access_token_url: accessTokenUrl.trim(),
        api_url: apiUrl.trim(),
        email_api_url: emailApiUrl.trim(),
        endpoints: endpointsMap,
        scope: scope.trim(),
        client_auth: clientAuth,
        enabled,
        functions: { distribution: distributionOn, email_template: emailTemplateOn },
        rich_templates_enabled: richTemplatesOn,
        html_import_enabled: htmlImportOn,
        inline_document_links_enabled: inlineLinksOn,
        salesforce_preview_links_enabled: previewLinksOn,
      };
      if (clientId.trim()) body.client_id = clientId.trim();
      if (clientSecret.trim()) body.client_secret = clientSecret.trim();
      const d = await apiFetch<PublicCrmOAuth>(apiBase, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      apply(d);
      setMsg({
        kind: "ok",
        text: d.enabled
          ? "CRM configuration saved and enabled."
          : d.complete
            ? "Saved. Enable the toggle to use this connection."
            : "Saved. Add Client ID, Client Secret, token URL, and API URL to enable.",
      });
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? "";
      setMsg({
        kind: "err",
        text:
          code === "invalid_access_token_url"
            ? "Access Token URL must be https."
            : code === "invalid_api_url"
              ? "Document Distribution API URL must be https."
              : code === "invalid_email_api_url"
                ? "Approved Email Template API URL must be https."
                : code.startsWith("invalid_endpoint_url_")
                  ? `Endpoint URL for "${code.replace("invalid_endpoint_url_", "")}" must be https.`
                  : code === "stored_secret_invalid"
                    ? "Stored Client Secret could not be read. Re-enter Client ID and Client Secret, then Save."
                    : "Failed to save CRM configuration.",
      });
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setMsg(null);
    setTesting(true);
    try {
      const body: Record<string, unknown> = {
        access_token_url: accessTokenUrl.trim(),
        client_auth: clientAuth,
        scope: scope.trim(),
      };
      if (clientId.trim()) body.client_id = clientId.trim();
      if (clientSecret.trim()) body.client_secret = clientSecret.trim();
      const r = await apiFetch<{ ok: boolean; error?: string }>(`${apiBase}/test`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setMsg(
        r.ok
          ? { kind: "ok", text: "Connection OK — CRM issued an access token." }
          : { kind: "err", text: `Token request failed: ${r.error ?? "unknown error"}` },
      );
    } catch (e) {
      if (handleLocked(e)) return;
      const code = (e as Error & { code?: string }).code ?? "";
      setMsg({
        kind: "err",
        text:
          code === "incomplete_config"
            ? hasClientId && hasClientSecret && accessTokenUrl.trim()
              ? "Stored credentials could not be used. Re-enter Client ID and Client Secret, then Save."
              : "Enter Access Token URL, Client ID, and Client Secret first."
            : code === "stored_secret_invalid"
              ? "Stored Client Secret could not be read. Re-enter Client Secret, then Save."
            : code === "invalid_access_token_url"
              ? "Access Token URL must be https."
              : "Connection test failed.",
      });
    } finally {
      setTesting(false);
    }
  };

  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    return (
      <div className="max-w-3xl mx-auto px-8 py-8 text-sm text-destructive">Invalid tenant.</div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-8 py-8 space-y-6">
      <Button asChild variant="ghost" size="sm" className="gap-1 -ml-2">
        <Link to={`/platform-admin/integrations?tenantId=${tenantId}`}>
          <ChevronLeft className="h-4 w-4" /> Back to Integrations
        </Link>
      </Button>

      <div>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Cloud className="h-5 w-5 text-primary" /> CRM OAuth
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Super Admin only. Isolated to {tenantName ? <strong>{tenantName}</strong> : "this tenant"}.
          OAuth client-credentials — Client Secret is write-only after save.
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
                Re-enter your Super Admin password to view or change this tenant&apos;s CRM
                OAuth configuration.
              </p>
            </div>
          </div>
          <form onSubmit={(e) => void unlock(e)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="crm-oauth-gate-password">Password</Label>
              <Input
                id="crm-oauth-gate-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                data-testid="input-crm-oauth-gate-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={unlocking || loading}
              />
            </div>
            {gateError && (
              <p className="text-xs text-destructive" data-testid="text-crm-oauth-gate-error">
                {gateError}
              </p>
            )}
            <Button type="submit" size="sm" disabled={unlocking || !password.trim()}>
              {unlocking ? <Loader2 className="h-4 w-4 animate-spin" /> : "Unlock"}
            </Button>
          </form>
        </Card>
      )}

      {unlocked && (
        <Card className="p-6 space-y-5">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Plug className="h-4 w-4 text-primary" /> Configure token
            {complete && (
              <span className="text-[10px] font-medium uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-1.5 py-0.5">
                Complete
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="crm-token-name">Token name</Label>
              <Input
                id="crm-token-name"
                data-testid="input-crm-token-name"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Grant type</Label>
              <Input value="Client Credentials" disabled />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="crm-token-url">Access Token URL</Label>
              <Input
                id="crm-token-url"
                data-testid="input-crm-token-url"
                placeholder="https://your-crm-org.com/services/oauth2/token"
                value={accessTokenUrl}
                onChange={(e) => setAccessTokenUrl(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="crm-client-id">Client ID</Label>
              <Input
                id="crm-client-id"
                name="crm-sf-client-id"
                data-testid="input-crm-client-id"
                autoComplete="off"
                placeholder={storedPlaceholder(hasClientId, "Connected App consumer key")}
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="crm-client-secret">Client Secret</Label>
              <Input
                id="crm-client-secret"
                name="crm-sf-client-secret"
                data-testid="input-crm-client-secret"
                type="password"
                autoComplete="new-password"
                placeholder={storedPlaceholder(hasClientSecret, "Connected App consumer secret")}
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
              />
              {(hasClientId || hasClientSecret) && (
                <p className="text-[11px] text-muted-foreground">
                  Leave blank to keep the stored Client ID and Secret. Re-enter only to replace them.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="crm-scope">Scope (optional)</Label>
              <Input
                id="crm-scope"
                data-testid="input-crm-scope"
                placeholder="e.g. leave empty for standard client credentials"
                value={scope}
                onChange={(e) => setScope(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Client authentication</Label>
              <Select value={clientAuth} onValueChange={(v) => setClientAuth(v as "basic" | "body")}>
                <SelectTrigger data-testid="select-crm-client-auth">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="basic">Send as Basic Auth header</SelectItem>
                  <SelectItem value="body">Send client credentials in body</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {/* Dynamic API Endpoints Routing Section */}
            <div className="space-y-4 rounded-md border border-border p-4 bg-muted/20">
              <div>
                <h3 className="text-sm font-semibold text-foreground">CRM API Endpoints (Dynamic Routing)</h3>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Apex REST endpoints routed dynamically based on business functions.
                </p>
              </div>

              {/* Document Distribution Endpoint */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="crm-api-url" className="text-xs font-semibold">
                    Document Distribution API URL
                  </Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-mono text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                      function: distribution
                    </span>
                    <span className="text-[11px] text-muted-foreground">{distributionOn ? "On" : "Off"}</span>
                    <Toggle checked={distributionOn} onChange={() => setDistributionOn(!distributionOn)} testId="toggle-fn-distribution" />
                  </div>
                </div>
                {!distributionOn && (
                  <p className="text-[11px] text-amber-700">Switched off: document distribution to the CRM is unavailable for this tenant.</p>
                )}
                <Input
                  id="crm-api-url"
                  data-testid="input-crm-api-url"
                  placeholder="https://your-crm-org.com/services/apexrest/cms/v1/content"
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                />
                <p className="text-[11px] text-muted-foreground">
                  The path picks the payload: <code>/cms/v1/content</code> sends CMS Content Push; <code>/presentations</code> sends CLM Presentation.
                </p>
              </div>

              {/* Approved Email Template Endpoint */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="crm-email-api-url" className="text-xs font-semibold">
                    Approved Email Template API URL
                  </Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-mono text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                      function: email_template
                    </span>
                    <span className="text-[11px] text-muted-foreground">{emailTemplateOn ? "On" : "Off"}</span>
                    <Toggle checked={emailTemplateOn} onChange={() => setEmailTemplateOn(!emailTemplateOn)} testId="toggle-fn-email-template" />
                  </div>
                </div>
                {!emailTemplateOn && (
                  <p className="text-[11px] text-amber-700">
                    Switched off: the tenant sees no CRM Email section, and Salesforce / iPad calls for approved email are refused.
                  </p>
                )}
                <Input
                  id="crm-email-api-url"
                  data-testid="input-crm-email-api-url"
                  placeholder="https://your-crm-org.com/services/apexrest/cms/v1/email-template"
                  value={emailApiUrl}
                  onChange={(e) => setEmailApiUrl(e.target.value)}
                />
                <p className="text-[11px] text-muted-foreground">
                  Target endpoint for publishing Approved Email templates (<code>/services/apexrest/cms/v1/email-template</code>). If left empty, automatically derived from the CRM Distribution URL.
                </p>
              </div>

              {/* Rich templates (schemaVersion 2) */}
              <div className="space-y-1.5 pt-3 border-t border-border">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-xs font-semibold">Rich email templates (rep fields and attached documents)</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{richTemplatesOn ? "On" : "Off"}</span>
                    <Toggle checked={richTemplatesOn} onChange={() => setRichTemplatesOn(!richTemplatesOn)} testId="toggle-rich-templates" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Switch on only after the iPad app and Salesforce read schemaVersion 2 template files. While off, a template with rep fields
                  or attached documents can be designed and approved but not published, because the current iPad would show raw
                  <code> {"{{tokens}}"}</code> and Salesforce would fail the send. Plain templates are never affected.
                </p>
              </div>

              {/* Pasted HTML in email designs */}
              <div className="space-y-1.5 pt-3 border-t border-border">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-xs font-semibold">Pasted HTML in email designs</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{htmlImportOn ? "On" : "Off"}</span>
                    <Toggle checked={htmlImportOn} onChange={() => setHtmlImportOn(!htmlImportOn)} testId="toggle-html-import" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Lets the tenant paste an email designed in another tool (whole, or as a Custom HTML block) into the email builder.
                  The CMS removes scripts, forms, frames, outside styles and fonts, tracking pixels and hidden text, and copies outside
                  pictures into the asset library for approval. Users also need the "Paste and edit email HTML" permission
                  (tenant admins have it). Switch on after the security review.
                </p>
              </div>

              {/* Document links inside the email body */}
              <div className="space-y-1.5 pt-3 border-t border-border">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-xs font-semibold">Put document links in the email body</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{inlineLinksOn ? "On" : "Off"}</span>
                    <Toggle checked={inlineLinksOn} onChange={() => setInlineLinksOn(!inlineLinksOn)} testId="toggle-inline-document-links" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  On: when a template is published, the labelled CMS preview link of every document (the main one first) is written into the
                  body, where the Attached documents element sits. Salesforce just sends the body, the iPad needs no attachment picker and no
                  document id is sent, so a document cannot go missing on the way. Off: the element, the document ids and the links in the
                  template file stay for reps to choose from (needs the iPad and Salesforce to handle them).
                </p>
              </div>

              {/* Salesforce uses the CMS preview link of a document sent as an id */}
              <div className="space-y-1.5 pt-3 border-t border-border">
                <div className="flex items-center justify-between gap-3">
                  <Label className="text-xs font-semibold">Salesforce uses the CMS preview links of documents sent as ids</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{previewLinksOn ? "Confirmed" : "Not confirmed"}</span>
                    <Toggle checked={previewLinksOn} onChange={() => setPreviewLinksOn(!previewLinksOn)} testId="toggle-salesforce-preview-links" />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Only matters when the setting above is off. Until Salesforce reads the preview link the CMS sends with each document id,
                  it builds the doctor's link from the document's storage address. Switch this on only after Salesforce confirms that change
                  is deployed. It does not block publishing: while it is off, the publish checklist shows a warning for a template that sends
                  documents as ids (fine for test mail, not for doctors).
                </p>
              </div>

              {/* Custom Function Endpoints */}
              {customEndpoints.length > 0 && (
                <div className="space-y-2 pt-3 border-t border-border">
                  <Label className="text-xs font-semibold text-foreground">
                    Additional Function Endpoints
                  </Label>
                  {customEndpoints.map((ep, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <Input
                        placeholder="Function name (e.g. events)"
                        className="w-1/3 text-xs"
                        value={ep.key}
                        onChange={(e) => {
                          const updated = [...customEndpoints];
                          updated[idx] = { ...updated[idx], key: e.target.value };
                          setCustomEndpoints(updated);
                        }}
                      />
                      <Input
                        placeholder="https://your-crm-org.com/services/apexrest/..."
                        className="flex-1 text-xs"
                        value={ep.url}
                        onChange={(e) => {
                          const updated = [...customEndpoints];
                          updated[idx] = { ...updated[idx], url: e.target.value };
                          setCustomEndpoints(updated);
                        }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-9 px-2 text-destructive hover:text-destructive hover:bg-destructive/10"
                        title="Remove endpoint"
                        onClick={() => {
                          setCustomEndpoints(customEndpoints.filter((_, i) => i !== idx));
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5 text-xs h-8"
                onClick={() => setCustomEndpoints([...customEndpoints, { key: "", url: "" }])}
              >
                <Plus className="h-3.5 w-3.5" /> Add Function Endpoint
              </Button>
            </div>
            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
              <div>
                <div className="text-sm font-medium">Enabled</div>
                <p className="text-[11px] text-muted-foreground">
                  Off: the tenant sees nothing of CRM (no menu, page, tab or message), whatever the function switches say. On (with a complete config): the tenant sees the functions switched on above.
                </p>
              </div>
              <Toggle checked={enabled} onChange={() => setEnabled(!enabled)} testId="toggle-crm-enabled" />
            </div>
          </div>

          <MessageBox msg={msg} />

          <div className="flex flex-wrap gap-2">
            <Button data-testid="button-crm-save" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
            </Button>
            <Button
              variant="outline"
              data-testid="button-crm-test"
              onClick={() => void test()}
              disabled={testing}
            >
              {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : "Test connection"}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
