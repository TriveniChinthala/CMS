import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPut, apiDelete } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  Palette,
  Trash2,
} from "lucide-react";
import { useConfirm } from "@/hooks/use-confirm";
import { toast } from "@/hooks/use-toast";

/**
 * Admin > Canva — Roadmap #50.
 *
 * What is configured here is the TENANT's Canva Developer app, and nothing
 * else. Canva Connect is an Authorization Code + PKCE integration, so there is
 * no token to mint at this level: every user who wants to use "Open in Canva"
 * consents with their own Canva account from their profile page, and the
 * credentials on this screen are what their consent is issued against.
 *
 * The client secret is write-only, exactly as on the S3 and Salesforce screens:
 * the server returns only whether one is stored, and an empty field on save
 * keeps the existing value rather than clearing it.
 */

interface PublicCanvaSettings {
  has_client_id: boolean;
  client_id: string;
  has_client_secret: boolean;
  redirect_uri: string;
  default_brand_template_id: string | null;
  enabled: boolean;
  complete: boolean;
  ready: boolean;
  scopes: string[];
  updated_at: string | null;
}

interface CanvaAdminResponse {
  canva: PublicCanvaSettings;
  suggested_redirect_uri: string;
  scopes: string[];
}

export default function AdminCanvaPage() {
  const qc = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();

  const { data, isLoading } = useQuery<CanvaAdminResponse>({
    queryKey: ["admin-canva"],
    queryFn: () => apiFetch<CanvaAdminResponse>("/api/admin/canva"),
  });

  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [redirectUri, setRedirectUri] = useState("");
  const [defaultTemplate, setDefaultTemplate] = useState("");
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    if (!data) return;
    setClientId(data.canva.client_id);
    setRedirectUri(data.canva.redirect_uri || data.suggested_redirect_uri);
    setDefaultTemplate(data.canva.default_brand_template_id ?? "");
    setEnabled(data.canva.enabled);
    // Never repopulated from the server — it is never sent to us.
    setClientSecret("");
  }, [data]);

  const save = useMutation({
    mutationFn: () =>
      apiPut<{ canva: PublicCanvaSettings }>("/api/admin/canva", {
        client_id: clientId.trim(),
        // Omitted when blank so the stored secret survives an edit of any
        // other field.
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        redirect_uri: redirectUri.trim(),
        default_brand_template_id: defaultTemplate.trim() || null,
        enabled,
      }),
    onSuccess: () => {
      setClientSecret("");
      void qc.invalidateQueries({ queryKey: ["admin-canva"] });
      toast({ title: "Canva settings saved" });
    },
    onError: (e: Error & { code?: string }) => {
      toast({
        title: "Could not save",
        description:
          e.code === "incomplete_config"
            ? "Enter a client ID, client secret and redirect URL before enabling Canva."
            : e.code === "invalid_redirect_uri"
              ? "The redirect URL must be an https:// URL (http:// is allowed only for localhost)."
              : e.message,
        variant: "destructive",
      });
    },
  });

  const remove = useMutation({
    mutationFn: () => apiDelete<{ user_connections_revoked: number }>("/api/admin/canva"),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["admin-canva"] });
      toast({
        title: "Canva app removed",
        description: `${r.user_connections_revoked} user connection(s) were revoked with it.`,
      });
    },
    onError: (e: Error) => toast({ title: "Could not remove", description: e.message, variant: "destructive" }),
  });

  const copy = (value: string) => {
    void navigator.clipboard.writeText(value);
    toast({ title: "Copied to clipboard" });
  };

  if (isLoading || !data) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading Canva settings…
      </div>
    );
  }

  const s = data.canva;

  return (
    <div className="space-y-6 p-6" data-testid="page-admin-canva">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <Palette className="h-5 w-5 text-primary" /> Canva
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            Connect this organisation&apos;s Canva Developer app so users can open documents in
            Canva and save the finished design back into the CMS.
          </p>
        </div>
        <StatusBadge settings={s} />
      </div>

      {!s.complete && (
        <Card className="border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/40">
          <div className="flex gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div className="space-y-1 text-sm">
              <p className="font-medium">Canva is not configured</p>
              <p className="text-muted-foreground">
                Canva features are unavailable to every user in this organisation until a Canva
                Developer app is registered here. Nothing is silently disabled — the
                &ldquo;Open in Canva&rdquo; action reports this state rather than failing.
              </p>
            </div>
          </div>
        </Card>
      )}

      <Card className="space-y-5 p-5">
        <div className="space-y-2">
          <Label htmlFor="canva-client-id">Client ID</Label>
          <Input
            id="canva-client-id"
            data-testid="input-canva-client-id"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            placeholder="OCABC12-DeF"
            autoComplete="off"
          />
          <p className="text-xs text-muted-foreground">
            From your integration&apos;s page in the Canva Developer Portal. Not a secret — it
            appears in the authorisation URL every user is sent to.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="canva-client-secret">Client secret</Label>
          <Input
            id="canva-client-secret"
            data-testid="input-canva-client-secret"
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            placeholder={
              s.has_client_secret
                ? "•••••••• (stored — enter a new value to replace)"
                : "cnvca…"
            }
            autoComplete="new-password"
          />
          <p className="text-xs text-muted-foreground">
            Encrypted at rest and never returned by the API. Leave blank to keep the stored secret.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="canva-redirect-uri">Redirect URL</Label>
          <div className="flex gap-2">
            <Input
              id="canva-redirect-uri"
              data-testid="input-canva-redirect-uri"
              value={redirectUri}
              onChange={(e) => setRedirectUri(e.target.value)}
              placeholder={data.suggested_redirect_uri}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => copy(data.suggested_redirect_uri)}
              data-testid="button-canva-copy-redirect"
            >
              <Copy className="h-3.5 w-3.5" /> Copy
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Must match a redirect URL registered on the Canva app exactly. For this deployment
            that is <code className="rounded bg-muted px-1">{data.suggested_redirect_uri}</code>.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="canva-default-template">Default Brand Template ID (optional)</Label>
          <Input
            id="canva-default-template"
            data-testid="input-canva-default-template"
            value={defaultTemplate}
            onChange={(e) => setDefaultTemplate(e.target.value)}
            placeholder="DAFVztcvd9z"
          />
          <p className="text-xs text-muted-foreground">
            Canva can only pre-populate a design through a Brand Template with autofill fields —
            its design-creation API accepts no text. Leave this blank to let users pick a template
            each time; without any template an &ldquo;Open in Canva&rdquo; produces an empty design.
          </p>
        </div>

        <div className="flex items-center justify-between rounded-md border p-3">
          <div>
            <p className="text-sm font-medium">Enable Canva for this organisation</p>
            <p className="text-xs text-muted-foreground">
              Users see the Connect and Open in Canva actions only while this is on.
            </p>
          </div>
          <Switch
            checked={enabled}
            onCheckedChange={setEnabled}
            data-testid="toggle-canva-enabled"
            aria-label="Enable Canva"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => save.mutate()}
            disabled={save.isPending}
            className="gap-1.5"
            data-testid="button-canva-save"
          >
            {save.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Save
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            asChild
            data-testid="link-canva-developer-portal"
          >
            <a href="https://www.canva.com/developers/" target="_blank" rel="noreferrer noopener">
              <ExternalLink className="h-3.5 w-3.5" /> Canva Developer Portal
            </a>
          </Button>
          {s.complete && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto gap-1.5 text-destructive"
              data-testid="button-canva-remove"
              onClick={() => {
                void confirm({
                  title: "Remove the Canva app?",
                  description:
                    "Every user's Canva connection in this organisation is revoked with it — those tokens were issued by this client ID and stop working. Users can reconnect once a new app is configured.",
                  confirmLabel: "Remove",
                  variant: "destructive",
                }).then((ok) => {
                  if (ok) remove.mutate();
                });
              }}
            >
              <Trash2 className="h-3.5 w-3.5" /> Remove app
            </Button>
          )}
        </div>
      </Card>

      <Card className="space-y-3 p-5">
        <h2 className="text-sm font-semibold">Permissions requested from each user</h2>
        <p className="text-sm text-muted-foreground">
          These are the OAuth scopes shown on Canva&apos;s consent screen. Register the same set on
          the Canva app, or consent will fail.
        </p>
        <div className="flex flex-wrap gap-1.5">
          {data.scopes.map((scope) => (
            <Badge key={scope} variant="secondary" className="font-mono text-[11px]">
              {scope}
            </Badge>
          ))}
        </div>
      </Card>

      {confirmDialog}
    </div>
  );
}

function StatusBadge({ settings }: { settings: PublicCanvaSettings }) {
  if (settings.ready) {
    return (
      <Badge className="gap-1 bg-emerald-600 hover:bg-emerald-600" data-testid="badge-canva-status">
        <CheckCircle2 className="h-3 w-3" /> Enabled
      </Badge>
    );
  }
  if (settings.complete) {
    return (
      <Badge variant="secondary" data-testid="badge-canva-status">
        Configured — not enabled
      </Badge>
    );
  }
  return (
    <Badge variant="outline" data-testid="badge-canva-status">
      Not configured
    </Badge>
  );
}
